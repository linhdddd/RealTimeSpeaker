import os from 'node:os';

const env = (k, def) => process.env[k] ?? def;

export const config = {
  // HTTP port (serves the static test client + /config.json + /health)
  port: Number(env('PORT', 3000)),

  mediasoup: {
    // One worker is plenty for audio-only broadcast on a single core.
    numWorkers: Number(env('MEDIASOUP_WORKERS', 1)),

    worker: {
      rtcMinPort: Number(env('RTC_MIN_PORT', 40000)),
      rtcMaxPort: Number(env('RTC_MAX_PORT', 40200)),
      logLevel: env('MEDIASOUP_LOG_LEVEL', 'warn'),
      logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
    },

    // Audio-only: a single Opus codec, FEC + DTX friendly.
    router: {
      mediaCodecs: [
        {
          kind: 'audio',
          mimeType: 'audio/opus',
          clockRate: 48000,
          channels: 2,
          parameters: {
            useinbandfec: 1,
            usedtx: 1,
            'sprop-stereo': 1,
            stereo: 1,
            maxaveragebitrate: 128000,
            maxplaybackrate: 48000,
            minptime: 10,
          },
        },
      ],
    },
  },
};

/* -------------------------------------------------------------------------- */
/* ICE candidate auto-discovery                                               */
/* -------------------------------------------------------------------------- */
/*
 * We don't hardcode one address. Instead we announce EVERY plausible address
 * as a separate ICE candidate and let the browser's ICE agent pick whichever
 * actually connects (LAN / public / tunnel). Sources, in order:
 *
 *   1. ANNOUNCED_IPS / ANNOUNCED_IP  — comma list (LAN injected by start.sh,
 *                                       public IP appended at runtime, tunnel/manual)
 *   2. local non-internal interfaces — only if ANNOUNCE_LOCAL_INTERFACES=true
 *                                       (off by default: inside a bridged
 *                                        container these are useless 172.x IPs)
 *   3. 127.0.0.1                     — last-resort fallback
 *
 * Read fresh each call so a public IP discovered at startup is picked up.
 */
export function announcedAddresses() {
  const set = new Set();

  const explicit = (process.env.ANNOUNCED_IPS ?? process.env.ANNOUNCED_IP ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  explicit.forEach((a) => set.add(a));

  if (env('ANNOUNCE_LOCAL_INTERFACES', 'false') === 'true') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list ?? []) {
        if (ni.family === 'IPv4' && !ni.internal) set.add(ni.address);
      }
    }
  }

  if (set.size === 0) set.add('127.0.0.1');
  return [...set];
}

export function getWebRtcTransportOptions() {
  const ip = env('LISTEN_IP', '0.0.0.0');
  const portRange = {
    min: Number(env('RTC_MIN_PORT', 40000)),
    max: Number(env('RTC_MAX_PORT', 40200)),
  };

  // One listenInfo per (address × protocol) => one ICE candidate each.
  const listenInfos = [];
  for (const announcedAddress of announcedAddresses()) {
    for (const protocol of ['udp', 'tcp']) {
      listenInfos.push({ protocol, ip, announcedAddress, portRange });
    }
  }

  return {
    listenInfos,
    enableUdp: true,
    enableTcp: true,
    preferUdp: true, // UDP first for lowest latency
    initialAvailableOutgoingBitrate: 200000,
  };
}
