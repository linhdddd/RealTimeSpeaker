import * as mediasoupClient from 'https://esm.sh/mediasoup-client@3.20.0';
import mqtt from 'https://esm.sh/mqtt@5.15.1';

/* ------------------------------- UI helpers ------------------------------- */
const $ = (id) => document.getElementById(id);
const ui = {
  goLive: $('goLive'), listen: $('listen'), stop: $('stop'),
  dot: $('dot'), msg: $('msg'),
  waveCanvas: $('wave'), srvCanvas: $('srv'),
  latSignal: $('lat-signal'), latNet: $('lat-net'), latJb: $('lat-jb'), latEst: $('lat-est'),
};
function status(text, mode) {
  ui.msg.textContent = text;
  ui.dot.className = 'dot' + (mode ? ' ' + mode : '');
}

/* --------------------------- Signaling (MQTT) ----------------------------- */
/* Topics:
 *   rts/req/<peerId>    -> server   { id, action, data }
 *   rts/res/<peerId>    <- server   { id, data|error }
 *   rts/event/<peerId>  <- server   { event, data }
 *   rts/bye             -> server   "<peerId>"   (Last Will on disconnect)
 */
async function brokerUrl() {
  try {
    const c = await (await fetch('/config.json')).json();
    if (c.mqttWsUrl) return c.mqttWsUrl;
  } catch { /* fall through */ }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.hostname}:9001`;
}

class Signal {
  constructor(url) {
    this.peerId = 'web-' + (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2));
    this.seq = 0;
    this.pending = new Map();
    this.onEvent = () => {};
    this.onServerLevel = () => {};
    this.client = mqtt.connect(url, {
      clientId: this.peerId,
      keepalive: 30,
      reconnectPeriod: 2000,
      will: { topic: 'rts/bye', payload: this.peerId, qos: 1 },
    });
    this.ready = new Promise((res, rej) => {
      this.client.on('connect', () => {
        this.client.subscribe(
          [`rts/res/${this.peerId}`, `rts/event/${this.peerId}`, 'rts/level'],
          { qos: 0 },
          (err) => (err ? rej(err) : res()),
        );
      });
      this.client.on('error', rej);
    });
    this.client.on('message', (topic, payload) => {
      const m = JSON.parse(payload.toString());
      if (topic === 'rts/level') return this.onServerLevel(m);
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
      // LWT only fires on an *ungraceful* drop; on a clean close we must tell
      // the server ourselves so it releases our transports.
      this.client.publish('rts/bye', this.peerId, { qos: 1 }, () => this.client.end(true));
    } catch { /* noop */ }
  }
}

/* --------------------------------- State ---------------------------------- */
let signal, device, sendTransport, recvTransport;
let localStream, producer;
const consumers = new Map();
let audioCtx, waveRAF, latencyTimer;
let analyser, waveBuf;            // client-side time-domain waveform
const srvHistory = [];           // server-reported dBov over time
const SRV_HISTORY = 240;

async function loadDevice() {
  signal = new Signal(await brokerUrl());
  await signal.ready;
  device = new mediasoupClient.Device();
  const routerRtpCapabilities = await signal.request('getRouterRtpCapabilities');
  await device.load({ routerRtpCapabilities });
}

async function makeTransport(direction) {
  const params = await signal.request('createTransport', { direction });
  const transport = direction === 'send'
    ? device.createSendTransport(params)
    : device.createRecvTransport(params);

  transport.on('connect', ({ dtlsParameters }, ok, fail) => {
    signal.request('connectTransport', { transportId: transport.id, dtlsParameters })
      .then(ok).catch(fail);
  });

  if (direction === 'send') {
    transport.on('produce', ({ kind, rtpParameters }, ok, fail) => {
      signal.request('produce', { transportId: transport.id, kind, rtpParameters })
        .then(({ id }) => ok({ id })).catch(fail);
    });
  }
  return transport;
}

/* ------------------------------- Broadcaster ------------------------------ */
async function goLive() {
  ui.goLive.disabled = ui.listen.disabled = true;
  status('Đang lấy quyền micro…');
  await loadDevice();

  localStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 2,
      sampleRate: 48000,
    },
  });

  sendTransport = await makeTransport('send');
  const track = localStream.getAudioTracks()[0];
  producer = await sendTransport.produce({
    track,
    codecOptions: { opusStereo: true, opusFec: true, opusDtx: true, opusMaxAverageBitrate: 128000 },
  });

  signal.onServerLevel = pushServerLevel;
  attachWaveform(localStream);
  startLatency('send');
  ui.stop.disabled = false;
  status('🔴 ĐANG PHÁT — người nghe có thể vào ngay.', 'rec');
}

/* -------------------------------- Listener -------------------------------- */
async function listen() {
  ui.goLive.disabled = ui.listen.disabled = true;
  status('Đang kết nối…');
  await loadDevice();
  recvTransport = await makeTransport('recv');
  signal.onServerLevel = pushServerLevel;
  startWaveLoop();           // server graph animates even before audio arrives
  startLatency('recv');

  signal.onEvent = (event, data) => {
    if (event === 'newProducer') consume(data.producerId);
    if (event === 'consumerClosed') removeConsumer(data.consumerId);
  };

  const existing = await signal.request('getProducers');
  for (const { producerId } of existing) await consume(producerId);

  ui.stop.disabled = false;
  status(existing.length
    ? '🟢 Đang nghe stream trực tiếp.'
    : '🟢 Đã kết nối — chờ broadcaster phát…', 'on');
}

async function consume(producerId) {
  if (!recvTransport) return;
  const params = await signal.request('consume', {
    transportId: recvTransport.id,
    producerId,
    rtpCapabilities: device.rtpCapabilities,
  });
  const consumer = await recvTransport.consume(params);
  consumers.set(consumer.id, consumer);

  const stream = new MediaStream([consumer.track]);
  const audio = new Audio();
  audio.srcObject = stream;
  audio.autoplay = true;
  audio.playsInline = true;
  await audio.play().catch(() => status('Bấm vào trang để cho phép phát âm thanh.'));
  consumer._audio = audio;

  await signal.request('resumeConsumer', { consumerId: consumer.id });
  attachWaveform(stream);    // real-time waveform of the received audio
  status('🟢 Đang nghe stream trực tiếp.', 'on');
}

function removeConsumer(consumerId) {
  const c = consumers.get(consumerId);
  if (!c) return;
  c._audio && (c._audio.srcObject = null);
  c.close();
  consumers.delete(consumerId);
  if (consumers.size === 0) status('🟢 Broadcaster đã dừng — chờ stream mới…', 'on');
}

/* ----------------------- Client real-time waveform ------------------------ */
function attachWaveform(stream) {
  audioCtx ||= new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const src = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;            // time-domain window
  src.connect(analyser);
  waveBuf = new Uint8Array(analyser.fftSize);
  startWaveLoop();
}

function startWaveLoop() {
  const cv = ui.waveCanvas, ctx = cv.getContext('2d');
  const srvCtx = ui.srvCanvas.getContext('2d');
  cancelAnimationFrame(waveRAF);
  const loop = () => {
    drawWaveform(ctx, cv);
    drawServerGraph(srvCtx, ui.srvCanvas);
    waveRAF = requestAnimationFrame(loop);
  };
  loop();
}

function drawWaveform(ctx, cv) {
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#0b1018';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#1f2937';
  ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
  if (!analyser) return;
  analyser.getByteTimeDomainData(waveBuf);
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#22c55e';
  ctx.beginPath();
  const step = waveBuf.length / w;
  for (let x = 0; x < w; x++) {
    const v = waveBuf[Math.floor(x * step)] / 128 - 1; // -1..1
    const y = h / 2 + v * (h / 2) * 0.95;
    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function drawServerGraph(ctx, cv) {
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#0b1018';
  ctx.fillRect(0, 0, w, h);
  const barW = w / SRV_HISTORY;
  for (let i = 0; i < srvHistory.length; i++) {
    const dbov = srvHistory[i];                 // -90..0 (0 = loudest)
    const norm = Math.max(0, Math.min(1, (dbov + 90) / 90));
    const bh = norm * h;
    ctx.fillStyle = norm > 0.85 ? '#ef4444' : norm > 0.5 ? '#eab308' : '#38bdf8';
    ctx.fillRect(i * barW, h - bh, Math.max(1, barW - 0.5), bh);
  }
}

function pushServerLevel(msg) {
  // Take the loudest producer the server saw this tick (-90 => silence).
  const dbov = msg.levels.length ? Math.max(...msg.levels.map((l) => l.dbov)) : -90;
  srvHistory.push(dbov);
  while (srvHistory.length > SRV_HISTORY) srvHistory.shift();
}

/* ------------------------------- Latency ---------------------------------- */
function startLatency(role) {
  clearInterval(latencyTimer);
  const tick = async () => {
    // 1) Signaling RTT over MQTT (broker round-trip).
    try {
      const t0 = performance.now();
      await signal.request('ping', { t: t0 });
      ui.latSignal.textContent = Math.round(performance.now() - t0) + ' ms';
    } catch { /* ignore */ }

    // 2) Media stats from the WebRTC transport.
    const transport = role === 'send' ? sendTransport : recvTransport;
    if (!transport) return;
    try {
      const { rtt, jb } = await readStats(transport);
      ui.latNet.textContent = rtt == null ? '—' : Math.round(rtt) + ' ms';
      ui.latJb.textContent = jb == null ? '—' : Math.round(jb) + ' ms';
      // Estimated one-way audio latency for the listener: network/2 + jitter buffer.
      if (role === 'recv' && rtt != null && jb != null) {
        ui.latEst.textContent = '≈ ' + Math.round(rtt / 2 + jb) + ' ms';
      } else if (role === 'send') {
        ui.latEst.textContent = '(phía phát)';
      }
    } catch { /* ignore */ }
  };
  tick();
  latencyTimer = setInterval(tick, 1000);
}

async function readStats(transport) {
  const report = await transport.getStats();
  let rtt = null, jb = null, pair = null;
  report.forEach((s) => {
    if (s.type === 'candidate-pair' && s.currentRoundTripTime != null) {
      if (!pair || s.nominated || s.selected) { pair = s; rtt = s.currentRoundTripTime * 1000; }
    }
    if (s.type === 'inbound-rtp' && s.kind === 'audio' &&
        s.jitterBufferDelay != null && s.jitterBufferEmittedCount) {
      jb = (s.jitterBufferDelay / s.jitterBufferEmittedCount) * 1000;
    }
  });
  return { rtt, jb };
}

/* --------------------------------- Stop ----------------------------------- */
function stop() {
  cancelAnimationFrame(waveRAF);
  clearInterval(latencyTimer);
  analyser = null;
  srvHistory.length = 0;
  ui.latSignal.textContent = ui.latNet.textContent = ui.latJb.textContent = ui.latEst.textContent = '—';
  producer?.close();
  for (const c of consumers.values()) { c._audio && (c._audio.srcObject = null); c.close(); }
  consumers.clear();
  localStream?.getTracks().forEach((t) => t.stop());
  sendTransport?.close(); recvTransport?.close();
  signal?.close();
  producer = sendTransport = recvTransport = localStream = null;
  ui.goLive.disabled = ui.listen.disabled = false;
  ui.stop.disabled = true;
  status('Đã dừng.');
}

ui.goLive.onclick = () => goLive().catch((e) => { status('Lỗi: ' + e.message); ui.goLive.disabled = ui.listen.disabled = false; });
ui.listen.onclick = () => listen().catch((e) => { status('Lỗi: ' + e.message); ui.goLive.disabled = ui.listen.disabled = false; });
ui.stop.onclick = stop;
