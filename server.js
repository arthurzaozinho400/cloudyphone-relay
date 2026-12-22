import { WebSocketServer } from 'ws';
import { createServer } from 'http';

const PORT = Number(process.env.PORT || 8787);

// Minimal reverse-engineered relay for CloudyPhone/LinkPhone.
// Message envelope: JSON with field `t` = lowercased simple class name.

const httpServer = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('CloudyPhone relay');
});

const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(PORT, () => console.log(`[relay] listening on port ${PORT}`));

/** @type {Map<any, {uuid:string,name:string,authed:boolean,phoneOut:boolean,caseColor:number}>} */
const clients = new Map();
const byUuid = new Map(); // uuid -> ws
let nextMsgId = 1;
const calls = new Map(); // callId -> {fromUuid,toUuid,state,voiceOnly}
const messages = new Map(); // convoKey -> ChatDto[]
const contacts = new Map(); // ownerUuid -> Set<uuid>

function send(ws, msg) {
  if (!ws || ws.readyState !== ws.OPEN) return;
  const raw = JSON.stringify(msg);
  console.log('->', clients.get(ws)?.name || '?', raw);
  ws.send(raw);
}
function wsForUuid(uuid) { return byUuid.get(uuid); }
function stForUuid(uuid) { const ws = wsForUuid(uuid); return ws ? clients.get(ws) : null; }
function profileOf(st) { return { uuid: st.uuid, name: st.name }; }
function isSaved(ownerUuid, peerUuid) { return contacts.get(ownerUuid)?.has(peerUuid) || false; }
function contactDto(st, viewerUuid) {
  return { uuid: st.uuid, name: st.name, online: byUuid.has(st.uuid), saved: isSaved(viewerUuid, st.uuid), blocked: false };
}
function convoKey(a, b) { return [a, b].sort().join('|'); }
function pushMessage(chat) {
  const k = convoKey(chat.from, chat.to);
  const arr = messages.get(k) || [];
  arr.push(chat);
  messages.set(k, arr);
  return chat;
}

wss.on('connection', (ws, req) => {
  console.log('[relay] connection from', req.socket.remoteAddress);
  clients.set(ws, { authed: false, uuid: '', name: '', phoneOut: false, caseColor: 0 });

  ws.on('message', (data, isBinary) => {
    if (isBinary) { console.log('<- binary', data.length); return; }
    const raw = data.toString('utf8');
    console.log('<-', raw);
    let msg; try { msg = JSON.parse(raw); } catch { send(ws, { t: 'error', code: 'bad_request', message: 'invalid json' }); return; }
    try { handle(ws, msg); } catch (e) { console.error('[relay] handler error', e); send(ws, { t: 'error', code: 'bad_request', message: String(e.message || e) }); }
  });

  ws.on('close', () => {
    const st = clients.get(ws);
    console.log('[relay] closed', st?.name || '');
    if (st?.uuid && byUuid.get(st.uuid) === ws) byUuid.delete(st.uuid);
    for (const [callId, call] of calls) {
      if (call.fromUuid === st?.uuid || call.toUuid === st?.uuid) {
        const otherUuid = call.fromUuid === st?.uuid ? call.toUuid : call.fromUuid;
        send(wsForUuid(otherUuid), { t: 'callState', callId, state: 'ended', reason: 'disconnected' });
        calls.delete(callId);
      }
    }
    clients.delete(ws);
  });
  ws.on('error', (err) => console.error('[relay] ws error', err.message));
});

