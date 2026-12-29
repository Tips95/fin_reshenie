#!/bin/sh
set -e

if [ -z "$DATABASE_URL" ]; then
  echo "ERROR: DATABASE_URL is not set. Add it in Timeweb App Platform environment variables."
  exit 1
fi

echo "DATABASE_URL is configured"
echo "DATABASE_SSL_MODE=${DATABASE_SSL_MODE:-require}"
unset PGSSLROOTCERT
echo "Checking database connection..."
# Private to this container. A short DNS outage between the preflight, Alembic,
# seed and the API process should not invalidate the verified address.
export DB_HOST_CACHE_FILE=/app/.db-host.json
python -m app.core.db_startup

echo "Running database migrations..."
alembic upgrade head

# Idempotent seed. Set RUN_SEED=false to skip on redeploy (data already present).
if [ "${RUN_SEED:-true}" = "true" ]; then
  echo "Running seed (idempotent)..."
  if ! python -m app.services.seed; then
    echo "ERROR: seed failed — pricing tiers may be missing. Check logs above."
  fi
fi

if [ -n "${GREEN_API_URL:-}" ] && [ -n "${GREEN_API_ID_INSTANCE:-}" ] && [ -n "${GREEN_API_TOKEN_INSTANCE:-}" ]; then
  echo "Green API WhatsApp: configured (idInstance=${GREEN_API_ID_INSTANCE})"
else
  echo "Green API WhatsApp: NOT configured (set GREEN_API_URL, GREEN_API_ID_INSTANCE, GREEN_API_TOKEN_INSTANCE and redeploy)"
fi

echo "Starting API server..."
exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers 1
