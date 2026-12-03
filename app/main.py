import io
import json
import pathlib
import secrets
import threading
import time
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, db
from . import admin as admin_mod
from .auth import (current_person, current_helper, hash_token, login_allowed,
                   login_failed, login_ok, share_context)
from .crypto import aes_decrypt_at_rest, aes_encrypt_at_rest, random_device_code
from . import imaging
from .cx import Cx, CxError, SessionExpired
from .flow import (AlreadySigned, LocationRequired, ManualCaptcha, SignBlocked, SignRun,
                   auto_solve, parse_qr)

app = FastAPI(title="cxsign", docs_url=None, redoc_url=None, openapi_url=None)

PENDING: dict[str, dict] = {}
PENDING_TTL = 300
_pending_lock = threading.Lock()

JOBS: dict[str, dict] = {}
JOBS_TTL = 1800
_jobs_lock = threading.Lock()

_CX_POOL: dict[int, dict] = {}
_CX_POOL_TTL = 1800
_cx_pool_lock = threading.Lock()

_PREP_CACHE: dict[tuple[int, int], dict] = {}
_PREP_TTL = 120
_prep_lock = threading.Lock()

def _new_job(person_id: int, ids: list[int]) -> str:
    jid = secrets.token_urlsafe(10)
    items = {}
    for i in ids:
        acc = db.get_account(i)
        items[str(i)] = {
            "account_id": i,
            "account_name": (acc or {}).get("score_name") or _mask_phone((acc or {}).get("phone") or "") or str(i),
            "stage": "排队中", "message": "", "ok": None, "log": [], "captcha": None,
            "need_location": False, "location_error": False, "location_info": None,
        }
    with _jobs_lock:
        JOBS[jid] = {"person_id": person_id, "created": time.time(), "done": False,
                     "order": [str(i) for i in ids], "items": items}
    return jid

def _job_set(jid: str, acc_id: int, **kw) -> None:
    with _jobs_lock:
        job = JOBS.get(jid)
        if not job:
            return
        it = job["items"].get(str(acc_id))
        if not it:
            return
        it.update(kw)
        job["done"] = all(v["ok"] is not None and not v["captcha"] for v in job["items"].values())

def _job_get(jid: str, person_id: int) -> dict | None:
    with _jobs_lock:
        job = JOBS.get(jid)
        if not job or job["person_id"] != person_id:
            return None
        return {
            "job": jid, "done": job["done"],
            "results": [dict(job["items"][k]) for k in job["order"] if k in job["items"]],
        }

def _gc_jobs() -> None:
    now = time.time()
    with _jobs_lock:
        for k in [k for k, v in JOBS.items() if now - v["created"] > JOBS_TTL]:
            JOBS.pop(k, None)

def person_from(pid: int) -> dict:
    return dict(db.q1("SELECT * FROM persons WHERE id=?", (pid,)))

def client_for(acc: dict) -> Cx:
    cx = Cx(
        cookies=acc.get("cookies") or {},
        device_code=acc.get("device_code") or "",
        fid=acc.get("fid") or 0,
        puid=acc.get("puid") or 0,
        uid=acc.get("uid") or 0,
        name=acc.get("score_name") or "",
        client_id=acc.get("client_id") or "",
    )
    return cx

def _force_login(acc: dict) -> Cx:
    password = aes_decrypt_at_rest(acc["password_enc"])
    cx = Cx(device_code=acc.get("device_code") or "", puid=acc.get("puid") or 0)
    try:
        cx.login(acc["phone"], password)
        cx.fetch_user_info()
    except Exception:
        cx.close()
        raise
    acc.update({
        "score_name": cx.name, "puid": cx.puid, "uid": cx.uid, "fid": cx.fid,
        "client_id": cx.client_id or acc.get("client_id", ""),
        "device_code": cx.device_code, "cookies": cx.cookies, "last_error": "",
    })
    db.save_account(acc)
    return cx

def ensure_login(acc: dict) -> Cx:
    if acc.get("cookies"):
        cx = client_for(acc)
        if int(time.time()) - int(acc.get("updated_at") or 0) < 1800:
            return cx
        try:
            cx.fetch_user_info()
            return cx
        except Exception:
            cx.close()
    return _force_login(acc)

_ORIG_ENSURE_LOGIN = ensure_login

