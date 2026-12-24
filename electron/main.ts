/**
 * Meeting Copilot — Electron main process.
 * Window lifecycle, system tray, global shortcuts, IPC, output-mode switching.
 */
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';
import QRCode from 'qrcode';
import { CompanionServer } from './server';
import { captureActiveDisplay, screenPermissionStatus } from './capture';
import {
  DeepgramSession,
  OutputRouter,
  formatLineTag,
  llmConfigFromEnv,
  parseKeyterms,
  parseLanguageHints,
} from '../src/services/aiRouter';
import type {
  AppState,
  ClientCommand,
  HudView,
  OutputMode,
  RouterEvent,
  ShortcutConfig,
  SttStatus,
  TranscriptLine,
} from '../src/shared/types';

dotenv.config({ path: path.join(app.getAppPath(), '.env'), quiet: true });

const APP_ROOT = app.getAppPath();
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
const PRELOAD = path.join(__dirname, 'preload.js');
const MOBILE_HTML = path.join(APP_ROOT, 'src', 'mobile', 'index.html');
const COMPANION_PORT = Number(process.env.COMPANION_PORT) || 3456;
const HIDE_TRAY = /^(1|true|yes)$/i.test(process.env.HIDE_TRAY ?? '') || process.argv.includes('--hide-tray');

const HUD_WIDTH = 740;
const HUD_PILL_HEIGHT = 54;
const HUD_EXPANDED_HEIGHT = 440;
const QR_MODAL_MS = 8_000;

const DEFAULT_SHORTCUTS: ShortcutConfig = {
  toggleActive: 'CommandOrControl+Shift+X',
  toggleListening: 'CommandOrControl+Shift+V',
  switchMode: 'CommandOrControl+Shift+M',
  snapshot: 'CommandOrControl+Shift+S',
  snapshotAlt: 'CommandOrControl+Shift+2',
  recap: 'CommandOrControl+Shift+A',
  clear: 'CommandOrControl+Shift+H',
  clearHistory: 'CommandOrControl+Shift+Backspace',
  quickAsk: 'CommandOrControl+Shift+I',
  refine: 'CommandOrControl+Shift+R',
  toggleClickThrough: 'CommandOrControl+Shift+L',
  kill: 'CommandOrControl+Alt+Q',
};

const TRAY_ICON_DARK =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAc0lEQVR42u1XWw4AIAjq/peuI2RgQk02/xwy89UYjQcxNyYLfE3IJE0anBKBEKaJYEloERlphDkyCwniQt+b9QsrPq34oyxEHJGWSxOA9n0L+EdAeRGWt6F8EFmMYvkysljH8oPE4iSzOEotznKbj0njChbkqWqknkwCLAAAAABJRU5ErkJggg==';
const TRAY_ICON_LIGHT =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAhUlEQVR42u2Xyw3AMAhD2X/GHLsH3aAF4wQr4uAbkBeJr631WKdsAAAn/9E2AE+KBuBFlQCcJAgACZj2yQaq5ksJgFEtIQDG4+FYEadocMgO+X024z9tkF8hJUcDQOt+AO4BOJ6Ex8uwvRFJtOL2YSQxjtsXEomVTGIplVjLZQ6TuQ236AXriNs6ituFvAAAAABJRU5ErkJggg==';

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let hud: BrowserWindow | null = null;
let qrWindow: BrowserWindow | null = null;
let qrTimer: NodeJS.Timeout | null = null;
let tray: Tray | null = null;
let shortcuts: ShortcutConfig = DEFAULT_SHORTCUTS;

const rawAudioWindowSec = Number(process.env.AUDIO_WINDOW_SECONDS);
const AUDIO_WINDOW_SECONDS =
  Number.isFinite(rawAudioWindowSec) && rawAudioWindowSec > 0 ? Math.min(300, Math.max(10, Math.round(rawAudioWindowSec))) : 60;
