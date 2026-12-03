// Live updates over WebSockets (the "ws" package), at /ws.
import { WebSocketServer } from 'ws';
import { originAllowed, userFromRequest } from './security.js';
import { getState } from './user-state.js';

const sockets = new Map(); // userId -> Set<WebSocket>

export function attachRealtime(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const reject = (code, text) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (pathname !== '/ws') return reject(404, 'Not Found');
    // Browsers always send Origin on WebSockets: refuse other websites.
    if (!originAllowed(req, req.headers.origin)) return reject(403, 'Forbidden');
    const user = userFromRequest(req);
    if (!user) return reject(401, 'Unauthorized');
    // Unverified users may connect (they get told live when their email is confirmed); banned users may not.
    if (getState(user.id).banned) return reject(403, 'Forbidden');

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.userId = user.id;
      ws.isAlive = true;
      if (!sockets.has(user.id)) sockets.set(user.id, new Set());
      sockets.get(user.id).add(ws);

      ws.on('message', (data) => {
        if (data.toString() === 'ping') ws.send('pong');
      });
      ws.on('pong', () => (ws.isAlive = true));
      ws.on('close', () => {
        const set = sockets.get(user.id);
        set?.delete(ws);
        if (set && !set.size) sockets.delete(user.id);
      });
      ws.on('error', () => ws.terminate());
    });
  });

  // Drop connections that died without saying goodbye (laptop closed, network lost...).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);
  wss.on('close', () => clearInterval(heartbeat));
  return wss;
}

export function notify(userIds, event) {
  const payload = JSON.stringify(event);
  for (const id of new Set(userIds)) {
    for (const ws of sockets.get(id) || []) {
      if (ws.readyState === ws.OPEN) ws.send(payload);
    }
  }
}

// 4001 = logged out / account deleted, 4003 = banned.
export function disconnectUser(userId, code = 4001, reason = 'Logged out') {
  for (const ws of sockets.get(userId) || []) ws.close(code, reason);
}
