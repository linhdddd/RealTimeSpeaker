#!/usr/bin/env bash
#
# RealTimeSpeaker — installer for an embedded ARM speaker (Raspberry Pi / Debian).
#
# Installs GStreamer + a Python venv (paho-mqtt >= 2), deploys speaker.py to
# /opt/rts, and registers a systemd service that auto-starts on boot.
# Idempotent: safe to re-run to upgrade or change settings.
#
# Usage (copy the embedded/ folder to the device, then):
#   sudo ./install.sh --broker 10.12.20.150 --name Loa-Sanh
#
# Reconfigure later: edit /etc/rts-speaker.env then `sudo systemctl restart rts-speaker`
# Uninstall:        sudo ./install.sh --uninstall
#
set -euo pipefail

# -------- defaults ---------------------------------------------------------
BROKER=""
PORT=1883
TRANSPORT="tcp"          # tcp | websockets
TLS=0
WS_PATH="/mqtt"
NAME="$(hostname)"
RTP_PORT=5004
JITTER=20
SINK="alsasink"          # robust under a headless systemd service (no user audio session)
ID=""
RUN_USER="${SUDO_USER:-$(id -un)}"
PREFIX="/opt/rts"
SERVICE="rts-speaker"
DO_UNINSTALL=0
HERE="$(cd "$(dirname "$0")" && pwd)"

# -------- args -------------------------------------------------------------
usage() {
  cat <<EOF
RealTimeSpeaker embedded installer

  --broker <host>    MQTT broker / server host (e.g. 10.12.20.150 or speaker.vnstech.xyz)  [required]
  --port <n>         broker port                         (default: $PORT; use 443 for WSS)
  --transport <t>    tcp | websockets                    (default: $TRANSPORT)
  --tls              enable TLS (for WSS via nginx)       (default: off)
  --ws-path <path>   WebSocket path                       (default: $WS_PATH)
  --name <name>      display name in the console        (default: $NAME)
  --id <id>          stable speaker id across reboots    (default: auto)
  --rtp-port <n>     UDP port to receive RTP             (default: $RTP_PORT)
  --jitter <ms>      GStreamer jitter buffer latency     (default: $JITTER)
  --sink <gst>       audio sink                          (default: $SINK)
  --user <user>      user to run the service as          (default: $RUN_USER)
  --uninstall        remove service + files
  -h, --help         this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --broker)    BROKER="${2:?}"; shift 2;;
    --port)      PORT="${2:?}"; shift 2;;
    --transport) TRANSPORT="${2:?}"; shift 2;;
    --tls)       TLS=1; shift;;
    --ws-path)   WS_PATH="${2:?}"; shift 2;;
    --name)      NAME="${2:?}"; shift 2;;
    --id)        ID="${2:?}"; shift 2;;
    --rtp-port)  RTP_PORT="${2:?}"; shift 2;;
    --jitter)    JITTER="${2:?}"; shift 2;;
    --sink)      SINK="${2:?}"; shift 2;;
    --user)      RUN_USER="${2:?}"; shift 2;;
    --uninstall) DO_UNINSTALL=1; shift;;
    -h|--help)   usage; exit 0;;
    *) echo "Unknown argument: $1" >&2; usage; exit 1;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run with sudo:  sudo $0 $*" >&2
  exit 1
fi

# -------- uninstall --------------------------------------------------------
if [ "$DO_UNINSTALL" -eq 1 ]; then
  echo "==> Removing $SERVICE"
  systemctl disable --now "$SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/$SERVICE.service" "/etc/$SERVICE.env"
  systemctl daemon-reload
  rm -rf "$PREFIX"
  echo "Done. Removed service, env and $PREFIX."
  exit 0
fi

if [ -z "$BROKER" ]; then
  echo "ERROR: --broker <ip> is required (the server running mosquitto)." >&2
  exit 1
fi

echo "============================================================"
echo " RealTimeSpeaker embedded installer"
echo "   broker  : $BROKER:$PORT ($TRANSPORT$([ "$TLS" = 1 ] && echo "+tls"))"
echo "   name    : $NAME"
echo "   user    : $RUN_USER"
echo "   rtpPort : $RTP_PORT   jitter: ${JITTER}ms   sink: $SINK"
echo "============================================================"

# -------- system packages --------------------------------------------------
echo "==> [1/5] Installing system packages (apt)…"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends \
  python3 python3-venv python3-pip \
  gstreamer1.0-tools \
  gstreamer1.0-plugins-base \
  gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad \
  gstreamer1.0-alsa \
  alsa-utils

# -------- deploy ----------------------------------------------------------
echo "==> [2/5] Deploying to $PREFIX…"
install -d "$PREFIX"
install -m 0644 "$HERE/speaker.py" "$PREFIX/speaker.py"
install -m 0644 "$HERE/requirements.txt" "$PREFIX/requirements.txt"

# -------- python venv -----------------------------------------------------
echo "==> [3/5] Creating Python venv (paho-mqtt >= 2)…"
python3 -m venv "$PREFIX/venv"
"$PREFIX/venv/bin/pip" install --quiet --upgrade pip
"$PREFIX/venv/bin/pip" install --quiet -r "$PREFIX/requirements.txt"

# -------- audio access ----------------------------------------------------
echo "==> [4/5] Granting audio access to $RUN_USER…"
usermod -aG audio "$RUN_USER" 2>/dev/null || true

# -------- env file + systemd unit -----------------------------------------
echo "==> [5/5] Writing env + systemd service…"
cat > "/etc/$SERVICE.env" <<EOF
# RealTimeSpeaker speaker config — edit then: systemctl restart $SERVICE
RTS_BROKER=$BROKER
RTS_PORT=$PORT
RTS_TRANSPORT=$TRANSPORT
RTS_TLS=$TLS
RTS_WS_PATH=$WS_PATH
RTS_NAME=$NAME
RTS_RTP_PORT=$RTP_PORT
RTS_JITTER=$JITTER
RTS_SINK=$SINK
$([ -n "$ID" ] && echo "RTS_ID=$ID")
EOF
chmod 0644 "/etc/$SERVICE.env"

cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=RealTimeSpeaker embedded speaker
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
SupplementaryGroups=audio
EnvironmentFile=/etc/$SERVICE.env
ExecStart=$PREFIX/venv/bin/python $PREFIX/speaker.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1 || true
systemctl restart "$SERVICE"

echo
echo "✓ Installed and started."
echo
echo "  Status : systemctl status $SERVICE"
echo "  Logs   : journalctl -u $SERVICE -f"
echo "  Config : /etc/$SERVICE.env   (edit + 'systemctl restart $SERVICE')"
echo
echo "  Audio test (find your card with 'aplay -l'):"
echo "    $PREFIX/venv/bin/python - <<'PY'  # or just:"
echo "    gst-launch-1.0 audiotestsrc num-buffers=100 ! audioconvert ! $SINK"
echo
echo "  If no sound under the service, set an explicit ALSA device, e.g.:"
echo "    sudo ./install.sh --broker $BROKER --sink 'alsasink device=plughw:0,0'"