def _acquire_cx(acc: dict) -> tuple[Cx, bool]:
    if ensure_login is not _ORIG_ENSURE_LOGIN:
        return ensure_login(acc), False
    acc_id = int(acc["id"])
    now = time.time()
    with _cx_pool_lock:
        entry = _CX_POOL.get(acc_id)
        if entry and acc.get("cookies") and (now - entry["ts"] < _CX_POOL_TTL):
            entry["refs"] += 1
            return entry["cx"], True
    cx = ensure_login(acc)
    with _cx_pool_lock:
        prev = _CX_POOL.get(acc_id)
        if prev and prev.get("refs", 0) > 0:
            cx.close()
            prev["refs"] += 1
            return prev["cx"], True
        _CX_POOL[acc_id] = {"cx": cx, "ts": time.time(), "refs": 1}
        old = prev["cx"] if (prev and prev["cx"] is not cx) else None
    if old is not None:
        old.close()
    return cx, True

def _release_cx(acc_id: int, cx: Cx, pooled: bool) -> None:
    if not pooled:
        cx.close()
        return
    should_close = False
    with _cx_pool_lock:
        entry = _CX_POOL.get(int(acc_id))
        if entry and entry.get("cx") is cx:
            entry["refs"] = max(0, entry.get("refs", 1) - 1)
            return
        should_close = True
    if should_close:
        pass

def _invalidate_account_cache(acc_id: int, active_id: int | None = None, *, close_cx: bool = True) -> None:
    acc_id = int(acc_id)
    with _prep_lock:
        if active_id is None:
            for k in [k for k in _PREP_CACHE if k[0] == acc_id]:
                _PREP_CACHE.pop(k, None)
        else:
            _PREP_CACHE.pop((acc_id, int(active_id)), None)
    if active_id is None:
        with _cx_pool_lock:
            entry = _CX_POOL.pop(acc_id, None)
        if close_cx and entry and entry.get("cx") and entry.get("refs", 0) == 0:
            entry["cx"].close()

def _get_prepared(acc_id: int, active_id: int) -> dict | None:
    if not active_id:
        return None
    now = time.time()
    with _prep_lock:
        p = _PREP_CACHE.get((int(acc_id), int(active_id)))
        if p and now - float(p.get("ts") or 0) < _PREP_TTL:
            return dict(p)
        if p:
            _PREP_CACHE.pop((int(acc_id), int(active_id)), None)
    return None

def _save_prepared(acc_id: int, active_id: int, prepared: dict | None) -> None:
    if not active_id or not prepared:
        return
    with _prep_lock:
        _PREP_CACHE[(int(acc_id), int(active_id))] = prepared
        if len(_PREP_CACHE) > 256:
            now = time.time()
            for k in [k for k, v in _PREP_CACHE.items() if now - float(v.get("ts") or 0) > _PREP_TTL]:
                _PREP_CACHE.pop(k, None)

def _gc_cx_pool() -> None:
    now = time.time()
    stale = []
    with _cx_pool_lock:
        for k in [k for k, v in _CX_POOL.items() if now - v["ts"] > _CX_POOL_TTL and v.get("refs", 0) == 0]:
            stale.append(_CX_POOL.pop(k, None))
    for entry in stale:
        if entry and entry.get("cx"):
            entry["cx"].close()

def persist_session(acc: dict, cx: Cx) -> None:
    acc.update({
        "score_name": cx.name or acc.get("score_name", ""),
        "puid": cx.puid, "uid": cx.uid, "fid": cx.fid,
        "client_id": cx.client_id or acc.get("client_id", ""),
        "cookies": cx.cookies_snapshot(), "device_code": cx.device_code,
    })
    db.save_account(acc)

def _call_with_cx(acc: dict, fn):
    for attempt in range(2):
        cx = ensure_login(acc)
        try:
            res = fn(cx)
            persist_session(acc, cx)
            return res
        except SessionExpired:
            cx.clear_cookies()
            acc["cookies"] = {}
            if attempt == 0:
                continue
            db.save_account(acc)
            raise
        finally:
            cx.close()

def face_loader(acc: dict) -> bytes | None:
    path = acc.get("face_path") or ""
    if not path:
        return None
    p = pathlib.Path(path)
    if not p.is_file():
        return None
    return imaging.compress(p.read_bytes(), max_side=800, quality=85)

class SessionIn(BaseModel):
    token: str

class AccountIn(BaseModel):
    phone: str
    password: str

class SignIn(BaseModel):
    account_ids: list[int]
    kind: str = "qr"
    qr: str = ""
    enc: str = ""
    aid: int | None = None
    code: str | None = None
    course_id: int = 0
    class_id: int = 0
    lat: float | None = None
    lon: float | None = None
    address: str = ""
    sign_code: str = ""
    photo_b64: str = ""

class CaptchaIn(BaseModel):
    ticket: str
    x: int

class WarmIn(BaseModel):
    account_ids: list[int] = []
    aid: int | None = None

class ShareIn(BaseModel):
    days: int = 7

