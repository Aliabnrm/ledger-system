#!/bin/sh
set -eu
mkdir -p .local-postgres
if [ ! -f .local-postgres/data/PG_VERSION ]; then
  initdb -D .local-postgres/data -A trust --no-locale -E UTF8 > .local-postgres/init.log
fi
if pg_ctl -D .local-postgres/data status >/dev/null 2>&1; then
  echo 'Demo PostgreSQL is already running.'
else
  pg_ctl -D .local-postgres/data -l .local-postgres/server.log -o '-p 55440 -h 127.0.0.1' start
fi
echo 'Demo PostgreSQL listens on 127.0.0.1:55440.'
