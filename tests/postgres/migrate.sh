#!/usr/bin/env bash
# Applies the Supabase stub and every migration to the test database.
set -euo pipefail
URL="${PG_TEST_URL:-postgres://postgres@localhost:54329/postgres}"
export PGOPTIONS="-c client_min_messages=warning"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"
psql "$URL" -v ON_ERROR_STOP=1 -q -c 'drop schema if exists api cascade; drop schema if exists storage cascade; drop schema if exists app cascade; drop schema if exists rules cascade; drop schema public cascade; create schema public;'
psql "$URL" -v ON_ERROR_STOP=1 -q -f "$DIR/tests/postgres/supabase-stub.sql"
for f in "$DIR"/supabase/migrations/*.sql; do psql "$URL" -v ON_ERROR_STOP=1 -q -f "$f"; done
