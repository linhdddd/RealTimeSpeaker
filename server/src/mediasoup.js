import * as mediasoup from 'mediasoup';
import { config, getWebRtcTransportOptions, announcedAddresses } from './config.js';

const workers = [];
let nextWorkerIdx = 0;
let router;
let audioLevelObserver;

function getWorker() {
  const w = workers[nextWorkerIdx];
  nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
  return w;
}

/**
 * Boot workers + the single broadcast router and its audio-level observer.
 * @param {(levels: {producerId:string, dbov:number}[]) => void} onVolumes
 */
export async function init(onVolumes) {
  for (let i = 0; i < config.mediasoup.numWorkers; i++) {
    const worker = await mediasoup.createWorker(config.mediasoup.worker);
    worker.on('died', () => {
      console.error(`mediasoup worker ${worker.pid} died, exiting in 2s`);
      setTimeout(() => process.exit(1), 2000);
    });
    workers.push(worker);
    console.log(`mediasoup worker created pid=${worker.pid}`);
  }

  router = await getWorker().createRouter({ mediaCodecs: config.mediasoup.router.mediaCodecs });

  audioLevelObserver = await router.createAudioLevelObserver({ maxEntries: 16, threshold: -90, interval: 200 });
  audioLevelObserver.on('volumes', (vs) =>
    onVolumes(vs.map(({ producer, volume }) => ({ producerId: producer.id, dbov: volume }))));
  audioLevelObserver.on('silence', () => onVolumes([]));

  console.log('router ready, rtpCapabilities loaded');
}

export function getRouter() { return router; }
export function getAudioLevelObserver() { return audioLevelObserver; }

/** WebRTC transport for browsers (admin source + web speakers). */
export async function createWebRtcTransport() {
  const transport = await router.createWebRtcTransport(getWebRtcTransportOptions());
  return {
    transport,
    params: {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
    },
  };
}

/**
 * Plain RTP transport for embedded speakers (no ICE/DTLS/SRTP). Uses **comedia**:
 * the speaker sends a packet first so the server learns its address — this
 * traverses NAT (the server never has to reach the speaker directly), which is
 * required when the device sits behind a router on the public internet.
 */
export async function createPlainTransport() {
  return router.createPlainTransport({
    listenInfo: {
      protocol: 'udp',
      ip: process.env.LISTEN_IP || '0.0.0.0',
      announcedAddress: announcedAddresses()[0],
    },
    rtcpMux: true,    // single port for RTP+RTCP
    comedia: true,    // latch onto the speaker's source address from its first packet
    enableSrtp: false,
  });
}
