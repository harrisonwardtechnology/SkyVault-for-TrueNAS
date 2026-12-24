#!/bin/sh
# Starts Skyvault. Makes the local HTTPS certificate on first start, and again when it's about to run out.
set -eu
umask 077
DATA="${DATA_DIR:-/data}"
APP="${SKYVAULT_APP:-/app}"
if ! mkdir -p "$DATA/tls" 2>/dev/null || ! [ -w "$DATA" ]; then
  echo "Skyvault can't write to its data dataset. In TrueNAS, give the apps user (568) full control of it, then restart the app."
  exit 1
fi
if [ "${1:-}" != "reset-owner" ] && ! openssl x509 -checkend 2592000 -noout -in "$DATA/tls/cert.pem" >/dev/null 2>&1; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 800 -subj "/CN=skyvault" -addext "subjectAltName=DNS:skyvault,DNS:truenas,DNS:truenas.local" \
    -keyout "$DATA/tls/key.pem" -out "$DATA/tls/cert.pem" 2>/dev/null
fi
exec node --disable-warning=ExperimentalWarning "$APP/src/main.ts" "$@"
