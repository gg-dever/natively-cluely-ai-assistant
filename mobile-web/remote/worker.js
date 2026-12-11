// Natively Mobile remote relay.
//
//   GET  /r/<code>/ws    phone app connects here (WebSocket)
//   POST /r/<code>/cmd   Mac helper: {"cmd":"listen"|"speaker"|"up"|"down"}
//   POST /r/<code>/shot  Mac helper: JPEG/PNG bytes
//
// <code> is the pairing code generated on the Mac. Nothing is written to
// storage; a screenshot only exists here while it is being forwarded.
import { DurableObject } from 'cloudflare:workers';

const CODE = /^[a-z0-9]{12,40}$/;
const COMMANDS = new Set(['listen', 'speaker', 'up', 'down']);
const MAX_SHOT = 1_000_000; // WebSocket frames are capped at 1 MiB

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export default {
  async fetch(request, env) {
    const m = /^\/r\/([^/]+)\/(ws|cmd|shot)$/.exec(new URL(request.url).pathname);
    if (!m) return json({ error: 'not found' }, 404);
    if (!CODE.test(m[1])) return json({ error: 'bad pairing code' }, 400);
    return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answers keep-alive pings without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const action = new URL(request.url).pathname.split('/').pop();

    if (action === 'ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected a WebSocket' }, 426);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (request.method !== 'POST') return json({ error: 'use POST' }, 405);
    const phones = this.ctx.getWebSockets();

    if (action === 'cmd') {
      const body = await request.json().catch(() => null);
      if (!body || !COMMANDS.has(body.cmd)) return json({ error: 'unknown command' }, 400);
      return json({ phones: this.send(phones, JSON.stringify({ type: 'cmd', cmd: body.cmd })) });
    }

    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > MAX_SHOT) return json({ error: 'image must be under 1 MB' }, 413);
    return json({ phones: this.send(phones, bytes) });
  }

  send(sockets, data) {
    let n = 0;
    for (const ws of sockets) {
      try { ws.send(data); n++; } catch { /* closing socket */ }
    }
    return n;
  }

  webSocketMessage() { /* phones only listen */ }
  webSocketClose(ws) { try { ws.close(); } catch { /* already closed */ } }
}