function handle(ws, msg) {
  const t = msg.t;
  const st = clients.get(ws);
  switch (t) {
    case 'hello': {
      const uuid = String(msg.uuid || '');
      const name = String(msg.name || 'Player');
      st.uuid = uuid; st.name = name; st.authed = false;
      st.pendingHello = msg;
      // Real client expects Challenge then Auth then Ready.
      // For dev/testing we allow dev auth and also accept token mode.
      send(ws, { t: 'challenge', serverId: `cloudyphone-${Date.now()}`, devAuthAllowed: true });
      console.log(`[relay] challenge sent to ${name} (${uuid})`);
      return;
    }

    case 'auth': {
      // Minimal auth: accept dev/token for now (no Mojang verification).
      const mode = String(msg.mode || '');
      const token = String(msg.token || '');
      if (!st.uuid) { send(ws, { t: 'error', code: 'auth', message: 'hello first' }); return; }
      if (mode !== 'dev' && mode !== 'mojang' && mode !== 'token') {
        send(ws, { t: 'error', code: 'auth', message: 'unsupported auth mode' }); return;
      }
      // TODO: verify Mojang token properly. For now accept to unblock testing.
      const old = byUuid.get(st.uuid);
      if (old && old !== ws) { send(old, { t: 'error', code: 'replaced', message: 'signed in on another client' }); try { old.close(); } catch {} }
      byUuid.set(st.uuid, ws);
      if (!contacts.has(st.uuid)) contacts.set(st.uuid, new Set());
      st.authed = true;
      send(ws, {
        t: 'ready',
        self: profileOf(st),
        contacts: [],
        conversations: [],
        groups: [],
        callLog: [],
        limits: { maxText: 2000, maxImage: 196608, maxVideoFps: 30, maxAudioFrame: 1275, maxVideoFrame: 262144, maxJsonFrame: 524288, historyPage: 50 },
        tok: { enabled: false, windows: ['day', 'week', 'month', 'all'] }
      });
      console.log(`[relay] authed ${st.name} (${st.uuid}) mode=${mode} token=${token ? 'yes' : 'no'}`);
      return;
    }
    case 'ping': send(ws, { t: 'pong', id: msg.id }); return;
    case 'setPresence': st.phoneOut = !!msg.phoneOut; st.caseColor = Number(msg.caseColor || 0); return;

    case 'lookup': {
      const q = String(msg.name || '').toLowerCase();
      let found = null;
      for (const [uuid, cws] of byUuid) {
        const cst = clients.get(cws);
        if (cst?.name?.toLowerCase() === q) { found = contactDto(cst, st.uuid); break; }
      }
      send(ws, { t: 'lookupResult', query: msg.name || '', result: found });
      return;
    }

    case 'contactAdd': {
      const target = stForUuid(String(msg.uuid || ''));
      if (!target) { send(ws, { t: 'error', code: 'bad_request', message: 'user not found' }); return; }
      contacts.get(st.uuid)?.add(target.uuid);
      send(ws, { t: 'contactUpdate', contact: contactDto(target, st.uuid) });
      return;
    }
    case 'contactRemove': {
      contacts.get(st.uuid)?.delete(String(msg.uuid || ''));
      return;
    }

    case 'chatSend': {
      const toUuid = String(msg.to || '');
      const fromSt = st;
      const chat = pushMessage({ id: nextMsgId++, from: fromSt.uuid, to: toUuid, kind: msg.kind || 'text', body: msg.body || '', ts: Date.now(), read: false });
      send(ws, { t: 'chatAck', clientId: msg.clientId || '', message: chat });
      const toWs = wsForUuid(toUuid);
      if (toWs) send(toWs, { t: 'chatIncoming', message: chat, from: contactDto(fromSt, toUuid) });
      return;
    }

    case 'chatRead': {
      const peer = String(msg.peer || '');
      const upToId = Number(msg.upToId || 0);
      const arr = messages.get(convoKey(st.uuid, peer)) || [];
      for (const m of arr) { if (m.to === st.uuid && m.id <= upToId) m.read = true; }
      const peerWs = wsForUuid(peer);
      if (peerWs) send(peerWs, { t: 'chatReadReceipt', peer: st.uuid, upToId });
      return;
    }

    case 'chatTyping': {
      const peerWs = wsForUuid(String(msg.peer || ''));
      if (peerWs) send(peerWs, { t: 'chatTypingUpdate', peer: st.uuid, typing: true });
      return;
    }

    case 'historyRequest': {
      const peer = String(msg.peer || '');
      const beforeId = Number(msg.beforeId || 0);
      const limit = Math.max(1, Math.min(50, Number(msg.limit || 50)));
      const arr = messages.get(convoKey(st.uuid, peer)) || [];
      let list = beforeId > 0 ? arr.filter(m => m.id < beforeId) : arr.slice();
      const more = list.length > limit;
      if (more) list = list.slice(list.length - limit);
      send(ws, { t: 'historyResult', peer, messages: list, more });
      return;
    }

    case 'callStart': {
      const callId = String(msg.callId || '');
      const toUuid = String(msg.to || '');
      const toWs = wsForUuid(toUuid);
      if (!toWs) { send(ws, { t: 'callState', callId, state: 'ended', reason: 'offline' }); return; }
      calls.set(callId, { fromUuid: st.uuid, toUuid, state: 'ringing', voiceOnly: !!msg.voiceOnly });
      send(ws, { t: 'callState', callId, state: 'ringing', reason: '' });
      send(toWs, { t: 'callIncoming', callId, from: profileOf(st), voiceOnly: !!msg.voiceOnly });
      return;
    }
    case 'callAccept': {
      const call = calls.get(String(msg.callId || '')); if (!call) return;
      call.state = 'active';
      const fromWs = wsForUuid(call.fromUuid); const toWs = wsForUuid(call.toUuid);
      send(fromWs, { t: 'callState', callId: msg.callId, state: 'active', reason: '' });
      send(toWs, { t: 'callState', callId: msg.callId, state: 'active', reason: '' });
      const user = `u-${String(msg.callId).slice(0, 8)}`; const cred = `p-${Date.now()}`;
      send(fromWs, { t: 'rtcStart', callId: msg.callId, offerer: true, turnPort: 0, username: user, credential: cred });
      send(toWs, { t: 'rtcStart', callId: msg.callId, offerer: false, turnPort: 0, username: user, credential: cred });
      return;
    }
    case 'callDecline': {
      const call = calls.get(String(msg.callId || '')); if (!call) return;
      const fromWs = wsForUuid(call.fromUuid); const toWs = wsForUuid(call.toUuid);
      send(fromWs, { t: 'callState', callId: msg.callId, state: 'ended', reason: 'declined' });
      send(toWs, { t: 'callState', callId: msg.callId, state: 'ended', reason: 'declined' });
      calls.delete(String(msg.callId || '')); return;
    }
    case 'callEnd': {
      const call = calls.get(String(msg.callId || '')); if (!call) return;
      const fromWs = wsForUuid(call.fromUuid); const toWs = wsForUuid(call.toUuid);
      send(fromWs, { t: 'callState', callId: msg.callId, state: 'ended', reason: 'hangup' });
      send(toWs, { t: 'callState', callId: msg.callId, state: 'ended', reason: 'hangup' });
      calls.delete(String(msg.callId || '')); return;
    }
    case 'rtcSignal': {
      const call = calls.get(String(msg.callId || '')); if (!call) return;
      const targetUuid = st.uuid === call.fromUuid ? call.toUuid : call.fromUuid;
      send(wsForUuid(targetUuid), { t: 'rtcSignal', callId: msg.callId, kind: msg.kind, sdp: msg.sdp || null, mid: msg.mid || null, mLineIndex: Number(msg.mLineIndex || 0) });
      return;
    }
    case 'callMedia': {
      const call = calls.get(String(msg.callId || '')); if (!call) return;
      const targetUuid = st.uuid === call.fromUuid ? call.toUuid : call.fromUuid;
      send(wsForUuid(targetUuid), { t: 'callPeerMedia', callId: msg.callId, cameraOn: !!msg.cameraOn, micOn: !!msg.micOn, facing: msg.facing || 'front', recording: !!msg.recording });
      return;
    }

    default:
      console.log(`[relay] unhandled type: ${t}`);
      return;
  }
}
