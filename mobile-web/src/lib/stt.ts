import { diag, pcmToWav, startPcmCapture, type PcmCapture } from './audio';
import { sttKey, type Settings } from './settings';

export interface SttHandlers {
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
  onLevel: (level: number) => void;
}

export interface SttSession {
  stop(): void;
}

export async function startStt(settings: Settings, h: SttHandlers): Promise<SttSession> {
  switch (settings.sttProvider) {
    case 'demo':
      return demoStt(h);
    case 'browser':
      return browserStt(settings, h);
    case 'deepgram':
      return deepgramStt(settings, h);
    case 'groq':
    case 'openai':
      return chunkedStt(settings, h);
  }
}

// ---- Deepgram: one websocket, raw PCM in, interim + final text out ----------
async function deepgramStt(settings: Settings, h: SttHandlers): Promise<SttSession> {
  const key = sttKey(settings);
  if (!key) throw new Error('Add your Deepgram API key in Settings first.');
  const params = new URLSearchParams({
    model: 'nova-3', encoding: 'linear16', sample_rate: '16000', channels: '1',
    interim_results: 'true', smart_format: 'true', endpointing: '300',
  });
  if (settings.language) params.set('language', settings.language);
  // Browsers cannot set an Authorization header on a websocket; Deepgram
  // accepts the key as a subprotocol instead.
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, ['token', key]);
  ws.binaryType = 'arraybuffer';
  let stopped = false;
  ws.onmessage = (e) => {
    try {
      const m = JSON.parse(e.data as string);
      if (m.type !== 'Results') return;
      const text: string = m.channel?.alternatives?.[0]?.transcript || '';
      if (!text) return;
      if (m.is_final) h.onFinal(text);
      else h.onPartial(text);
    } catch {
      // ignore non-JSON frames
    }
  };
  ws.onerror = () => { if (!stopped) h.onError('Deepgram connection failed. Check the key and your network.'); };
  ws.onclose = (e) => { if (!stopped) h.onError(`Deepgram closed the connection (${e.code}).`); };
  const capture = await startPcmCapture((pcm) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(pcm.buffer as ArrayBuffer);
  }, h.onLevel, h.onError);
  return {
    stop() {
      stopped = true;
      capture.stop();
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
        ws.close();
      } catch {
        // already closed
      }
    },
  };
}

// ---- Groq / OpenAI: cut the audio at pauses, send each piece as a WAV -------
const SPEECH_RMS = 0.02; // measured after automatic gain, where speech sits near 0.1

async function chunkedStt(settings: Settings, h: SttHandlers): Promise<SttSession> {
  const key = sttKey(settings);
  const groq = settings.sttProvider === 'groq';
  if (!key) throw new Error(`Add your ${groq ? 'Groq' : 'OpenAI'} API key in Settings first.`);
  const url = groq ? 'https://api.groq.com/openai/v1/audio/transcriptions' : 'https://api.openai.com/v1/audio/transcriptions';
  const model = groq ? 'whisper-large-v3-turbo' : 'gpt-4o-mini-transcribe';

  let frames: Int16Array[] = [];
  let speechFrames = 0;
  let silentRun = 0;
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();
  let floor = SPEECH_RMS / 3; // running estimate of the room's background level

  const flush = () => {
    const chunk = frames;
    const hadSpeech = speechFrames >= 3;
    frames = [];
    speechFrames = 0;
    silentRun = 0;
    if (!hadSpeech) return; // silence only: nothing to send
    h.onPartial('Transcribing…');
    diag.sent++;
    diag.last = 'sending';
    queue = queue.then(async () => {
      try {
        const form = new FormData();
        form.append('file', pcmToWav(chunk), 'audio.wav');
        form.append('model', model);
        form.append('response_format', 'json');
        if (settings.language) form.append('language', settings.language);
        const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
        if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
        const text = String((await res.json()).text || '').trim();
        diag.last = text ? `ok, ${text.length} chars` : 'ok, but empty text';
        if (text) h.onFinal(text);
        else h.onPartial('');
      } catch (err) {
        h.onPartial('');
        diag.last = `failed: ${(err as Error).message.slice(0, 60)}`;
        if (!stopped) h.onError(`Transcription failed: ${(err as Error).message}`);
      }
    });
  };

  const capture = await startPcmCapture((pcm, rms) => {
    frames.push(pcm);
    // The floor drops at once to any quieter frame and creeps up slowly, so it
    // follows room noise (which gain control can lift) but not speech.
    floor = rms < floor ? rms : floor * 1.01 + 0.00002;
    if (rms > Math.max(SPEECH_RMS, floor * 3)) { speechFrames++; silentRun = 0; } else silentRun++;
    diag.speech = speechFrames;
    const seconds = frames.length / 10; // frames are ~100 ms
    // Send at a pause after some speech, or at 8 s so text never lags far behind.
    if ((speechFrames >= 3 && silentRun >= 7 && seconds >= 1.5) || seconds >= 8) flush();
    else if (speechFrames === 0 && seconds >= 3) { frames = frames.slice(-5); } // keep a little lead-in
  }, h.onLevel, h.onError);

  return {
    stop() {
      stopped = true;
      capture.stop();
      flush();
    },
  };
}

// ---- On-device recognition where the browser offers it ----------------------
interface SpeechRecLike {
  continuous: boolean; interimResults: boolean; lang: string;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void;
}

export function browserSttAvailable(): boolean {
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
}

async function browserStt(settings: Settings, h: SttHandlers): Promise<SttSession> {
  const w = window as unknown as Record<string, new () => SpeechRecLike>;
  const Rec = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!Rec) throw new Error('This browser has no built-in speech recognition. Pick another speech provider in Settings.');
  let stopped = false;
  const rec = new Rec();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = settings.language || 'en-US';
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) h.onFinal(r[0].transcript.trim());
      else interim += r[0].transcript;
    }
    h.onPartial(interim);
  };
  rec.onerror = (e) => {
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    h.onError(`Speech recognition error: ${e.error}`);
  };
  // Safari ends recognition after a pause; keep it going until the user stops.
  rec.onend = () => { if (!stopped) { try { rec.start(); } catch { /* already started */ } } };
  rec.start();
  return { stop() { stopped = true; rec.stop(); } };
}

// ---- Demo: a scripted other side, so the flow works with no key or mic ------
const DEMO_LINES = [
  'Thanks for joining today. Let me start with a quick intro of the team.',
  'We are about twelve people, split between platform and product.',
  'So, can you tell me about a recent project you led and what the outcome was?',
  'Interesting. How did you decide what to build first?',
];

function demoStt(h: SttHandlers): SttSession {
  let stopped = false;
  (async () => {
    for (const line of DEMO_LINES) {
      const words = line.split(' ');
      for (let i = 1; i <= words.length; i++) {
        if (stopped) return;
        h.onLevel(0.3 + Math.random() * 0.5);
        h.onPartial(words.slice(0, i).join(' '));
        await new Promise((r) => setTimeout(r, 90));
      }
      if (stopped) return;
      h.onFinal(line);
      h.onLevel(0);
      await new Promise((r) => setTimeout(r, 1400));
    }
  })();
  return { stop() { stopped = true; } };
}

let capture: PcmCapture | null = null;
/** Mic check for Settings: resolves once the microphone opens, then closes it. */
export async function testMicrophone(): Promise<void> {
  capture = await startPcmCapture(() => {}, () => {});
  capture.stop();
  capture = null;
}
