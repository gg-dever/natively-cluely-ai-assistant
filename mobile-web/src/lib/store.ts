export type Speaker = 'them' | 'me';

export interface Segment {
  id: string;
  speaker: Speaker;
  text: string;
  at: number;
}

export interface Session {
  id: string;
  startedAt: number;
  title: string;
  segments: Segment[];
  notes: string;
}

const KEY = 'natively-mobile.sessions.v1';

export function loadSessions(): Session[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '[]');
  } catch {
    return [];
  }
}

export function saveSessions(sessions: Session[]): void {
  localStorage.setItem(KEY, JSON.stringify(sessions.slice(0, 50)));
}

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/** Transcript text in the desktop app's labelling: the other side vs. ME. */
export function formatTranscript(segments: Segment[], sinceMs?: number): string {
  const cutoff = sinceMs ? Date.now() - sinceMs : 0;
  return segments
    .filter((s) => s.at >= cutoff)
    .map((s) => `${s.speaker === 'me' ? 'ME' : 'THEM'}: ${s.text}`)
    .join('\n');
}