class HelpSessionIn(BaseModel):
    token: str

@app.post("/api/session")
def create_session(body: SessionIn, request: Request):
    if not login_allowed(request):
        raise HTTPException(429, "失败次数太多，先歇 10 分钟再试")
    row = db.q1("SELECT * FROM persons WHERE token_hash=?", (hash_token(body.token.strip()),))
    if not row:
        login_failed(request)
        raise HTTPException(401, "访问口令无效")
    if not row["is_active"]:
        raise HTTPException(403, "账号已被停用，请联系管理员")
    login_ok(request)
    db.touch_login(row["id"])
    db.log_event(row["id"], None, "login", True, "登录成功")
    resp = JSONResponse({"ok": True, "person": row["name"], "role": row["role"] or "user"})
    resp.set_cookie("cx_token", body.token.strip(), httponly=True, samesite="lax",
                    secure=config.COOKIE_SECURE, max_age=86400 * 30)
    return resp

@app.delete("/api/session")
def delete_session():
    resp = JSONResponse({"ok": True})
    resp.delete_cookie("cx_token")
    return resp

def _map_config() -> dict[str, Any]:
    return {
        "url": config.MAP_TILE_URL,
        "subdomains": config.MAP_TILE_SUBDOMAINS,
        "attribution": config.MAP_TILE_ATTRIBUTION,
        "max_zoom": config.MAP_TILE_MAX_ZOOM,
    }

@app.get("/api/state")
def state(request: Request):
    person = current_person(request)
    accounts = []
    for acc in db.get_accounts(person["id"]):
        accounts.append({
            "id": acc["id"], "phone": acc["phone"], "name": acc.get("score_name") or "",
            "has_face": bool(acc.get("face_path")), "logged_in": bool(acc.get("cookies")),
            "last_error": acc.get("last_error") or "",
        })
    return {
        "person": {"id": person["id"], "name": person["name"], "role": person.get("role") or "user"},
        "accounts": accounts,
        "events": db.recent_events(person["id"], 30),
        "map": _map_config(),
    }

@app.post("/api/accounts")
def add_account(body: AccountIn, request: Request):
    person = current_person(request)
    phone = body.phone.strip()
    if not phone or not body.password:
        raise HTTPException(400, "手机号和密码不能为空")
    cx = Cx()
    try:
        cx.login(phone, body.password)
        cx.fetch_user_info()
    except CxError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(400, f"登录失败：{e}")
    finally:
        cx.close()
    acc_id = db.upsert_account(person["id"], phone, aes_encrypt_at_rest(body.password))
    acc = db.get_account(acc_id)
    acc.update({
        "score_name": cx.name, "puid": cx.puid, "uid": cx.uid, "fid": cx.fid,
        "client_id": cx.client_id, "cookies": cx.cookies,
        "device_code": acc.get("device_code") or random_device_code(), "last_error": "",
    })
    db.save_account(acc)
    _invalidate_account_cache(acc_id)
    db.log_event(person["id"], acc_id, "login", True, "登录成功")
    return {"ok": True, "account": {"id": acc_id, "phone": phone, "name": cx.name}}

@app.delete("/api/accounts/{account_id}")
def remove_account(account_id: int, request: Request):
    person = current_person(request)
    _invalidate_account_cache(account_id)
    db.delete_account(person["id"], account_id)
    return {"ok": True}

@app.post("/api/accounts/{account_id}/face")
async def upload_face(account_id: int, request: Request, file: UploadFile = File(...)):
    person = current_person(request)
    acc = db.get_account(account_id)
    if not acc or acc["person_id"] != person["id"]:
        raise HTTPException(404, "账号不存在")
    content = await file.read()
    if len(content) > 12 * 1024 * 1024:
        raise HTTPException(400, "图片太大")
    content = imaging.compress(content, max_side=800, quality=85)
    suffix = ".jpg"
    if content[:8].startswith(b"\x89PNG"):
        suffix = ".png"
    path = config.FACE_DIR / f"acc{account_id}{suffix}"
    path.write_bytes(content)
    acc["face_path"] = str(path)
    acc["face_obj_id"] = ""
    db.save_account(acc)
    _invalidate_account_cache(account_id)
    return {"ok": True}

@app.post("/api/accounts/{account_id}/face/from-profile")
def face_from_profile(account_id: int, request: Request):
    person = current_person(request)
    acc = db.get_account(account_id)
    if not acc or acc["person_id"] != person["id"]:
        raise HTTPException(404, "账号不存在")
    try:
        content = _call_with_cx(acc, lambda cx: cx.profile_face_bytes())
    except CxError as e:
        raise HTTPException(400, str(e))
    path = config.FACE_DIR / f"acc{account_id}.jpg"
    path.write_bytes(imaging.randomize_stylize(content))
    acc["face_path"] = str(path)
    acc["face_obj_id"] = ""
    db.save_account(acc)
    _invalidate_account_cache(account_id)
    return {"ok": True, "size": len(content)}

