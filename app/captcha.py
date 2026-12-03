import json
import re
import time
import uuid
from typing import Any

import cv2
import numpy as np

from . import config
from .crypto import md5_hex

URL_CONF = "https://captcha.chaoxing.com/captcha/get/conf"
URL_IMAGE = "https://captcha.chaoxing.com/captcha/get/verification/image"
URL_RESULT = "https://captcha.chaoxing.com/captcha/check/verification/result"
CALLBACK = "cx_captcha_function"

_JSON_RE = re.compile(r"^cx_captcha_function\((.*)\)$", re.S)

class CaptchaError(Exception):
    pass

def _unwrap(text: str) -> dict:
    m = _JSON_RE.match(text.strip())
    body = m.group(1) if m else text
    return json.loads(body)

def fetch(cx, referer: str) -> dict:
    t0 = int(time.time() * 1000)
    r = cx.get(URL_CONF, params={"callback": CALLBACK, "captchaId": config.CAPTCHA_ID, "_": t0},
               headers={"Referer": referer})
    conf = _unwrap(r.text)
    t = conf.get("t")
    if not t:
        raise CaptchaError("获取验证码配置失败")

    captcha_key = md5_hex(f"{t}{uuid.uuid4()}")
    iv = md5_hex(f"{config.CAPTCHA_ID}slide{t0}{uuid.uuid4()}")
    token = md5_hex(f"{t}{config.CAPTCHA_ID}slide{captcha_key}") + f":{int(t) + 300000}"

    r2 = cx.get(URL_IMAGE, params={
        "callback": CALLBACK, "captchaId": config.CAPTCHA_ID, "type": "slide",
        "version": config.CAPTCHA_VERSION, "captchaKey": captcha_key,
        "token": token, "referer": referer, "iv": iv, "_": int(time.time() * 1000),
    }, headers={"Referer": referer})
    j = _unwrap(r2.text)
    vo = j.get("imageVerificationVo") or {}
    shade_url, cutout_url = vo.get("shadeImage"), vo.get("cutoutImage")
    if not shade_url or not cutout_url:
        raise CaptchaError("获取验证码图片失败")

    import concurrent.futures as _cf
    with _cf.ThreadPoolExecutor(max_workers=2) as pool:
        f_shade = pool.submit(lambda: cx.get(shade_url, headers={"Referer": referer}).content)
        f_cut = pool.submit(lambda: cx.get(cutout_url, headers={"Referer": referer}).content)
        shade = f_shade.result()
        cutout = f_cut.result()
    return {
        "token": j.get("token", ""),
        "iv": iv,
        "captcha_key": captcha_key,
        "shade": shade,
        "cutout": cutout,
        "referer": referer,
    }

def _decode(blob: bytes, flags=cv2.IMREAD_COLOR):
    return cv2.imdecode(np.frombuffer(blob, np.uint8), flags)

