import * as mediasoupClient from 'https://esm.sh/mediasoup-client@3.20.0';
import { Signal, brokerUrl } from '/shared/signal.js';

const $ = (id) => document.getElementById(id);

/* --------------------------------- state ---------------------------------- */
let signal, device, sendTransport, producer, localStream;
let gainNode, volume = 1;           // source volume (GainNode), 1 = 100%
let source = 'mic';                 // 'mic' | 'sys'
let mode = 'all';                   // 'all' | 'selected'
const selected = new Set();
let speakers = [];
let analyser, waveBuf, waveRAF, latencyTimer;
const srvHistory = [];
const SRV_HISTORY = 220;

/* ------------------------------ connect ----------------------------------- */
async function main() {
  signal = new Signal(await brokerUrl(), { peerId: 'admin-' + Math.random().toString(36).slice(2, 8) });
  await signal.ready;
  device = new mediasoupClient.Device();
  await device.load({ routerRtpCapabilities: await signal.request('getRouterRtpCapabilities') });

  signal.onAdmin = (m) => {
    if (m.type === 'speakers') { speakers = m.speakers; renderSpeakers(); }
    if (m.type === 'broadcast') reflectBroadcast(m.broadcast);
  };
  signal.onLevel = pushServerLevel;

  const snap = await signal.request('listSpeakers', {});
  speakers = snap.speakers; renderSpeakers();
  reflectBroadcast(snap.broadcast);

  $('dot').classList.add('on');
  $('conn').textContent = 'Đã kết nối';
  startWaveLoop();
  startLatency();
}

/* ------------------------------ source ------------------------------------ */
function setSource(s) {
  source = s;
  $('srcMic').classList.toggle('active', s === 'mic');
  $('srcSys').classList.toggle('active', s === 'sys');
}

async function captureStream() {
  if (source === 'sys') {
    // System / tab audio: getDisplayMedia needs video; we keep only the audio track.
    const ds = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    ds.getVideoTracks().forEach((t) => t.stop());
    if (!ds.getAudioTracks().length) throw new Error('Không có track âm thanh — hãy tick "Chia sẻ âm thanh" khi chọn tab/màn hình.');
    return new MediaStream(ds.getAudioTracks());
  }
  // PA broadcast is one-way: AEC/NS/AGC only add algorithmic delay, so disable
  // them. latency:0 asks the capture stack for its smallest buffer.
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      channelCount: 1, sampleRate: 48000, latency: 0,
    },
  });
}

// Opus: 10ms frames + inband FEC (recovers isolated packet loss over the
// internet — costs ~1 frame of latency). DTX off for continuous PA audio.
const CODEC_OPTS = { opusStereo: false, opusFec: true, opusDtx: false, opusPtime: 10, opusMaxAverageBitrate: 128000 };

async function go() {
  $('go').disabled = true;
  $('srcStatus').textContent = 'Đang lấy nguồn…';
  try {
    localStream = await captureStream();
    sendTransport = await makeSendTransport();

    // Route the captured audio through a GainNode so the operator controls the
    // broadcast volume at the source; produce the gain-adjusted track.
    audioCtx ||= new AudioContext();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    const srcNode = audioCtx.createMediaStreamSource(localStream);
    gainNode = audioCtx.createGain();
    gainNode.gain.value = volume;
    const dest = audioCtx.createMediaStreamDestination();
    srcNode.connect(gainNode).connect(dest);
    const track = dest.stream.getAudioTracks()[0];

    producer = await sendTransport.produce({ track, codecOptions: CODEC_OPTS });
    await applyTarget();
    attachWaveform(dest.stream);   // waveform reflects the post-gain output
    $('stop').disabled = false;
    $('srcStatus').textContent = '🔴 ĐANG PHÁT (' + (source === 'sys' ? 'âm thanh hệ thống' : 'mic') + ')';
  } catch (e) {
    $('go').disabled = false;
    $('srcStatus').textContent = 'Lỗi: ' + e.message;
  }
}

async function stop() {
  try { await signal.request('stopProduce', {}); } catch { /* noop */ }
  producer?.close();
  localStream?.getTracks().forEach((t) => t.stop());
  sendTransport?.close();
  producer = sendTransport = localStream = gainNode = null;
  analyser = null;
  $('go').disabled = false;
  $('stop').disabled = true;
  $('srcStatus').textContent = 'Đã dừng.';
}

async function makeSendTransport() {
  const params = await signal.request('createTransport', {});
  const transport = device.createSendTransport(params);
  transport.on('connect', ({ dtlsParameters }, ok, fail) => {
    signal.request('connectTransport', { transportId: transport.id, dtlsParameters }).then(ok).catch(fail);
  });
  transport.on('produce', ({ kind, rtpParameters }, ok, fail) => {
    signal.request('produce', { transportId: transport.id, kind, rtpParameters })
      .then(({ id }) => ok({ id })).catch(fail);
  });
  return transport;
}

/* ------------------------------ targeting --------------------------------- */
function setMode(m) {
  mode = m;
  $('modeAll').classList.toggle('active', m === 'all');
  $('modeSel').classList.toggle('active', m === 'selected');
  $('tgtStatus').textContent = m === 'all'
    ? 'Đang phát tới: tất cả loa online.'
    : `Đang phát tới: ${selected.size} loa được chọn.`;
  renderSpeakers();
  applyTarget();
}

async function applyTarget() {
  try { await signal.request('setTarget', { mode, ids: [...selected] }); } catch { /* noop */ }
}