@app.get("/api/accounts/{account_id}/courses")
def courses(account_id: int, request: Request):
    person = current_person(request)
    acc = db.get_account(account_id)
    if not acc or acc["person_id"] != person["id"]:
        raise HTTPException(404, "账号不存在")
    try:
        data = _call_with_cx(acc, lambda cx: cx.courses())
        return {"ok": True, "courses": data}
    except Exception as e:
        raise HTTPException(400, str(e))

@app.get("/api/accounts/{account_id}/activities")
def activities(account_id: int, course_id: int, class_id: int, request: Request):
    person = current_person(request)
    acc = db.get_account(account_id)
    if not acc or acc["person_id"] != person["id"]:
        raise HTTPException(404, "账号不存在")
    try:
        data = _call_with_cx(acc, lambda cx: cx.activities(course_id, class_id))
        return {"ok": True, "activities": data}
    except Exception as e:
        raise HTTPException(400, str(e))

@app.get("/api/accounts/{account_id}/signinfo")
def account_sign_info(account_id: int, aid: int, request: Request):
    person = current_person(request)
    return _sign_info_impl(person["id"], account_id, aid)

def _sign_info_impl(person_id: int, account_id: int, aid: int) -> dict:
    acc = db.get_account(account_id)
    if not acc or acc["person_id"] != person_id:
        raise HTTPException(404, "账号不存在")
    try:
        info = _call_with_cx(acc, lambda cx: cx.sign_info(int(aid)))
    except Exception as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "info": {
        "other_id": info.get("otherId"),
        "number_count": info.get("numberCount"),
        "if_open_address": bool(int(info.get("ifopenAddress") or 0) == 1),
        "course_id": info.get("courseId"),
        "class_id": info.get("clazzid") or info.get("classId"),
        "location_latitude": info.get("locationLatitude"),
        "location_longitude": info.get("locationLongitude"),
        "location_range": info.get("locationRange"),
        "location_text": str(info.get("locationText") or info.get("address") or "").strip(),
    }}

@app.get("/api/accounts/{account_id}/active")
def active_all(account_id: int, request: Request):
    person = current_person(request)
    try:
        return {"ok": True, "activities": _active_activities(person["id"], account_id)}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, str(e))

def _active_activities(person_id: int, account_id: int) -> list:
    acc = db.get_account(account_id)
    if not acc or acc["person_id"] != person_id:
        raise HTTPException(404, "账号不存在")

    def scan(cx: Cx) -> list:
        out = []
        now = int(time.time() * 1000)
        for c in cx.courses():
            try:
                for a in cx.activities(c["course_id"], c["class_id"]):
                    if str(a.get("status")) == "2":
                        continue
                    if int(a.get("end_time") or 0) and int(a["end_time"]) < now:
                        continue
                    a["course_name"] = c["name"]
                    out.append(a)
            except SessionExpired:
                raise
            except Exception:
                continue
        return out

    return _call_with_cx(acc, scan)

def _ticket() -> str:
    return secrets.token_urlsafe(16)

def run_sign(person: dict, acc: dict, body: SignIn, ticket_store: dict,
             on_progress=None, log_kind: str | None = None) -> dict:
    lk = log_kind or body.kind
    try:
        return _run_sign(person, acc, body, ticket_store, on_progress, log_kind)
    except AlreadySigned as e:
        db.log_event(person["id"], acc.get("id"), lk, True, str(e))
        return {"ok": True, "message": str(e), "log": []}
    except CxError as e:
        if isinstance(e, SessionExpired) or "登录" in str(e) or "密码" in str(e):
            acc["cookies"] = {}
            acc["last_error"] = str(e)
            db.save_account(acc)
        db.log_event(person["id"], acc.get("id"), lk, False, str(e))
        return {"ok": False, "message": str(e), "log": []}
    except Exception as e:
        db.log_event(person["id"], acc.get("id"), lk, False, f"异常：{e}")
        return {"ok": False, "message": f"异常：{e}", "log": []}

