#!/bin/sh
set -eu

CERT_FILE="/etc/nginx/certs/fullchain.pem"
KEY_FILE="/etc/nginx/certs/privkey.pem"
DEFAULT_CONF="/etc/nginx/conf.d/default.conf"
BOOTSTRAP_CONF="/etc/nginx/templates-custom/http-bootstrap.conf"
HTTPS_CONF="/etc/nginx/templates-custom/https.conf"

if [ ! -f /usr/share/nginx/html/index.html ]; then
  echo "ERROR: /usr/share/nginx/html/index.html is missing. Build frontend first (npm --prefix frontend ci && npm --prefix frontend run build)." >&2
  exit 1
fi

fallback_http() {
  cp "$BOOTSTRAP_CONF" "$DEFAULT_CONF"
  exit 0
}

is_valid_ipv4() {
  printf '%s\n' "$1" | awk -F. '
    NF != 4 { exit 1 }
    {
      for (i = 1; i <= 4; i++) {
        if ($i !~ /^[0-9]+$/ || $i + 0 > 255 || ($i ~ /^0[0-9]+/)) exit 1
      }
    }
  '
}

if [ ! -f "$CERT_FILE" ] || [ ! -f "$KEY_FILE" ]; then
  echo "TLS certificates not found; enabling HTTP ACME bootstrap configuration."
  fallback_http
fi

if [ -z "${TLS_CERT_IP:-}" ]; then
  echo "ERROR: TLS_CERT_IP is required when TLS certificates are present; falling back to HTTP bootstrap." >&2
  fallback_http
fi

if ! is_valid_ipv4 "$TLS_CERT_IP"; then
  echo "ERROR: TLS_CERT_IP (${TLS_CERT_IP}) is not a valid IPv4 address; falling back to HTTP bootstrap." >&2
  fallback_http
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "ERROR: openssl CLI is missing; falling back to HTTP ACME bootstrap configuration." >&2
  fallback_http
fi

NOT_BEFORE_RAW="$(openssl x509 -in "$CERT_FILE" -noout -startdate 2>/dev/null | sed 's/^notBefore=//;s/ GMT$//;s/  */ /g' || true)"
NOT_BEFORE_EPOCH="$(date -u -D "%b %d %H:%M:%S %Y" -d "$NOT_BEFORE_RAW" +%s 2>/dev/null || true)"
NOW_EPOCH="$(date -u +%s)"
if [ -z "$NOT_BEFORE_EPOCH" ] || [ "$NOW_EPOCH" -lt "$NOT_BEFORE_EPOCH" ]; then
  echo "ERROR: TLS certificate ($CERT_FILE) is not yet valid or startdate unparseable; falling back to HTTP bootstrap." >&2
  fallback_http
fi

if ! openssl x509 -in "$CERT_FILE" -noout -checkend 300 >/dev/null 2>&1; then
  echo "ERROR: TLS certificate ($CERT_FILE) is expired or expires within 5 minutes; falling back to HTTP bootstrap." >&2
  fallback_http
fi

if ! openssl x509 -in "$CERT_FILE" -noout -checkend 43200 >/dev/null 2>&1; then
  echo "WARNING: TLS certificate ($CERT_FILE) expires within 12 hours." >&2
fi

CERT_PUB="$(openssl x509 -in "$CERT_FILE" -noout -pubkey 2>/dev/null || true)"
KEY_PUB="$(openssl pkey -in "$KEY_FILE" -pubout 2>/dev/null || true)"
if [ -z "$CERT_PUB" ] || [ -z "$KEY_PUB" ] || [ "$CERT_PUB" != "$KEY_PUB" ]; then
  echo "ERROR: TLS certificate public key does not match private key; falling back to HTTP bootstrap." >&2
  fallback_http
fi

if ! openssl x509 -in "$CERT_FILE" -noout -ext subjectAltName 2>/dev/null \
  | tr ',' '\n' \
  | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' \
  | grep -Fxq "IP Address:${TLS_CERT_IP}"; then
  echo "ERROR: TLS certificate SAN does not match TLS_CERT_IP (${TLS_CERT_IP}); falling back to HTTP bootstrap." >&2
  fallback_http
fi

cp "$HTTPS_CONF" "$DEFAULT_CONF"
if ! nginx -t >/dev/null 2>&1; then
  echo "ERROR: nginx -t failed with HTTPS configuration; restoring HTTP ACME bootstrap configuration." >&2
  fallback_http
fi

echo "TLS certificates and Nginx HTTPS configuration verified; enabling HTTPS."
