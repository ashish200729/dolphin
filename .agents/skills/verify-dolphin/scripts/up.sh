#!/bin/bash
# Starts the real server and the web app on ports and a database of their own.
set -euo pipefail
. "$(dirname "$0")/env.sh"

for port in "$PORT" "$((PORT + 1))" "$WEB_PORT"; do
  if lsof -tiTCP:"$port" -sTCP:LISTEN >/dev/null; then
    echo "Port $port is in use. Run down.sh, or set PORT and WEB_PORT." >&2; exit 1
  fi
done
ENV_FILE="${ENV_FILE:-$REPO/server/.env}"
[ -f "$ENV_FILE" ] || { echo "No $ENV_FILE with the LLM_ and EXA_ keys. Set ENV_FILE." >&2; exit 1; }
mkdir -p "$RUN" "$EVIDENCE"

if ! psql "$POSTGRES/postgres" -qc "create database $DATABASE" 2>"$RUN/create.log"; then
  cat "$RUN/create.log" >&2; echo "An earlier run may have left $DATABASE. Run down.sh." >&2; exit 1
fi
echo "$DATABASE" >"$RUN/database"
# With its start time, because the system gives the number of a process to another one later.
remember() { echo "$1 $(ps -o lstart= -p "$1")" >>"$RUN/pids"; }
# Only the keys. The database of the developer stays out of it.
set -a; eval "$(grep -E '^(LLM_|EXA_)' "$ENV_FILE")"; set +a
export DATABASE_URL="$POSTGRES/$DATABASE"
# The server reads .env itself too. Each test user would leave a namespace in the index of the developer.
# To try Pinecone or Redis, set them for this script.
export PINECONE_API_KEY="${PINECONE_API_KEY:-}" REDIS_URL="${REDIS_URL:-}"
(cd "$REPO/server" && npx prisma db init >"$RUN/migrate.log" 2>&1) || { cat "$RUN/migrate.log" >&2; exit 1; }

(cd "$REPO/server" && exec npx tsx evals/serve.ts >"$RUN/server.log" 2>&1) & remember $!
(cd "$REPO/dolphin-app" && EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1 CI=1 \
  EXPO_PUBLIC_SUPABASE_URL=http://127.0.0.1:1 EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=none \
  EXPO_PUBLIC_API_URL="http://127.0.0.1:$PORT" \
  exec npx expo start --web --port "$WEB_PORT" >"$RUN/web.log" 2>&1) & remember $!
[ -d "$RUN/node_modules/playwright-core" ] || npm install --prefix "$RUN" --silent --no-audit --no-fund playwright-core@1.56.1

for _ in $(seq 1 60); do
  if curl -sf -o /dev/null -m 30 "http://127.0.0.1:$WEB_PORT/chat" && curl -sf -o /dev/null "http://127.0.0.1:$((PORT + 1))"; then
    exec "$SKILL/scripts/doctor.sh"
  fi
  sleep 1
done
echo "Not ready. See $RUN/server.log and $RUN/web.log" >&2; exit 1
