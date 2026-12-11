import { useCallback, useEffect, useRef, useState } from 'react';
import { diag, primeAudio } from './lib/audio';
import { fileToImage, streamChat, type ChatImage, type ChatMsg } from './lib/llm';
import { Markdown } from './lib/md';
import { ACTION_LABELS, systemFor, type ActionKind } from './lib/prompts';
import {
  DEFAULT_MODELS, LLM_LABELS, STT_LABELS, loadSettings, saveSettings,
  type KeyName, type LlmProvider, type Settings, type SttProvider,
} from './lib/settings';
import { connectRemote, validCode } from './lib/remote';
import { formatTranscript, loadSessions, saveSessions, uid, type Segment, type Session, type Speaker } from './lib/store';
import { browserSttAvailable, startStt, testMicrophone, type SttSession } from './lib/stt';

type Tab = 'live' | 'ask' | 'notes' | 'settings';

interface Card {
  id: string;
  kind: ActionKind;
  text: string;
  streaming: boolean;
}

interface AskMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  image?: ChatImage;
  previewUrl?: string;
}

const QUESTION = /\?\s*$|^(can|could|would|will|what|how|why|where|when|who|which|do|does|did|have|has|are|is|tell me|describe|walk me|explain|talk about)\b/i;
const SHOT_QUESTION = 'Answer the question shown in this screenshot.';
const CONTEXT_MS = 180_000; // the desktop app also sends the last 180 s to "what to answer"

