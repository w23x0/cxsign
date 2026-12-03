FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    CXSIGN_HOME=/app \
    CXSIGN_DATA=/app/data \
    CXSIGN_HOST=0.0.0.0 \
    CXSIGN_PORT=8000

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY web ./web
COPY tools ./tools
COPY run.sh ./
RUN chmod +x ./run.sh && mkdir -p /app/data/faces

EXPOSE 8000

CMD ["sh", "-c", "python -m app.seed && exec python -m uvicorn app.main:app --host ${CXSIGN_HOST:-0.0.0.0} --port ${CXSIGN_PORT:-8000} --proxy-headers --forwarded-allow-ips='*'"]
