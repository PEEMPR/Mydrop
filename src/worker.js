// Signaling only: relays SDP/ICE between 2 peers in a room. Files never pass through here.
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const code = url.searchParams.get("code") || "";
      if (!/^\d{6}$/.test(code)) return new Response("bad code", { status: 400 });
      return env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};

export class Room {
  constructor(state) {
    this.state = state;
  }

  async fetch(req) {
    if (req.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    if (this.state.getWebSockets().length >= 2) {
      return new Response("room full", { status: 409 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    for (const ws of this.state.getWebSockets()) {
      if (ws !== server) ws.send(JSON.stringify({ type: "peer-joined" }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > 64 * 1024) return;
    for (const other of this.state.getWebSockets()) {
      if (other !== ws) other.send(msg);
    }
  }

  webSocketClose(ws) {
    for (const other of this.state.getWebSockets()) {
      if (other !== ws) other.send(JSON.stringify({ type: "peer-left" }));
    }
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}
