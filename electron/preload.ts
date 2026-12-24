import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AppState, Card, ClientCommand, HudView, RouterEvent } from '../src/shared/types';

const api = {
  platform: process.platform,
  /** Router events: cards, tokens, transcript, state. Returns an unsubscribe function. */
  onEvent(cb: (event: RouterEvent) => void) {
    const listener = (_e: IpcRendererEvent, event: RouterEvent) => cb(event);
    ipcRenderer.on('copilot:event', listener);
    return () => ipcRenderer.removeListener('copilot:event', listener);
  },
  onView(cb: (view: HudView) => void) {
    const listener = (_e: IpcRendererEvent, view: HudView) => cb(view);
    ipcRenderer.on('ui:view', listener);
    return () => ipcRenderer.removeListener('ui:view', listener);
  },
  onFocusInput(cb: () => void) {
    const listener = () => cb();
    ipcRenderer.on('ui:focus-input', listener);
    return () => ipcRenderer.removeListener('ui:focus-input', listener);
  },

  getInitial: (): Promise<{ state: AppState; cards: Card[] }> => ipcRenderer.invoke('app:initial'),
  getAudioConfig: (): Promise<{ systemAudioDevice: string; platform: NodeJS.Platform }> => ipcRenderer.invoke('audio:config'),

  sttStart: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('stt:start'),
  sttStop: (): Promise<void> => ipcRenderer.invoke('stt:stop'),
  sendAudio: (chunk: ArrayBuffer) => ipcRenderer.send('stt:audio', chunk),
  reportListening: (listening: boolean, systemAudio: boolean) =>
    ipcRenderer.send('audio:listening', { listening, systemAudio }),

  command: (cmd: ClientCommand) => ipcRenderer.send('router:command', cmd),
  snapshot: (question?: string) => ipcRenderer.send('capture:snapshot', question ?? ''),
  copyTranscript: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('transcript:copy'),
  openTranscriptLog: (): Promise<string> => ipcRenderer.invoke('transcript:open-log'),

  setClickThrough: (on: boolean) => ipcRenderer.send('ui:click-through', on),
  /** While the pointer is over the HUD's unlock handle, temporarily accept mouse input. */
  setPointerCapture: (on: boolean) => ipcRenderer.send('ui:pointer-capture', on),
  setView: (view: HudView) => ipcRenderer.send('ui:set-view', view),
  releaseInputFocus: () => ipcRenderer.send('ui:release-focus'),
  toggleMode: () => ipcRenderer.send('mode:toggle'),
  toggleActive: () => ipcRenderer.send('active:toggle'),
  hide: () => ipcRenderer.send('ui:hide'),
};

export type CopilotApi = typeof api;

contextBridge.exposeInMainWorld('copilot', api);
