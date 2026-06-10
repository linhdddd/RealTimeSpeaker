import { publishAdmin } from './mqtt.js';

/**
 * Registry of speakers (web + embedded) that have registered with the server.
 * Web speakers are ephemeral (removed on disconnect); embedded speakers persist
 * as 'offline' so the operator still sees configured devices.
 */
const speakers = new Map(); // id -> speaker

export function snapshot() {
  return [...speakers.values()].map((s) => ({
    id: s.id, name: s.name, kind: s.kind, status: s.status,
    playing: !!s.playing, dbov: s.dbov ?? -90,
  }));
}

export function announce() { publishAdmin({ type: 'speakers', speakers: snapshot() }); }

export function register(id, { name, kind, ip, rtpPort } = {}) {
  const s = speakers.get(id) || { id };
  s.name = name || s.name || id.slice(0, 8);
  s.kind = kind || s.kind || 'web';
  s.status = 'online';
  s.lastSeen = Date.now();
  if (ip) s.ip = ip;
  if (rtpPort) s.rtpPort = Number(rtpPort);
  speakers.set(id, s);
  announce();
  return s;
}

export const get = (id) => speakers.get(id);
export const all = () => [...speakers.values()];
export const online = () => [...speakers.values()].filter((s) => s.status === 'online');

export function markOffline(id) {
  const s = speakers.get(id);
  if (!s) return null;
  s.status = 'offline';
  s.playing = false;
  announce();
  return s;
}

export function remove(id) { if (speakers.delete(id)) announce(); }

export function setPlaying(id, playing) {
  const s = speakers.get(id);
  if (s && s.playing !== playing) { s.playing = playing; announce(); }
}

export function setLevel(id, dbov) {
  const s = speakers.get(id);
  if (s) s.dbov = dbov; // not announced per tick (too chatty); admin reads on next change
}
