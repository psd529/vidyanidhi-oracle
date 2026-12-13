#!/usr/bin/env bash
set -euo pipefail
umask 077

database=${VIDYANIDHI_DB_NAME:?Set VIDYANIDHI_DB_NAME}
directory=${1:?Provide a protected backup directory}
host=${VIDYANIDHI_DB_HOST:-/var/run/postgresql}
user=${VIDYANIDHI_DB_USER:-vidyanidhi}

mkdir -p -- "$directory"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
temporary=$(mktemp -- "$directory/.backup.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
destination="$directory/vidyanidhi-$stamp-$$.dump"
pg_dump -w -h "$host" -U "$user" -d "$database" -Fc -f "$temporary"
pg_restore --list "$temporary" >/dev/null
mv -- "$temporary" "$destination"
printf '%s\n' "$destination"