const DEEPGRAM_KEYTERMS = parseKeyterms(process.env.DEEPGRAM_KEYTERMS);
const DEEPGRAM_LANGUAGE_HINTS = parseLanguageHints(process.env.DEEPGRAM_LANGUAGE_HINTS);

const llm = llmConfigFromEnv();
const router = new OutputRouter(llm, AUDIO_WINDOW_SECONDS * 1000);
const stt = new DeepgramSession(
  process.env.DEEPGRAM_API_KEY ?? '',
  process.env.DEEPGRAM_LANGUAGE || 'en',
  DEEPGRAM_KEYTERMS,
  DEEPGRAM_LANGUAGE_HINTS,
);

const state: AppState = {
  platform: process.platform,
  mode: 'desktop',
  active: true,
  listening: false,
  systemAudio: false,
  clickThrough: true,
  sttStatus: 'off',
  sttConfigured: !!process.env.DEEPGRAM_API_KEY,
  llmConfigured: !!llm.apiKey,
  audioWindowSeconds: AUDIO_WINDOW_SECONDS,
  mobileUrl: null,
  mobileClients: 0,
  shortcuts,
};
/** Whether the user wants listening on (restored when leaving standby). */
let wantListening = false;
let hudView: HudView = 'pill';
let quickInputActive = false;
let modeSwitching = false;
let modeSwitchPromise: Promise<void> | null = null;
let snapshotting = false;
let recapping = false;
let refining = false;
let standbyPausedMobile = false;
let isQuitting = false;
let transcriptLogPath: string | null = null;
const shortcutCooldown = new Map<string, number>();

function getTranscriptLogPath(rotate = false): string {
  const dir = path.join(app.getPath('userData'), 'transcripts');
  fs.mkdirSync(dir, { recursive: true });
  if (!transcriptLogPath || rotate) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    transcriptLogPath = path.join(dir, `session-${stamp}.txt`);
  }
  return transcriptLogPath;
}

function appendTranscriptLine(line: TranscriptLine) {
  if (!line.isFinal || !line.text.trim()) return;
  const ts = new Date(line.at).toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const row = `[${ts}] ${formatLineTag(line)} ${line.text.trim()}\n`;
  void fs.promises.appendFile(getTranscriptLogPath(), row, 'utf8').catch((err) => {
    console.warn('[transcript-log] failed to write line:', (err as Error).message);
  });
}

function copyTranscriptToClipboard(): { ok: boolean } {
  const text = router.transcript.fullWithTimestamps();
  if (!text) return { ok: false };
  clipboard.writeText(text);
  return { ok: true };
}

function openTranscriptLog(): Promise<string> {
  const filePath = getTranscriptLogPath();
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, router.transcript.fullWithTimestamps(), 'utf8');
  }
  return shell.openPath(filePath);
}

const companion = new CompanionServer({
  port: COMPANION_PORT,
  mobileHtmlPath: MOBILE_HTML,
  onCommand: (cmd) => void handleCommand(cmd),
  onClientConnected: (ws) => {
    companion.send(ws, { type: 'state', state });
    companion.send(ws, { type: 'history', cards: router.history() });
    companion.send(ws, { type: 'transcriptHistory', lines: router.transcript.recentLines(3 * 60 * 60_000) });
    closeQrWindow();
    if (state.mode === 'mobile') hud?.hide();
  },
  onClientsChanged: (count) => {
    state.mobileClients = count;
    pushState();
  },
});

router.setDesktopSink((event) => sendToHud(event));

