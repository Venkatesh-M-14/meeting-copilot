import type { CopilotApi } from '../../electron/preload';

declare global {
  interface Window {
    copilot: CopilotApi;
    /** Set by the HUD; invoked by the main process for hotkey/standby audio control. */
    __copilotAudio?: (action: 'start' | 'stop') => Promise<void>;
  }
}

export {};
