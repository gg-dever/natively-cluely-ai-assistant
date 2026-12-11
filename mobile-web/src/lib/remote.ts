// Link to the Mac hotkey helper (mac-remote/) through the relay in remote/.
// The phone only listens: commands arrive as JSON text, screenshots as binary.

export const REMOTE_BASE: string = import.meta.env.VITE_REMOTE_URL || 'https://natively-remote.ggcodedevelopment.workers.dev';

export type RemoteCommand = 'listen' | 'speaker' | 'up' | 'down';
const COMMANDS: readonly string[] = ['listen', 'speaker', 'up', 'down'];

export interface RemoteHandlers {
  onCommand(cmd: RemoteCommand): void;
  onShot(image: Blob): void;
  onStatus(connected: boolean): void;
}

/** Pairing codes are shown as XXXX-XXXX-XXXX; the relay wants them bare and lower-case. */
export function normalizeCode(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function validCode(raw: string): boolean {
  return /^[a-z0-9]{12,40}$/.test(normalizeCode(raw));
}

export function connectRemote(rawCode: string, h: RemoteHandlers): { close(): void } {
  const url = `${REMOTE_BASE.replace(/^http/, 'ws')}/r/${normalizeCode(rawCode)}/ws`;
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let timer: number | undefined;
  let ping: number | undefined;

  const open = () => {
    if (closed) return;
    ws = new WebSocket(url);
    ws.binaryType = 'blob';
    ws.onopen = () => {
      retry = 0;
      h.onStatus(true);
      ping = window.setInterval(() => { if (ws?.readyState === WebSocket.OPEN) ws.send('ping'); }, 25_000);
    };
    ws.onmessage = (e) => {
      if (e.data instanceof Blob) { h.onShot(e.data); return; }
      if (e.data === 'pong') return;
      try {
        const m = JSON.parse(e.data as string) as { type?: string; cmd?: string };
        if (m.type === 'cmd' && m.cmd && COMMANDS.includes(m.cmd)) h.onCommand(m.cmd as RemoteCommand);
      } catch { /* not for us */ }
    };
    ws.onclose = () => {
      window.clearInterval(ping);
      h.onStatus(false);
      if (closed) return;
      retry = Math.min(retry + 1, 5);
      timer = window.setTimeout(open, retry * 1500);
    };
    ws.onerror = () => ws?.close();
  };
  open();

  // iOS drops sockets while the app is in the background; reconnect on return.
  const onVisible = () => {
    if (document.visibilityState === 'visible' && ws && ws.readyState > WebSocket.OPEN) {
      window.clearTimeout(timer);
      open();
    }
  };
  document.addEventListener('visibilitychange', onVisible);

  return {
    close() {
      closed = true;
      window.clearTimeout(timer);
      window.clearInterval(ping);
      document.removeEventListener('visibilitychange', onVisible);
      ws?.close();
    },
  };
}
