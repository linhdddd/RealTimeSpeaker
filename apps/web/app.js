import * as mediasoupClient from 'https://esm.sh/mediasoup-client@3.20.0';
import { Signal, brokerUrl } from '/shared/signal.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const name = params.get('name') || 'Loa-' + Math.random().toString(36).slice(2, 6);
$('name').textContent = name;

function status(text, live) {
  $('msg').textContent = text;
  $('state').textContent = live ? '🔊' : '🔇';
  $('state').classList.toggle('live', !!live);
}

let signal, device, recvTransport, audioCtx, player;
let connected = false, paused = false;
let meterRAF, statsTimer;
const consumers = new Map();

/* ----------------------- connect / disconnect ----------------------------- */
// Manual join. The button tap is the user gesture that unlocks audio on iOS:
// we create + play() the <audio> element here so later playback is allowed.
async function connect() {
  $('connect').disabled = true;
  status('Đang kết nối…');

  // iOS Safari only plays WebRTC audio through a real <audio> element (NOT Web
  // Audio). Create and "unlock" it inside this gesture.
  player = new Audio();
  player.autoplay = true;
  player.playsInline = true;
  player.muted = false;
  player.play().catch(() => {});             // primes the element on iOS

  audioCtx = new AudioContext();             // for the level meter only
  audioCtx.resume().catch(() => {});

  signal = new Signal(await brokerUrl());
  await signal.ready;
  device = new mediasoupClient.Device();
  await device.load({ routerRtpCapabilities: await signal.request('getRouterRtpCapabilities') });

  // Set up the recv transport + event handler BEFORE registering: the server
  // reprovisions on register and may push 'play' immediately (broadcast-all),
  // so the handler must already be armed or the first play event is lost.
  recvTransport = await makeRecvTransport();
  signal.onEvent = (event, data) => {
    if (event === 'play') play(data.producerId).catch((e) => status('Lỗi phát: ' + e.message));
    if (event === 'stop') stopAll();
  };
  await signal.request('register', { name, kind: 'web' });

  connected = true;
  $('connect').disabled = false;
  $('connect').textContent = '■ Ngắt';
  $('connect').classList.add('on');
  status('Đã kết nối — chờ phát…');
  startStats();
}

function disconnect() {
  stopAll();
  clearInterval(statsTimer);
  signal?.close();
  try { recvTransport?.close(); } catch { /* noop */ }
  try { audioCtx?.close(); } catch { /* noop */ }
  if (player) { player.srcObject = null; player = null; }
  signal = recvTransport = audioCtx = null;
  connected = false;
  $('connect').textContent = '▶ Kết nối & Nghe';
  $('connect').classList.remove('on');
  resetStats();
  status('Đã ngắt.');
}

async function makeRecvTransport() {
  const p = await signal.request('createTransport', {});
  const transport = device.createRecvTransport(p);
  transport.on('connect', ({ dtlsParameters }, ok, fail) => {
    signal.request('connectTransport', { transportId: transport.id, dtlsParameters }).then(ok).catch(fail);
  });
  return transport;
}

/* --------------------------------- play ----------------------------------- */
async function play(producerId) {
  const data = await signal.request('consume', {
    transportId: recvTransport.id, producerId, rtpCapabilities: device.rtpCapabilities,
  });
  const consumer = await recvTransport.consume(data);
  consumers.set(consumer.id, consumer);

  const bufferMs = Number(params.get('buffer') ?? 0);
  try {
    const r = consumer.rtpReceiver;
    if (r) {
      if ('jitterBufferTarget' in r) r.jitterBufferTarget = bufferMs;
      if ('playoutDelayHint' in r) r.playoutDelayHint = bufferMs / 1000;
    }
  } catch { /* unsupported */ }

  // Audible output via the unlocked <audio> element (works on iOS + desktop).
  const stream = new MediaStream([consumer.track]);
  consumer._stream = stream;
  player.srcObject = stream;
  player.muted = paused;
  await player.play().catch(() => {});

  await signal.request('resumeConsumer', { consumerId: consumer.id });
  meter(stream);  // best-effort visual meter (may stay flat on iOS)
  status(paused ? 'Đã tạm dừng' : 'Đang phát trực tiếp', !paused);
}

