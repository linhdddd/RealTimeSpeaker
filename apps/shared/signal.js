import mqtt from 'https://esm.sh/mqtt@5.15.1';

/** Resolve the broker WebSocket URL (server-provided or host fallback). */
export async function brokerUrl() {
  try {
    const c = await (await fetch('/config.json')).json();
    if (c.mqttWsUrl) return c.mqttWsUrl;
  } catch { /* fall through */ }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.hostname}:9001`;
}

/**
 * MQTT signaling client shared by the admin console and web speakers.
 * Topics: rts/req/<id> -> rts/res/<id>, server push on rts/event/<id>,
 * shared rts/level (source audio level) and rts/admin (registry updates).
 */
export class Signal {
  constructor(url, { peerId } = {}) {
    this.peerId = peerId || ('web-' + (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)));
    this.seq = 0;
    this.pending = new Map();
    this.onEvent = () => {};
    this.onLevel = () => {};
    this.onAdmin = () => {};
    this.client = mqtt.connect(url, {
      clientId: this.peerId,
      keepalive: 30,
      reconnectPeriod: 2000,
      will: { topic: 'rts/bye', payload: this.peerId, qos: 1 },
    });
    this.ready = new Promise((res, rej) => {
      this.client.on('connect', () => {
        this.client.subscribe(
          [`rts/res/${this.peerId}`, `rts/event/${this.peerId}`, 'rts/level', 'rts/admin'],
          { qos: 0 },
          (err) => (err ? rej(err) : res()),
        );
      });
      this.client.on('error', rej);
    });
    this.client.on('message', (topic, payload) => {
      const m = JSON.parse(payload.toString());
      if (topic === 'rts/level') return this.onLevel(m);
      if (topic === 'rts/admin') return this.onAdmin(m);
      if (topic === `rts/event/${this.peerId}`) return this.onEvent(m.event, m.data);
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      m.error ? p.rej(new Error(m.error)) : p.res(m.data);
    });
  }

  request(action, data) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.client.publish(`rts/req/${this.peerId}`, JSON.stringify({ id, action, data }), { qos: 1 });
    });
  }

  close() {
    try {
      this.client.publish('rts/bye', this.peerId, { qos: 1 }, () => this.client.end(true));
    } catch { /* noop */ }
  }
}
