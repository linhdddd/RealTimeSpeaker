#!/usr/bin/env python3
"""
RealTimeSpeaker — embedded ARM speaker (comedia / NAT-friendly).

Registers with the server over MQTT (TCP or WSS), then on `play` it punches a
UDP hole to the server and relays the incoming RTP/Opus to a local GStreamer
pipeline for playback. Works behind NAT on the public internet — the server
never needs to reach this device directly.

  socket S ──(keepalive RTCP)──► server:port        (opens + keeps NAT mapping)
  socket S ◄──── RTP/Opus ─────── server            (server latched onto S)
       └─ relay ─► 127.0.0.1:GST ─► gst-launch (jitterbuffer→opusdec→sink)

Run (LAN, plain MQTT):
  python3 speaker.py --broker 10.12.20.150 --name Loa-Sanh
Run (internet, via WSS through nginx):
  python3 speaker.py --broker speaker.vnstech.xyz --port 443 --tls \
                     --transport websockets --ws-path /mqtt --name Loa-Pi
"""
import argparse
import json
import os
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import uuid

import paho.mqtt.client as mqtt


def env(k, d=None):
    return os.environ.get(k, d)


def stable_id():
    """A stable speaker id across reboots (so the console doesn't see duplicates)."""
    for path in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            with open(path) as f:
                mid = f.read().strip()
                if mid:
                    return "emb-" + mid[:10]
        except OSError:
            pass
    return "emb-" + uuid.uuid4().hex[:8]   # fallback (not stable)