def _run_sign(person: dict, acc: dict, body: SignIn, ticket_store: dict,
              on_progress=None, log_kind: str | None = None) -> dict:
    kind = body.kind
    aid = int(body.aid or 0)
    acc_id = int(acc["id"])
    result: dict | None = None
    final_cx: Cx | None = None
    for attempt_login in range(2):
        if on_progress:
            on_progress("登录", "检查登录状态" if attempt_login == 0 else "会话失效，重新登录")
        cx, pooled = _acquire_cx(acc)
        prepared = _get_prepared(acc_id, aid) if kind == "qr" else None
        run = SignRun(
            cx, acc, kind, active_id=aid,
            enc=body.enc, code=body.code, course_id=body.course_id, class_id=body.class_id,
            lat=body.lat, lon=body.lon, address=body.address,
            object_id="", sign_code=body.sign_code,
            face_loader=face_loader, on_progress=on_progress,
            prepared=prepared,
        )
        keep_cx = pooled
        try:
            if kind == "photo" and body.photo_b64:
                import base64
                content = base64.b64decode(body.photo_b64.split(",")[-1])
                run.object_id = cx.upload_image(content)
                run.log.append(f"签到图片已上传：{run.object_id}")
            result = run.run(captcha_solver=auto_solve)
            if kind == "qr":
                msg = str(result.get("message") or "")
                if result.get("ok"):
                    _invalidate_account_cache(acc_id, aid, close_cx=False)
                elif "过期" in msg or "重新扫描" in msg:
                    _save_prepared(acc_id, aid, run.export_prepared())
                else:
                    _invalidate_account_cache(acc_id, aid, close_cx=False)
            final_cx = cx
            break
        except AlreadySigned as e:
            if kind == "qr":
                _invalidate_account_cache(acc_id, aid, close_cx=False)
            result = {"ok": True, "message": str(e), "log": run.log}
            final_cx = cx
            break
        except SignBlocked as blocked:
            with _cx_pool_lock:
                entry = _CX_POOL.get(acc_id)
                if entry and entry.get("cx") is cx:
                    _CX_POOL.pop(acc_id, None)
            tk = _ticket()
            with _pending_lock:
                ticket_store[tk] = {"run": blocked.state, "challenge": blocked.challenge,
                                    "person_id": person["id"], "account_id": acc["id"], "ts": time.time(),
                                    "on_progress": on_progress}
            keep_cx = True
            result = {
                "ok": False, "message": "需要手动完成滑块验证", "log": blocked.state.log,
                "captcha": {
                    "ticket": tk,
                    "shade": _b64(blocked.challenge["shade"]),
                    "cutout": _b64(blocked.challenge["cutout"]),
                    "predicted": getattr(blocked, "predicted", None),
                },
            }
            final_cx = cx
            break
        except ManualCaptcha:
            result = {"ok": False, "message": "需要手动完成滑块验证（内部状态缺失，请重试）", "log": run.log}
            final_cx = cx
            break
        except LocationRequired:
            if kind == "qr":
                _save_prepared(acc_id, aid, run.export_prepared())
            result = {
                "ok": False, "need_location": True,
                "location_info": run.location_info_dict(),
                "message": "需要选择签到位置", "log": run.log,
            }
            final_cx = cx
            break
        except SessionExpired as e:
            if not pooled:
                cx.clear_cookies()
            acc["cookies"] = {}
            _invalidate_account_cache(acc_id, close_cx=False)
            if attempt_login == 0:
                continue
            acc["last_error"] = str(e)
            result = {"ok": False, "message": str(e), "log": run.log}
            final_cx = cx
            break
        except CxError as e:
            if kind == "qr":
                _invalidate_account_cache(acc_id, aid, close_cx=False)
            result = {"ok": False, "message": str(e), "log": run.log}
            final_cx = cx
            break
        except Exception as e:
            if kind == "qr":
                _invalidate_account_cache(acc_id, aid, close_cx=False)
            result = {"ok": False, "message": f"异常：{e}", "log": run.log}
            final_cx = cx
            break
        finally:
            if not keep_cx:
                _release_cx(acc_id, cx, pooled)
            elif pooled:
                with _cx_pool_lock:
                    entry = _CX_POOL.get(acc_id)
                    if entry and entry.get("cx") is cx:
                        entry["refs"] = max(0, entry.get("refs", 1) - 1)

    assert result is not None and final_cx is not None
    if result.get("ok"):
        acc["last_error"] = ""
    persist_session(acc, final_cx)
    db.log_event(person["id"], acc["id"], log_kind or kind, bool(result.get("ok")),
                 result.get("message", ""))
    return result

def _b64(data: bytes) -> str:
    import base64
    return base64.b64encode(data).decode()

@app.post("/api/sign")
def sign(body: SignIn, request: Request):
    person = current_person(request)
    return _sign_impl(person, body)

