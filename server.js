import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { randomUUID } from 'crypto';

const PORT = Number(process.env.PORT || 8787);

// Minimal reverse-engineered skeleton for CloudyPhone/LinkPhone protocol.
// Message envelope (from MsgCodec): JSON object with field `t` = lowercased simple class name.
// Example: { t: "hello", protocol: 1, name: "Steve", uuid: "...", clientVersion: "...", rtc: true }

const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('CloudyPhone relay');
});

const wss = new WebSocketServer({ server });
server.listen(PORT, () => {
  console.log(`[relay] listening on port ${PORT}`);
});

const clients = new Map(); // ws -> { uuid, name, authed }

function send(ws, msg) {
  const raw = JSON.stringify(msg);
  console.log('->', raw);
  ws.send(raw);
}

function broadcast(msg, exceptWs = null) {
  for (const [ws] of clients) {
    if (ws !== exceptWs && ws.readyState === ws.OPEN) send(ws, msg);
  }
}

wss.on('connection', (ws, req) => {
  console.log('[relay] connection from', req.socket.remoteAddress);
  clients.set(ws, { authed: false });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      console.log('<- binary', data.length, 'bytes');
      return;
    }
    const raw = data.toString('utf8');
    console.log('<-', raw);
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      send(ws, { t: 'error', code: 'bad_request', message: 'invalid json' });
      return;
    }

    const t = msg.t;
    switch (t) {
      case 'hello': {
        // Observed fields: protocol, name, uuid, clientVersion, rtc
        const state = clients.get(ws);
        state.name = msg.name;
        state.uuid = msg.uuid;
        state.clientVersion = msg.clientVersion;
        state.rtc = !!msg.rtc;

        // TODO: real Mojang auth flow uses Challenge(serverId, devAuthAllowed).
        // For local dev/testing, we can accept directly and return Ready.
        // Send Ready with minimal empty state.
        const self = {
          uuid: msg.uuid,
          name: msg.name,
        };
        send(ws, {
          t: 'ready',
          self,
          contacts: [],
          conversations: [],
          groups: [],
          callLog: [],
          limits: {
            maxText: 2000,
            maxImage: 196608,
            maxVideoFps: 30,
            maxAudioFrame: 1275,
            maxVideoFrame: 262144,
            maxJsonFrame: 524288,
            historyPage: 50
          },
          tok: { enabled: false, windows: ['day', 'week', 'month', 'all'] }
        });
        state.authed = true;
        console.log(`[relay] authed ${msg.name} (${msg.uuid})`);
        break;
      }

      case 'ping':
        send(ws, { t: 'pong', id: msg.id });
        break;

      case 'lookup': {
        // TODO: implement user lookup
        send(ws, { t: 'lookupResult', name: msg.name, found: false });
        break;
      }

      default:
        console.log(`[relay] unhandled message type: ${t}`);
        // Keep connection alive; many types still unimplemented.
        break;
    }
  });

  ws.on('close', () => {
    const state = clients.get(ws);
    console.log('[relay] closed', state?.name || '');
    clients.delete(ws);
  });

  ws.on('error', (err) => {
    console.error('[relay] ws error', err.message);
  });
});
