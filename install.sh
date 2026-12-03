#!/usr/bin/env bash
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DST=/opt/cxsign

id cxsign >/dev/null 2>&1 || useradd --system --create-home --home-dir "$DST" --shell /usr/sbin/nologin cxsign

mkdir -p "$DST"
rsync -a --delete \
  --exclude venv --exclude data --exclude .env --exclude '.git' --exclude '__pycache__' \
  "$SRC"/ "$DST"/

if [ ! -d "$DST/venv" ]; then
  python3 -m venv "$DST/venv"
  "$DST/venv/bin/pip" -q install --upgrade pip
fi
"$DST/venv/bin/pip" -q install -r "$DST/requirements.txt"

if [ ! -f "$DST/.env" ] && [ -f "$DST/env.example" ]; then
  cp "$DST/env.example" "$DST/.env"
  chmod 600 "$DST/.env"
fi

mkdir -p "$DST/data/faces"
chown -R cxsign:cxsign "$DST"

install -m 644 "$SRC/deploy/cxsign.service" /etc/systemd/system/
install -m 644 "$SRC/deploy/cxsign-health.service" /etc/systemd/system/
install -m 644 "$SRC/deploy/cxsign-health.timer" /etc/systemd/system/
chmod +x "$DST/run.sh"

su -s /bin/sh cxsign -c "cd $DST && CXSIGN_HOME=$DST $DST/venv/bin/python -m app.seed" || true

systemctl daemon-reload
systemctl enable cxsign.service
systemctl restart cxsign.service
systemctl enable --now cxsign-health.timer
systemctl --no-pager status cxsign.service | head -n 12
