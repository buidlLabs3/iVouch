#!/bin/sh
set -eu
mkdir -p /fiber/ckb
if [ ! -f /fiber/ckb/key ]; then
  openssl rand -hex 32 > /fiber/ckb/key
  chmod 600 /fiber/ckb/key
fi
/usr/bin/tini -- /usr/local/bin/docker-entrypoint.sh fnn &
sleep 8
exec node /usr/local/bin/proxy.js