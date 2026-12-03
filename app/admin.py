import secrets
import time

from fastapi import APIRouter, Body, HTTPException, Request

from . import config, db
from .auth import hash_token, require_admin

router = APIRouter(prefix="/api/admin")

SIGN_KINDS = {"qr", "general", "location", "photo", "gesture", "code"}

def _mask_phone(phone: str) -> str:
    if len(phone) >= 8:
        return phone[:3] + "****" + phone[-4:]
    return phone[:2] + "****" if len(phone) > 2 else phone

def _admin_count(active_only: bool = True) -> int:
    rows = db.q("SELECT role, is_active FROM persons WHERE role='admin'")
    if active_only:
        return sum(1 for r in rows if r["is_active"])
    return len(rows)

def _share_status(share_id: int | None, expires_at: int | None) -> dict:
    if not share_id:
        return {"has_share": False, "share_active": False, "share_expires_at": 0}
    exp = int(expires_at or 0)
    expired = bool(exp and exp < int(time.time()))
    return {"has_share": True, "share_active": not expired, "share_expires_at": exp}

@router.get("/state")
def admin_state(request: Request):
    me = require_admin(request)
    persons = db.all_persons()
    active = sum(1 for p in persons if p.get("is_active", 1))
    shares_active = sum(
        1 for p in persons if _share_status(p.get("share_id"), p.get("share_expires_at"))["share_active"]
    )
    accounts = db.q1("SELECT COUNT(*) c FROM accounts")["c"]
    today = db.events_today()
    from . import captcha as captcha_mod
    try:
        pool = captcha_mod.pool_status()
    except Exception:
        pool = {}
    return {
        "ok": True,
        "me": {"id": me["id"], "name": me["name"]},
        "persons": {"total": len(persons), "active": active},
        "accounts": accounts,
        "shares_active": shares_active,
        "events_today": today,
        "captcha_pool": pool,
        "system": {
            "public_url": config.PUBLIC_URL,
            "cookie_secure": config.COOKIE_SECURE,
            "webhook_configured": bool(config.WEBHOOK_URL),
            "data_xxt": config.USE_DATA_XXT_ROUTE,
        },
    }

@router.post("/selftest")
def admin_selftest(request: Request, body: dict = Body(default={})):
    me = require_admin(request)
    import httpx
    from . import captcha as captcha_mod

    chaoxing_ok = False
    chaoxing_status = 0
    chaoxing_error = ""
    t0 = time.time()
    try:
        r = httpx.get(
            "https://passport2.chaoxing.com/mlogin?fid=&newversion=true",
            timeout=8, trust_env=False, headers={"User-Agent": config.USER_AGENT},
        )
        chaoxing_status = r.status_code
        chaoxing_ok = r.status_code < 500
    except Exception as e:
        chaoxing_error = str(e)
    latency_ms = int((time.time() - t0) * 1000)

    webhook_test = None
    if isinstance(body, dict) and body.get("test_webhook"):
        if not config.WEBHOOK_URL:
            webhook_test = {"ok": False, "detail": "未配置 CXSIGN_WEBHOOK"}
        else:
            try:
                wr = httpx.post(config.WEBHOOK_URL, json={"text": "[cxsign] 管理台测试推送"}, timeout=8, trust_env=False)
                webhook_test = {"ok": wr.status_code < 400, "detail": f"HTTP {wr.status_code}"}
            except Exception as e:
                webhook_test = {"ok": False, "detail": str(e)}
        db.log_event(me["id"], None, "admin", bool(webhook_test["ok"]), f"测试 Webhook：{webhook_test['detail']}")

    try:
        pool = captcha_mod.pool_status()
    except Exception:
        pool = {}

    return {
        "ok": True,
        "chaoxing": {"ok": chaoxing_ok, "status": chaoxing_status, "latency_ms": latency_ms, "error": chaoxing_error},
        "captcha_pool": pool,
        "webhook_test": webhook_test,
    }

@router.get("/persons")
def list_persons(request: Request):
    require_admin(request)
    out = []
    for p in db.all_persons():
        sh = _share_status(p.get("share_id"), p.get("share_expires_at"))
        out.append({
            "id": p["id"], "name": p["name"], "role": p.get("role") or "user",
            "is_active": bool(p.get("is_active", 1)), "note": p.get("note") or "",
            "account_count": p["account_count"],
            "last_login_at": p.get("last_login_at") or 0,
            "created_at": p["created_at"],
            **sh,
        })
    return {"ok": True, "persons": out}

@router.post("/persons")
def create_person(request: Request, body: dict = Body(...)):
    require_admin(request)
    name = (body.get("name") or "").strip()
    if not name or len(name) > 32:
        raise HTTPException(400, "名字不能为空，且不超过 32 字")
    token = secrets.token_urlsafe(12)
    pid = db.create_person(name, hash_token(token), role=(body.get("role") or "user"))
    db.log_event(pid, None, "admin", True, f"创建使用人 {name}")
    return {"ok": True, "id": pid, "token": token}

