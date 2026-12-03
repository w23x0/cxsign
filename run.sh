#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
exec ./venv/bin/python -m uvicorn app.main:app --host "${CXSIGN_HOST:-127.0.0.1}" --port "${CXSIGN_PORT:-8000}" --proxy-headers --forwarded-allow-ips='*' --log-level info
