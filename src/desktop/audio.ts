/**
 * Dual-channel audio manager (renderer).
 *   channel 0 → microphone (getUserMedia)           → tagged [Me]
 *   channel 1 → system / call audio (loopback, or a virtual device such as BlackHole) → tagged [Others]
 * Both are merged into one 16 kHz stereo graph and converted to interleaved linear16 by an
 * AudioWorklet, then streamed to the main process, which forwards them to Deepgram Nova-3
 * with multichannel=true.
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
    for (let i = 0; i < a.length; i++) {
      const s0 = Math.max(-1, Math.min(1, a[i]));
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

export class AudioManager {
  private ctx: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private node: AudioWorkletNode | null = null;
  private starting = false;

  constructor(private onStatus: (status: AudioStatus) => void) {}

  get running() {
    return this.ctx !== null;
  }

  async start() {
    if (this.ctx || this.starting) return;
    this.starting = true;
    try {
      const stt = await window.copilot.sttStart();
      if (!stt.ok) throw new Error(stt.error ?? 'Could not connect to Deepgram');

      const ctx = new AudioContext({ sampleRate: 16000 });
      const workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);

      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.streams.push(mic);

      const system = await this.getSystemAudio().catch((err) => {
        console.warn('[audio] system audio unavailable, continuing mic-only:', err);
        return null;
      });
      if (system) this.streams.push(system);

      const merger = ctx.createChannelMerger(2);
      ctx.createMediaStreamSource(mic).connect(merger, 0, 0);
      if (system) ctx.createMediaStreamSource(system).connect(merger, 0, 1);

      const node = new AudioWorkletNode(ctx, 'pcm-interleaver', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'discrete',
      });
      node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => window.copilot.sendAudio(e.data);
      merger.connect(node);
      // The worklet must be pulled by the graph; route it to the speakers through a muted gain.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(ctx.destination);

      this.ctx = ctx;
      this.node = node;
      this.onStatus({ listening: true, systemAudio: !!system });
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
  private async getSystemAudio(): Promise<MediaStream | null> {
    const { systemAudioDevice, platform } = await window.copilot.getAudioConfig();
    if (systemAudioDevice) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const match = devices.find(
        (d) => d.kind === 'audioinput' && d.label.toLowerCase().includes(systemAudioDevice.toLowerCase()),
      );
      if (match) {
        return navigator.mediaDevices.getUserMedia({
          audio: { deviceId: { exact: match.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
      }
      console.warn(`[audio] SYSTEM_AUDIO_DEVICE "${systemAudioDevice}" not found, trying ${platform === 'win32' ? 'WASAPI loopback' : 'system loopback'}`);
    }

    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
      // Video is required to open the capture session; keep it alive but disabled (stopping it can end the audio).
      display.getVideoTracks().forEach((t) => (t.enabled = false));
      if (display.getAudioTracks().length === 0) {
        display.getTracks().forEach((t) => t.stop());
        return null;
      }
      return display;
    } catch (err) {
      console.warn(
        `[audio] ${platform === 'win32' ? 'WASAPI loopback' : 'macOS loopback'} unavailable (continuing mic-only):`,
        err,
      );
      return null;
    }
  }
}
