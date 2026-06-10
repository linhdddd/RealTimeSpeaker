<div align="center">

# 🎙️ RealTimeSpeaker

**Nền tảng truyền thanh / thông báo (PA) thời gian thực, độ trễ cực thấp.**

Một nguồn phát → nhiều loa nghe đồng thời, qua trình duyệt hoặc thiết bị nhúng ARM.
Xây trên [mediasoup](https://mediasoup.org) (WebRTC SFU) với báo hiệu qua MQTT.

![mediasoup](https://img.shields.io/badge/mediasoup-3.20-blue)
![node](https://img.shields.io/badge/node-%E2%89%A520-green)
![docker](https://img.shields.io/badge/docker-compose-2496ED)
![license](https://img.shields.io/badge/license-MIT-lightgrey)

</div>

---

## Giới thiệu

RealTimeSpeaker là hệ thống **public address (PA) qua IP**: người vận hành nói vào micro
(hoặc phát âm thanh hệ thống) ở một **console quản trị**, âm thanh được fan-out tới các **loa**
được chọn — trong mạng LAN hoặc qua internet — với độ trễ tính bằng vài chục mili-giây.

Khác với streaming một chiều (HLS/RTMP, trễ nhiều giây), RealTimeSpeaker dùng **WebRTC SFU**:
nguồn mã hoá **một lần**, server chuyển tiếp tới N loa, không transcode → độ trễ thấp nhất.

### Tính năng

- 🎛️ **Console quản trị**: chọn nguồn **micro** hoặc **âm thanh hệ thống**, **âm lượng tại nguồn**,
  sóng âm + đo độ trễ + mức tín hiệu realtime.
- 🎯 **Định tuyến theo điểm**: phát **toàn bộ loa** hoặc **chọn từng loa**.
- 🔊 **Hai loại loa**:
  - **Web** — mở trình duyệt là nghe (desktop / điện thoại / iPad).
  - **Embedded ARM** — Python + GStreamer, chạy như systemd service (Raspberry Pi, Orange Pi…).
- 🌐 **Hoạt động qua internet/NAT**: loa nhúng dùng **comedia** (tự đục NAT) — không cần IP tĩnh
  hay port forward.
- 📡 **Báo hiệu MQTT** (Mosquitto): web qua WebSocket/WSS, nhúng qua MQTT TCP hoặc WSS.
- 🎚️ **Codec Opus** 48kHz + **inband FEC** chống mất gói, jitter buffer chỉnh được.
- ♻️ **Tự hồi phục**: ID loa ổn định, tự re-register khi server khởi động lại.

---

## Kiến trúc

```
                       ┌──────────── Mosquitto broker (MQTT / WSS) ────────────┐
                       │                   báo hiệu + điều khiển                 │
   Admin console ──────┤                                                        │
   (mic / system)      │   Server (Node)                                        │
                       │   ├─ mediasoup SFU  : 1 router, 1 producer nguồn       │
   Web speaker ────────┤   ├─ registry       : danh sách loa                    │
   (trình duyệt)       │   ├─ broadcast      : định tuyến all | chọn loa        │
                       │   ├─ WebRtcTransport → loa web (consume)               │
   Embedded ARM ───────┤   └─ PlainTransport  → loa nhúng (RTP/Opus, comedia)   │
   (Python+GStreamer)  └────────────────────────────────────────────────────────┘
                                    │
                          WebRTC / RTP media (UDP, ưu tiên)
```

| Thành phần | Vai trò |
|---|---|
| `server/` | mediasoup SFU + control plane (signaling MQTT, registry, định tuyến) |
| `apps/admin/` | Console vận hành (`/admin`) |
| `apps/web/` | Loa web (`/`) |
| `embedded/` | Loa nhúng ARM (Python + GStreamer) |
| `mosquitto/` | Cấu hình broker MQTT |

---

## Yêu cầu

- **Server**: Docker + Docker Compose.
- **Loa nhúng** (tuỳ chọn): thiết bị ARM Linux có GStreamer (xem [embedded/README.md](embedded/README.md)).

---

## Cài đặt nhanh (LAN)

```bash
git clone https://github.com/<you>/RealTimeSpeaker.git
cd RealTimeSpeaker
./start.sh            # tự dò IP LAN, build và chạy
```

`start.sh` tự phát hiện IP LAN của máy và khởi động stack. Sau đó mở:

| URL | Vai trò |
|---|---|
| `http://<IP>:3000/admin` | Console vận hành — chọn nguồn, bấm **Phát** |
| `http://<IP>:3000/` | Loa web — bấm **Kết nối & Nghe** |

> Loa **chỉ nghe** không cần HTTPS. **Phát từ máy khác** (dùng micro) cần HTTPS, trừ `localhost`.

Lệnh thường dùng:

```bash
docker compose up -d --build   # build + chạy
docker compose logs -f sfu     # xem log
docker compose down            # dừng
```

---

## Cấu hình

Đặt qua biến môi trường (xem [docker-compose.yml](docker-compose.yml)):

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `ANNOUNCED_IPS` | (auto) | IP công bố cho client WebRTC (LAN/public, phân tách bằng dấu phẩy) |
| `DETECT_PUBLIC_IP` | `true` | Tự dò IP public làm ICE candidate |
| `RTC_MIN_PORT` / `RTC_MAX_PORT` | `40000` / `40200` | Dải UDP/TCP cho media |
| `MQTT_URL` | `mqtt://mqtt:1883` | Broker cho server |
| `MQTT_WS_PUBLIC_URL` | (rỗng) | URL WebSocket broker cho trình duyệt (đặt khi chạy TLS) |
| `MEDIASOUP_WORKERS` | `1` | Số worker mediasoup |

Tinh chỉnh codec/độ trễ trong [server/src/config.js](server/src/config.js).

---

## Triển khai production (domain + HTTPS)

Đặt sau một reverse proxy TLS (nginx/Caddy). Khi trang chạy `https`, **MQTT phải là `wss`**.

1. Trỏ DNS domain về server.
2. Chạy stack với cổng nội bộ + IP public:

```yaml
# docker-compose.prod.yml (rút gọn)
services:
  sfu:
    environment:
      ANNOUNCED_IPS: <PUBLIC_IP>
      DETECT_PUBLIC_IP: "false"
      MQTT_WS_PUBLIC_URL: wss://your-domain.com/mqtt
    ports:
      - "127.0.0.1:3010:3000"            # HTTP (nginx proxy vào)
      - "40000-40100:40000-40100/udp"    # media (public)
      - "40000-40100:40000-40100/tcp"
  mqtt:
    ports:
      - "127.0.0.1:9001:9001"            # MQTT WS (nginx proxy vào)
```

3. Cấu hình nginx (lấy cert Let's Encrypt qua certbot):

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;
    ssl_certificate     /etc/letsencrypt/live/your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/your-domain.com/privkey.pem;

    location /mqtt {                      # MQTT over WebSocket
        proxy_pass http://127.0.0.1:9001/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
    location / {                          # console + loa web
        proxy_pass http://127.0.0.1:3010;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
    }
}
```

> Media WebRTC (cổng `40000-40100`) đi **trực tiếp** tới server, không qua nginx — đảm bảo
> dải cổng này mở ra internet.

---

## Loa nhúng (ARM)

Loa nhúng nhận RTP/Opus đẩy thẳng từ server (mediasoup **PlainTransport**, không ICE/DTLS) và
phát bằng GStreamer. Dùng **comedia** nên chạy được sau NAT mà không cần port forward.

```bash
# chép embedded/ sang thiết bị rồi:
sudo ./install.sh --broker your-domain.com --port 443 \
                  --transport websockets --tls --name Loa-Sảnh
```

Cài GStreamer + venv + systemd service tự khởi động. Chi tiết: [embedded/README.md](embedded/README.md).

---

## Giao thức báo hiệu (MQTT)

Request/response trên pub/sub:

| Topic | Hướng | Nội dung |
|---|---|---|
| `rts/req/<id>` | client → server | `{ id, action, data }` |
| `rts/res/<id>` | server → client | `{ id, data \| error }` |
| `rts/event/<id>` | server → client | `play` / `stop` (đẩy tới loa) |
| `rts/admin` | server → admin | cập nhật danh sách loa + trạng thái |
| `rts/level` | server → admin | mức âm nguồn (dBov) |
| `rts/hello` | server → all | yêu cầu re-register sau khi server restart |
| `rts/bye` | client → server | LWT khi mất kết nối |

`action`: `register`, `listSpeakers`, `setTarget`, `produce`, `consume`, `resumeConsumer`, `ping`…

---

## Cấu trúc thư mục

```
RealTimeSpeaker/
├── docker-compose.yml          # mqtt + sfu
├── start.sh                    # tự dò IP LAN + chạy
├── mosquitto/mosquitto.conf    # broker (1883 mqtt, 9001 ws)
├── server/
│   ├── Dockerfile              # node:22 + mediasoup
│   └── src/
│       ├── index.js            # bootstrap
│       ├── config.js           # codec / ICE / port
│       ├── mediasoup.js        # workers, router, transports
│       ├── registry.js         # danh sách loa
│       ├── broadcast.js        # nguồn + định tuyến
│       ├── signaling.js        # router action MQTT
│       ├── mqtt.js             # client MQTT + publish helpers
│       └── http.js             # phục vụ admin/web
├── apps/
│   ├── shared/signal.js        # client MQTT dùng chung
│   ├── admin/                  # console vận hành
│   └── web/                    # loa web
└── embedded/                   # loa nhúng ARM (Python + GStreamer)
    ├── speaker.py
    ├── install.sh
    └── README.md
```

---

## Tinh chỉnh độ trễ

- **Loa web**: trình duyệt (NetEq) có sàn jitter buffer ~40–60ms (LAN) / ~100ms (internet).
  Client đặt `jitterBufferTarget=0` để ép tối thiểu; thêm `?buffer=<ms>` nếu rớt tiếng.
- **Loa nhúng**: chỉnh `--jitter <ms>` (GStreamer `rtpjitterbuffer`) — xuống ~15–30ms trên LAN,
  thấp hơn web vì không qua NetEq.
- **Opus**: frame 10ms + inband FEC (chống mất gói lẻ qua internet).

---

## Bảo mật

Mặc định Mosquitto cho phép **anonymous** (hợp môi trường LAN tin cậy). Khi đưa ra internet, nên:

- Bật user/password + ACL topic cho Mosquitto.
- Thêm xác thực cho các `action` điều khiển phía server (`produce`, `setTarget`).

---

## Công nghệ

[mediasoup](https://mediasoup.org) · [mediasoup-client](https://github.com/versatica/mediasoup-client) ·
Node.js + Express · [MQTT.js](https://github.com/mqttjs/MQTT.js) · [Eclipse Mosquitto](https://mosquitto.org) ·
[GStreamer](https://gstreamer.freedesktop.org) · [paho-mqtt](https://www.eclipse.org/paho/) · Opus

---

## License

MIT
