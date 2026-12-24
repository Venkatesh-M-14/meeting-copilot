/**
 * Dual-channel audio manager (renderer).
 *   channel 0 → microphone (getUserMedia)                                        → tagged [User]
 *   channel 1 → system / call audio (loopback, or virtual device e.g. BlackHole) → tagged [Speaker]
 * Both are merged into one 16 kHz stereo graph and converted to interleaved linear16 by an
 * AudioWorklet, then streamed to the main process, which forwards them to Deepgram Nova-3
 * with multichannel=true and diarize=true.
 */

const WORKLET_SOURCE = `
class PcmInterleaver extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = 1600; // 100 ms @ 16 kHz
    this.buf = new Int16Array(this.frames * 2);
    this.n = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const a = input[0];
    const b = input[1];
    const len = a ? a.length : (b ? b.length : 0);
    for (let i = 0; i < len; i++) {
      const s0 = a ? Math.max(-1, Math.min(1, a[i])) : 0;
      const s1 = b ? Math.max(-1, Math.min(1, b[i])) : 0;
      this.buf[this.n * 2] = s0 < 0 ? s0 * 0x8000 : s0 * 0x7fff;
      this.buf[this.n * 2 + 1] = s1 < 0 ? s1 * 0x8000 : s1 * 0x7fff;
      if (++this.n === this.frames) {
        const out = this.buf.slice(0);
        this.port.postMessage(out.buffer, [out.buffer]);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-interleaver', PcmInterleaver);
`;

export interface AudioStatus {
  listening: boolean;
  systemAudio: boolean;
  error?: string;
}

export interface AudioLevels {
  mic: boolean;
  system: boolean;
}

export class AudioManager {
  private ctx: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private node: AudioWorkletNode | null = null;
  private starting = false;
  private lastLevelAt = 0;

  constructor(
    private onStatus: (status: AudioStatus) => void,
    private onLevels?: (levels: AudioLevels) => void,
  ) {}

  get running() {
    return this.ctx !== null;
  }

  async start() {
    if (this.ctx || this.starting) return;
    this.starting = true;
    try {
      // Create & resume AudioContext immediately within the user gesture before async IPC/network waits.
      const ctx = new AudioContext({ sampleRate: 16000 });
      if (ctx.state === 'suspended') await ctx.resume();
      this.ctx = ctx;

      const stt = await window.copilot.sttStart();
      if (!stt.ok) throw new Error(stt.error ?? 'Could not connect to Deepgram');

      const workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);

      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.streams.push(mic);

      const { stream: system, warning: systemWarning } = await this.getSystemAudio();
      if (system) this.streams.push(system);

      if (ctx.state === 'suspended') await ctx.resume();

      const merger = ctx.createChannelMerger(2);
      ctx.createMediaStreamSource(mic).connect(merger, 0, 0);
      if (system) {
        // Downmix stereo system loopback / BlackHole 2ch into mono before Channel 1 so neither speaker channel is dropped.
        const sysMono = ctx.createGain();
        sysMono.channelCount = 1;
        sysMono.channelCountMode = 'explicit';
        sysMono.channelInterpretation = 'speakers';
        ctx.createMediaStreamSource(system).connect(sysMono);
        sysMono.connect(merger, 0, 1);
      }

      const node = new AudioWorkletNode(ctx, 'pcm-interleaver', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'discrete',
      });
      node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
        window.copilot.sendAudio(e.data);
        if (this.onLevels) {
          const now = Date.now();
          if (now - this.lastLevelAt >= 200) {
            this.lastLevelAt = now;
            const pcm = new Int16Array(e.data);
            let micPeak = 0;
            let sysPeak = 0;
            for (let i = 0; i < pcm.length; i += 8) {
              const m = Math.abs(pcm[i]);
              const s = Math.abs(pcm[i + 1]);
              if (m > micPeak) micPeak = m;
              if (s > sysPeak) sysPeak = s;
            }
            this.onLevels({ mic: micPeak > 220, system: sysPeak > 180 });
          }
        }
      };
      merger.connect(node);
      // The worklet must be pulled by the graph; route it to the speakers through a muted gain.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(ctx.destination);

      this.node = node;
      this.onStatus({ listening: true, systemAudio: !!system, error: systemWarning });
    } catch (err) {
      this.teardown();
      await window.copilot.sttStop();
      this.onStatus({ listening: false, systemAudio: false, error: (err as Error).message });
    } finally {
      this.starting = false;
    }
  }

  async stop() {
    this.teardown();
    this.onLevels?.({ mic: false, system: false });
    await window.copilot.sttStop();
    this.onStatus({ listening: false, systemAudio: false });
  }

  private teardown() {
    this.node?.port.close();
    this.node?.disconnect();
    this.node = null;
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    this.streams = [];
    void this.ctx?.close();
    this.ctx = null;
  }

  /**
   * Preferred: a named virtual input (SYSTEM_AUDIO_DEVICE, e.g. "BlackHole 2ch" on macOS or "CABLE Output" on Windows).
   * Otherwise: getDisplayMedia, which the main process answers with WASAPI loopback on Windows or screen loopback on macOS.
   */
  private async getSystemAudio(): Promise<{ stream: MediaStream | null; warning?: string }> {
    const { systemAudioDevice, platform } = await window.copilot.getAudioConfig();
    if (systemAudioDevice) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const match = devices.find(
        (d) => d.kind === 'audioinput' && d.label.toLowerCase().includes(systemAudioDevice.toLowerCase()),
      );
      if (match) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: { deviceId: { exact: match.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
          return { stream };
        } catch (err) {
          console.warn(`[audio] Failed to open SYSTEM_AUDIO_DEVICE "${systemAudioDevice}":`, err);
        }
      } else {
        console.warn(`[audio] SYSTEM_AUDIO_DEVICE "${systemAudioDevice}" not found, trying ${platform === 'win32' ? 'WASAPI loopback' : 'system loopback'}`);
      }
    }

    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
      // Video is required to open the capture session; keep it alive but disabled (stopping it can end the audio).
      display.getVideoTracks().forEach((t) => (t.enabled = false));
      if (display.getAudioTracks().length === 0) {
        display.getTracks().forEach((t) => t.stop());
        const warning =
          platform === 'darwin'
            ? 'System audio unavailable (mic only) — allow Screen & System Audio Recording for Electron or install BlackHole 2ch'
            : 'System audio unavailable (mic only) — check Windows audio loopback permissions';
        return { stream: null, warning };
      }
      return { stream: display };
    } catch (err) {
      console.warn(
        `[audio] ${platform === 'win32' ? 'WASAPI loopback' : 'macOS loopback'} unavailable (continuing mic-only):`,
        err,
      );
      const warning =
        platform === 'darwin'
          ? 'Video/call audio blocked (mic only) — enable Screen & System Audio Recording for Electron in System Settings'
          : 'System/video audio unavailable (mic only)';
      return { stream: null, warning };
    }
  }
}