function stopAll() {
  cancelAnimationFrame(meterRAF);
  $('meter').style.width = '0%';
  if (player) player.srcObject = null;
  for (const c of consumers.values()) c.close();
  consumers.clear();
  if (connected) status('Đã dừng — chờ phát…');
}

/* --------------------------- pause / continue ----------------------------- */
$('toggle') && ($('toggle').onclick = () => {
  paused = !paused;
  if (player) player.muted = paused;
  $('toggle').classList.toggle('paused', paused);
  $('toggle').textContent = paused ? '▶ Tiếp tục' : '⏸ Dừng';
  status(paused ? 'Đã tạm dừng' : (consumers.size ? 'Đang phát trực tiếp' : 'Chờ phát…'), !paused && consumers.size > 0);
});

/* ------------------------------- meter ------------------------------------ */
function meter(stream) {
  let src;
  try { src = audioCtx.createMediaStreamSource(stream); } catch { return; }
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  src.connect(analyser);   // analyser only; output goes via the <audio> element
  const buf = new Uint8Array(analyser.frequencyBinCount);
  cancelAnimationFrame(meterRAF);
  const loop = () => {
    analyser.getByteFrequencyData(buf);
    const avg = buf.reduce((a, b) => a + b, 0) / buf.length;
    $('meter').style.width = Math.min(100, avg * 1.5) + '%';
    meterRAF = requestAnimationFrame(loop);
  };
  loop();
}

/* ------------------------------- stats ------------------------------------ */
function resetStats() {
  for (const id of ['codec', 'delay', 'jitter', 'rtt', 'loss', 'bitrate', 'pkts'])
    $('st-' + id) && ($('st-' + id).textContent = '—');
}

function startStats() {
  clearInterval(statsTimer);
  let prev = null;
  statsTimer = setInterval(async () => {
    if (!recvTransport) return;
    try {
      const report = await recvTransport.getStats();
      let inbound = null, codec = null, rtt = null;
      const codecs = new Map();
      report.forEach((s) => {
        if (s.type === 'codec') codecs.set(s.id, s);
        if (s.type === 'inbound-rtp' && s.kind === 'audio') inbound = s;
        if (s.type === 'candidate-pair' && s.currentRoundTripTime != null) rtt = s.currentRoundTripTime * 1000;
      });
      if (rtt != null) set('rtt', Math.round(rtt) + ' ms');
      if (!inbound) return;
      if (inbound.codecId && codecs.has(inbound.codecId)) codec = codecs.get(inbound.codecId);
      if (codec) set('codec', `${(codec.mimeType || '').replace('audio/', '')} · ${codec.clockRate}Hz · ${codec.channels || 1}ch · PT ${codec.payloadType}`);
      if (inbound.jitter != null) set('jitter', Math.round(inbound.jitter * 1000) + ' ms');

      const now = performance.now();
      if (prev) {
        const dt = (now - prev.ts) / 1000;
        const dCount = inbound.jitterBufferEmittedCount - prev.jbCount;
        if (dCount > 0) set('delay', Math.round(((inbound.jitterBufferDelay - prev.jbDelay) / dCount) * 1000) + ' ms');
        if (dt > 0) set('bitrate', (((inbound.bytesReceived - prev.bytes) * 8) / dt / 1000).toFixed(0) + ' kbps');
        const dLost = inbound.packetsLost - prev.lost, dRecv = inbound.packetsReceived - prev.recv;
        const denom = dLost + dRecv;
        set('loss', `${inbound.packetsLost} (${(denom > 0 ? (dLost / denom) * 100 : 0).toFixed(1)}%)`);
      }
      set('pkts', String(inbound.packetsReceived ?? '—'));
      prev = {
        ts: now, bytes: inbound.bytesReceived ?? 0, lost: inbound.packetsLost ?? 0,
        recv: inbound.packetsReceived ?? 0, jbDelay: inbound.jitterBufferDelay ?? 0,
        jbCount: inbound.jitterBufferEmittedCount ?? 0,
      };
    } catch { /* noop */ }
  }, 1000);
}
function set(id, v) { const el = $('st-' + id); if (el) el.textContent = v; }

$('connect').onclick = () => {
  if (connected) return disconnect();
  connect().catch((e) => { status('Lỗi: ' + e.message); $('connect').disabled = false; });
};