export function App() {
  const [tab, setTab] = useState<Tab>('live');
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [partial, setPartial] = useState('');
  const [listening, setListening] = useState(false);
  const [level, setLevel] = useState(0);
  const [speaker, setSpeaker] = useState<Speaker>('them');
  const [cards, setCards] = useState<Card[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sessions, setSessions] = useState<Session[]>(loadSessions);
  const [openSession, setOpenSession] = useState<string | null>(null);
  const [ask, setAsk] = useState<AskMsg[]>([]);
  const [remoteOn, setRemoteOn] = useState(false);
  const [shot, setShot] = useState<(ChatImage & { previewUrl: string }) | null>(null);

  const stt = useRef<SttSession | null>(null);
  const segRef = useRef<Segment[]>([]);
  const speakerRef = useRef<Speaker>('them');
  const settingsRef = useRef(settings);
  const abort = useRef<AbortController | null>(null);
  const wakeLock = useRef<{ release(): Promise<void> } | null>(null);
  const autoTimer = useRef<number | undefined>(undefined);
  const startedAt = useRef(0);
  const remoteWake = useRef<{ release(): Promise<void> } | null>(null);
  const listeningRef = useRef(false);

  segRef.current = segments;
  speakerRef.current = speaker;
  settingsRef.current = settings;
  listeningRef.current = listening;

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((s) => {
      const next = { ...s, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const runAction = useCallback(async (kind: ActionKind) => {
    const s = settingsRef.current;
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    const id = uid();
    let previous = '';
    setCards((c) => {
      previous = c.find((x) => x.kind === 'answer' && x.text)?.text || '';
      return [{ id, kind, text: '', streaming: true }, ...c].slice(0, 20);
    });
    setBusy(true);
    setError('');
    const transcript = formatTranscript(segRef.current, kind === 'recap' ? undefined : CONTEXT_MS) || '(nothing transcribed yet)';
    const user = kind === 'shorten'
      ? `Previous suggested answer:\n${previous || '(none)'}\n\nTranscript:\n${transcript}`
      : `Transcript:\n${transcript}`;
    try {
      await streamChat({
        settings: s,
        system: systemFor(kind, s),
        messages: [{ role: 'user', text: user }],
        signal: ctl.signal,
        onText: (d) => setCards((c) => c.map((x) => (x.id === id ? { ...x, text: x.text + d } : x))),
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') setError((err as Error).message);
    } finally {
      setCards((c) => c.map((x) => (x.id === id ? { ...x, streaming: false } : x)).filter((x) => x.text || x.streaming));
      if (abort.current === ctl) setBusy(false);
    }
  }, []);

  const stopListening = useCallback(() => {
    stt.current?.stop();
    stt.current = null;
    setListening(false);
    setPartial('');
    setLevel(0);
    void wakeLock.current?.release().catch(() => {});
    wakeLock.current = null;
  }, []);

  const startListening = useCallback(async () => {
    setError('');
    try {
      if (!segRef.current.length) startedAt.current = Date.now();
      stt.current = await startStt(settingsRef.current, {
        onPartial: setPartial,
        onLevel: setLevel,
        onError: (m) => setError(m),
        onFinal: (text) => {
          setPartial('');
          const who = speakerRef.current;
          setSegments((prev) => {
            const last = prev[prev.length - 1];
            // Merge consecutive pieces from the same speaker into one bubble.
            if (last && last.speaker === who && last.text.length < 280 && Date.now() - last.at < 6000) {
              return [...prev.slice(0, -1), { ...last, text: `${last.text} ${text}`, at: Date.now() }];
            }
            return [...prev, { id: uid(), speaker: who, text, at: Date.now() }];
          });
          if (who === 'them' && settingsRef.current.autoAnswer && QUESTION.test(text.trim())) {
            window.clearTimeout(autoTimer.current);
            autoTimer.current = window.setTimeout(() => void runAction('answer'), 700);
          }
        },
      });
      setListening(true);
      // Keep the screen on: iOS stops the microphone when the app is backgrounded or the phone locks.
      const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
      wakeLock.current = (await wl?.request('screen').catch(() => null)) || null;
    } catch (err) {
      const e = err as Error;
      setError(e.name === 'NotAllowedError' ? 'Microphone permission was denied. Allow it for this site in Settings > Safari > Microphone.' : e.message);
      stopListening();
    }
  }, [runAction, stopListening]);

  useEffect(() => () => { stt.current?.stop(); }, []);

  // iOS only starts audio from a tap; each touch readies it for the Mac remote.
  useEffect(() => {
    const unlock = () => primeAudio();
    window.addEventListener('pointerdown', unlock);
    return () => window.removeEventListener('pointerdown', unlock);
  }, []);

  // Mac hotkey helper: toggle listening, flip the speaker, or answer a screenshot.
  const remoteCode = validCode(settings.remoteCode) ? settings.remoteCode : '';
  useEffect(() => {
    if (!remoteCode) return;
    const link = connectRemote(remoteCode, {
      onStatus: setRemoteOn,
      onCommand: (cmd) => {
        if (cmd === 'speaker') { setSpeaker((v) => (v === 'me' ? 'them' : 'me')); return; }
        if (cmd === 'up' || cmd === 'down') {
          // Scroll whichever answer pane is on screen: suggested answer on Live, the chat on Ask.
          const pane = document.querySelector<HTMLElement>('.answer, .chat');
          pane?.scrollBy({ top: (cmd === 'up' ? -0.35 : 0.35) * pane.clientHeight, behavior: 'smooth' });
          return;
        }
        setTab('live');
        if (listeningRef.current) stopListening(); else void startListening();
      },
      onShot: async (blob) => {
        try {
          setShot(await fileToImage(new File([blob], 'screenshot.jpg', { type: blob.type || 'image/jpeg' })));
          setTab('ask');
        } catch {
          setError('The screenshot from the Mac could not be read.');
        }
      },
    });
    return () => { link.close(); setRemoteOn(false); };
  }, [remoteCode, startListening, stopListening]);

  // A phone that falls asleep drops the link, so keep the screen on while linked.
  useEffect(() => {
    if (!remoteOn) return;
    const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    let cancelled = false;
    void wl?.request('screen').then((l) => { if (cancelled) void l.release(); else remoteWake.current = l; }).catch(() => {});
    return () => { cancelled = true; void remoteWake.current?.release().catch(() => {}); remoteWake.current = null; };
  }, [remoteOn]);

  const endSession = useCallback(async () => {
    stopListening();
    abort.current?.abort();
    const segs = segRef.current;
    if (!segs.length) return;
    const session: Session = { id: uid(), startedAt: startedAt.current || Date.now(), title: 'Conversation', segments: segs, notes: '' };
    const persist = (notes: string) => {
      const title = /^#\s+(.+)$/m.exec(notes)?.[1]?.trim() || session.title;
      setSessions((all) => {
        const next = [{ ...session, notes, title }, ...all.filter((x) => x.id !== session.id)];
        saveSessions(next);
        return next;
      });
    };
    persist('');
    setSegments([]);
    setCards([]);
    setOpenSession(session.id);
    setTab('notes');
    const s = settingsRef.current;
    let notes = '';
    try {
      await streamChat({
        settings: s,
        system: systemFor('notes', s),
        messages: [{ role: 'user', text: `Full transcript:\n${formatTranscript(segs)}` }],
        onText: (d) => { notes += d; persist(notes); },
      });
    } catch (err) {
      setError(`Notes could not be generated: ${(err as Error).message}. The transcript is saved.`);
    }
  }, [stopListening]);

  return (
    <div className="app">
      <header className="bar">
        <span className="brand">Natively <small>mobile</small></span>
        {remoteCode && <span className={`pill mac ${remoteOn ? 'linked' : ''}`}>{remoteOn ? 'Mac linked' : 'Mac offline'}</span>}
        {listening && <span className="pill live"><i style={{ transform: `scaleY(${0.25 + level})` }} />Listening</span>}
      </header>

      {error && (
        <div className="error" role="alert" onClick={() => setError('')}>
          {error} <span className="dismiss">Dismiss</span>
        </div>
      )}

      <main>
        {tab === 'live' && (
          <Live
            segments={segments} partial={partial} listening={listening} speaker={speaker} cards={cards} busy={busy}
            settings={settings}
            onToggle={() => (listening ? stopListening() : void startListening())}
            onSpeaker={setSpeaker} onAction={(k) => void runAction(k)} onEnd={() => void endSession()}
            onOpenSettings={() => setTab('settings')}
          />
        )}
        {tab === 'ask' && <Ask settings={settings} segments={segments} msgs={ask} setMsgs={setAsk} onError={setError} shot={shot} onShotTaken={() => setShot(null)} />}
        {tab === 'notes' && (
          <Notes sessions={sessions} open={openSession} setOpen={setOpenSession}
            onDelete={(id) => setSessions((all) => { const next = all.filter((x) => x.id !== id); saveSessions(next); return next; })} />
        )}
        {tab === 'settings' && <SettingsView settings={settings} update={update} onError={setError} />}
      </main>

      <nav className="tabs">
        {(['live', 'ask', 'notes', 'settings'] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {{ live: 'Live', ask: 'Ask', notes: 'Notes', settings: 'Settings' }[t]}
          </button>
        ))}
      </nav>
    </div>
  );
}

// ---------------------------------------------------------------- Live ------
function Live(p: {
  segments: Segment[]; partial: string; listening: boolean; speaker: Speaker; cards: Card[]; busy: boolean; settings: Settings;
  onToggle(): void; onSpeaker(s: Speaker): void; onAction(k: ActionKind): void; onEnd(): void; onOpenSettings(): void;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [p.segments, p.partial]);
  const demo = p.settings.llmProvider === 'demo' || p.settings.sttProvider === 'demo';
  const top = p.cards[0];
  const [, tick] = useState(0);
  useEffect(() => {
    if (!p.listening) return;
    const t = window.setInterval(() => tick((n) => n + 1), 400);
    return () => window.clearInterval(t);
  }, [p.listening]);

  return (
    <div className="live">
      {demo && (
        <button className="notice" onClick={p.onOpenSettings}>
          Demo mode: {p.settings.sttProvider === 'demo' ? 'scripted transcript' : 'real microphone'}, {p.settings.llmProvider === 'demo' ? 'canned answers' : 'real answers'}. Tap to add your keys.
        </button>
      )}

      <section className="transcript" aria-label="Transcript">
        {!p.segments.length && !p.partial && (
          <p className="empty">Put the phone near the conversation and tap Listen. What it hears shows up here, and suggested answers appear below.</p>
        )}
        {p.segments.map((s) => (
          <div key={s.id} className={`seg ${s.speaker}`}><b>{s.speaker === 'me' ? 'Me' : 'Them'}</b>{s.text}</div>
        ))}
        {p.partial && <div className={`seg ${p.speaker} partial`}><b>{p.speaker === 'me' ? 'Me' : 'Them'}</b>{p.partial}</div>}
        <div ref={end} />
      </section>

      <section className="answer" aria-live="polite">
        {top ? (
          <>
            <div className="answer-head">{ACTION_LABELS[top.kind]}{top.streaming && <span className="dots" />}</div>
            <Markdown text={top.text || '…'} />
            {p.cards.length > 1 && (
              <details>
                <summary>Earlier ({p.cards.length - 1})</summary>
                {p.cards.slice(1).map((c) => (
                  <div key={c.id} className="older"><div className="answer-head">{ACTION_LABELS[c.kind]}</div><Markdown text={c.text} /></div>
                ))}
              </details>
            )}
          </>
        ) : (
          <p className="empty">Suggested answers show up here.</p>
        )}
      </section>

      <div className="chips">
        {(Object.keys(ACTION_LABELS) as ActionKind[]).map((k) => (
          <button key={k} className={k === 'answer' ? 'primary' : ''} disabled={k === 'shorten' && !p.cards.some((c) => c.kind === 'answer')} onClick={() => p.onAction(k)}>
            {ACTION_LABELS[k]}
          </button>
        ))}
      </div>

      <div className="controls">
        <button className={`listen ${p.listening ? 'stop' : ''}`} onClick={p.onToggle}>{p.listening ? 'Stop' : 'Listen'}</button>
        <button className={`who ${p.speaker === 'me' ? 'on' : ''}`} aria-pressed={p.speaker === 'me'}
          onClick={() => p.onSpeaker(p.speaker === 'me' ? 'them' : 'me')}>
          {p.speaker === 'me' ? "I'm talking" : "They're talking"}
        </button>
        <button className="end" disabled={!p.segments.length} onClick={p.onEnd}>End + notes</button>
      </div>
      {p.listening && p.settings.sttProvider !== 'demo' && (
        <p className="diag">
          mic {diag.engine} {diag.rate} Hz · frames {diag.frames} · level {diag.level.toFixed(3)} · peak {diag.peak.toFixed(3)} · gain {diag.gain.toFixed(0)}x · speech {diag.speech} · sent {diag.sent}{diag.last && ` · ${diag.last}`}
        </p>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- Ask ------
function Ask(p: { settings: Settings; segments: Segment[]; msgs: AskMsg[]; setMsgs: React.Dispatch<React.SetStateAction<AskMsg[]>>; onError(m: string): void;
  shot: (ChatImage & { previewUrl: string }) | null; onShotTaken(): void;
}) {
  const [text, setText] = useState('');
  const [attached, setPhoto] = useState<(ChatImage & { previewUrl: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [p.msgs]);

  const send = async (remoteShot?: ChatImage & { previewUrl: string }) => {
    const photo = remoteShot || attached;
    const q = remoteShot ? SHOT_QUESTION : text.trim() || (photo ? 'What is in this photo, and how should I respond to it?' : '');
    if (!q || busy) return;
    const userMsg: AskMsg = { id: uid(), role: 'user', text: q, image: photo ? { mediaType: photo.mediaType, data: photo.data } : undefined, previewUrl: photo?.previewUrl };
    const replyId = uid();
    const history = [...p.msgs, userMsg];
    p.setMsgs([...history, { id: replyId, role: 'assistant', text: '' }]);
    if (!remoteShot) { setText(''); setPhoto(null); }
    setBusy(true);
    const transcript = formatTranscript(p.segments, CONTEXT_MS);
    const messages: ChatMsg[] = history.map((m, i) => ({
      role: m.role,
      // The live transcript rides along with the newest question only.
      text: i === history.length - 1 && transcript ? `Live transcript (last 3 minutes):\n${transcript}\n\nMy question: ${m.text}` : m.text,
      image: m.image,
    }));
    try {
      await streamChat({
        settings: p.settings, system: systemFor('chat', p.settings), messages,
        onText: (d) => p.setMsgs((all) => all.map((m) => (m.id === replyId ? { ...m, text: m.text + d } : m))),
      });
    } catch (err) {
      p.onError((err as Error).message);
      p.setMsgs((all) => all.filter((m) => m.id !== replyId || m.text));
    } finally {
      setBusy(false);
    }
  };

  // A screenshot sent from the Mac is answered straight away.
  useEffect(() => {
    if (!p.shot || busy) return;
    const s = p.shot;
    p.onShotTaken();
    void send(s);
  }, [p.shot, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  const photo = attached;
  return (
    <div className="ask">
      <section className="chat">
        {!p.msgs.length && <p className="empty">Type a question, or attach a photo of a slide, whiteboard, document or another screen. The live transcript is included automatically.</p>}
        {p.msgs.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.previewUrl && <img src={m.previewUrl} alt="Attached" />}
            {m.role === 'assistant' ? <Markdown text={m.text || '…'} /> : <p>{m.text}</p>}
          </div>
        ))}
        <div ref={end} />
      </section>
      {photo && (
        <div className="attach"><img src={photo.previewUrl} alt="To send" /><button onClick={() => setPhoto(null)}>Remove</button></div>
      )}
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <input ref={file} type="file" accept="image/*" hidden
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try { setPhoto(await fileToImage(f)); } catch { p.onError('That image could not be read.'); }
          }} />
        <button type="button" className="icon" aria-label="Attach photo" onClick={() => file.current?.click()}>Photo</button>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Ask anything" enterKeyHint="send" aria-label="Question" />
        <button type="submit" className="primary" disabled={busy || (!text.trim() && !photo)}>Send</button>
      </form>
      {p.msgs.length > 0 && <button className="link" onClick={() => p.setMsgs([])}>Clear chat</button>}
    </div>
  );
}

// --------------------------------------------------------------- Notes ------
function Notes(p: { sessions: Session[]; open: string | null; setOpen(id: string | null): void; onDelete(id: string): void }) {
  const s = p.sessions.find((x) => x.id === p.open);
  const [copied, setCopied] = useState(false);
  if (s) {
    const body = `${s.notes || '(notes are being written…)'}\n\n---\nTranscript\n${formatTranscript(s.segments)}`;
    return (
      <div className="notes">
        <button className="link" onClick={() => p.setOpen(null)}>‹ All conversations</button>
        <div className="row">
          <button onClick={async () => { await navigator.clipboard.writeText(body); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? 'Copied' : 'Copy'}</button>
          {'share' in navigator && <button onClick={() => void navigator.share({ title: s.title, text: body }).catch(() => {})}>Share</button>}
          <button className="danger" onClick={() => { if (confirm('Delete this conversation and its notes from this phone?')) { p.onDelete(s.id); p.setOpen(null); } }}>Delete</button>
        </div>
        {s.notes ? <Markdown text={s.notes} /> : <p className="empty">Writing notes…</p>}
        <details>
          <summary>Transcript ({s.segments.length})</summary>
          {s.segments.map((g) => <div key={g.id} className={`seg ${g.speaker}`}><b>{g.speaker === 'me' ? 'Me' : 'Them'}</b>{g.text}</div>)}
        </details>
      </div>
    );
  }
  return (
    <div className="notes">
      {!p.sessions.length && <p className="empty">When you tap “End + notes” on the Live tab, the transcript and a summary are saved here, on this phone only.</p>}
      {p.sessions.map((x) => (
        <button key={x.id} className="session" onClick={() => p.setOpen(x.id)}>
          <strong>{x.title}</strong>
          <span>{new Date(x.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · {x.segments.length} turns</span>
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------ Settings ------
function SettingsView(p: { settings: Settings; update(patch: Partial<Settings>): void; onError(m: string): void }) {
  const s = p.settings;
  const [mic, setMic] = useState('');
  const llmKey = s.llmProvider === 'demo' ? null : (s.llmProvider as KeyName);
  const sttKeyName: KeyName | null = s.sttProvider === 'deepgram' ? 'deepgram' : s.sttProvider === 'groq' ? 'groq' : s.sttProvider === 'openai' ? 'openai' : null;
  const setKey = (k: KeyName, v: string) => p.update({ keys: { ...s.keys, [k]: v.trim() } });
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

  return (
    <div className="settings">
      <h2>Answers</h2>
      <label>AI provider
        <select value={s.llmProvider} onChange={(e) => p.update({ llmProvider: e.target.value as LlmProvider })}>
          {(Object.keys(LLM_LABELS) as LlmProvider[]).map((k) => <option key={k} value={k}>{LLM_LABELS[k]}</option>)}
        </select>
      </label>
      {llmKey && (
        <>
          <label>API key
            <input type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} value={s.keys[llmKey]} onChange={(e) => setKey(llmKey, e.target.value)} placeholder="Paste your key" />
          </label>
          <label>Model
            <input autoCapitalize="off" spellCheck={false} value={s.models[s.llmProvider]} placeholder={DEFAULT_MODELS[s.llmProvider] || 'model id'}
              onChange={(e) => p.update({ models: { ...s.models, [s.llmProvider]: e.target.value } })} />
          </label>
          {s.llmProvider === 'custom' && (
            <label>Base URL
              <input autoCapitalize="off" spellCheck={false} inputMode="url" value={s.customBaseUrl} placeholder="https://host/v1" onChange={(e) => p.update({ customBaseUrl: e.target.value.trim() })} />
            </label>
          )}
        </>
      )}
      <label className="check">
        <input type="checkbox" checked={s.autoAnswer} onChange={(e) => p.update({ autoAnswer: e.target.checked })} />
        Suggest an answer automatically when the other side asks a question
      </label>

      <h2>Listening</h2>
      <label>Speech to text
        <select value={s.sttProvider} onChange={(e) => p.update({ sttProvider: e.target.value as SttProvider })}>
          {(Object.keys(STT_LABELS) as SttProvider[]).map((k) => (
            <option key={k} value={k} disabled={k === 'browser' && !browserSttAvailable()}>{STT_LABELS[k]}{k === 'browser' && !browserSttAvailable() ? ' (not in this browser)' : ''}</option>
          ))}
        </select>
      </label>
      {sttKeyName && sttKeyName !== llmKey && (
        <label>{sttKeyName === 'deepgram' ? 'Deepgram' : sttKeyName === 'groq' ? 'Groq' : 'OpenAI'} API key
          <input type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} value={s.keys[sttKeyName]} onChange={(e) => setKey(sttKeyName, e.target.value)} placeholder="Paste your key" />
        </label>
      )}
      <label>Language code
        <input autoCapitalize="off" spellCheck={false} value={s.language} placeholder="en" onChange={(e) => p.update({ language: e.target.value.trim() })} />
      </label>
      <button onClick={async () => {
        setMic('Checking…');
        try { await testMicrophone(); setMic('Microphone works.'); } catch (err) { setMic(''); p.onError((err as Error).message); }
      }}>Test microphone</button>
      {mic && <p className="hint">{mic}</p>}

      <h2>Mac remote</h2>
      <label>Pairing code from the Natively Remote menu on your Mac
        <input autoCapitalize="off" autoCorrect="off" spellCheck={false} value={s.remoteCode} placeholder="xxxx-xxxx-xxxx"
          onChange={(e) => p.update({ remoteCode: e.target.value.trim() })} />
      </label>
      <p className="hint">
        {!s.remoteCode ? 'Optional. Lets keyboard shortcuts on your Mac start and stop listening, switch who is talking, and send a screenshot here to be answered.'
          : validCode(s.remoteCode) ? 'Keep this app open and on screen: the link drops when the phone locks or you switch apps. Screenshots pass through a relay on the way here and are not stored there.'
          : 'That code is not complete yet. It is 12 letters and numbers.'}
      </p>

      <h2>About you</h2>
      <label>Context for better answers (role you are interviewing for, your background, the meeting topic)
        <textarea rows={5} value={s.about} onChange={(e) => p.update({ about: e.target.value })} placeholder="Example: Interviewing for a senior data analyst role. 6 years in retail analytics, strongest in SQL and forecasting." />
      </label>

      <h2>Add to Home Screen</h2>
      <p className="hint">{standalone ? 'Installed: you are running from the Home Screen.' : 'In Safari, tap Share, then “Add to Home Screen”. The app then opens full screen like a native app.'}</p>

      <h2>What an iPhone web app cannot do</h2>
      <ul className="hint">
        <li>It hears through the microphone only. iOS does not let any web app capture audio from other apps or calls, so put the phone near the speaker.</li>
        <li>It cannot float over other apps. Keep it open and on screen; listening stops if you switch apps or lock the phone.</li>
        <li>There is no screenshot of other apps. Use the Photo button on the Ask tab instead.</li>
      </ul>

      <h2>Privacy</h2>
      <p className="hint">Keys, transcripts and notes are stored only in this browser on this phone. Audio and text go straight from the phone to the providers you choose; there is no server in between. Tell people when you are transcribing a conversation, and follow the rules of any interview or exam you take part in.</p>
      <p className="hint">Natively Mobile is a personal, non-commercial companion to the Natively desktop app and is covered by the same licence (see LICENSE in the repository).</p>
    </div>
  );
}