stt.on('transcript', (line) => {
  router.onTranscript(line);
  appendTranscriptLine(line);
});
stt.on('status', (status: SttStatus, detail?: string) => {
  state.sttStatus = status;
  if (status === 'error' && detail) console.error('[deepgram]', detail);
  pushState();
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function applyIgnoreMouseEvents() {
  if (!hud || hud.isDestroyed()) return;
  if (hudView === 'hidden') {
    hud.setIgnoreMouseEvents(true);
    return;
  }
  const ignore = !quickInputActive && state.clickThrough;
  hud.setIgnoreMouseEvents(ignore, { forward: true });
}

function sendToHud(event: RouterEvent) {
  if (event.type === 'card:start' && state.mode === 'desktop' && state.active) {
    setHudView('expanded', false);
  }
  if (hud && !hud.isDestroyed()) hud.webContents.send('copilot:event', event);
}

function pushState() {
  state.shortcuts = shortcuts;
  router.emit({ type: 'state', state: { ...state } });
  updateTray();
}

function notify(body: string) {
  if (Notification.isSupported()) new Notification({ title: 'Meeting Copilot', body, silent: true }).show();
}

/** Ask the HUD renderer to start/stop capture. `userGesture=true` satisfies getDisplayMedia's activation rule. */
function audioControl(action: 'start' | 'stop') {
  if (!hud || hud.isDestroyed()) return;
  void hud.webContents.executeJavaScript(`window.__copilotAudio?.(${JSON.stringify(action)})`, true).catch(() => {});
}

function loadShortcuts(): ShortcutConfig {
  const file = path.join(app.getPath('userData'), 'shortcuts.json');
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(DEFAULT_SHORTCUTS, null, 2));
      return { ...DEFAULT_SHORTCUTS };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ShortcutConfig>;
    return { ...DEFAULT_SHORTCUTS, ...parsed };
  } catch (err) {
    console.warn('[shortcuts] using defaults:', err);
    return { ...DEFAULT_SHORTCUTS };
  }
}

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */

function createHud() {
  const { workArea } = screen.getPrimaryDisplay();
  hud = new BrowserWindow({
    width: HUD_WIDTH,
    height: HUD_PILL_HEIGHT,
    x: Math.round(workArea.x + (workArea.width - HUD_WIDTH) / 2),
    y: workArea.y + 16,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    backgroundColor: '#00000000',
    show: false,
    title: 'Meeting Copilot',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // keep audio + streaming alive while hidden (mobile mode / standby)
    },
  });
  hud.setContentProtection(true);
  hud.setAlwaysOnTop(true, 'screen-saver');
  hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  applyIgnoreMouseEvents();

  // Keep navigation inside the app.
  hud.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  hud.webContents.on('will-navigate', (e, url) => {
    if (!DEV_SERVER_URL || !url.startsWith(DEV_SERVER_URL)) e.preventDefault();
  });

  if (DEV_SERVER_URL) void hud.loadURL(DEV_SERVER_URL);
  else void hud.loadFile(path.join(APP_ROOT, 'dist', 'index.html'));

  hud.once('ready-to-show', () => {
    if (state.active) hud?.showInactive();
  });
  hud.on('closed', () => (hud = null));
}

function setHudVisible(visible: boolean) {
  if (!hud || hud.isDestroyed()) return;
  if (visible && state.active && (state.mode === 'desktop' || state.mobileClients === 0)) {
    hud.showInactive();
    applyIgnoreMouseEvents();
  } else {
    hud.hide();
  }
}

function setHudView(view: HudView, notifyRenderer = true) {
  hudView = view;
  if (hud && !hud.isDestroyed()) {
    if (view !== 'hidden') {
      const { workArea } = screen.getPrimaryDisplay();
      const targetHeight = view === 'pill' ? HUD_PILL_HEIGHT : HUD_EXPANDED_HEIGHT;
      const targetX = Math.round(workArea.x + (workArea.width - HUD_WIDTH) / 2);
      const targetY = workArea.y + 16;
      hud.setBounds({ x: targetX, y: targetY, width: HUD_WIDTH, height: targetHeight });
      if (state.active && (state.mode === 'desktop' || state.mobileClients === 0)) {
        hud.showInactive();
      }
    }
    applyIgnoreMouseEvents();
  }
  if (notifyRenderer && hud && !hud.isDestroyed()) {
    hud.webContents.send('ui:view', view);
  }
}

