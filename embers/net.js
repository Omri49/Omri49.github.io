// How players reach each other. Everyone talks through the Embers server; if that can't be
// reached, the game falls back to direct browser-to-browser links (which some networks block).
import { joinRoom as joinP2P, selfId } from 'trystero';
export { selfId };

const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
export const SERVER = ''; // set to wss://embers.<account>.workers.dev once deployed
const server = LOCAL ? new URLSearchParams(location.search).get('server') || SERVER : SERVER;
// the public relays that actually delivered messages when tested (2026-12-19)
const RELAYS = ['nostr.data.haus', 'nostr.mom', 'nostr.petrkr.net/strfry', 'nostr.sathoarder.com', 'nostr.stakey.net', 'nostrelay.circum.space', 'relay.snort.social'].map((h) => 'wss://' + h);

export const net = { state: 'connecting', via: server ? 'server' : 'p2p' }; // connecting | on | off | full

export function joinRoom(roomName, hooks = {}) {
  const name = roomName.trim().toLowerCase(), on = {}, cb = { join() {}, leave() {} };
  let p2p = null, p2pSend = {}, ws = null, queue = [], flushing = false, tries = 0, everOpen = false, heard = 0, lostAt = 0, known = new Set(), grace = 0;

  const emit = (type, data, from) => on[type]?.(data, from);
  function startP2P() {
    net.via = 'p2p'; net.state = 'on'; queue = [];
    try { p2p = joinP2P({ appId: 'embers-settlement-poc-v4', relayUrls: RELAYS }, name); } catch (e) { console.warn('no direct links', e); net.state = 'off'; return; }
    for (const type of Object.keys(on)) { const [send, get] = p2p.makeAction(type); p2pSend[type] = send; get((d, id) => emit(type, d, id)); }
    p2p.onPeerJoin((id) => { known.add(id); cb.join(id); }); p2p.onPeerLeave((id) => { known.delete(id); cb.leave(id); });
  }
  function flush() { flushing = false; if (!queue.length || ws?.readyState !== 1) return; ws.send(JSON.stringify(queue)); queue = []; }
  function drop(id) { if (known.delete(id)) cb.leave(id); }
  function open() {
    net.state = tries ? net.state : 'connecting'; const s = (ws = new WebSocket(`${server}/camp/${encodeURIComponent(name)}?id=${selfId}`));
    const slow = setTimeout(() => s.close(), 9000);
    s.onopen = () => { heard = Date.now(); };
    s.onmessage = ({ data }) => {
      heard = Date.now(); if (data === 'pong') return; const m = JSON.parse(data);
      if (m.bye) { clearTimeout(slow); ws = null; if (m.bye === 'full') net.state = 'full'; return s.close(); } // told to go, so don't retry
      if (m.hello) {
        clearTimeout(slow); clearTimeout(grace); tries = 0; net.state = 'on';
        hooks.hello?.({ skew: m.t - Date.now(), first: !everOpen, gap: lostAt ? Date.now() - lostAt : 0 }); everOpen = true; lostAt = 0;
        for (const id of [...known]) if (!m.hello.includes(id)) drop(id);
        for (const id of m.hello) if (!known.has(id)) { known.add(id); cb.join(id); }
      } else if (m.join) { if (!known.has(m.join)) { known.add(m.join); cb.join(m.join); } } else if (m.leave) drop(m.leave);
      else if (m.from) { if (!known.has(m.from)) { known.add(m.from); cb.join(m.from); } for (const [type, d] of m.m) emit(type, d, m.from); }
    };
    s.onclose = (e) => {
      clearTimeout(slow); if (ws !== s) return; queue = [];
      if (!everOpen && ++tries >= 3) return startP2P(); // never reached the server at all
      if (everOpen) { tries++; net.state = 'off'; if (!lostAt) { lostAt = Date.now(); grace = setTimeout(() => [...known].forEach(drop), 6000); } }
      setTimeout(open, Math.min(8000, 400 * 2 ** tries) + Math.random() * 300);
    };
  }
  if (server) {
    setTimeout(open);
    setInterval(() => { if (ws?.readyState !== 1) return; if (Date.now() - heard > 45000) ws.close(); else if (Date.now() - heard > 15000) ws.send('ping'); }, 5000);
  } else setTimeout(startP2P);
  return {
    // sends made in the same moment travel as one message, which keeps the free quota going a long way
    makeAction(type) {
      const send = (d, to) => {
        if (p2p) return p2pSend[type]?.(d, to); if (!known.size || ws?.readyState !== 1) return;
        queue.push(to ? [type, d, to] : [type, d]); if (!flushing) { flushing = true; setTimeout(flush); }
      };
      return [send, (fn) => (on[type] = fn)];
    },
    onPeerJoin: (fn) => (cb.join = fn), onPeerLeave: (fn) => (cb.leave = fn), _drop: () => ws?.close(),
  };
}
