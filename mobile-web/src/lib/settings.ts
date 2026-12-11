export type LlmProvider = 'demo' | 'claude' | 'openai' | 'gemini' | 'groq' | 'openrouter' | 'deepseek' | 'custom';
export type SttProvider = 'demo' | 'browser' | 'deepgram' | 'groq' | 'openai';
export type KeyName = Exclude<LlmProvider, 'demo'> | 'deepgram';

export interface Settings {
  llmProvider: LlmProvider;
  models: Record<LlmProvider, string>;
  keys: Record<KeyName, string>;
  customBaseUrl: string;
  sttProvider: SttProvider;
  language: string;
  autoAnswer: boolean;
  about: string;
  /** Pairing code from the Mac hotkey helper; empty means the remote is off. */
  remoteCode: string;
}

export const LLM_LABELS: Record<LlmProvider, string> = {
  demo: 'Demo (no key, canned replies)',
  claude: 'Claude (Anthropic)',
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  custom: 'Custom (OpenAI-compatible)',
};

export const STT_LABELS: Record<SttProvider, string> = {
  demo: 'Demo (scripted conversation)',
  browser: 'On-device (browser speech recognition)',
  deepgram: 'Deepgram (live streaming)',
  groq: 'Groq Whisper (short chunks)',
  openai: 'OpenAI transcribe (short chunks)',
};

// Model defaults for the non-Claude providers mirror the desktop app
// (electron/LLMHelper.ts, llm/groqModels.ts, llm/deepseekModels.ts).
export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  demo: 'demo',
  claude: 'claude-opus-5-5',
  openai: 'gpt-5.4',
  gemini: 'gemini-3.1-flash-lite',
  groq: 'qwen/qwen3.8-27b',
  openrouter: '',
  deepseek: 'deepseek-flash',
  custom: '',
};

// Every one of these serves an OpenAI-style /chat/completions endpoint that
// browsers are allowed to call directly with the user's own key.
export const OPENAI_COMPAT_BASE: Partial<Record<LlmProvider, string>> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com/v1',
};

const KEY = 'natively-mobile.settings.v1';

export const DEFAULT_SETTINGS: Settings = {
  llmProvider: 'demo',
  models: { ...DEFAULT_MODELS },
  keys: { claude: '', openai: '', gemini: '', groq: '', openrouter: '', deepseek: '', custom: '', deepgram: '' },
  customBaseUrl: '',
  sttProvider: 'demo',
  language: 'en',
  autoAnswer: true,
  about: '',
  remoteCode: '',
};

/** Settings, API keys included, live only in this browser's localStorage. */
export function loadSettings(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '{}');
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      models: { ...DEFAULT_MODELS, ...(raw.models || {}) },
      keys: { ...DEFAULT_SETTINGS.keys, ...(raw.keys || {}) },
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(s: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
}

export function sttKey(s: Settings): string {
  if (s.sttProvider === 'deepgram') return s.keys.deepgram;
  if (s.sttProvider === 'groq') return s.keys.groq;
  if (s.sttProvider === 'openai') return s.keys.openai;
  return '';
}
