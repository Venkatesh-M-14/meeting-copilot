import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Eraser,
  EyeOff,
  FileText,
  FlaskConical,
  ListChecks,
  ListTree,
  Lock,
  Mic,
  MicOff,
  MousePointerClick,
  NotebookPen,
  RotateCcw,
  Send,
  Smartphone,
  Sparkles,
  Trash2,
  TriangleAlert,
  Wand2,
  X,
} from 'lucide-react';
import type { AppState, Card, ClientCommand, HudView, PromptSource, RouterEvent } from '../shared/types';
import { AudioManager, type AudioLevels } from './audio';
import { Markdown } from './Markdown';

const AUTO_COLLAPSE_MS = 20_000;
const platform = typeof window !== 'undefined' && window.copilot?.platform ? window.copilot.platform : 'darwin';
const isMac = platform === 'darwin';

function prettyAccel(accel: string) {
  return accel
    .replace('CommandOrControl', isMac ? '⌘' : 'Ctrl')
    .replace('Shift', isMac ? '⇧' : 'Shift')
    .replace('Alt', isMac ? '⌥' : 'Alt')
    .replace('Backspace', isMac ? '⌫' : 'Backspace')
    .replaceAll('+', isMac ? '' : '+');
}

function resolveSource(card: Card): PromptSource {
  if (card.source) return card.source;
  if (card.kind === 'snapshot') return 'screen';
  if (card.kind === 'recap' || card.kind === 'summary' || card.kind === 'actions') return 'audio';
  return 'typed';
}

const SOURCE_BADGE: Record<PromptSource, { label: string; cls: string }> = {
  screen: { label: '[Screen]', cls: 'border-sky-400/25 bg-sky-500/12 text-sky-300' },
  audio: { label: '[Audio]', cls: 'border-violet-400/25 bg-violet-500/12 text-violet-300' },
  typed: { label: '[Typed]', cls: 'border-emerald-400/25 bg-emerald-500/12 text-emerald-300' },
};

