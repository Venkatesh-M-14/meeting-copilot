// Types shared by the Electron main process, the desktop renderer and (by shape) the mobile client.

export type OutputMode = 'desktop' | 'mobile';

export type HudView = 'pill' | 'expanded' | 'hidden';

export type CardKind = 'summary' | 'actions' | 'recap' | 'snapshot' | 'ask' | 'bullets' | 'refine' | 'note';

export type PromptSource = 'screen' | 'audio' | 'typed';

export interface Card {
  id: string;
  kind: CardKind;
  source?: PromptSource;
  title: string;
  /** What the user asked or noted, if anything. */
  prompt?: string;
  text: string;
  status: 'streaming' | 'done' | 'error';
  createdAt: number;
}

export type Channel = 'me' | 'others';

export interface TranscriptLine {
  channel: Channel;
  speaker?: number;
  text: string;
  isFinal: boolean;
  at: number;
}

export type SttStatus = 'off' | 'connecting' | 'live' | 'error';

export interface AppState {
  platform: NodeJS.Platform;
  mode: OutputMode;
  /** Master active/standby switch (Cmd/Ctrl+Shift+X). */
  active: boolean;
  /** Audio capture is running and streaming to Deepgram. */
  listening: boolean;
  /** System/call audio channel is captured (false = mic only). */
  systemAudio: boolean;
  clickThrough: boolean;
  sttStatus: SttStatus;
  sttConfigured: boolean;
  llmConfigured: boolean;
  audioWindowSeconds: number;
  mobileUrl: string | null;
  mobileClients: number;
  shortcuts: ShortcutConfig;
}

export interface ShortcutConfig {
  toggleActive: string;
  toggleListening: string;
  switchMode: string;
  snapshot: string;
  snapshotAlt: string;
  recap: string;
  clear: string;
  clearHistory: string;
  quickAsk: string;
  refine: string;
  toggleClickThrough: string;
  kill: string;
}

/** Events pushed from the main process to the desktop HUD and the phone. */
export type RouterEvent =
  | { type: 'state'; state: AppState }
  | { type: 'history'; cards: Card[] }
  | { type: 'card:start'; card: Card }
  | { type: 'card:token'; id: string; token: string }
  | { type: 'card:end'; id: string }
  | { type: 'card:error'; id: string; error: string }
  | { type: 'card:delete'; id: string }
  | { type: 'transcript'; line: TranscriptLine }
  | { type: 'transcriptHistory'; lines: TranscriptLine[] }
  | { type: 'clear' };

/** Commands the HUD or the phone can send. */
export type ClientCommand =
  | { type: 'summarize' }
  | { type: 'actions' }
  | { type: 'recap' }
  | { type: 'bullets' }
  | { type: 'refine' }
  | { type: 'toggleListening' }
  | { type: 'delete'; id: string }
  | { type: 'clear' }
  /** Start a new meeting: clears cards, transcript and notes. */
  | { type: 'reset' }
  | { type: 'ask'; text: string }
  | { type: 'note'; text: string };