@router.get("/persons/{pid}")
def person_detail(pid: int, request: Request):
    require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    accounts = []
    for a in db.admin_accounts(pid):
        accounts.append({
            "id": a["id"], "phone": _mask_phone(a["phone"]),
            "name": a["score_name"] or "", "uid": a["uid"] or 0,
            "has_face": bool(a["face_path"]), "logged_in": bool(a["cookies"]),
            "updated_at": a["updated_at"] or 0, "last_error": a["last_error"] or "",
        })
    sh_row = db.get_share(pid)
    sh = _share_status(sh_row["id"] if sh_row else None, sh_row["expires_at"] if sh_row else None)
    return {
        "ok": True,
        "person": {"id": p["id"], "name": p["name"], "role": p.get("role") or "user",
                   "is_active": bool(p.get("is_active", 1)), "note": p.get("note") or "",
                   "last_login_at": p.get("last_login_at") or 0, "created_at": p["created_at"], **sh},
        "accounts": accounts,
        "events": db.admin_events_of(pid, 60),
    }

@router.patch("/persons/{pid}")
def patch_person(pid: int, request: Request, body: dict = Body(...)):
    me = require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    name = body.get("name")
    note = body.get("note")
    if name is not None:
        name = name.strip()
        if not name or len(name) > 32:
            raise HTTPException(400, "名字不能为空，且不超过 32 字")
    if note is not None:
        note = note.strip()[:200]
    db.update_person(pid, name=name, note=note)
    db.log_event(me["id"], None, "admin", True, f"修改使用人 {p['name']}（改{'名' if name is not None else '备注'}）")
    return {"ok": True}

@router.post("/persons/{pid}/token")
def reset_token(pid: int, request: Request):
    me = require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    token = secrets.token_urlsafe(12)
    db.set_person_token(pid, hash_token(token))
    db.log_event(me["id"], None, "admin", True, f"重置使用人 {p['name']} 的口令")
    return {"ok": True, "token": token}

@router.post("/persons/{pid}/active")
def set_active(pid: int, request: Request, body: dict = Body(...)):
    me = require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    active = bool(body.get("active", True))
    if pid == me["id"] and not active:
        raise HTTPException(400, "不能停用自己")
    if (p.get("role") or "user") == "admin" and not active and _admin_count() <= 1:
        raise HTTPException(400, "这是最后一个管理员，不能停用")
    db.set_person_active(pid, active)
    db.log_event(me["id"], None, "admin", True,
                 f"{'启用' if active else '停用'}使用人 {p['name']}")
    return {"ok": True, "is_active": active}

@router.post("/persons/{pid}/role")
def set_role(pid: int, request: Request, body: dict = Body(...)):
    me = require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    role = body.get("role") or "user"
    if role not in ("user", "admin"):
        raise HTTPException(400, "角色只能是 user / admin")
    if pid == me["id"] and role != "admin":
        raise HTTPException(400, "不能降级自己")
    if (p.get("role") or "user") == "admin" and role != "admin" and _admin_count() <= 1:
        raise HTTPException(400, "这是最后一个管理员，不能降级")
    db.set_person_role(pid, role)
    db.log_event(me["id"], None, "admin", True,
                 f"把使用人 {p['name']} 设为{('管理员' if role == 'admin' else '普通用户')}")
    return {"ok": True, "role": role}

@router.delete("/persons/{pid}")
def delete_person(pid: int, request: Request):
    me = require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    if pid == me["id"]:
        raise HTTPException(400, "不能删除自己")
    if (p.get("role") or "user") == "admin" and _admin_count() <= 1:
        raise HTTPException(400, "这是最后一个管理员，不能删除")
    name = p["name"]
    db.delete_person(pid)
    db.log_event(me["id"], None, "admin", True, f"删除使用人 {name}（含其账号与记录）")
    return {"ok": True}

@router.delete("/persons/{pid}/share")
def revoke_person_share(pid: int, request: Request):
    me = require_admin(request)
    row = db.q1("SELECT * FROM persons WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "没有这个使用人")
    p = dict(row)
    removed = db.delete_share(pid)
    if removed:
        db.log_event(me["id"], None, "admin", True, f"撤销使用人 {p['name']} 的帮忙链接")
    return {"ok": True, "removed": removed}

@router.get("/events")
def all_events(request: Request, limit: int = 100, person_id: int | None = None, kind: str = "", ok: int | None = None):
    require_admin(request)
    limit = max(1, min(limit, 300))
    clean_kind = kind.strip()
    out = []
    for e in db.admin_events(limit, person_id=person_id, kind=clean_kind, ok=ok):
        out.append({
            "id": e["id"], "person_id": e["person_id"], "person_name": e.get("person_name") or "(已删除)",
            "account_label": e.get("account_label") or "",
            "kind": e["kind"], "ok": bool(e["ok"]), "message": e["message"],
            "created_at": e["created_at"],
        })
    return {"ok": True, "events": out}
