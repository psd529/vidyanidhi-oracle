#!/bin/sh
# B7: certificate expiry check for the public origin host.
# Usage: VIDYANIDHI_PUBLIC_ORIGIN=https://host scripts/check-certificate.sh [days]
set -eu
origin="${VIDYANIDHI_PUBLIC_ORIGIN:?VIDYANIDHI_PUBLIC_ORIGIN set করুন}"
host=$(printf '%s' "$origin" | sed -E 's#^https://([^/:]+).*#\1#')
days="${1:-14}"
end=$(printf '' | openssl s_client -servername "$host" -connect "$host:443" 2>/dev/null | openssl x509 -noout -enddate | cut -d= -f2)
echo "Certificate for $host expires: $end"
end_epoch=$(date -d "$end" +%s)
now_epoch=$(date +%s)
left=$(( (end_epoch - now_epoch) / 86400 ))
echo "Days left: $left"
if [ "$left" -lt "$days" ]; then
  echo "WARNING: certificate expires within $days days — renewal automation (certbot timer / systemd timer) যাচাই করুন।" >&2
  exit 1
fi