def _sign_impl(person: dict, body: SignIn, helper: bool = False) -> dict:
    if not body.account_ids:
        raise HTTPException(400, "请选择账号")
    if body.kind not in ("qr", "location", "photo", "general", "code", "gesture"):
        raise HTTPException(400, f"未知的签到类型：{body.kind}")
    aid = body.aid
    if body.qr:
        try:
            parsed = parse_qr(body.qr)
        except ValueError as e:
            raise HTTPException(400, str(e))
        body.enc = parsed["enc"]
        body.code = parsed.get("code")
        aid = aid or parsed.get("aid")
    if not aid:
        raise HTTPException(400, "缺少签到活动 ID（二维码里没有，请手动填写）")
    body.aid = int(aid)

    ids = list(dict.fromkeys(body.account_ids))
    jid = _new_job(person["id"], ids)
    log_kind = (body.kind + "_help") if helper else None

    def worker(acc_id: int) -> None:
        _job_set(jid, acc_id, stage="排队中", message="等待开始")
        acc = db.get_account(acc_id)
        if not acc or acc["person_id"] != person["id"]:
            _job_set(jid, acc_id, stage="失败", ok=False, message="账号不存在")
            return

        def progress(stage: str, message: str) -> None:
            _job_set(jid, acc_id, stage=stage, message=message)

        try:
            r = run_sign(person, acc, body, PENDING, on_progress=progress, log_kind=log_kind)
            log = r.get("log") or []
            if r.get("captcha"):
                cap = dict(r["captcha"])
                cap["account_id"] = acc_id
                cap["account_name"] = acc.get("score_name") or _mask_phone(acc.get("phone") or "")
                with _pending_lock:
                    if cap.get("ticket") in PENDING:
                        PENDING[cap["ticket"]]["job"] = jid
                _job_set(jid, acc_id, stage="等待滑块", message="需要你手动完成滑块验证",
                         log=log, captcha=cap)
            elif r.get("ok"):
                _job_set(jid, acc_id, stage="完成", ok=True, message=r.get("message", "成功"), log=log)
            elif r.get("need_location"):
                _job_set(
                    jid, acc_id, stage="等待位置", ok=False,
                    message=r.get("message", "需要选择签到位置"), log=log,
                    need_location=True, location_info=r.get("location_info"),
                )
            else:
                _job_set(
                    jid, acc_id, stage="失败", ok=False,
                    message=r.get("message", "失败"), log=log,
                    location_error=bool(r.get("location_error")),
                    location_info=r.get("location_info"),
                )
        except AlreadySigned as e:
            _job_set(jid, acc_id, stage="完成", ok=True, message=str(e))
        except CxError as e:
            _job_set(jid, acc_id, stage="失败", ok=False, message=str(e))
        except Exception as e:
            _job_set(jid, acc_id, stage="失败", ok=False, message=f"异常：{e}")

    for acc_id in ids:
        threading.Thread(target=worker, args=(acc_id,), daemon=True).start()

    _gc_jobs()
    _gc_cx_pool()
    _expire_pending()
    return {"ok": True, "job": jid, "accounts": ids}

def _warm_sign_impl(person_id: int, body: WarmIn) -> dict:
    from . import captcha as captcha_mod
    captcha_mod.ensure_pool()
    ids = list(dict.fromkeys(body.account_ids or []))
    aid = int(body.aid or 0)
    started = 0

    def warm_one(acc_id: int) -> None:
        acc = db.get_account(acc_id)
        if not acc or acc["person_id"] != person_id:
            return
        try:
            cx, pooled = _acquire_cx(acc)
            try:
                persist_session(acc, cx)
                if aid and not _get_prepared(acc_id, aid):
                    run = SignRun(cx, acc, "qr", active_id=aid, face_loader=face_loader)
                    try:
                        run.prepare()
                        _save_prepared(acc_id, aid, run.export_prepared())
                    except LocationRequired:
                        _save_prepared(acc_id, aid, run.export_prepared())
                    except (AlreadySigned, CxError):
                        pass
            finally:
                _release_cx(acc_id, cx, pooled)
        except Exception:
            pass

    for acc_id in ids:
        threading.Thread(target=warm_one, args=(acc_id,), daemon=True).start()
        started += 1
    _gc_cx_pool()
    return {"ok": True, "warming": started, **captcha_mod.pool_status()}

@app.post("/api/sign/warm")
def sign_warm(body: WarmIn, request: Request):
    person = current_person(request)
    return _warm_sign_impl(person["id"], body)

@app.get("/api/sign/job/{jid}")
def sign_job(jid: str, request: Request):
    person = current_person(request)
    data = _job_get(jid, person["id"])
    if data is None:
        raise HTTPException(404, "任务不存在或已过期")
    return data

