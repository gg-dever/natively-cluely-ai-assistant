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
let workletReady: Promise<void> | null = null;

export function primeAudio(): void {
  try {
    if (!shared || shared.state === 'closed') { shared = new (AudioCtx())(); workletReady = null; }
    if (shared.state !== 'running') void shared.resume().catch(() => {});
  } catch { /* no Web Audio here; startPcmCapture reports it */ }
}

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
  primeAudio();
  const ctx = shared!;
  // resume() can hang forever on iOS when there was no tap, so do not wait on it alone.
  await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  if (ctx.state !== 'running') {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('The phone would not start audio without a tap. Tap Listen on the phone once; after that the Mac shortcut works.');
  }
  workletReady ||= (async () => {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  })();
  await workletReady;
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-tap');
  let gotSound = false;
  const watchdog = window.setTimeout(() => {
    if (!gotSound) onProblem('No sound is arriving from the microphone. Tap Stop, then Listen again on the phone. If that does not help, close the app fully and reopen it.');
  }, 3000);
  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    gotSound = true;
    const f = e.data;
    const pcm = new Int16Array(f.length);
    let sum = 0;
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      sum += s * s;
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const rms = Math.sqrt(sum / f.length);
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
