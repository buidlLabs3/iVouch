#!/bin/sh
set -eu
mkdir -p /fiber/ckb
if [ -n "${FIBER_PLATFORM_PRIVATE_KEY:-}" ]; then
  printf '%s' "${FIBER_PLATFORM_PRIVATE_KEY#0x}" > /fiber/ckb/key
  chmod 600 /fiber/ckb/key
elif [ ! -f /fiber/ckb/key ]; then
  openssl rand -hex 32 > /fiber/ckb/key
  chmod 600 /fiber/ckb/key
fi
if [ -n "${FIBER_ANNOUNCED_ADDR:-}" ]; then
  sed -i "s|announced_addrs: \[\]|announced_addrs:\n    - \"${FIBER_ANNOUNCED_ADDR}\"|" /config.yml
fi
/usr/bin/tini -- /usr/local/bin/docker-entrypoint.sh fnn &
sleep 8
exec node /usr/local/bin/proxy.js