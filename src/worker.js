// MyDrop signaling. Files never pass through here: this only lets browsers find each
// other (same network, remembered devices, 6-character code) and relays SDP/ICE.
//
// One Durable Object ("Hub") holds every open page. Each WebSocket carries an attachment:
//   { id, name, type, net, code, rooms }
// net   = coarse network key from the client IP (same public IP / IPv6 /64 = "same Wi-Fi")
// rooms = hashes of pairing keys this device remembers; two devices sharing a room see each other anywhere.

const MAX_MSG = 64 * 1024;
const ID_RE = /^[0-9a-f]{24}$/;
const CODE_RE = /^[A-Z2-9]{6}$/;
const ROOM_RE = /^[0-9a-f]{32}$/;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      if (!ID_RE.test(url.searchParams.get("id") || "")) return new Response("bad id", { status: 400 });
      try {
        return await env.HUB.get(env.HUB.idFromName("hub")).fetch(req);
      } catch (err) {
        return failure(err);
      }
    }
    // Called by the page only when it can't connect: tells "daily free quota used up" apart from other errors.
    if (url.pathname === "/health") {
      try {
        await env.HUB.get(env.HUB.idFromName("hub")).fetch(new Request(url.origin + "/health"));
        return json({ ok: true });
      } catch (err) {
        return failure(err);
      }
    }
    return env.ASSETS.fetch(req);
  },
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function failure(err) {
  const msg = String(err?.message || err);
  const limit = /exceeded|limit|quota|overloaded/i.test(msg);
  return json({ ok: false, limit, error: msg.slice(0, 200) }, limit ? 429 : 503);
}

function netKey(ip) {
  if (!ip) return "";
  if (!ip.includes(":")) return ip; // IPv4: whole public address (NAT = one home network)
  // IPv6: every device has its own address; group by the /64 prefix instead.
  let [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return full.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, n);

export class Hub {
  constructor(state) {
    this.state = state;
    // Keepalive pings are answered without waking the object.
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    const id = url.searchParams.get("id");
    // Same id again (reload / reconnect): the new socket wins.
    for (const ws of this.state.getWebSockets(id)) {
      try { ws.close(4000, "replaced"); } catch {}
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server, [id]);
    server.serializeAttachment({
      id,
      name: "อุปกรณ์",
      type: "desktop",
      net: netKey(req.headers.get("CF-Connecting-IP") || ""),
      code: null,
      rooms: [],
      ready: false,
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  sockets() {
    const out = [];
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && ws.readyState === 1) out.push({ ws, a });
    }
    return out;
  }

  find(id) {
    for (const ws of this.state.getWebSockets(id)) {
      if (ws.readyState === 1) return { ws, a: ws.deserializeAttachment() };
    }
    return null;
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  // Tell every page which devices it can see right now.
  broadcastPeers() {
    const all = this.sockets().filter((s) => s.a.ready);
    for (const me of all) {
      const peers = [];
      for (const o of all) {
        if (o.a.id === me.a.id) continue;
        const lan = !!me.a.net && me.a.net === o.a.net;
        const rooms = o.a.rooms.filter((r) => me.a.rooms.includes(r));
        if (lan || rooms.length) peers.push({ id: o.a.id, name: o.a.name, type: o.a.type, lan, rooms });
      }
      this.send(me.ws, { t: "peers", peers });
    }
  }

  apply(ws, a, m) {
    if (m.name !== undefined) a.name = clean(m.name, 40) || "อุปกรณ์";
    if (m.type !== undefined) a.type = m.type === "mobile" ? "mobile" : "desktop";
    if (Array.isArray(m.rooms)) a.rooms = m.rooms.filter((r) => ROOM_RE.test(r)).slice(0, 50);
    if (m.code !== undefined) {
      const code = CODE_RE.test(m.code || "") ? m.code : null;
      const taken = code && this.sockets().some((s) => s.a.id !== a.id && s.a.code === code);
      if (taken) this.send(ws, { t: "code-taken", code });
      else a.code = code;
    }
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_MSG) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment();
    if (!a || !m || typeof m !== "object") return;

    switch (m.t) {
      case "hello":
      case "update": {
        this.apply(ws, a, m);
        const first = !a.ready;
        a.ready = true;
        ws.serializeAttachment(a);
        if (first) this.send(ws, { t: "welcome", id: a.id });
        this.broadcastPeers();
        break;
      }
      case "lookup": {
        const code = String(m.code || "").toUpperCase();
        const hit = CODE_RE.test(code) && this.sockets().find((s) => s.a.code === code && s.a.id !== a.id);
        this.send(ws, hit
          ? { t: "lookup", code, id: hit.a.id, name: hit.a.name, type: hit.a.type }
          : { t: "lookup", code, id: null });
        break;
      }
      case "signal": {
        const to = typeof m.to === "string" && this.find(m.to);
        if (!to) { this.send(ws, { t: "gone", id: m.to }); break; }
        this.send(to.ws, { t: "signal", from: a.id, name: a.name, type: a.type, data: m.data });
        break;
      }
      case "bye":
        try { ws.close(1000, "bye"); } catch {}
        this.broadcastPeers();
        break;
    }
  }

  webSocketClose(ws) {
    try { ws.close(); } catch {}
    this.broadcastPeers();
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}
