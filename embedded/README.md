# Embedded speaker (ARM · Python + GStreamer)

Loa nhúng cho RealTimeSpeaker. Đăng ký vào server qua MQTT, rồi nhận **RTP/Opus
đẩy thẳng** từ server (mediasoup **PlainTransport** — không ICE/DTLS) và phát
bằng GStreamer. Nhẹ & độ trễ thiết lập thấp, hợp **LAN tin cậy**.

## Vì sao PlainTransport thay vì WebRTC
- Không bắt tay DTLS, không gather ICE → vào là phát, không tốn RTT thiết lập.
- Không SRTP (LAN) → đỡ CPU trên ARM.
- GStreamer native nhẹ hơn libwebrtc; chỉnh jitter buffer chính xác (`--jitter`).

## Cài đặt nhanh (Raspberry Pi / Debian ARM) — KHUYẾN NGHỊ

Chép thư mục `embedded/` sang thiết bị rồi chạy **1 lệnh**. Script tự cài
GStreamer + Python venv (paho-mqtt v2), deploy vào `/opt/rts`, tạo systemd
service tự khởi động khi boot. Chạy lại bất cứ lúc nào để nâng cấp/đổi cấu hình.

```bash
# Trên máy bạn — chép sang thiết bị (đổi pi@<ip-loa>):
scp -r embedded pi@192.168.1.50:~/rts-embedded

# SSH vào thiết bị rồi cài:
ssh pi@192.168.1.50
cd ~/rts-embedded

# (A) LAN — broker cùng mạng, MQTT TCP:
sudo ./install.sh --broker 10.12.20.150 --name Loa-Sảnh

# (B) Internet — qua domain + nginx (MQTT over WSS, NAT traversal bằng comedia):
sudo ./install.sh --broker speaker.vnstech.xyz --port 443 \
                  --transport websockets --tls --name Loa-Sảnh
```

> Loa nhúng **không cần IP public / port forward**: nó tự "đục" NAT (comedia) —
> gửi gói trước, server latch rồi đẩy RTP về. Chỉ cần thiết bị ra được internet.

Hoặc nếu thiết bị có git:
```bash
git clone <repo> rts && cd rts/embedded
sudo ./install.sh --broker 10.12.20.150 --name Loa-Sảnh
```

Sau khi cài:
```bash
systemctl status rts-speaker        # trạng thái
journalctl -u rts-speaker -f        # log realtime
sudo nano /etc/rts-speaker.env      # đổi cấu hình → sudo systemctl restart rts-speaker
sudo ./install.sh --uninstall       # gỡ
```

Tuỳ chọn `install.sh`: `--broker --name --id --rtp-port --jitter --sink --user`
(xem `./install.sh --help`).

### Âm thanh không ra? (chạy dưới systemd headless)
Service mặc định dùng `alsasink`. Tìm card và đặt thiết bị cụ thể:
```bash
aplay -l                                              # liệt kê card
gst-launch-1.0 audiotestsrc num-buffers=100 ! audioconvert ! alsasink   # test tiếng
sudo ./install.sh --broker 10.12.20.150 --sink 'alsasink device=plughw:0,0'
```

---

## Cài thủ công (thay thế) / chạy thử nhanh
```bash
sudo apt update
sudo apt install -y python3-venv python3-pip \
    gstreamer1.0-tools gstreamer1.0-plugins-base \
    gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-alsa alsa-utils
python3 -m venv venv && ./venv/bin/pip install -r requirements.txt
./venv/bin/python speaker.py --broker 10.12.20.150 --name Loa-Sảnh
```
Tham số (đều có biến môi trường tương ứng `RTS_*`):

| Cờ | Mặc định | Ý nghĩa |
|---|---|---|
| `--broker` | `127.0.0.1` | IP server/broker MQTT |
| `--port` | `1883` | cổng MQTT TCP |
| `--name` | hostname | tên hiển thị trên console |
| `--id` | tự sinh | id loa ổn định (đặt cố định để giữ qua reboot) |
| `--rtp-port` | `5004` | cổng UDP nhận RTP |
| `--jitter` | `30` | jitter buffer (ms) — giảm để bớt trễ, tăng nếu rớt tiếng |
| `--sink` | `autoaudiosink` | sink GStreamer (`alsasink`, `pulsesink`…) |

Sau khi chạy, loa xuất hiện trong **console admin** (`/admin`). Operator bấm
**Phát** (tất cả) hoặc tick chọn loa này → GStreamer khởi động và phát.

## Chạy như service (systemd)
```ini
# /etc/systemd/system/rts-speaker.service
[Unit]
Description=RealTimeSpeaker embedded speaker
After=network-online.target sound.target

[Service]
ExecStart=/usr/bin/python3 /opt/rts/speaker.py --broker 10.12.20.150 --name %H --id %H
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl enable --now rts-speaker
```

## Kiểm tra nhanh trên máy dev (không cần ARM)
Máy có GStreamer + cùng LAN với server cũng chạy được để test:
```bash
python3 speaker.py --broker <server-ip> --name Loa-Test
```