@app.post("/api/sign/captcha")
def sign_captcha(body: CaptchaIn, request: Request):
    person = current_person(request)
    return _captcha_impl(person, body)

def _captcha_impl(person: dict, body: CaptchaIn, helper: bool = False) -> dict:
    _expire_pending()
    with _pending_lock:
        item = PENDING.get(body.ticket)
        if not item or item["person_id"] != person["id"]:
            raise HTTPException(400, "验证码会话已过期，请重新发起签到")
        PENDING.pop(body.ticket, None)
    run: SignRun = item["run"]
    progress = item.get("on_progress")
    jid = item.get("job")
    if jid:
        _job_set(jid, item["account_id"], stage="滑块", message="正在校验你拖的位置", captcha=None)
    try:
        result = run.resume_with_x(item["challenge"], body.x)
    except SessionExpired as e:
        run.cx.clear_cookies()
        result = {"ok": False, "message": str(e), "log": run.log}
    except CxError as e:
        result = {"ok": False, "message": str(e), "log": run.log}
    except Exception as e:
        result = {"ok": False, "message": f"异常：{e}", "log": run.log}
    finally:
        run.cx.close()
    acc = db.get_account(item["account_id"])
    if acc:
        if result.get("ok"):
            acc["last_error"] = ""
        persist_session(acc, run.cx)
        db.log_event(person["id"], acc["id"], run.kind + ("_help" if helper else ""),
                     bool(result.get("ok")), result.get("message", ""))
    result["account_id"] = item["account_id"]
    result["account_name"] = (acc or {}).get("score_name") or ""
    if jid:
        if result.get("captcha"):
            cap = dict(result["captcha"]); cap["account_id"] = item["account_id"]
            cap["account_name"] = result["account_name"]
            with _pending_lock:
                if cap.get("ticket") in PENDING:
                    PENDING[cap["ticket"]]["job"] = jid
            _job_set(jid, item["account_id"], stage="等待滑块", captcha=cap,
                     message="还需要再验证一次")
        elif result.get("ok"):
            _job_set(jid, item["account_id"], stage="完成", ok=True,
                     message=result.get("message", "成功"), log=result.get("log") or [])
        else:
            _job_set(jid, item["account_id"], stage="失败", ok=False,
                     message=result.get("message", "失败"), log=result.get("log") or [],
                     location_error=bool(result.get("location_error")),
                     location_info=result.get("location_info"))
    return result

def _expire_pending() -> None:
    now = time.time()
    expired = []
    with _pending_lock:
        for k in [k for k, v in PENDING.items() if now - v["ts"] > PENDING_TTL]:
            expired.append(PENDING.pop(k, None))
    for item in expired:
        if item and item.get("run"):
            item["run"].cx.close()

def _mask_phone(phone: str) -> str:
    if len(phone) >= 8:
        return phone[:3] + "****" + phone[-4:]
    return ("****" + phone[-2:]) if len(phone) > 4 else phone

@app.post("/api/share")
def create_share(body: ShareIn, request: Request):
    person = current_person(request)
    days = min(max(int(body.days), 0), 365)
    expires_at = 0 if days == 0 else int(time.time()) + days * 86400
    token = secrets.token_urlsafe(24)
    db.save_share(person["id"], hash_token(token), aes_encrypt_at_rest(token), expires_at)
    db.log_event(person["id"], None, "share", True,
                 "生成帮忙链接（" + ("长期有效" if not expires_at else f"{days} 天") + "）")
    return {"ok": True, "token": token, "expires_at": expires_at}

@app.get("/api/share")
def get_share(request: Request):
    person = current_person(request)
    s = db.get_share(person["id"])
    if not s:
        return {"ok": True, "active": False}
    expired = bool(s["expires_at"]) and s["expires_at"] < int(time.time())
    return {"ok": True, "active": True, "expired": expired,
            "token": aes_decrypt_at_rest(s["token_enc"]),
            "expires_at": s["expires_at"], "created_at": s["created_at"]}

@app.delete("/api/share")
def revoke_share(request: Request):
    person = current_person(request)
    db.delete_share(person["id"])
    db.log_event(person["id"], None, "share", True, "撤销帮忙链接")
    return {"ok": True}

@app.post("/api/help/session")
def help_create_session(body: HelpSessionIn):
    token = body.token.strip()
    if not token:
        raise HTTPException(400, "链接不完整")
    helper = share_context(token)
    db.log_event(helper["person"]["id"], None, "help", True, "有人通过帮忙链接进入")
    resp = JSONResponse({"ok": True, "person": helper["person"]["name"],
                         "expires_at": helper["share"]["expires_at"]})
    resp.set_cookie("cx_help", token, httponly=True, samesite="lax",
                    secure=config.COOKIE_SECURE, max_age=86400 * 7)
    return resp

