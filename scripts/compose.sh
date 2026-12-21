#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
if [ ! -f .env.compose ]; then
  owner=$(openssl rand -hex 24)
  runtime=$(openssl rand -hex 24)
  (set -C; printf 'OWNER_PASSWORD=%s\nLEDGER_PASSWORD=%s\n' "$owner" "$runtime" > .env.compose)
fi
exec docker compose --env-file .env.compose "$@"
