import * as ms from './mediasoup.js';
import * as registry from './registry.js';
import * as broadcast from './broadcast.js';
import { setHandlers, reply, replyErr } from './mqtt.js';

/**
 * A "peer" is one MQTT connection holding its own mediasoup transports —
 * either the admin console (produces the source) or a web speaker (consumes).
 * Embedded speakers are NOT peers here: they only `register` and the server
 * drives their PlainTransport in broadcast.js.
 */
const peers = new Map(); // peerId -> { id, transports, consumers, producers }

function getPeer(id) {
  let p = peers.get(id);
  if (!p) { p = { id, transports: new Map(), consumers: new Map(), producers: new Map() }; peers.set(id, p); }
  return p;
}

export function init() {
  setHandlers({ onRequest: handleRequest, onBye: handleBye });
}

async function handleRequest(peerId, { id, action, data = {} }) {
  const peer = getPeer(peerId);
  try {
    switch (action) {
      case 'getRouterRtpCapabilities':
        return reply(peerId, id, ms.getRouter().rtpCapabilities);

      case 'register': {
        const s = registry.register(peerId, data);
        await broadcast.reprovision();        // start it if a broadcast is live + targeted
        return reply(peerId, id, { speakerId: s.id, name: s.name, kind: s.kind });
      }

      case 'listSpeakers':
        return reply(peerId, id, { speakers: registry.snapshot(), broadcast: broadcast.getState() });

      case 'setTarget':
        await broadcast.setTarget(data.mode, data.ids);
        return reply(peerId, id, broadcast.getState());

      case 'createTransport': {
        const { transport, params } = await ms.createWebRtcTransport();
        peer.transports.set(transport.id, transport);
        transport.on('dtlsstatechange', (st) => { if (st === 'closed') transport.close(); });
        return reply(peerId, id, params);
      }

      case 'connectTransport': {
        const t = peer.transports.get(data.transportId);
        if (!t) throw new Error('transport not found');
        await t.connect({ dtlsParameters: data.dtlsParameters });
        return reply(peerId, id, { connected: true });
      }

      case 'produce': {
        const t = peer.transports.get(data.transportId);
        if (!t) throw new Error('transport not found');
        const producer = await t.produce({ kind: data.kind, rtpParameters: data.rtpParameters });
        peer.producers.set(producer.id, producer);
        ms.getAudioLevelObserver().addProducer({ producerId: producer.id }).catch(() => {});
        producer.on('transportclose', () => peer.producers.delete(producer.id));
        await broadcast.setSource(peerId, producer);
        console.log(`[*] ${peerId} is now the broadcast source (producer ${producer.id})`);
        return reply(peerId, id, { id: producer.id });
      }

      case 'stopProduce': {
        for (const pr of peer.producers.values()) pr.close();
        peer.producers.clear();
        await broadcast.clearSource();
        return reply(peerId, id, { stopped: true });
      }

      case 'consume': {
        const router = ms.getRouter();
        const { producerId, rtpCapabilities } = data;
        if (!router.canConsume({ producerId, rtpCapabilities })) throw new Error('cannot consume');
        const t = peer.transports.get(data.transportId);
        if (!t) throw new Error('recv transport not found');
        const consumer = await t.consume({ producerId, rtpCapabilities, paused: true });
        peer.consumers.set(consumer.id, consumer);
        consumer.on('transportclose', () => peer.consumers.delete(consumer.id));
        consumer.on('producerclose', () => peer.consumers.delete(consumer.id));
        return reply(peerId, id, {
          id: consumer.id, producerId, kind: consumer.kind, rtpParameters: consumer.rtpParameters,
        });
      }

      case 'resumeConsumer': {
        const c = peer.consumers.get(data.consumerId);
        if (!c) throw new Error('consumer not found');
        await c.resume();
        return reply(peerId, id, { resumed: true });
      }

      case 'ping':
        return reply(peerId, id, { t: data.t });

      default:
        return replyErr(peerId, id, `unknown action: ${action}`);
    }
  } catch (err) {
    console.error(`[!] ${peerId} ${action}:`, err.message);
    return replyErr(peerId, id, err);
  }
}

async function handleBye(peerId) {
  const peer = peers.get(peerId);
  if (peer) {
    for (const t of peer.transports.values()) t.close();
    peers.delete(peerId);
  }
  // If the source left, tear down the broadcast.
  if (broadcast.getState().sourcePeerId === peerId) await broadcast.clearSource();
  // Remove the speaker from the list entirely (web + embedded) so disconnected
  // devices don't linger. They reappear on reconnect (stable id).
  const s = registry.get(peerId);
  if (s) {
    broadcast.onSpeakerGone(s);
    registry.remove(peerId);
  }
}
