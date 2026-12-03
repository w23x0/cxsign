import hashlib
import threading
import time

from fastapi import HTTPException, Request

from . import db

_FAIL_WINDOW = 600
_MAX_FAILS = 5
_attempts: dict[str, list[float]] = {}
_lock = threading.Lock()

def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()

def client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "?"

def login_allowed(request: Request) -> bool:
    ip = client_ip(request)
    now = time.time()
    with _lock:
        fails = [t for t in _attempts.get(ip, []) if now - t < _FAIL_WINDOW]
        _attempts[ip] = fails
        return len(fails) < _MAX_FAILS

def login_failed(request: Request) -> None:
    with _lock:
        _attempts.setdefault(client_ip(request), []).append(time.time())

def login_ok(request: Request) -> None:
    with _lock:
        _attempts.pop(client_ip(request), None)

def current_person(request: Request) -> dict:
    token = request.headers.get("x-cx-token") or request.cookies.get("cx_token") or ""
    if not token:
        raise HTTPException(401, "未登录")
    row = db.q1("SELECT * FROM persons WHERE token_hash=?", (hash_token(token),))
    if not row:
        raise HTTPException(401, "访问口令无效")
    person = dict(row)
    if not person.get("is_active", 1):
        raise HTTPException(403, "账号已被停用，请联系管理员")
    return person

def require_admin(request: Request) -> dict:
    person = current_person(request)
    if (person.get("role") or "user") != "admin":
        raise HTTPException(403, "需要管理员权限")
    return person

def share_context(token: str) -> dict:
    token = (token or "").strip()
    if not token:
        raise HTTPException(401, "帮忙链接无效")
    share = db.share_by_hash(hash_token(token))
    if not share:
        raise HTTPException(401, "帮忙链接无效或已被撤销")
    if share.get("expires_at") and int(share["expires_at"]) < int(time.time()):
        raise HTTPException(403, "帮忙链接已过期，让号主重新生成一个")
    row = db.q1("SELECT * FROM persons WHERE id=?", (share["person_id"],))
    if not row:
        raise HTTPException(403, "帮忙链接无效")
    person = dict(row)
    if not person.get("is_active", 1):
        raise HTTPException(403, "号主账号已被停用")
    return {"person": person, "share": share}

def current_helper(request: Request) -> dict:
    token = request.headers.get("x-cx-help") or request.cookies.get("cx_help") or ""
    return share_context(token)