@app.delete("/api/help/session")
def help_delete_session():
    resp = JSONResponse({"ok": True})
    resp.delete_cookie("cx_help")
    return resp

@app.get("/api/help/state")
def help_state(request: Request):
    helper = current_helper(request)
    person = helper["person"]
    accounts = []
    for acc in db.get_accounts(person["id"]):
        accounts.append({
            "id": acc["id"], "phone": _mask_phone(acc["phone"]),
            "name": acc.get("score_name") or "",
            "has_face": bool(acc.get("face_path")), "logged_in": bool(acc.get("cookies")),
        })
    return {
        "ok": True,
        "person": {"id": person["id"], "name": person["name"], "role": "helper"},
        "expires_at": helper["share"]["expires_at"],
        "accounts": accounts,
        "events": db.recent_events(person["id"], 30),
        "map": _map_config(),
    }

@app.get("/api/help/accounts/{account_id}/active")
def help_active_all(account_id: int, request: Request):
    helper = current_helper(request)
    try:
        return {"ok": True, "activities": _active_activities(helper["person"]["id"], account_id)}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, str(e))

@app.get("/api/help/accounts/{account_id}/signinfo")
def help_account_sign_info(account_id: int, aid: int, request: Request):
    helper = current_helper(request)
    return _sign_info_impl(helper["person"]["id"], account_id, aid)

@app.post("/api/help/sign")
def help_sign(body: SignIn, request: Request):
    helper = current_helper(request)
    return _sign_impl(helper["person"], body, helper=True)

@app.post("/api/help/sign/warm")
def help_sign_warm(body: WarmIn, request: Request):
    helper = current_helper(request)
    return _warm_sign_impl(helper["person"]["id"], body)

@app.get("/api/help/sign/job/{jid}")
def help_sign_job(jid: str, request: Request):
    helper = current_helper(request)
    data = _job_get(jid, helper["person"]["id"])
    if data is None:
        raise HTTPException(404, "任务不存在或已过期")
    return data

@app.post("/api/help/sign/captcha")
def help_sign_captcha(body: CaptchaIn, request: Request):
    helper = current_helper(request)
    return _captcha_impl(helper["person"], body, helper=True)

@app.post("/api/captcha/warm")
async def captcha_warm(request: Request):
    from . import captcha as captcha_mod
    captcha_mod.ensure_pool()
    body_data: dict[str, Any] = {}
    try:
        raw = await request.body()
        if raw:
            body_data = json.loads(raw)
    except Exception:
        body_data = {}
    account_ids = body_data.get("account_ids") if isinstance(body_data, dict) else None
    aid = body_data.get("aid") if isinstance(body_data, dict) else None
    if isinstance(account_ids, list) and account_ids:
        person_id = None
        try:
            if request.headers.get("X-Cx-Help") or request.cookies.get("cx_help"):
                person_id = current_helper(request)["person"]["id"]
            elif request.headers.get("X-Cx-Token") or request.cookies.get("cx_token"):
                person_id = current_person(request)["id"]
        except HTTPException:
            person_id = None
        if person_id is not None:
            clean_ids = [int(x) for x in account_ids if isinstance(x, (int, str)) and str(x).isdigit()]
            if clean_ids:
                return _warm_sign_impl(person_id, WarmIn(account_ids=clean_ids, aid=int(aid) if aid else None))
    return {"ok": True, **captcha_mod.pool_status()}

@app.get("/healthz")
def healthz():
    out = {"ok": True, "time": int(time.time())}
    try:
        import httpx
        r = httpx.get("https://passport2.chaoxing.com/mlogin?fid=&newversion=true",
                      timeout=8, trust_env=False,
                      headers={"User-Agent": config.USER_AGENT})
        out["chaoxing"] = r.status_code
        if r.status_code >= 500:
            out["ok"] = False
    except Exception as e:
        out["ok"] = False
        out["chaoxing_error"] = str(e)
    return out

@app.get("/api/version")
def version():
    return {"app": "cxsign", "version": 1, "captcha_transform": config.CAPTCHA_X_TRANSFORM, "map": _map_config()}

@app.middleware("http")
async def no_cache(request: Request, call_next):
    resp = await call_next(request)
    if request.url.path.startswith("/vendor/"):
        resp.headers["Cache-Control"] = "public, max-age=604800"
    else:
        resp.headers["Cache-Control"] = "no-store, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
    return resp

app.include_router(admin_mod.router)

app.mount("/", StaticFiles(directory=str(config.WEB_DIR), html=True), name="web")
