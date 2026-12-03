import json
import os
import sys
import time
import urllib.request

BASE = os.environ.get("CXSIGN_HOME", "/opt/cxsign")
URL = os.environ.get("CXSIGN_HEALTH_URL", "http://127.0.0.1:8000/healthz")
WEBHOOK = os.environ.get("CXSIGN_WEBHOOK", "")

def notify(text: str) -> None:
    if not WEBHOOK:
        return
    try:
        req = urllib.request.Request(
            WEBHOOK, data=json.dumps({"text": text}).encode(),
            headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=8).read()
    except Exception as e:
        print("webhook failed:", e)

def fetch_health(attempts: int = 3, delay: int = 10) -> dict:
    last = None
    for i in range(attempts):
        try:
            with urllib.request.urlopen(URL, timeout=20) as r:
                return json.loads(r.read())
        except Exception as e:
            last = e
            print(f"healthz 第 {i + 1} 次失败: {e}")
            if i + 1 < attempts:
                time.sleep(delay)
    raise last

def main() -> int:
    try:
        data = fetch_health()
    except Exception as e:
        notify(f"[cxsign] 服务不可用：{e}")
        return 1
    if not data.get("ok"):
        print("healthz 异常:", data)
        notify(f"[cxsign] 学习通接口异常：{json.dumps(data, ensure_ascii=False)}")
        return 1
    print("ok", data)
    return 0

if __name__ == "__main__":
    sys.exit(main())
