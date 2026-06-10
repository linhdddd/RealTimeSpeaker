import mqtt from 'mqtt';

const MQTT_URL = process.env.MQTT_URL ?? 'mqtt://localhost:1883';

let client;
let handlers = { onRequest: () => {}, onBye: () => {} };

export function setHandlers(h) { handlers = { ...handlers, ...h }; }

export function start() {
  client = mqtt.connect(MQTT_URL, {
    clientId: `rts-sfu-${process.pid}`,
    reconnectPeriod: 2000,
    keepalive: 30,
  });
  client.on('connect', () => {
    console.log(`MQTT connected: ${MQTT_URL}`);
    client.subscribe(['rts/req/+', 'rts/bye'], { qos: 1 });
    // Tell any already-connected speakers to re-register (recover after a
    // server restart, when our in-memory registry is empty).
    client.publish('rts/hello', JSON.stringify({ t: Date.now() }), { qos: 1 });
  });
  client.on('reconnect', () => console.log('MQTT reconnecting…'));
  client.on('error', (e) => console.error('MQTT error:', e.message));
  client.on('message', (topic, payload) => {
    if (topic === 'rts/bye') return handlers.onBye(payload.toString());
    const peerId = topic.slice('rts/req/'.length); // rts/req/<peerId>
    let msg;
    try { msg = JSON.parse(payload.toString()); } catch { return; }
    handlers.onRequest(peerId, msg);
  });
}

/* publish helpers ---------------------------------------------------------- */
export const reply = (peerId, id, data) =>
  client?.publish(`rts/res/${peerId}`, JSON.stringify({ id, data }), { qos: 1 });
export const replyErr = (peerId, id, error) =>
  client?.publish(`rts/res/${peerId}`, JSON.stringify({ id, error: String(error?.message || error) }), { qos: 1 });
export const publishEvent = (peerId, event, data) =>
  client?.publish(`rts/event/${peerId}`, JSON.stringify({ event, data }), { qos: 1 });
export const publishAdmin = (data) =>
  client?.publish('rts/admin', JSON.stringify(data), { qos: 0 });
export const publishLevel = (data) =>
  client?.publish('rts/level', JSON.stringify(data), { qos: 0 });