class Speaker:
    def __init__(self, a):
        self.a = a
        self.id = a.id or stable_id()
        self.name = a.name
        self.gst_port = a.rtp_port           # local relay port for GStreamer
        self.proc = None                     # GStreamer process
        self.sock = None                     # NAT hole-punch + RTP receive socket
        self.fwd = None                      # forwards RTP to local GStreamer
        self.running = False                 # relay/keepalive threads alive
        self.seq = 0

        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                                  client_id=self.id, transport=a.transport)
        if a.transport == "websockets":
            self.client.ws_set_options(path=a.ws_path)
        if a.tls:
            self.client.tls_set()            # system CA bundle
        self.client.will_set("rts/bye", self.id, qos=1)
        self.client.on_connect = self.on_connect
        self.client.on_message = self.on_message

    # --- mqtt ---------------------------------------------------------------
    def run(self):
        scheme = ("wss" if self.a.tls else "ws") if self.a.transport == "websockets" \
            else ("mqtts" if self.a.tls else "mqtt")
        print(f"[speaker] id={self.id} name={self.name}")
        print(f"[speaker] broker {scheme}://{self.a.broker}:{self.a.port}"
              f"{self.a.ws_path if self.a.transport=='websockets' else ''}")
        self.client.connect(self.a.broker, self.a.port, keepalive=30)
        self.client.loop_forever()

    def on_connect(self, client, userdata, flags, reason_code, properties=None):
        print(f"[speaker] MQTT connected ({reason_code})")
        client.subscribe(f"rts/res/{self.id}", qos=1)
        client.subscribe(f"rts/event/{self.id}", qos=1)
        client.subscribe("rts/hello", qos=1)        # server restart -> re-register
        self.register()

    def register(self):
        self.request("register", {"name": self.name, "kind": "embedded"})
        print("[speaker] registered, waiting for play…")

    def request(self, action, data):
        self.seq += 1
        self.client.publish(f"rts/req/{self.id}",
                            json.dumps({"id": self.seq, "action": action, "data": data}), qos=1)

    def on_message(self, client, userdata, msg):
        if msg.topic == "rts/hello":
            print("[speaker] server hello — re-registering")
            self.register()
            return
        try:
            m = json.loads(msg.payload.decode())
        except ValueError:
            return
        if msg.topic == f"rts/event/{self.id}":
            ev, data = m.get("event"), m.get("data", {})
            if ev == "play":
                self.start(data)
            elif ev == "stop":
                self.stop()

    # --- media --------------------------------------------------------------
    def start(self, d):
        self.stop()
        server_ip = d["serverIp"]
        server_port = int(d["serverPort"])
        pt = int(d.get("payloadType", 100))
        clock = int(d.get("clockRate", 48000))
        ssrc = int(d.get("ssrc", 0)) & 0xFFFFFFFF
        print(f"[speaker] ▶ play  server={server_ip}:{server_port} pt={pt} ssrc={ssrc}")

        # 1) local GStreamer: receive relayed RTP on 127.0.0.1:gst_port and play
        caps = (f"application/x-rtp,media=(string)audio,clock-rate=(int){clock},"
                f"encoding-name=(string)OPUS,payload=(int){pt}")
        cmd = [
            "gst-launch-1.0", "-q",
            "udpsrc", "address=127.0.0.1", f"port={self.gst_port}", f"caps={caps}",
            # do-lost=true makes the jitterbuffer flag gaps so the decoder can
            # reconstruct them from Opus inband FEC (carried in the next packet).
            "!", "rtpjitterbuffer", f"latency={self.a.jitter}", "do-lost=true",
            "!", "rtpopusdepay",
            "!", "opusdec", "use-inband-fec=true", "plc=true",
            "!", "audioconvert", "!", "audioresample",
            "!", self.a.sink, "sync=false",
        ]
        self.proc = subprocess.Popen(cmd)

        # 2) NAT hole-punch socket: send keepalive to the server, receive RTP back
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("0.0.0.0", 0))
        self.sock.settimeout(1.0)
        self.fwd = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.running = True
        self.st = {"pkts": 0, "bytes": 0, "lost": 0, "last_seq": None}

        # minimal RTCP Receiver Report (8 bytes) — valid packet so comedia latches
        rr = struct.pack("!BBHI", 0x80, 201, 1, ssrc or 0x1)
        target = (server_ip, server_port)

        def keepalive():
            for _ in range(5):                     # burst to latch fast
                self._safe_send(self.sock, rr, target); time.sleep(0.1)
            while self.running:                    # keep the NAT mapping alive
                self._safe_send(self.sock, rr, target)
                time.sleep(3)

        def relay():
            first = True
            while self.running:
                try:
                    data, _ = self.sock.recvfrom(2048)
                except socket.timeout:
                    continue
                except OSError:
                    break
                if len(data) >= 2 and 200 <= data[1] <= 204:
                    continue                       # skip server RTCP
                self._safe_send(self.fwd, data, ("127.0.0.1", self.gst_port))
                self.st["pkts"] += 1
                self.st["bytes"] += len(data)
                if len(data) >= 4:                 # RTP sequence number -> loss detection
                    seq = struct.unpack("!H", data[2:4])[0]
                    ls = self.st["last_seq"]
                    if ls is not None:
                        gap = (seq - ls - 1) & 0xFFFF
                        if 0 < gap < 3000:
                            self.st["lost"] += gap
                    self.st["last_seq"] = seq
                if first:
                    first = False
                    print("[speaker] ✓ RTP flowing — audio playing")

        def stats():
            prev = (0, 0, 0)
            while self.running:
                time.sleep(2)
                if not self.running:
                    break
                p, b, l = self.st["pkts"], self.st["bytes"], self.st["lost"]
                dp, db, dl = p - prev[0], b - prev[1], l - prev[2]
                prev = (p, b, l)
                if dp == 0 and p == 0:
                    print("[stats] chờ RTP…")
                    continue
                kbps = db * 8 / 2 / 1000
                pct = (dl / (dp + dl) * 100) if (dp + dl) > 0 else 0.0
                print(f"[stats] {dp // 2}/s · {kbps:.0f} kbps · loss {l} ({pct:.1f}%) · pkts {p}")

        threading.Thread(target=keepalive, daemon=True).start()
        threading.Thread(target=relay, daemon=True).start()
        threading.Thread(target=stats, daemon=True).start()

    @staticmethod
    def _safe_send(sock, data, addr):
        try:
            sock.sendto(data, addr)
        except OSError:
            pass

    def stop(self):
        if not (self.running or self.proc):
            return
        print("[speaker] ■ stop")
        self.running = False
        for s in (self.sock, self.fwd):
            try:
                s and s.close()
            except OSError:
                pass
        self.sock = self.fwd = None
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None

    def shutdown(self, *_):
        print("\n[speaker] shutting down")
        self.stop()
        try:
            self.client.publish("rts/bye", self.id, qos=1)
            self.client.disconnect()
        finally:
            sys.exit(0)


def main():
    p = argparse.ArgumentParser(description="RealTimeSpeaker embedded speaker")
    p.add_argument("--broker", default=env("RTS_BROKER", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(env("RTS_PORT", 1883)))
    p.add_argument("--transport", default=env("RTS_TRANSPORT", "tcp"),
                   choices=["tcp", "websockets"])
    p.add_argument("--tls", action="store_true", default=env("RTS_TLS", "") not in ("", "0", "false"))
    p.add_argument("--ws-path", default=env("RTS_WS_PATH", "/mqtt"))
    p.add_argument("--name", default=env("RTS_NAME", socket.gethostname()))
    p.add_argument("--id", default=env("RTS_ID"))
    p.add_argument("--rtp-port", type=int, default=int(env("RTS_RTP_PORT", 5004)),
                   help="local UDP port for the GStreamer relay")
    p.add_argument("--jitter", type=int, default=int(env("RTS_JITTER", 20)))
    p.add_argument("--sink", default=env("RTS_SINK", "alsasink"))
    a = p.parse_args()

    sp = Speaker(a)
    signal.signal(signal.SIGINT, sp.shutdown)
    signal.signal(signal.SIGTERM, sp.shutdown)
    sp.run()


if __name__ == "__main__":
    main()
