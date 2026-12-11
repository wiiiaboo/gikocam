#!/bin/bash
# Runs on the VPS: unpack the uploaded test build into ~/gikocam-test and
# (re)build the gikocam-test container. Never touches the live site.
set -euo pipefail
cd ~
[ -f gikocam-config/access-token ] || { echo "no ~/gikocam-config/access-token (deploy the live site first)"; exit 1; }
rm -rf gikocam-test.new && mkdir gikocam-test.new && tar -xzf /tmp/gikocam-test.tgz -C gikocam-test.new
rm -rf gikocam-test && mv gikocam-test.new gikocam-test
cd gikocam-test/deploy
docker compose -p gikocam-test -f docker-compose.test.yml up -d --build
sleep 3
docker ps --filter name=^gikocam-test$ --format '{{.Names}} {{.Status}}'
docker exec gikocam-test node -e "fetch('http://127.0.0.1:8080/health').then(r=>r.text()).then(console.log)"
rm -f /tmp/gikocam-test.tgz
