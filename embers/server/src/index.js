// Embers relay. One Durable Object per camp passes messages between the players in it.
// It knows nothing about the game and stores nothing. Sleeping (hibernated) sockets cost nothing.
import { DurableObject } from 'cloudflare:workers';

const OK_ORIGIN = /^(https:\/\/omri49\.github\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const MAX_PLAYERS = 16, MAX_BYTES = 900_000, MAX_PER_SEC = 60;

export default {
  async fetch(req, env) {
    const url = new URL(req.url), m = url.pathname.match(/^\/camp\/([^/]{1,200})$/);
    if (!m) return new Response('Embers server is awake 🔥');
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    if (!OK_ORIGIN.test(req.headers.get('Origin') || '')) return new Response('Not allowed', { status: 403 });
    if (!/^[\w-]{4,40}$/.test(url.searchParams.get('id') || '')) return new Response('Bad id', { status: 400 });
    return env.CAMPS.get(env.CAMPS.idFromName(m[1])).fetch(req);
  },
};

export class Camp extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.rate = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // answered without waking up
  }
  ids(except) { return this.ctx.getWebSockets().filter((s) => s !== except && s.readyState === 1).map((s) => [s.deserializeAttachment()?.id, s]).filter(([id]) => id); }
  tell(list, msg) { const text = typeof msg === 'string' ? msg : JSON.stringify(msg); for (const [, s] of list) try { s.send(text); } catch {} }
  async fetch(req) {
    const id = new URL(req.url).searchParams.get('id');
    const old = this.ids().filter(([k]) => k === id), others = this.ids().filter(([k]) => k !== id);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    if (others.length >= MAX_PLAYERS) { server.send('{"bye":"full"}'); server.close(4001, 'full'); return new Response(null, { status: 101, webSocket: client }); }
    for (const [, s] of old) { s.serializeAttachment(null); try { s.send('{"bye":"replaced"}'); s.close(4000, 'replaced'); } catch {} } // same player reconnecting
    server.serializeAttachment({ id });
    server.send(JSON.stringify({ hello: others.map(([k]) => k), t: Date.now() }));
    this.tell(others, { join: id });
    return new Response(null, { status: 101, webSocket: client });
  }
  // a player sends [[type, data, to?], ...]; everyone else gets { from, m: [[type, data], ...] }
  webSocketMessage(ws, text) {
    const id = ws.deserializeAttachment()?.id; if (!id || typeof text !== 'string') return;
    if (text.length > MAX_BYTES) return ws.close(1009, 'too big');
    const sec = Math.floor(Date.now() / 1000), r = this.rate.get(id); if (r?.sec === sec) { if (++r.n > MAX_PER_SEC) return; } else this.rate.set(id, { sec, n: 1 });
    let list; try { list = JSON.parse(text); } catch { return; } if (!Array.isArray(list)) return;
    const others = this.ids(ws), everyone = list.filter((x) => !x[2]);
    if (everyone.length === list.length) return this.tell(others, { from: id, m: list });
    for (const o of others) { const m = list.filter((x) => !x[2] || x[2] === o[0]).map((x) => [x[0], x[1]]); if (m.length) this.tell([o], { from: id, m }); }
  }
  gone(ws) { const id = ws.deserializeAttachment()?.id; if (!id) return; ws.serializeAttachment(null); this.rate.delete(id); this.tell(this.ids(ws), { leave: id }); }
  webSocketClose(ws, code) { this.gone(ws); try { ws.close(code === 1006 || code === 1005 ? 1000 : code, 'bye'); } catch {} }
  webSocketError(ws) { this.gone(ws); }
}
