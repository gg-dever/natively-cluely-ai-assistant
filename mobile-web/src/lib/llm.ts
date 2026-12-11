import Anthropic from '@anthropic-ai/sdk';
import { OPENAI_COMPAT_BASE, type Settings } from './settings';

export interface ChatImage {
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
  /** base64, no data: prefix */
  data: string;
}

export interface ChatMsg {
  role: 'user' | 'assistant';
  text: string;
  image?: ChatImage;
}

export interface StreamArgs {
  settings: Settings;
  system: string;
  messages: ChatMsg[];
  onText: (delta: string) => void;
  signal?: AbortSignal;
}

/** Streams a reply from the provider chosen in Settings. Returns the full text. */
export async function streamChat(a: StreamArgs): Promise<string> {
  const p = a.settings.llmProvider;
  if (p === 'demo') return demo(a);
  const key = a.settings.keys[p];
  if (!key) throw new Error(`Add your ${p} API key in Settings first.`);
  const model = a.settings.models[p].trim();
  if (!model) throw new Error('Set a model name for this provider in Settings.');
  return p === 'claude' ? claude(a, key, model) : openAiCompatible(a, key, model);
}

// Models that accept the server-side refusal fallback: if the model declines a
// request, the API re-runs it on a fallback model inside the same call.
const FALLBACK_MODELS = /^claude-(opus-5|sonnet-5-5|fable-5-[12])/;

async function claude(a: StreamArgs, apiKey: string, model: string): Promise<string> {
  // The key is the user's own, typed into Settings and kept on this device, so
  // calling the API straight from the browser is the intended design here.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const messages: Anthropic.Beta.BetaMessageParam[] = a.messages.map((m) => ({
    role: m.role,
    content: m.image
      ? [
          { type: 'image', source: { type: 'base64', media_type: m.image.mediaType, data: m.image.data } },
          { type: 'text', text: m.text },
        ]
      : m.text,
  }));
  const withFallback = FALLBACK_MODELS.test(model);
  const stream = client.beta.messages.stream(
    {
      model,
      max_tokens: 16000,
      system: a.system,
      messages,
      // Low effort keeps suggestions quick enough to use mid-conversation.
      output_config: { effort: 'low' },
      ...(withFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    },
    { signal: a.signal },
  );
  let out = '';
  stream.on('text', (delta) => {
    out += delta;
    a.onText(delta);
  });
  const final = await stream.finalMessage();
  if (final.stop_reason === 'refusal') throw new Error('The model declined this request.');
  return out;
}

async function openAiCompatible(a: StreamArgs, key: string, model: string): Promise<string> {
  const p = a.settings.llmProvider;
  const base = (p === 'custom' ? a.settings.customBaseUrl : OPENAI_COMPAT_BASE[p] || '').replace(/\/+$/, '');
  if (!base) throw new Error('Set the base URL for the custom provider in Settings.');
  const messages = [
    { role: 'system', content: a.system },
    ...a.messages.map((m) => ({
      role: m.role,
      content: m.image
        ? [
            { type: 'text', text: m.text },
            { type: 'image_url', image_url: { url: `data:${m.image.mediaType};base64,${m.image.data}` } },
          ]
        : m.text,
    })),
  ];
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages, stream: true }),
    signal: a.signal,
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new Error(`${p} returned ${res.status}. ${body.slice(0, 240)}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const data = t.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const delta: unknown = JSON.parse(data).choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) {
          out += delta;
          a.onText(delta);
        }
      } catch {
        // partial or keep-alive line
      }
    }
  }
  return out;
}

/** Canned replies so the whole flow can be tried before any key is entered. */
async function demo(a: StreamArgs): Promise<string> {
  const sys = a.system;
  const last = a.messages[a.messages.length - 1];
  let text: string;
  if (sys.includes('meeting notes')) {
    text = '# Demo conversation\n\n## Overview\nThis is a canned demo summary. Add an AI provider key in Settings to get real notes from your transcript.\n\n## Key points\n- The other side asked about background and a past project\n- Demo mode does not read the transcript\n\n## Decisions\nNone recorded\n\n## Action items\n- Add a provider key in Settings';
  } else if (sys.includes('exactly 3 good questions')) {
    text = '1. What does success look like in the first 90 days?\n2. How is the team structured today?\n3. What is the biggest open problem you want this role to take on?';
  } else if (sys.includes('recap the conversation')) {
    text = '- Introductions were made\n- The other side asked about recent work\n- (Demo reply: add a provider key in Settings for a real recap)';
  } else if (sys.includes('at most half as long')) {
    text = 'Short version: I led the project end to end and cut the turnaround time in half.';
  } else if (sys.includes('clarifying question')) {
    text = 'Just to make sure I answer the right thing: do you mean the technical approach, or how I worked with the team?';
  } else if (sys.includes("typed question")) {
    text = `Demo reply${last?.image ? ' (photo received)' : ''}: you asked "${(last?.text || '').slice(0, 80)}". Add a provider key in Settings and I will answer for real, using the live transcript and any photo you attach.`;
  } else {
    text = 'Demo suggestion: "Sure. Most recently I led a small team rebuilding our reporting pipeline. I scoped it, split the work, and we shipped in six weeks, which cut report turnaround from days to hours." Add a provider key in Settings for answers based on the real transcript.';
  }
  let out = '';
  for (const word of text.split(/(?<=\s)/)) {
    if (a.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    await new Promise((r) => setTimeout(r, 18));
    out += word;
    a.onText(word);
  }
  return out;
}

/** Downscales a photo to a JPEG the vision models accept cheaply. */
export async function fileToImage(file: File, maxSide = 1568): Promise<ChatImage & { previewUrl: string }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const previewUrl = canvas.toDataURL('image/jpeg', 0.85);
  return { mediaType: 'image/jpeg', data: previewUrl.split(',')[1], previewUrl };
}