function reflectBroadcast(b) {
  if (!b) return;
  if (b.mode && b.mode !== mode) setModeQuiet(b.mode);
  selected.clear();
  (b.ids || []).forEach((id) => selected.add(id));
  if (mode === 'selected') $('tgtStatus').textContent = `Đang phát tới: ${selected.size} loa được chọn.`;
}
function setModeQuiet(m) {
  mode = m;
  $('modeAll').classList.toggle('active', m === 'all');
  $('modeSel').classList.toggle('active', m === 'selected');
}

/* ------------------------------ render list ------------------------------- */
function renderSpeakers() {
  const tb = $('speakers');
  $('thSel').textContent = '';
  if (!speakers.length) {
    tb.innerHTML = '<tr><td colspan="5" class="status">Chưa có loa nào.</td></tr>';
    return;
  }
  tb.innerHTML = '';
  for (const s of speakers) {
    const tr = document.createElement('tr');
    const online = s.status === 'online';
    const lvl = Math.max(0, Math.min(1, (s.dbov + 90) / 90));
    tr.innerHTML = `
      <td>${mode === 'selected'
        ? `<input type="checkbox" data-id="${s.id}" ${selected.has(s.id) ? 'checked' : ''} ${online ? '' : 'disabled'}>`
        : ''}</td>
      <td>${escapeHtml(s.name)}</td>
      <td><span class="pill ${s.kind}">${s.kind}</span></td>
      <td><span class="dot ${online ? 'on' : ''}"></span>${online ? 'online' : 'offline'}
          ${s.playing ? '<span class="pill playing">▶ phát</span>' : ''}</td>
      <td><div class="lvl"><i style="width:${Math.round(lvl * 100)}%"></i></div></td>`;
    tb.appendChild(tr);
  }
  tb.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.onchange = () => {
      cb.checked ? selected.add(cb.dataset.id) : selected.delete(cb.dataset.id);
      $('tgtStatus').textContent = `Đang phát tới: ${selected.size} loa được chọn.`;
      applyTarget();
    };
  });
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ------------------------- waveform + server graph ------------------------ */
let audioCtx;
function attachWaveform(stream) {
  audioCtx ||= new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const src = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  src.connect(analyser);
  waveBuf = new Uint8Array(analyser.fftSize);
}
function startWaveLoop() {
  const ctx = $('wave').getContext('2d');
  const sctx = $('srv').getContext('2d');
  cancelAnimationFrame(waveRAF);
  const loop = () => {
    drawWave(ctx, $('wave'));
    drawServer(sctx, $('srv'));
    waveRAF = requestAnimationFrame(loop);
  };
  loop();
}
function drawWave(ctx, cv) {
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#0b1018'; ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#1f2937'; ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
  if (!analyser) return;
  analyser.getByteTimeDomainData(waveBuf);
  ctx.lineWidth = 2; ctx.strokeStyle = '#22c55e'; ctx.beginPath();
  const step = waveBuf.length / w;
  for (let x = 0; x < w; x++) {
    const v = waveBuf[Math.floor(x * step)] / 128 - 1;
    const y = h / 2 + v * (h / 2) * 0.95;
    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
}
function drawServer(ctx, cv) {
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#0b1018'; ctx.fillRect(0, 0, w, h);
  const bw = w / SRV_HISTORY;
  for (let i = 0; i < srvHistory.length; i++) {
    const n = Math.max(0, Math.min(1, (srvHistory[i] + 90) / 90));
    const bh = n * h;
    ctx.fillStyle = n > 0.85 ? '#ef4444' : n > 0.5 ? '#eab308' : '#38bdf8';
    ctx.fillRect(i * bw, h - bh, Math.max(1, bw - 0.5), bh);
  }
}
function pushServerLevel(msg) {
  const dbov = msg.levels.length ? Math.max(...msg.levels.map((l) => l.dbov)) : -90;
  srvHistory.push(dbov);
  while (srvHistory.length > SRV_HISTORY) srvHistory.shift();
  $('lat-src').textContent = dbov <= -90 ? 'im lặng' : Math.round(dbov) + ' dBov';
}

/* ------------------------------- latency ---------------------------------- */
function startLatency() {
  clearInterval(latencyTimer);
  const tick = async () => {
    try {
      const t0 = performance.now();
      await signal.request('ping', { t: t0 });
      $('lat-signal').textContent = Math.round(performance.now() - t0) + ' ms';
    } catch { /* noop */ }
    if (!sendTransport) { $('lat-net').textContent = $('lat-jb').textContent = '—'; return; }
    try {
      const report = await sendTransport.getStats();
      let rtt = null;
      report.forEach((s) => {
        if (s.type === 'candidate-pair' && s.currentRoundTripTime != null) rtt = s.currentRoundTripTime * 1000;
      });
      $('lat-net').textContent = rtt == null ? '—' : Math.round(rtt) + ' ms';
      $('lat-jb').textContent = '(phía loa)';
    } catch { /* noop */ }
  };
  tick();
  latencyTimer = setInterval(tick, 1000);
}

/* ------------------------------- wiring ----------------------------------- */
$('vol').oninput = () => {
  volume = Number($('vol').value) / 100;
  $('volVal').textContent = $('vol').value + '%';
  if (gainNode) gainNode.gain.value = volume;   // live, even mid-broadcast
};
$('srcMic').onclick = () => setSource('mic');
$('srcSys').onclick = () => setSource('sys');
$('go').onclick = go;
$('stop').onclick = stop;
$('modeAll').onclick = () => setMode('all');
$('modeSel').onclick = () => setMode('selected');

main().catch((e) => { $('conn').textContent = 'Lỗi: ' + e.message; });
