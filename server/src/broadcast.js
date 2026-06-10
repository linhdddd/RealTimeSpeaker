import { getRouter, createPlainTransport } from './mediasoup.js';
import { announcedAddresses } from './config.js';
import * as registry from './registry.js';
import { publishEvent, publishAdmin } from './mqtt.js';

/**
 * Broadcast state: a single source producer (from the admin console) fanned out
 * to the targeted speakers. Targeting decides which speakers get a consumer.
 */
const state = {
  sourcePeerId: null,
  producer: null,
  target: { mode: 'all', ids: new Set() }, // mode: 'all' | 'selected'
};

export function getState() {
  return {
    live: !!state.producer,
    sourcePeerId: state.sourcePeerId,
    mode: state.target.mode,
    ids: [...state.target.ids],
  };
}

function announceState() { publishAdmin({ type: 'broadcast', broadcast: getState() }); }

export async function setSource(peerId, producer) {
  // Reset any speakers playing the previous source, then switch.
  await stopAll();
  state.sourcePeerId = peerId;
  state.producer = producer;
  producer.on('transportclose', () => { clearSource(); });
  announceState();
  await reprovision();
}

export async function clearSource() {
  await stopAll();
  state.producer = null;
  state.sourcePeerId = null;
  announceState();
}

export async function setTarget(mode, ids) {
  state.target.mode = mode === 'selected' ? 'selected' : 'all';
  state.target.ids = new Set(ids || []);
  announceState();
  await reprovision();
}

function isTargeted(s) {
  return state.target.mode === 'all' ? true : state.target.ids.has(s.id);
}

/** Reconcile every online speaker's playing state with the current target. */
export async function reprovision() {
  for (const s of registry.online()) {
    const want = !!state.producer && isTargeted(s);
    if (want && !s.playing) await startSpeaker(s);
    else if (!want && s.playing) await stopSpeaker(s);
  }
}

async function stopAll() {
  for (const s of registry.online()) if (s.playing) await stopSpeaker(s);
}

async function startSpeaker(s) {
  try {
    if (s.kind === 'embedded') await startEmbedded(s);
    else startWeb(s);
    registry.setPlaying(s.id, true);
  } catch (err) {
    console.error(`startSpeaker ${s.id} failed:`, err.message);
  }
}

async function stopSpeaker(s) {
  if (s.kind === 'embedded') await stopEmbedded(s);
  else stopWeb(s);
  registry.setPlaying(s.id, false);
}

/* web: browser drives the WebRTC consume; we just command play/stop ---------- */
function startWeb(s) { publishEvent(s.id, 'play', { producerId: state.producer.id }); }
function stopWeb(s) { publishEvent(s.id, 'stop', {}); }

/* embedded: comedia PlainTransport. The speaker punches first (NAT), the server
   latches and streams RTP back. We send it the server ip:port + codec info. */
async function startEmbedded(s) {
  const pt = await createPlainTransport();
  const consumer = await pt.consume({
    producerId: state.producer.id,
    rtpCapabilities: getRouter().rtpCapabilities,
    paused: false,
  });
  s.plainTransport = pt;
  s.consumer = consumer;

  const codec = consumer.rtpParameters.codecs[0];
  const enc = consumer.rtpParameters.encodings[0];
  publishEvent(s.id, 'play', {
    transport: 'plain',
    serverIp: announcedAddresses()[0],
    serverPort: pt.tuple.localPort,     // speaker sends its first packet here
    payloadType: codec.payloadType,
    clockRate: codec.clockRate,
    channels: codec.channels,
    ssrc: enc.ssrc,
  });
}

async function stopEmbedded(s) {
  publishEvent(s.id, 'stop', {});
  try { s.consumer?.close(); } catch { /* noop */ }
  try { s.plainTransport?.close(); } catch { /* noop */ }
  s.consumer = null;
  s.plainTransport = null;
}

/** Cleanup when a speaker disconnects. */
export function onSpeakerGone(s) {
  if (s?.kind === 'embedded') {
    try { s.consumer?.close(); } catch { /* noop */ }
    try { s.plainTransport?.close(); } catch { /* noop */ }
    s.consumer = null;
    s.plainTransport = null;
  }
}