def solve(shade_bytes: bytes, cutout_bytes: bytes) -> tuple[int | None, dict]:
    shade = _decode(shade_bytes, cv2.IMREAD_COLOR)
    cutout = _decode(cutout_bytes, cv2.IMREAD_UNCHANGED)
    if shade is None or cutout is None:
        return None, {"error": "图片解码失败"}
    if cutout.ndim != 3 or cutout.shape[2] != 4:
        return None, {"error": "拼图无 alpha 通道"}

    gray = cv2.cvtColor(shade, cv2.COLOR_BGR2GRAY)
    alpha = cutout[:, :, 3]
    rgb = cutout[:, :, :3]
    ys, xs = np.where(alpha > 128)
    if len(xs) == 0:
        return None, {"error": "拼图透明"}
    x0, x1, y0, y1 = int(xs.min()), int(xs.max()) + 1, int(ys.min()), int(ys.max()) + 1
    rgb, alpha = rgb[y0:y1, x0:x1], alpha[y0:y1, x0:x1]
    mask = (alpha > 128).astype(np.uint8)
    tmpl = cv2.cvtColor(rgb, cv2.COLOR_BGR2GRAY)
    th, tw = tmpl.shape

    res = cv2.matchTemplate(gray, tmpl, cv2.TM_CCOEFF_NORMED, mask=mask)
    candidates: list[dict] = []
    work = res.copy()
    for _ in range(6):
        _, mx, _, loc = cv2.minMaxLoc(work)
        if mx <= 0.05:
            break
        px, py = int(loc[0]), int(loc[1])
        patch = gray[py:py + th, px:px + tw]
        ring = np.concatenate([
            gray[max(0, py - 6):py, max(0, px - 6):px + tw + 6].ravel(),
            gray[py + th:py + th + 6, max(0, px - 6):px + tw + 6].ravel(),
        ])
        whitening = float(patch.mean() - ring.mean()) if ring.size else 0.0
        candidates.append({"x": px, "y": py, "score": float(mx), "whitening": whitening})
        cv2.rectangle(work, (px - tw // 2, py - th // 2), (px + tw // 2, py + th // 2), -1, -1)

    bright = [c for c in candidates if c["whitening"] > 8]
    best = max(bright, key=lambda c: c["score"]) if bright else (
        max(candidates, key=lambda c: c["score"]) if candidates else None)
    if best is None:
        return None, {"error": "无匹配", "candidates": candidates}

    x = int(best["x"])
    if config.CAPTCHA_X_TRANSFORM == "offset4":
        x = x - 4
    elif config.CAPTCHA_X_TRANSFORM == "scale":
        x = int(round(x * 280.0 / max(1, shade.shape[1]))) - 4
    return x, {"candidates": candidates, "picked": best, "shade_w": shade.shape[1]}

def submit(cx, challenge: dict, x: int, referer: str | None = None) -> tuple[bool, str | None, str]:
    ref = referer or challenge.get("referer") or "https://mobilelearn.chaoxing.com/newsign/preSign"
    r = cx.get(URL_RESULT, params={
        "callback": CALLBACK, "captchaId": config.CAPTCHA_ID, "type": "slide",
        "token": challenge["token"],
        "textClickArr": json.dumps([{"x": int(x)}], separators=(",", ":")),
        "coordinate": "[]", "runEnv": "10", "version": config.CAPTCHA_VERSION,
        "t": "a", "iv": challenge["iv"], "_": int(time.time() * 1000),
    }, headers={"Referer": ref})
    try:
        j = _unwrap(r.text)
    except Exception:
        raise CaptchaError(f"验证码校验响应异常：{r.text[:200]}")
    if int(j.get("error") or 0) == 1:
        return False, None, str(j.get("msg") or "")
    if j.get("result"):
        extra = j.get("extraData")
        if isinstance(extra, str):
            try:
                extra = json.loads(extra.replace('\\"', '"'))
            except Exception:
                extra = {}
        validate = (extra or {}).get("validate")
        return bool(validate), validate, "ok"
    return False, None, str(j.get("msg") or "校验未通过")

import os
import threading

_POOL: list[tuple[dict, float]] = []
_POOL_LOCK = threading.RLock()
_POOL_SIZE = max(0, int(os.environ.get("CAPTCHA_POOL", "2")))
_POOL_TTL = 150.0
_POOL_REFERER = "https://mobilelearn.chaoxing.com/newsign/preSign"
_refilling = False
_pool_client = None

def _pool_cx():
    global _pool_client
    if _pool_client is None:
        from .cx import Cx
        _pool_client = Cx()
    return _pool_client

def ensure_pool() -> None:
    _refill_async()

def take_pooled() -> dict | None:
    now = time.time()
    got = None
    with _POOL_LOCK:
        while _POOL:
            ch, ts = _POOL.pop(0)
            if now - ts < _POOL_TTL:
                got = ch
                break
    _refill_async()
    return got

def pool_status() -> dict:
    with _POOL_LOCK:
        return {"size": len(_POOL), "target": _POOL_SIZE, "refilling": _refilling}

def _refill_async() -> None:
    global _refilling
    if _POOL_SIZE <= 0:
        return
    with _POOL_LOCK:
        if _refilling or len(_POOL) >= _POOL_SIZE:
            return
        _refilling = True
    threading.Thread(target=_refill_worker, daemon=True).start()

def _refill_worker() -> None:
    global _refilling
    try:
        while True:
            with _POOL_LOCK:
                if len(_POOL) >= _POOL_SIZE:
                    return
            try:
                ch = fetch(_pool_cx(), _POOL_REFERER)
                try:
                    x, _ = solve(ch["shade"], ch["cutout"])
                    ch["solved_x"] = x
                except Exception:
                    ch["solved_x"] = None
                with _POOL_LOCK:
                    _POOL.append((ch, time.time()))
            except Exception:
                time.sleep(1.0)
                return
    finally:
        with _POOL_LOCK:
            _refilling = False