function setClickThrough(on: boolean) {
  state.clickThrough = on;
  applyIgnoreMouseEvents();
  pushState();
}

function toggleClickThrough() {
  setClickThrough(!state.clickThrough);
}

async function showQrWindow(url: string) {
  closeQrWindow();
  const qr = await QRCode.toDataURL(url, { margin: 1, width: 260, color: { dark: '#0b0b0f', light: '#ffffff' } });
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
  html,body{margin:0;height:100%;background:transparent;font:13px -apple-system,Segoe UI,system-ui,sans-serif;color:#e5e7eb}
  .card{margin:8px;padding:18px;border-radius:16px;background:rgba(16,16,20,.94);border:1px solid rgba(255,255,255,.08);text-align:center;-webkit-app-region:drag}
  img{width:220px;height:220px;border-radius:10px;background:#fff;padding:6px}
  h1{font-size:14px;margin:0 0 4px} p{margin:8px 0 0;color:#9ca3af;line-height:1.4} code{color:#d1d5db;font-size:11px;word-break:break-all}
</style></head><body><div class="card">
<h1>Scan with your phone</h1><p>Same Wi-Fi or hotspot as this computer.</p>
<p><img src="${qr}" alt="Pairing QR code"></p>
<p><code>${url.replace(/[<>&"]/g, '')}</code></p>
<p>Closes when your phone connects, or in 8 s.</p></div></body></html>`;

  const { workArea } = screen.getPrimaryDisplay();
  qrWindow = new BrowserWindow({
    width: 300,
    height: 430,
    x: Math.round(workArea.x + workArea.width / 2 - 150),
    y: Math.round(workArea.y + workArea.height / 2 - 215),
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, javascript: false },
  });
  qrWindow.setContentProtection(true);
  qrWindow.setAlwaysOnTop(true, 'screen-saver');
  void qrWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  qrWindow.once('ready-to-show', () => qrWindow?.show());
  qrWindow.on('closed', () => (qrWindow = null));
  const w = qrWindow;
  qrTimer = setTimeout(() => {
    if (qrWindow === w) closeQrWindow();
  }, QR_MODAL_MS);
}

function closeQrWindow() {
  if (qrTimer) clearTimeout(qrTimer);
  qrTimer = null;
  if (qrWindow && !qrWindow.isDestroyed()) qrWindow.close();
  qrWindow = null;
}

/* ------------------------------------------------------------------ */
/* Modes & actions                                                     */
/* ------------------------------------------------------------------ */

async function setMode(mode: OutputMode) {
  if (!state.active || modeSwitching || mode === state.mode) return;
  modeSwitching = true;
  const task = (async () => {
    try {
      if (mode === 'mobile') {
        const info = await companion.start();
        router.setMobileSink((event) => companion.broadcast(event));
        state.mode = 'mobile';
        state.mobileUrl = info.url;
        standbyPausedMobile = false;
        setHudView('pill', true);
        await showQrWindow(info.url);
      } else {
        router.setMobileSink(null);
        await companion.stop();
        closeQrWindow();
        state.mode = 'desktop';
        state.mobileUrl = null;
        standbyPausedMobile = false;
        setHudView('pill', true);
      }
    } catch (err) {
      notify(`Couldn't start Mobile Companion Mode: ${(err as Error).message}`);
    } finally {
      modeSwitching = false;
      modeSwitchPromise = null;
      pushState();
    }
  })();
  modeSwitchPromise = task;
  await task;
}

async function resumeMobileServer() {
  if (companion.running || modeSwitching) return;
  modeSwitching = true;
  try {
    const info = await companion.start();
    router.setMobileSink((event) => companion.broadcast(event));
    state.mobileUrl = info.url;
    await showQrWindow(info.url);
  } catch (err) {
    notify(`Couldn't resume Mobile Companion Mode: ${(err as Error).message}`);
  } finally {
    modeSwitching = false;
    pushState();
  }
}

function toggleActive() {
  state.active = !state.active;
  if (state.active) {
    if (wantListening) audioControl('start');
    if (state.mode === 'mobile') {
      if (standbyPausedMobile) {
        standbyPausedMobile = false;
        void resumeMobileServer();
      }
    } else {
      setHudView('pill', true);
    }
  } else {
    quickInputActive = false;
    if (state.listening) audioControl('stop');
    stt.stop(true);
    router.abortInflight();
    closeQrWindow();
    hud?.hide();
    if (companion.running) {
      standbyPausedMobile = true;
      router.setMobileSink(null);
      state.mobileUrl = null;
      void companion.stop();
    }
  }
  pushState();
}

async function takeSnapshot(question?: string) {
  if (modeSwitchPromise) await modeSwitchPromise;
  if (!state.active || snapshotting) return;
  snapshotting = true;
  try {
    const perm = screenPermissionStatus();
    if (perm === 'denied') {
      const msg =
        'Screen Recording permission is off. Enable it in System Settings → Privacy & Security → Screen & System Audio Recording, then restart.';
      console.error('[snapshot]', msg);
      notify(msg);
      router.reportError('snapshot', msg);
      return;
    }
    const snap = await captureActiveDisplay([hud, qrWindow].filter((w): w is BrowserWindow => !!w));
    await router.snapshot(snap.base64, question);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[snapshot] failed:', msg);
    notify(msg);
    router.reportError('snapshot', msg);
  } finally {
    snapshotting = false;
  }
}

function toggleListening() {
  if (!state.active) {
    state.active = true;
    if (state.mode === 'desktop') setHudView('pill', true);
    pushState();
  }
  if (!state.sttConfigured) {
    notify('DEEPGRAM_API_KEY is missing in .env — transcription is off.');
    return;
  }
  if (state.listening) {
    wantListening = false;
    audioControl('stop');
  } else {
    wantListening = true;
    audioControl('start');
  }
}

async function triggerRecap() {
  if (!state.active || recapping) return;
  recapping = true;
  try {
    await handleCommand({ type: 'recap' });
  } finally {
    recapping = false;
  }
}

async function triggerRefine() {
  if (!state.active || refining) return;
  refining = true;
  try {
    await handleCommand({ type: 'refine' });
  } finally {
    refining = false;
  }
}

function openQuickInput() {
  if (!state.active) return;
  if (state.mode !== 'desktop' && state.mobileClients > 0) return;
  if (!hud || hud.isDestroyed()) return;
  quickInputActive = true;
  setHudView('expanded', true);
  hud.setIgnoreMouseEvents(false);
  hud.show();
  hud.focus();
  hud.webContents.focus();
  hud.webContents.send('ui:focus-input');
}

function releaseInputFocus() {
  quickInputActive = false;
  state.clickThrough = true;
  applyIgnoreMouseEvents();
  if (hud && !hud.isDestroyed()) hud.blur();
  pushState();
}

async function handleCommand(cmd: ClientCommand) {
  if (cmd.type === 'toggleListening') {
    toggleListening();
    return;
  }
  await router.handle(cmd);
  if (cmd.type === 'reset') getTranscriptLogPath(true);
}

function clearHistoryOnly() {
  router.clear();
}

function clearAndCollapse() {
  quickInputActive = false;
  router.clear();
  setHudView('hidden', true);
  if (hud && !hud.isDestroyed()) hud.blur();
}

async function hardKill() {
  if (isQuitting) return;
  isQuitting = true;
  globalShortcut.unregisterAll();
  router.abortInflight();
  stt.stop(true);
  stt.removeAllListeners();
  closeQrWindow();
  ipcMain.removeAllListeners();
  if (hud && !hud.isDestroyed()) {
    hud.removeAllListeners();
    hud.destroy();
    hud = null;
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
  await companion.stop().catch(() => {});
  app.quit();
}

/* ------------------------------------------------------------------ */
/* Tray & shortcuts                                                    */
/* ------------------------------------------------------------------ */

function destroyTray() {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

function createTray() {
  if (HIDE_TRAY) {
    destroyTray();
    return;
  }
  const isMac = process.platform === 'darwin';
  const icon = nativeImage.createFromDataURL(`data:image/png;base64,${isMac ? TRAY_ICON_DARK : TRAY_ICON_LIGHT}`);
  const sized = icon.resize({ width: 16, height: 16 });
  if (isMac) sized.setTemplateImage(true);
  tray = new Tray(sized);
  tray.setToolTip('');
  tray.on('click', () => {
    if (state.mode === 'desktop') {
      if (!state.active) {
        toggleActive();
      } else if (hudView === 'hidden' || !hud?.isVisible()) {
        setHudView('pill', true);
      } else {
        setHudView('hidden', true);
      }
    }
  });
  updateTray();
}

function updateTray() {
  if (!tray) return;
  const accel = (a: string) => a;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: state.listening ? '● Listening (mic + call audio)' : 'Not listening', enabled: false },
      {
        label: state.listening ? 'Stop listening' : 'Start listening (mic + call audio)',
        accelerator: accel(shortcuts.toggleListening),
        enabled: state.sttConfigured,
        click: toggleListening,
      },
      { type: 'separator' },
      {
        label: state.active ? 'Standby (pause & hide)' : 'Resume',
        accelerator: accel(shortcuts.toggleActive),
        click: toggleActive,
      },
      {
        label: state.mode === 'desktop' ? 'Switch to Mobile Companion' : 'Switch to Desktop HUD',
        accelerator: accel(shortcuts.switchMode),
        click: () => void setMode(state.mode === 'desktop' ? 'mobile' : 'desktop'),
      },
      {
        label: 'Show pairing QR',
        visible: state.mode === 'mobile' && !!state.mobileUrl,
        click: () => state.mobileUrl && void showQrWindow(state.mobileUrl),
      },
      {
        label: 'Click-through',
        type: 'checkbox',
        accelerator: accel(shortcuts.toggleClickThrough),
        checked: state.clickThrough,
        click: (i) => setClickThrough(i.checked),
      },
      { type: 'separator' },
      { label: 'Quick Ask / Type', accelerator: accel(shortcuts.quickAsk), click: openQuickInput },
      { label: 'Refine / Shorter JS', accelerator: accel(shortcuts.refine), click: () => void triggerRefine() },
      { label: 'Screen snapshot', accelerator: accel(shortcuts.snapshot), click: () => void takeSnapshot() },
      { label: `Audio Q (last ${AUDIO_WINDOW_SECONDS}s)`, accelerator: accel(shortcuts.recap), click: () => void triggerRecap() },
      { label: 'Clear all history', accelerator: accel(shortcuts.clearHistory), click: clearHistoryOnly },
      { label: 'Clear & hide', accelerator: accel(shortcuts.clear), click: clearAndCollapse },
      { label: 'Copy full transcript', click: () => void copyTranscriptToClipboard() },
      { label: 'Open transcript log…', click: () => void openTranscriptLog() },
      { label: 'New meeting (clear transcript & notes)', click: () => void handleCommand({ type: 'reset' }) },
      { type: 'separator' },
      {
        label: 'Edit shortcuts…',
        click: () => {
          void shell.openPath(path.join(app.getPath('userData'), 'shortcuts.json'));
        },
      },
      { label: 'Hide tray icon (until restart)', click: destroyTray },
      { label: 'Hard Quit', accelerator: accel(shortcuts.kill), click: () => void hardKill() },
    ]),
  );
}

function withDebounce(key: string, fn: () => void, cooldownMs = 250) {
  const now = Date.now();
  const prev = shortcutCooldown.get(key) ?? 0;
  if (now - prev < cooldownMs) return;
  shortcutCooldown.set(key, now);
  fn();
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  const bindings: [keyof ShortcutConfig, () => void][] = [
    ['toggleActive', () => withDebounce('toggleActive', toggleActive)],
    ['toggleListening', () => withDebounce('toggleListening', toggleListening)],
    ['switchMode', () => withDebounce('switchMode', () => void setMode(state.mode === 'desktop' ? 'mobile' : 'desktop'))],
    ['quickAsk', () => withDebounce('quickAsk', openQuickInput)],
    ['refine', () => withDebounce('refine', () => void triggerRefine())],
    ['snapshot', () => withDebounce('snapshot', () => void takeSnapshot())],
    ['snapshotAlt', () => withDebounce('snapshot', () => void takeSnapshot())],
    ['recap', () => withDebounce('recap', () => void triggerRecap())],
    ['clearHistory', () => withDebounce('clearHistory', clearHistoryOnly)],
    ['clear', () => withDebounce('clear', clearAndCollapse)],
    ['toggleClickThrough', () => withDebounce('toggleClickThrough', toggleClickThrough)],
    ['kill', () => void hardKill()],
  ];
  const failed: string[] = [];
  for (const [key, fn] of bindings) {
    const accel = shortcuts[key];
    if (!accel) continue;
    try {
      const registered = globalShortcut.register(accel, fn);
      if (registered) {
        console.log(`[shortcuts] Registered ${key}: ${accel}`);
      } else {
        console.warn(`[shortcuts] CONFLICT: macOS/OS rejected ${key} (${accel}) — already bound by another app or system shortcut.`);
        failed.push(accel);
      }
    } catch (err) {
      console.warn(`[shortcuts] Invalid/failed binding for ${key} (${accel}):`, err);
      failed.push(accel);
    }
  }
  // Always guarantee CommandOrControl+Shift+2 (backup snapshot) and CommandOrControl+Alt+Q (hard-kill).
  if (shortcuts.snapshotAlt !== 'CommandOrControl+Shift+2') {
    try {
      const ok = globalShortcut.register('CommandOrControl+Shift+2', () => withDebounce('snapshot', () => void takeSnapshot()));
      if (!ok) console.warn('[shortcuts] CONFLICT: macOS/OS rejected backup snapshot shortcut CommandOrControl+Shift+2.');
    } catch {
      /* ignore */
    }
  }
  if (shortcuts.kill !== 'CommandOrControl+Alt+Q') {
    try {
      const ok = globalShortcut.register('CommandOrControl+Alt+Q', () => void hardKill());
      if (!ok) console.warn('[shortcuts] CONFLICT: macOS/OS rejected hard-kill shortcut CommandOrControl+Alt+Q.');
    } catch {
      /* ignore */
    }
  }
  if (failed.length) notify(`Shortcut conflict: ${failed.join(', ')}. Use backup CommandOrControl+Shift+2 for snapshot or edit shortcuts.json.`);
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc() {
  ipcMain.handle('app:initial', () => ({ state: { ...state }, cards: router.history() }));
  ipcMain.handle('audio:config', () => ({
    systemAudioDevice: process.env.SYSTEM_AUDIO_DEVICE ?? '',
    platform: process.platform,
  }));

  ipcMain.handle('stt:start', async () => {
    try {
      if (process.platform === 'darwin') {
        const micStatus = systemPreferences.getMediaAccessStatus('microphone');
        if (micStatus === 'not-determined') {
          const granted = await systemPreferences.askForMediaAccess('microphone');
          if (!granted) {
            throw new Error('Microphone permission denied. Enable it for Electron in System Settings → Privacy & Security → Microphone.');
          }
        } else if (micStatus === 'denied' || micStatus === 'restricted') {
          throw new Error('Microphone permission is off. Enable it for Electron in System Settings → Privacy & Security → Microphone.');
        }
      }
      await stt.start();
      return { ok: true };
    } catch (err) {
      state.sttStatus = 'error';
      pushState();
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('stt:stop', () => stt.stop());
  ipcMain.on('stt:audio', (_e, chunk: ArrayBuffer) => stt.sendAudio(chunk));
  ipcMain.on('audio:listening', (_e, { listening, systemAudio }: { listening: boolean; systemAudio: boolean }) => {
    state.listening = listening;
    state.systemAudio = systemAudio;
    // Only a user-initiated stop while active clears the "want listening" intent; standby keeps it.
    if (state.active) wantListening = listening;
    pushState();
  });

  ipcMain.on('router:command', (_e, cmd: ClientCommand) => void handleCommand(cmd));
  ipcMain.on('capture:snapshot', (_e, question: string) => void takeSnapshot(question));
  ipcMain.handle('transcript:copy', () => copyTranscriptToClipboard());
  ipcMain.handle('transcript:open-log', () => openTranscriptLog());

  ipcMain.on('ui:click-through', (_e, on: boolean) => setClickThrough(on));
  ipcMain.on('ui:pointer-capture', (_e, on: boolean) => {
    if (!quickInputActive && hudView !== 'hidden' && state.clickThrough) hud?.setIgnoreMouseEvents(!on, { forward: true });
  });
  ipcMain.on('ui:set-view', (_e, view: HudView) => setHudView(view, false));
  ipcMain.on('ui:release-focus', releaseInputFocus);
  ipcMain.on('mode:toggle', () => void setMode(state.mode === 'desktop' ? 'mobile' : 'desktop'));
  ipcMain.on('active:toggle', toggleActive);
  ipcMain.on('ui:hide', () => hud?.hide());
}

function registerMediaHandlers() {
  const ses = session.defaultSession;
  const isAppOrigin = (url: string) =>
    (DEV_SERVER_URL ? url.startsWith(DEV_SERVER_URL) : false) || url.startsWith('file://');

  const isMediaPerm = (permission: string) => permission === 'media' || permission === 'display-capture';

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(isMediaPerm(permission) && isAppOrigin(details.requestingUrl ?? wc.getURL()));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => isMediaPerm(permission) && isAppOrigin(origin));

  // System/call audio: Windows captures WASAPI loopback (audio: 'loopback');
  // macOS uses screen loopback when permitted (or SYSTEM_AUDIO_DEVICE e.g. BlackHole 2ch in audio.ts).
  ses.setDisplayMediaRequestHandler(
    (_request, callback) => {
      desktopCapturer
        .getSources({ types: ['screen'] })
        .then((sources) => {
          const primary = sources[0];
          if (!primary) {
            callback({});
            return;
          }
          try {
            callback({ video: primary, audio: 'loopback' });
          } catch (err) {
            console.warn('[media] loopback audio unavailable:', err);
            callback({});
          }
        })
        .catch((err) => {
          console.warn('[media] desktopCapturer failed for display media:', err);
          callback({});
        });
    },
    { useSystemPicker: false },
  );
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (state.mode === 'desktop') setHudVisible(true);
  });

  app.whenReady().then(() => {
    if (process.platform === 'darwin') app.dock?.hide();
    shortcuts = loadShortcuts();
    state.shortcuts = shortcuts;
    registerMediaHandlers();
    registerIpc();
    createHud();
    createTray();
    registerShortcuts();

    if (!state.sttConfigured || !state.llmConfigured) {
      notify('Add DEEPGRAM_API_KEY and LLM_API_KEY to .env (see .env.example), then restart.');
    }
  });

  app.on('window-all-closed', () => {
    /* keep running in the tray */
  });

  app.on('will-quit', () => {
    if (isQuitting) return;
    globalShortcut.unregisterAll();
    stt.stop(true);
    void companion.stop();
  });
}
