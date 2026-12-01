#!/bin/bash
# One-time (re-runnable) TURN setup on the VPS. Run from ~/gikocam/deploy/turn.
#  - creates ~/gikocam-config/turn-secret (shared with the relay, which hands out
#    12-hour credentials to logged-in gikocam pages only)
#  - writes ~/gikocam-config/turnserver.conf
#  - starts coturn (UDP/TCP 3478 + UDP relay ports 49160-49200)
#  - restarts gikocam so the relay starts offering TURN
set -euo pipefail
CFG=~/gikocam-config
PUBLIC_IP=${PUBLIC_IP:-$(curl -s https://api.ipify.org || hostname -I | awk '{print $1}')}
mkdir -p "$CFG"
[ -s "$CFG/turn-secret" ] || { head -c 32 /dev/urandom | base64 | tr -d '/+=\n' > "$CFG/turn-secret"; echo "created turn-secret"; }
chmod 644 "$CFG/turn-secret"
cat > "$CFG/turnserver.conf" <<EOF
listening-port=3478
external-ip=$PUBLIC_IP
min-port=49160
max-port=49200
fingerprint
use-auth-secret
static-auth-secret=$(cat "$CFG/turn-secret")
realm=cam.gikochan.net
no-cli
no-tls
no-dtls
no-multicast-peers
# Only relay to the public internet, never into the VPS's own networks.
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
user-quota=6
total-quota=24
log-file=stdout
EOF
chmod 644 "$CFG/turnserver.conf"
docker compose -p gikocam-turn up -d
sleep 2
docker ps --filter name=^gikocam-turn$ --format '{{.Names}} {{.Status}}'
docker restart gikocam >/dev/null && echo "gikocam restarted (now offering TURN at $PUBLIC_IP:3478)"
