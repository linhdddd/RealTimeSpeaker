import * as ms from './mediasoup.js';
import * as mqtt from './mqtt.js';
import * as signaling from './signaling.js';
import { createHttpServer } from './http.js';
import { config, announcedAddresses } from './config.js';

/* Public IP auto-discovery — best-effort, adds an "internet" ICE candidate.   */
async function detectPublicIp() {
  if (process.env.DETECT_PUBLIC_IP === 'false') return;
  const services = ['https://api.ipify.org', 'https://ifconfig.me/ip', 'https://icanhazip.com'];
  for (const url of services) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 3000);
      const ip = (await (await fetch(url, { signal: ctl.signal })).text()).trim();
      clearTimeout(t);
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        const cur = process.env.ANNOUNCED_IPS ?? process.env.ANNOUNCED_IP ?? '';
        if (!cur.split(',').map((s) => s.trim()).includes(ip)) {
          process.env.ANNOUNCED_IPS = [cur, ip].filter(Boolean).join(',');
        }
        console.log(`public IP candidate: ${ip}`);
        return;
      }
    } catch { /* try next */ }
  }
  console.log('public IP detection skipped');
}

async function main() {
  // Source audio level (dBov) → clients on rts/level for the admin waveform.
  await ms.init((levels) => mqtt.publishLevel({ levels, t: Date.now() }));
  await detectPublicIp();
  mqtt.start();
  signaling.init();

  const server = createHttpServer();
  server.listen(config.port, () => {
    console.log(`\n  RealTimeSpeaker SERVER (control plane + SFU)`);
    console.log(`  Admin console : http://localhost:${config.port}/admin`);
    console.log(`  Web speaker   : http://localhost:${config.port}/`);
    console.log(`  RTC ports     : ${config.mediasoup.worker.rtcMinPort}-${config.mediasoup.worker.rtcMaxPort} (udp/tcp)`);
    console.log(`  ICE candidates announced:`);
    for (const a of announcedAddresses()) console.log(`    - ${a}`);
    console.log('');
  });
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
