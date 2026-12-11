// Microphone capture as 16 kHz mono PCM, the format every speech provider here
// accepts. An AudioWorklet resamples from the device rate (48 kHz on iPhone).

const WORKLET = `
class PcmTap extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / 16000; this.pos = 0; this.out = []; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    while (this.pos < ch.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = ch[i];
      const b = i + 1 < ch.length ? ch[i + 1] : a;
      this.out.push(a + (b - a) * frac);
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    if (this.out.length >= 1600) {
      this.port.postMessage(new Float32Array(this.out));
      this.out = [];
    }
    return true;
  }
}
registerProcessor('pcm-tap', PcmTap);
`;

type Ctor = typeof AudioContext;
const AudioCtx = (): Ctor => window.AudioContext || (window as unknown as { webkitAudioContext: Ctor }).webkitAudioContext;

// iOS only lets audio start from a tap. The app calls primeAudio() on the first
// touch so that a later start with no tap (the Mac remote) still gets sound.
let shared: AudioContext | null = null;

export function primeAudio(): void {
  try {
    if (!shared || shared.state === 'closed') shared = new (AudioCtx())();
    if (shared.state !== 'running') void shared.resume().catch(() => {});
  } catch { /* no Web Audio here; startPcmCapture reports it */ }
}

/** Live numbers for the status line under the Listen button. */
const MAX_GAIN = 40;
export const diag = { engine: 'off', rate: 0, frames: 0, level: 0, peak: 0, gain: 1, speech: 0, sent: 0, last: '' };

export interface PcmCapture {
  stop(): void;
}

/** onFrame receives ~100 ms Int16 frames at 16 kHz; onLevel a 0..1 loudness. */
export async function startPcmCapture(
  onFrame: (pcm: Int16Array, rms: number) => void,
  onLevel: (level: number) => void,
  onProblem: (message: string) => void = () => {},
): Promise<PcmCapture> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser cannot use the microphone here. Microphone access needs HTTPS (or localhost).');
  }
  // Processing off: the phone is usually listening to a speaker or a room, and
  // echo cancellation / noise suppression would treat that as noise to remove.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
  });
  // A fresh context for every capture: on iOS a context that already carried one
  // microphone stream can hand the next one pure silence. resume() can also hang
  // forever when there was no tap, so never wait on it alone.
  const settle = (c: AudioContext) => Promise.race([c.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  let ctx = new (AudioCtx())();
  let own = true;
  await settle(ctx);
  if (ctx.state !== 'running') {
    // No tap behind this start (Mac remote): fall back to the context a tap unlocked.
    void ctx.close().catch(() => {});
    primeAudio();
    ctx = shared!;
    own = false;
    await settle(ctx);
  }
  if (ctx.state !== 'running') {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('The phone would not start audio without a tap. Tap Listen on the phone once; after that the Mac shortcut works.');
  }
  if (!own) shared = null; // used once; the next tap primes a new one
  const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  Object.assign(diag, { engine: own ? 'new' : 'tap', rate: ctx.sampleRate, frames: 0, level: 0, peak: 0, gain: 1, speech: 0, sent: 0, last: '' });
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-tap');
  let gotSound = false;
  const watchdog = window.setTimeout(() => {
    if (!gotSound) onProblem('No sound is arriving from the microphone. Tap Stop, then Listen again on the phone. If that does not help, close the app fully and reopen it.');
  }, 3000);
  // Frames can arrive and still be silent; say so, with the level, after 8 s.
  let peak = 0;
  let frames = 0;
  let quietTold = false;
  let env = 0.01;
  let gain = 1;
  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    gotSound = true;
    const f = e.data;
    let raw = 0;
    for (let i = 0; i < f.length; i++) raw += f[i] * f[i];
    raw = Math.sqrt(raw / f.length);
    // Automatic gain. With voice processing off the iPhone hands over a very
    // quiet signal, so lift it until the loudest recent sound sits near 0.1.
    // The envelope falls slowly (halves in about 15 s) so pauses do not pump.
    env = Math.max(raw, env * 0.995);
    const target = Math.min(MAX_GAIN, Math.max(1, 0.1 / Math.max(env, 1e-6)));
    gain += (target - gain) * 0.2;
    const pcm = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i] * gain));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const rms = Math.min(1, raw * gain);
    peak = Math.max(peak, raw);
    diag.frames = frames + 1; diag.level = raw; diag.peak = peak; diag.gain = gain; diag.engine = `${own ? 'new' : 'tap'}/${ctx.state}`;
    if (++frames === 80 && peak < 0.0005 && !quietTold) {
      quietTold = true;
      onProblem('The microphone is on but sending silence. Tap Stop, then Listen. If it stays silent, close the app fully and reopen it.');
    }
    onLevel(Math.min(1, rms * 8));
    onFrame(pcm, rms);
  };
  // A muted sink keeps the graph pulling audio without playing it back.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node).connect(mute).connect(ctx.destination);
  return {
    stop() {
      window.clearTimeout(watchdog);
      node.port.onmessage = null;
      source.disconnect();
      node.disconnect();
      mute.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => {});
    },
  };
}

export function pcmToWav(chunks: Int16Array[], sampleRate = 16000): Blob {
  const samples = chunks.reduce((n, c) => n + c.length, 0);
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, samples * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) v.setInt16(o, c[i], true);
  return new Blob([buf], { type: 'audio/wav' });
}