function IconButton(props: {
  label: string;
  onClick: () => void;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      aria-label={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
      className={`no-drag grid h-7 w-7 place-items-center rounded-md transition-colors disabled:opacity-40 ${
        props.danger
          ? 'bg-red-500/20 text-red-300 hover:bg-red-500/30'
          : props.active
            ? 'bg-white/15 text-[#E5E7EB]'
            : 'text-zinc-400 hover:bg-white/10 hover:text-[#E5E7EB]'
      }`}
    >
      {props.children}
    </button>
  );
}

function Chip(props: { onClick: () => void; children: React.ReactNode; disabled?: boolean; label?: string }) {
  return (
    <button
      onClick={props.onClick}
      disabled={props.disabled}
      aria-label={props.label}
      className="no-drag flex items-center gap-1 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-[#E5E7EB]/85 hover:border-white/20 hover:bg-white/10 hover:text-[#E5E7EB] disabled:opacity-40"
    >
      {props.children}
    </button>
  );
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [cards, setCards] = useState<Card[]>([]);
  const [input, setInput] = useState('');
  const [view, setView] = useState<HudView>('pill');
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [audioError, setAudioError] = useState<string | null>(null);
  const [levels, setLevels] = useState<AudioLevels>({ mic: false, system: false });
  const [liveLine, setLiveLine] = useState<{ tag: string; text: string; isFinal: boolean; channel: 'me' | 'others' } | null>(null);
  const [inputFocused, setInputFocused] = useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const collapseTimerRef = useRef<number | null>(null);
  const tokenBufRef = useRef<Map<string, string>>(new Map());
  const tokenRafRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const inputActiveRef = useRef(false);

  const audio = useMemo(
    () =>
      new AudioManager(
        (s) => {
          setAudioError(s.error ?? null);
          window.copilot.reportListening(s.listening, s.systemAudio);
        },
        (lv) => setLevels(lv),
      ),
    [],
  );

  const clearCollapseTimer = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  const switchView = useCallback(
    (next: HudView) => {
      if (next !== 'expanded') clearCollapseTimer();
      setView(next);
      window.copilot.setView(next);
    },
    [clearCollapseTimer],
  );

  const scheduleAutoCollapse = useCallback(() => {
    clearCollapseTimer();
    if (busyRef.current || inputActiveRef.current) return;
    collapseTimerRef.current = window.setTimeout(() => {
      if (!busyRef.current && !inputActiveRef.current) {
        setView((prev) => {
          if (prev === 'expanded') {
            window.copilot.setView('pill');
            return 'pill';
          }
          return prev;
        });
      }
    }, AUTO_COLLAPSE_MS);
  }, [clearCollapseTimer]);

  const expandHud = useCallback(() => {
    setView('expanded');
    window.copilot.setView('expanded');
    scheduleAutoCollapse();
  }, [scheduleAutoCollapse]);

  const handleCopyTranscript = useCallback(async () => {
    const res = await window.copilot.copyTranscript();
    if (res?.ok) {
      setCopiedTranscript(true);
      window.setTimeout(() => setCopiedTranscript(false), 1500);
    }
  }, []);

  const flushTokens = useCallback(() => {
    tokenRafRef.current = null;
    if (tokenBufRef.current.size === 0) return;
    const batch = new Map(tokenBufRef.current);
    tokenBufRef.current.clear();
    setCards((cs) =>
      cs.map((c) => {
        const delta = batch.get(c.id);
        return delta ? { ...c, text: c.text + delta } : c;
      }),
    );
  }, []);

  useEffect(() => {
    busyRef.current = cards.some((c) => c.status === 'streaming');
    inputActiveRef.current = inputFocused || input.trim().length > 0;
    if (busyRef.current || inputActiveRef.current) {
      clearCollapseTimer();
    } else if (view === 'expanded') {
      scheduleAutoCollapse();
    }
  }, [cards, inputFocused, input, view, clearCollapseTimer, scheduleAutoCollapse]);

  /* ---------------- events from main ---------------- */
  useEffect(() => {
    void window.copilot.getInitial().then(({ state: initialState, cards: initialCards }) => {
      setState(initialState);
      setCards(initialCards);
      if (initialCards.length > 0) {
        const newest = initialCards[initialCards.length - 1];
        setExpandedCards({ [newest.id]: true });
      }
    });

    const offEvent = window.copilot.onEvent((ev: RouterEvent) => {
      switch (ev.type) {
        case 'state':
          setState(ev.state);
          break;
        case 'history': {
          setCards(ev.cards);
          if (ev.cards.length > 0) {
            const newest = ev.cards[ev.cards.length - 1];
            setExpandedCards({ [newest.id]: true });
          } else {
            setExpandedCards({});
          }
          break;
        }
        case 'card:start':
          busyRef.current = true;
          clearCollapseTimer();
          setView('expanded');
          window.copilot.setView('expanded');
          setExpandedCards({ [ev.card.id]: true });
          setCards((cs) => [...cs.slice(-29), ev.card]);
          if (scrollRef.current) scrollRef.current.scrollTop = 0;
          break;
        case 'card:token':
          tokenBufRef.current.set(ev.id, (tokenBufRef.current.get(ev.id) ?? '') + ev.token);
          if (tokenRafRef.current === null) {
            tokenRafRef.current = window.requestAnimationFrame(flushTokens);
          }
          break;
        case 'card:end':
          if (tokenRafRef.current !== null) {
            window.cancelAnimationFrame(tokenRafRef.current);
            flushTokens();
          }
          busyRef.current = false;
          setCards((cs) => cs.map((c) => (c.id === ev.id ? { ...c, status: 'done' } : c)));
          scheduleAutoCollapse();
          break;
        case 'card:error':
          if (tokenRafRef.current !== null) {
            window.cancelAnimationFrame(tokenRafRef.current);
            flushTokens();
          }
          busyRef.current = false;
          setCards((cs) => cs.map((c) => (c.id === ev.id ? { ...c, status: 'error', text: c.text || ev.error } : c)));
          scheduleAutoCollapse();
          break;
        case 'card:delete':
          setCards((cs) => {
            const next = cs.filter((c) => c.id !== ev.id);
            if (next.length > 0) {
              const newest = next[next.length - 1];
              setExpandedCards((prev) => ({ ...prev, [newest.id]: true }));
            }
            return next;
          });
          break;
        case 'transcript': {
          const text = ev.line.text.trim();
          if (text) {
            const tag = ev.line.channel === 'me' ? '[User]' : ev.line.speaker ? `[Speaker ${ev.line.speaker}]` : '[Speaker]';
            setLiveLine({ tag, text, isFinal: ev.line.isFinal, channel: ev.line.channel });
          }
          break;
        }
        case 'transcriptHistory':
          break;
        case 'clear':
          tokenBufRef.current.clear();
          if (tokenRafRef.current !== null) {
            window.cancelAnimationFrame(tokenRafRef.current);
            tokenRafRef.current = null;
          }
          busyRef.current = false;
          setCards([]);
          setExpandedCards({});
          break;
      }
    });

    const offView = window.copilot.onView((next) => {
      if (next !== 'expanded') clearCollapseTimer();
      setView(next);
      if (next === 'expanded') scheduleAutoCollapse();
    });

    const offFocusInput = window.copilot.onFocusInput(() => {
      clearCollapseTimer();
      setView('expanded');
      window.requestAnimationFrame(() => inputRef.current?.focus());
      window.setTimeout(() => inputRef.current?.focus(), 40);
    });

    // Called by the main process (hotkeys / standby) via executeJavaScript with a user gesture.
    window.__copilotAudio = (action) => (action === 'start' ? audio.start() : audio.stop());

    return () => {
      offEvent();
      offView();
      offFocusInput();
      clearCollapseTimer();
      if (tokenRafRef.current !== null) window.cancelAnimationFrame(tokenRafRef.current);
      delete window.__copilotAudio;
    };
  }, [audio, clearCollapseTimer, flushTokens, scheduleAutoCollapse]);

  const send = (cmd: ClientCommand) => {
    expandHud();
    window.copilot.command(cmd);
  };

  const runTest = () => {
    if (!state) return;
    if (state.llmConfigured) {
      send({
        type: 'ask',
        text: 'Give an ES6+ JavaScript twoSum solution with inline comments and Time/Space complexity, plus a brief English + Tanglish summary.',
      });
    } else {
      send({ type: 'note', text: 'HUD test card active — collapses back to the top-center pill in 20s.' });
    }
  };

  const submitAndRelease = () => {
    const text = input.trim();
    if (!text) return;
    const note = text.match(/^\/?note:?\s+(.*)$/is);
    send(note ? { type: 'note', text: note[1] } : { type: 'ask', text });
    setInput('');
    inputRef.current?.blur();
    window.copilot.releaseInputFocus();
  };

  const refineAndRelease = () => {
    send({ type: 'refine' });
    inputRef.current?.blur();
    window.copilot.releaseInputFocus();
  };

  const cancelInputFocus = () => {
    inputRef.current?.blur();
    setInputFocused(false);
    window.copilot.releaseInputFocus();
    scheduleAutoCollapse();
  };

  if (!state) return null;

  const listening = state.listening;
  const connecting = state.sttStatus === 'connecting';
  const ordered = [...cards].reverse();
  const latest = ordered[0] ?? null;
  const busy = cards.some((c) => c.status === 'streaming');

  const statusDot = listening ? (
    <span className="relative flex h-2 w-2 shrink-0">
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-60" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
    </span>
  ) : connecting ? (
    <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400" />
  ) : (
    <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
  );

  const statusText = listening
    ? state.systemAudio
      ? 'Live · [User] + [Speaker]'
      : 'Live · [User] only'
    : connecting
      ? 'Connecting STT…'
      : 'Ready';

  const warningText = audioError
    ? `Audio: ${audioError}`
    : !state.sttConfigured
      ? 'DEEPGRAM_API_KEY missing'
      : !state.llmConfigured
        ? 'LLM_API_KEY missing'
        : state.sttStatus === 'error'
          ? 'Deepgram error'
          : null;

  const shortcutRail = [
    { keys: prettyAccel(state.shortcuts.toggleListening), label: 'Mic / REC' },
    { keys: prettyAccel(state.shortcuts.quickAsk), label: 'Ask / Type' },
    { keys: 'Enter', label: 'Submit' },
    { keys: prettyAccel(state.shortcuts.refine), label: 'Refine JS' },
    { keys: prettyAccel(state.shortcuts.snapshot), label: 'Snap Screen' },
    { keys: prettyAccel(state.shortcuts.recap), label: 'Audio Q' },
    { keys: prettyAccel(state.shortcuts.switchMode), label: 'Mobile Sync' },
    { keys: prettyAccel(state.shortcuts.clear), label: 'Hide / Clear' },
    { keys: prettyAccel(state.shortcuts.kill), label: 'Quit' },
  ];

  const signalPills = listening ? (
    <span className="flex shrink-0 items-center gap-1.5 text-[9.5px] font-medium">
      <span className={`flex items-center gap-1 ${levels.mic ? 'text-sky-300' : 'text-zinc-500'}`}>
        <span className={`h-1.5 w-1.5 rounded-full ${levels.mic ? 'bg-sky-400' : 'bg-zinc-600'}`} />
        Mic
      </span>
      <span
        className={`flex items-center gap-1 ${
          !state.systemAudio ? 'text-amber-300/80' : levels.system ? 'text-violet-300' : 'text-zinc-500'
        }`}
        aria-label={state.systemAudio ? 'System/video audio connected' : warningText ?? 'System audio unavailable'}
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            !state.systemAudio ? 'bg-amber-400/70' : levels.system ? 'bg-violet-400' : 'bg-zinc-600'
          }`}
        />
        Sys
      </span>
    </span>
  ) : null;

  if (view === 'hidden') {
    return <div className="pointer-events-none h-screen w-screen opacity-0" />;
  }

  /* ---------------- Compact Top-Center Floating Pill ---------------- */
  if (view === 'pill') {
    return (
      <div className="h-screen w-screen p-1">
        <div
          className="drag flex h-full w-full items-center gap-2 rounded-full border border-white/12 px-3 text-[#E5E7EB] shadow-2xl"
          style={{ background: 'rgba(16, 16, 20, 0.88)', backdropFilter: 'blur(16px)' }}
        >
          {statusDot}
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold tracking-wider ${
              state.mode === 'mobile'
                ? 'border border-violet-400/25 bg-violet-500/20 text-violet-200'
                : 'border border-sky-400/25 bg-sky-500/20 text-sky-200'
            }`}
          >
            {state.mode === 'mobile' ? 'MOBILE' : 'DESKTOP'}
          </span>

          {signalPills}

          {listening && liveLine ? (
            <span className={`min-w-0 flex-1 truncate text-[11px] ${liveLine.isFinal ? 'text-zinc-200' : 'italic text-zinc-400'}`}>
              <span className={liveLine.channel === 'me' ? 'text-sky-300 font-medium' : 'text-violet-300 font-medium'}>
                {liveLine.tag}
              </span>{' '}
              {liveLine.text}
            </span>
          ) : warningText ? (
            <span className="min-w-0 flex-1 truncate text-[10.5px] text-amber-300">
              {warningText}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-[10.5px] text-zinc-300/90">
              {prettyAccel(state.shortcuts.toggleListening)} Mic · {prettyAccel(state.shortcuts.quickAsk)} Ask ·{' '}
              {prettyAccel(state.shortcuts.snapshot)} Snap · {prettyAccel(state.shortcuts.recap)} Audio ·{' '}
              {prettyAccel(state.shortcuts.switchMode)} Mobile
            </span>
          )}

          <div
            className="no-drag flex shrink-0 items-center gap-1"
            onMouseEnter={() => state.clickThrough && window.copilot.setPointerCapture(true)}
            onMouseLeave={() => state.clickThrough && window.copilot.setPointerCapture(false)}
          >
            <button
              onClick={() => void (listening ? audio.stop() : audio.start())}
              disabled={!state.sttConfigured || connecting}
              aria-label={`${listening ? 'Stop listening' : 'Start listening ([User] + [Speaker])'} (${prettyAccel(state.shortcuts.toggleListening)})`}
              className={`flex items-center gap-1 rounded-full border px-2 py-1 text-[10.5px] font-medium transition-colors disabled:opacity-40 ${
                listening
                  ? 'border-red-400/35 bg-red-500/20 text-red-200 hover:bg-red-500/30'
                  : 'border-white/10 bg-white/8 text-[#E5E7EB] hover:bg-white/15'
              }`}
            >
              {listening ? <MicOff size={11} /> : <Mic size={11} />}
              {listening ? 'REC' : 'Mic'}
            </button>
            <button
              onClick={() => window.copilot.snapshot('')}
              disabled={!state.llmConfigured}
              aria-label={`Take screen snapshot (${prettyAccel(state.shortcuts.snapshot)} or ${prettyAccel(state.shortcuts.snapshotAlt)})`}
              className="flex items-center gap-1 rounded-full border border-white/10 bg-white/8 px-2 py-1 text-[10.5px] font-medium text-[#E5E7EB] hover:bg-white/15 disabled:opacity-40"
            >
              <Camera size={11} /> Snap
            </button>
            <button
              onClick={runTest}
              aria-label="Expand card with a quick JS + English/Tanglish test"
              className="flex items-center gap-1 rounded-full border border-white/10 bg-white/8 px-2 py-1 text-[10.5px] font-medium text-[#E5E7EB] hover:bg-white/15"
            >
              <FlaskConical size={11} /> Test
            </button>
            {state.clickThrough && (
              <button
                onClick={() => {
                  window.copilot.setClickThrough(false);
                  window.copilot.setPointerCapture(false);
                }}
                aria-label={`Click-through active (${prettyAccel(state.shortcuts.toggleClickThrough)})`}
                className="flex items-center gap-1 rounded-full bg-sky-500/20 px-2 py-1 text-[10px] font-medium text-sky-200 hover:bg-sky-500/30"
              >
                <Lock size={10} /> Unlock
              </button>
            )}
            <IconButton label="Expand HUD" onClick={expandHud}>
              <ChevronDown size={13} />
            </IconButton>
          </div>
        </div>
      </div>
    );
  }

  /* ---------------- Expanded Static Dark Response Card + Side Shortcut Rail ---------------- */
  return (
    <div
      className="h-screen w-screen p-1"
      onMouseMove={() => !state.clickThrough && scheduleAutoCollapse()}
      onKeyDown={() => !state.clickThrough && scheduleAutoCollapse()}
    >
      <div
        className="flex h-full w-full flex-col overflow-hidden rounded-2xl border border-white/10 text-[#E5E7EB] shadow-2xl"
        style={{ background: 'rgba(16, 16, 20, 0.88)', backdropFilter: 'blur(16px)' }}
      >
        {/* Fixed Header */}
        <div className="drag flex h-10 shrink-0 items-center gap-2 border-b border-white/8 px-3">
          {state.clickThrough ? (
            <button
              aria-label={`Click-through active (${prettyAccel(state.shortcuts.toggleClickThrough)}) — click to unlock`}
              className="no-drag flex items-center gap-1 rounded-md bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-medium text-sky-200"
              onMouseEnter={() => window.copilot.setPointerCapture(true)}
              onMouseLeave={() => window.copilot.setPointerCapture(false)}
              onClick={() => {
                window.copilot.setClickThrough(false);
                window.copilot.setPointerCapture(false);
                expandHud();
              }}
            >
              <Lock size={10} /> Unlock
            </button>
          ) : (
            statusDot
          )}

          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="rounded bg-white/10 px-1.5 py-0.5 text-[9.5px] font-semibold tracking-wider text-[#E5E7EB]">
              {state.mode === 'mobile' ? 'MOBILE' : 'DESKTOP'}
            </span>
            <span className="text-[12px] font-semibold tracking-tight text-[#E5E7EB]">Meeting Copilot</span>
            <span className="truncate text-[10.5px] text-zinc-400">· {statusText}</span>
            {warningText && (
              <span className="flex items-center gap-1 truncate rounded bg-amber-400/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                <TriangleAlert size={10} className="shrink-0" />
                <span className="truncate">{warningText}</span>
              </span>
            )}
          </div>

          <IconButton
            label={`${listening ? 'Stop listening' : 'Start listening ([User] + [Speaker])'} (${prettyAccel(state.shortcuts.toggleListening)})`}
            onClick={() => {
              expandHud();
              void (listening ? audio.stop() : audio.start());
            }}
            danger={listening}
            disabled={!state.sttConfigured || connecting}
          >
            {listening ? <MicOff size={13} /> : <Mic size={13} />}
          </IconButton>
          <IconButton
            label={`Screen snapshot (${prettyAccel(state.shortcuts.snapshot)} or ${prettyAccel(state.shortcuts.snapshotAlt)})`}
            onClick={() => {
              expandHud();
              window.copilot.snapshot(input.trim());
              setInput('');
            }}
            disabled={!state.llmConfigured}
          >
            <Camera size={13} />
          </IconButton>
          <IconButton
            label={`Toggle click-through (${prettyAccel(state.shortcuts.toggleClickThrough)})`}
            onClick={() => window.copilot.setClickThrough(!state.clickThrough)}
            active={state.clickThrough}
          >
            <MousePointerClick size={13} />
          </IconButton>
          <IconButton
            label={`Mobile companion (${prettyAccel(state.shortcuts.switchMode)})`}
            onClick={() => window.copilot.toggleMode()}
          >
            <Smartphone size={13} />
          </IconButton>
          <IconButton label="Collapse to pill" onClick={() => switchView('pill')}>
            <ChevronUp size={13} />
          </IconButton>
          <IconButton label={`Clear & Hide (${prettyAccel(state.shortcuts.clear)})`} onClick={() => switchView('hidden')}>
            <EyeOff size={13} />
          </IconButton>
        </div>

        {/* Fixed-height 1-line live audio & transcript bar (no layout shift) */}
        {(listening || liveLine) && (
          <div className="flex h-7 shrink-0 items-center gap-2 border-b border-white/6 bg-black/25 px-3 text-[11px]">
            {signalPills}
            <span className="min-w-0 flex-1 truncate">
              {liveLine ? (
                <span className={liveLine.isFinal ? 'text-zinc-300' : 'italic text-zinc-400'}>
                  <span className={liveLine.channel === 'me' ? 'font-medium text-sky-300' : 'font-medium text-violet-300'}>
                    {liveLine.tag}
                  </span>{' '}
                  {liveLine.text}
                </span>
              ) : (
                <span className="text-zinc-500">Listening for [User] and [Speaker] speech…</span>
              )}
            </span>
            <button
              onClick={() => void handleCopyTranscript()}
              aria-label="Copy full raw transcript"
              className="no-drag shrink-0 rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-white/10"
            >
              {copiedTranscript ? 'Copied' : 'Copy Log'}
            </button>
          </div>
        )}

        {/* Main Split: Chat History + Sleek Right-Side Shortcut Reminder Rail */}
        <div className="flex min-h-0 flex-1">
          {/* Left: High-Readability Collapsible Q&A History + Input */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div ref={scrollRef} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3">
              {ordered.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center text-[12px] text-zinc-400">
                  <Sparkles size={16} className="text-zinc-500" />
                  <div>
                    Press <span className="font-mono text-zinc-200">{prettyAccel(state.shortcuts.quickAsk)}</span> to type a
                    question without moving the mouse
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    ES6+ JavaScript solutions + English &amp; Tanglish intuition
                  </div>
                </div>
              ) : (
                ordered.map((card) => {
                  const isOpen = expandedCards[card.id] ?? card === latest;
                  const src = resolveSource(card);
                  const badge = SOURCE_BADGE[src];
                  const summarySnippet =
                    card.prompt ||
                    card.text.replace(/\s+/g, ' ').trim().slice(0, 56) ||
                    card.title;

                  return (
                    <div
                      key={card.id}
                      className={`rounded-xl border transition-colors ${
                        isOpen ? 'border-white/14 bg-white/[0.04]' : 'border-white/8 bg-white/[0.02]'
                      }`}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => setExpandedCards((prev) => ({ ...prev, [card.id]: !isOpen }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setExpandedCards((prev) => ({ ...prev, [card.id]: !isOpen }));
                          }
                        }}
                        className="no-drag flex cursor-pointer items-center gap-1.5 px-3 py-2 text-left"
                      >
                        <span className="text-zinc-500">
                          {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </span>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold border ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className="shrink-0 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
                          {card.title}
                        </span>
                        {card.status === 'streaming' && (
                          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
                        )}
                        {card.status === 'error' && <span className="shrink-0 text-[10px] text-red-300">error</span>}
                        {!isOpen && (
                          <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-400">— {summarySnippet}</span>
                        )}
                        <span className="ml-auto shrink-0 text-[10px] text-zinc-500">
                          {new Date(card.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                        <button
                          aria-label="Delete this card"
                          onClick={(e) => {
                            e.stopPropagation();
                            window.copilot.command({ type: 'delete', id: card.id });
                          }}
                          className="no-drag ml-1 grid h-5 w-5 shrink-0 place-items-center rounded text-zinc-500 hover:bg-red-500/20 hover:text-red-300"
                        >
                          <X size={11} />
                        </button>
                      </div>

                      {isOpen && (
                        <div className="select-text border-t border-white/6 px-3.5 pt-2.5 pb-3 text-[13px] leading-relaxed text-[#E5E7EB]">
                          {card.prompt && card.kind !== 'note' && (
                            <div className="mb-2 rounded-lg bg-black/25 px-2.5 py-1.5 text-[11.5px] italic text-zinc-300">
                              “{card.prompt}”
                            </div>
                          )}
                          {card.status === 'error' ? (
                            <div className="text-red-300">{card.text}</div>
                          ) : card.text ? (
                            <Markdown text={card.text} />
                          ) : (
                            <div className="text-zinc-500">Thinking…</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Fixed Bottom Quick Actions & Auto-Focused Input Bar */}
            <div className="shrink-0 border-t border-white/8 px-3 pt-2 pb-2.5">
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                <Chip onClick={() => send({ type: 'summarize' })} disabled={!state.llmConfigured}>
                  <ListTree size={11} /> Summarize
                </Chip>
                <Chip onClick={() => send({ type: 'actions' })} disabled={!state.llmConfigured}>
                  <ListChecks size={11} /> Actions
                </Chip>
                <Chip onClick={() => send({ type: 'recap' })} disabled={!state.llmConfigured}>
                  <RotateCcw size={11} /> Recap {state.audioWindowSeconds}s
                </Chip>
                <Chip
                  onClick={() => send({ type: 'refine' })}
                  disabled={!state.llmConfigured || busy}
                  label={`Refine / Shorter JS (${prettyAccel(state.shortcuts.refine)} or Alt+Enter)`}
                >
                  <Wand2 size={11} /> Refine JS
                </Chip>
                <Chip
                  onClick={() => void handleCopyTranscript()}
                  label="Copy full raw [Speaker] / [User] transcript"
                >
                  {copiedTranscript ? <Check size={11} /> : <Copy size={11} />}
                  {copiedTranscript ? 'Copied' : 'Copy Log'}
                </Chip>
                <Chip
                  onClick={() => void window.copilot.openTranscriptLog()}
                  label="Open saved session transcript file"
                >
                  <FileText size={11} /> Open Log
                </Chip>
                <Chip
                  onClick={() => send({ type: 'clear' })}
                  label={`Clear all history (${prettyAccel(state.shortcuts.clearHistory)})`}
                >
                  <Trash2 size={11} /> Clear All
                </Chip>
              </div>

              <div className="no-drag flex items-center gap-2 rounded-xl border border-white/12 bg-black/40 px-2.5 py-1.5 focus-within:border-sky-400/45">
                <NotebookPen size={13} className="shrink-0 text-zinc-500" />
                <input
                  ref={inputRef}
                  type="text"
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value);
                    clearCollapseTimer();
                  }}
                  onFocus={() => {
                    setInputFocused(true);
                    clearCollapseTimer();
                  }}
                  onBlur={() => setInputFocused(false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.altKey) {
                      e.preventDefault();
                      refineAndRelease();
                      return;
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      submitAndRelease();
                      return;
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelInputFocus();
                    }
                  }}
                  placeholder="Ask or refine (e.g. “optimize to O(n)”), Alt+Enter = Refine JS, Esc = Cancel"
                  className="min-w-0 flex-1 bg-transparent py-0.5 text-[12px] text-[#E5E7EB] outline-none placeholder:text-zinc-500"
                />
                {input && (
                  <button className="text-zinc-500 hover:text-[#E5E7EB]" onClick={() => setInput('')} aria-label="Clear input">
                    <Eraser size={12} />
                  </button>
                )}
                <button
                  onClick={submitAndRelease}
                  disabled={!input.trim() || !state.llmConfigured}
                  aria-label="Send (Enter)"
                  className="grid h-6 w-6 place-items-center rounded-md bg-white/10 text-[#E5E7EB] hover:bg-white/20 disabled:opacity-30"
                >
                  <Send size={11} />
                </button>
              </div>
            </div>
          </div>

          {/* Right: Sleek Low-Opacity Vertical Shortcut Reminder Rail */}
          <aside
            className={`flex shrink-0 flex-col justify-between border-l border-white/8 bg-black/25 px-2.5 py-3 text-[10px] text-zinc-400/80 ${
              state.platform === 'win32' ? 'w-[172px]' : 'w-[146px]'
            }`}
          >
            <div>
              <div className="mb-2 text-[9.5px] font-semibold uppercase tracking-wider text-zinc-500">Shortcuts</div>
              <div className="space-y-1.5">
                {shortcutRail.map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-1.5">
                    <kbd className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[9.5px] text-zinc-300/90">
                      {item.keys}
                    </kbd>
                    <span className="truncate text-right text-zinc-400/85">{item.label}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="border-t border-white/6 pt-2 text-[9.5px] leading-snug text-zinc-500">
              Alt+Enter: Refine JS
              <br />
              Esc: Release focus
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
