import sys
import time
import traceback

sys.path.insert(0, __file__.rsplit("/tools/", 1)[0])

OK = "\033[32m✓\033[0m"
NO = "\033[31m✗\033[0m"
_results = []

def check(name, fn):
    t0 = time.time()
    try:
        detail = fn()
        _results.append(True)
        print(f"  {OK} {name:34} {(time.time() - t0) * 1000:6.0f} ms  {detail or ''}")
        return True
    except Exception as e:
        _results.append(False)
        print(f"  {NO} {name:34} {(time.time() - t0) * 1000:6.0f} ms  {type(e).__name__}: {e}")
        if "--trace" in sys.argv:
            traceback.print_exc()
        return False

def main() -> int:
    print("== 1. 依赖与模块")
    def deps():
        import fastapi, httpx, cv2, numpy, PIL, cryptography
        return f"fastapi {fastapi.__version__}, httpx {httpx.__version__}, cv2 {cv2.__version__}"
    check("import 依赖", deps)

    from app import config, crypto, db, imaging
    check("配置加载", lambda: f"data={config.DATA_DIR}")

    print("== 2. 加密 / 签名")
    check("登录密码 AES 加密", lambda: (crypto.aes_login_encrypt("test1234")[:16] + "..."))
    check("密码落库加解密往返", lambda: (
        crypto.aes_decrypt_at_rest(crypto.aes_encrypt_at_rest("hello-世界")) == "hello-世界"
    ) or (_ for _ in ()).throw(AssertionError("往返失败")))
    check("设备标识生成", lambda: crypto.random_device_code()[:12] + "...")
    check("设备指纹 RSA 加密", lambda: f"{len(crypto.build_device_info('0123456789abcdef'))} 字符")

    def face_token():
        a = crypto.face_sign_token({"x": "1"}, "1700000000000", "cid", "sc")
        b = crypto.face_sign_token({"x": "1"}, "1700000000000", "cid", "sc")
        assert a == b and len(a) == 32
        return a[:12] + "..."
    check("人脸 signToken 稳定", face_token)

    print("== 3. 数据库")
    check("建表/读写", lambda: (db.q("SELECT 1"), "ok")[1])
    check("事件表可写", lambda: (db.log_event(0, None, "selftest", True, "selftest"), "ok")[1])

    print("== 4. 图片处理")
    def img():
        from PIL import Image
        import io
        b = io.BytesIO()
        Image.new("RGB", (1200, 1600), (90, 120, 150)).save(b, "JPEG", quality=95)
        src = b.getvalue()
        out = imaging.compress(src, 800, 85)
        sty = imaging.randomize_stylize(src)
        assert len(out) <= len(src) and len(sty) > 0
        return f"原 {len(src) // 1024}KB → 压缩 {len(out) // 1024}KB"
    check("压缩 / 随机化", img)

    print("== 5. 网络与滑块")
    import app.captcha as cap
    from app.cx import Cx

    def reach():
        import httpx
        r = httpx.get("https://passport2.chaoxing.com/mlogin?fid=&newversion=true",
                      headers={"User-Agent": config.USER_AGENT}, timeout=15, trust_env=False)
        assert r.status_code < 500
        return f"HTTP {r.status_code}"
    check("学习通可达", reach)

    def captcha():
        ch = cap.fetch(Cx(), "https://mobilelearn.chaoxing.com/newsign/preSign")
        x, _ = cap.solve(ch["shade"], ch["cutout"])
        assert x is not None
        return f"x={x}"
    if check("滑块拉题 + 自动求解", captcha):
        print("     （未提交校验，避免无意义消耗）")

    print("== 6. 扫码解码器")
    def decoders():
        import os
        p = config.WEB_DIR / "vendor"
        for f in ("zxing-reader.js", "zxing_reader.wasm", "jsqr.js"):
            assert (p / f).is_file(), f"{f} 缺失"
        return "zxing-wasm + jsQR 资源齐全"
    check("前端资源", decoders)

    print()
    bad = _results.count(False)
    print(f"{OK if bad == 0 else NO} 共 {len(_results)} 项，失败 {bad} 项")
    return 1 if bad else 0

if __name__ == "__main__":
    sys.exit(main())
