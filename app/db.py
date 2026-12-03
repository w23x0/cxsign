import json
import pathlib
import sqlite3
import threading
import time
from typing import Any

from . import config

_lock = threading.RLock()
_conn: sqlite3.Connection | None = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS persons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT DEFAULT 'user',
  is_active INTEGER DEFAULT 1,
  note TEXT DEFAULT '',
  last_login_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL,
  phone TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  score_name TEXT DEFAULT '',
  puid INTEGER DEFAULT 0,
  uid INTEGER DEFAULT 0,
  fid INTEGER DEFAULT 0,
  device_code TEXT DEFAULT '',
  client_id TEXT DEFAULT '',
  cookies TEXT DEFAULT '',
  face_path TEXT DEFAULT '',
  face_obj_id TEXT DEFAULT '',
  updated_at INTEGER DEFAULT 0,
  last_error TEXT DEFAULT '',
  UNIQUE(person_id, phone)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL,
  account_id INTEGER,
  kind TEXT NOT NULL,
  ok INTEGER NOT NULL,
  message TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events(created_at DESC);
CREATE TABLE IF NOT EXISTS share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT NOT NULL,
  expires_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
"""

def conn() -> sqlite3.Connection:
    global _conn
    with _lock:
        if _conn is None:
            _conn = sqlite3.connect(config.DB_PATH, check_same_thread=False)
            _conn.row_factory = sqlite3.Row
            _conn.execute("PRAGMA busy_timeout=5000")
            try:
                _conn.execute("PRAGMA journal_mode=WAL")
            except sqlite3.OperationalError:
                pass
            _conn.executescript(SCHEMA)
            _conn.commit()
            _migrate()
        return _conn

def _migrate() -> None:
    cols = {r["name"] for r in conn().execute("PRAGMA table_info(persons)")}
    for col, decl in {
        "role": "TEXT DEFAULT 'user'",
        "is_active": "INTEGER DEFAULT 1",
        "note": "TEXT DEFAULT ''",
        "last_login_at": "INTEGER DEFAULT 0",
    }.items():
        if col not in cols:
            conn().execute(f"ALTER TABLE persons ADD COLUMN {col} {decl}")
    conn().commit()

def q(sql: str, args: tuple = ()) -> list[sqlite3.Row]:
    with _lock:
        return conn().execute(sql, args).fetchall()

def q1(sql: str, args: tuple = ()) -> sqlite3.Row | None:
    rows = q(sql, args)
    return rows[0] if rows else None

def x(sql: str, args: tuple = ()) -> int:
    with _lock:
        c = conn()
        cur = c.execute(sql, args)
        c.commit()
        return cur.lastrowid

def row_to_account(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    d["cookies"] = json.loads(d["cookies"]) if d.get("cookies") else {}
    return d

def get_accounts(person_id: int) -> list[dict]:
    return [row_to_account(r) for r in q("SELECT * FROM accounts WHERE person_id=? ORDER BY id", (person_id,))]

def get_account(account_id: int) -> dict | None:
    row = q1("SELECT * FROM accounts WHERE id=?", (account_id,))
    return row_to_account(row) if row else None

def save_account(acc: dict) -> None:
    x(
        """UPDATE accounts SET score_name=?, puid=?, uid=?, fid=?, device_code=?, client_id=?,
           cookies=?, face_path=?, face_obj_id=?, updated_at=?, last_error=? WHERE id=?""",
        (
            acc.get("score_name", ""), acc.get("puid", 0), acc.get("uid", 0), acc.get("fid", 0),
            acc.get("device_code", ""), acc.get("client_id", ""),
            json.dumps(acc.get("cookies") or {}, ensure_ascii=False),
            acc.get("face_path", ""), acc.get("face_obj_id", ""),
            int(time.time()), acc.get("last_error", ""), acc["id"],
        ),
    )

def upsert_account(person_id: int, phone: str, password_enc: str) -> int:
    row = q1("SELECT id FROM accounts WHERE person_id=? AND phone=?", (person_id, phone))
    if row:
        x("UPDATE accounts SET password_enc=?, updated_at=? WHERE id=?", (password_enc, int(time.time()), row["id"]))
        return row["id"]
    return x(
        "INSERT INTO accounts(person_id, phone, password_enc, updated_at) VALUES(?,?,?,?)",
        (person_id, phone, password_enc, int(time.time())),
    )

def delete_account(person_id: int, account_id: int) -> None:
    x("DELETE FROM accounts WHERE id=? AND person_id=?", (account_id, person_id))

def log_event(person_id: int, account_id: int | None, kind: str, ok: bool, message: str) -> None:
    x(
        "INSERT INTO events(person_id, account_id, kind, ok, message, created_at) VALUES(?,?,?,?,?,?)",
        (person_id, account_id, kind, 1 if ok else 0, message[:1000], int(time.time())),
    )

def recent_events(person_id: int, limit: int = 50) -> list[dict]:
    rows = q(
        """SELECT e.*, p.name AS person_name, a.score_name
           FROM events e
           LEFT JOIN persons p ON p.id=e.person_id
           LEFT JOIN accounts a ON a.id=e.account_id AND a.person_id=e.person_id
           WHERE e.person_id=? AND e.kind!='login'
           ORDER BY e.id DESC LIMIT ?""",
        (person_id, limit),
    )
    events = []
    for row in rows:
        event = dict(row)
        name = event.pop("score_name")
        if event["account_id"] is not None:
            account_id = event["account_id"]
            event["account_label"] = name or f"账号 #{account_id}"
        events.append(event)
    return events

def create_person(name: str, token_hash: str, role: str = "user") -> int:
    return x("INSERT INTO persons(name, token_hash, role, created_at) VALUES(?,?,?,?)",
             (name, token_hash, role, int(time.time())))

def set_person_token(pid: int, token_hash: str) -> None:
    x("UPDATE persons SET token_hash=? WHERE id=?", (token_hash, pid))

def set_person_active(pid: int, active: bool) -> None:
    x("UPDATE persons SET is_active=? WHERE id=?", (1 if active else 0, pid))

def set_person_role(pid: int, role: str) -> None:
    x("UPDATE persons SET role=? WHERE id=?", (role, pid))

def update_person(pid: int, name: str | None = None, note: str | None = None) -> None:
    if name is not None:
        x("UPDATE persons SET name=? WHERE id=?", (name, pid))
    if note is not None:
        x("UPDATE persons SET note=? WHERE id=?", (note, pid))

def touch_login(pid: int) -> None:
    x("UPDATE persons SET last_login_at=? WHERE id=?", (int(time.time()), pid))

def delete_person(pid: int) -> None:
    for r in q("SELECT face_path FROM accounts WHERE person_id=?", (pid,)):
        if r["face_path"]:
            try:
                pathlib.Path(r["face_path"]).unlink(missing_ok=True)
            except OSError:
                pass
    x("DELETE FROM accounts WHERE person_id=?", (pid,))
    x("DELETE FROM events WHERE person_id=?", (pid,))
    x("DELETE FROM share_links WHERE person_id=?", (pid,))
    x("DELETE FROM persons WHERE id=?", (pid,))

def all_persons() -> list[dict]:
    return [dict(r) for r in q(
        "SELECT p.*, "
        "(SELECT COUNT(*) FROM accounts a WHERE a.person_id=p.id) AS account_count, "
        "(SELECT expires_at FROM share_links s WHERE s.person_id=p.id) AS share_expires_at, "
        "(SELECT id FROM share_links s WHERE s.person_id=p.id) AS share_id "
        "FROM persons p ORDER BY p.id"
    )]

def admin_events(limit: int = 100, person_id: int | None = None, kind: str = "", ok: int | None = None) -> list[dict]:
    clauses: list[str] = []
    args: list[Any] = []
    if person_id is not None:
        clauses.append("e.person_id=?")
        args.append(int(person_id))
    if kind:
        clauses.append("e.kind=?")
        args.append(kind)
    if ok is not None:
        clauses.append("e.ok=?")
        args.append(1 if ok else 0)
    where = ("WHERE " + " AND ".join(clauses) + " ") if clauses else ""
    args.append(limit)
    rows = q(
        f"""SELECT e.*, p.name AS person_name, a.score_name
           FROM events e
           LEFT JOIN persons p ON p.id = e.person_id
           LEFT JOIN accounts a ON a.id = e.account_id AND a.person_id = e.person_id
           {where}ORDER BY e.id DESC LIMIT ?""",
        tuple(args),
    )
    events = []
    for row in rows:
        event = dict(row)
        name = event.pop("score_name")
        if event["account_id"] is not None:
            event["account_label"] = name or f"账号 #{event['account_id']}"
        events.append(event)
    return events

def admin_events_of(person_id: int, limit: int = 100) -> list[dict]:
    return recent_events(person_id, limit)

def events_today() -> dict:
    now_local = time.localtime()
    day0 = int(time.mktime((now_local.tm_year, now_local.tm_mon, now_local.tm_mday, 0, 0, 0, 0, 0, -1)))
    total = ok = 0
    for r in q("SELECT ok, COUNT(*) c FROM events WHERE created_at>=? GROUP BY ok", (day0,)):
        total += r["c"]
        if r["ok"]:
            ok = r["c"]
    return {"total": total, "ok": ok}

def admin_accounts(person_id: int) -> list[dict]:
    return [dict(r) for r in q(
        "SELECT id, phone, score_name, puid, uid, fid, face_path, updated_at, last_error, cookies "
        "FROM accounts WHERE person_id=? ORDER BY id", (person_id,)
    )]

def get_share(person_id: int) -> dict | None:
    row = q1("SELECT * FROM share_links WHERE person_id=?", (person_id,))
    return dict(row) if row else None

def share_by_hash(token_hash: str) -> dict | None:
    row = q1("SELECT * FROM share_links WHERE token_hash=?", (token_hash,))
    return dict(row) if row else None

def save_share(person_id: int, token_hash: str, token_enc: str, expires_at: int) -> None:
    x("DELETE FROM share_links WHERE person_id=?", (person_id,))
    x("INSERT INTO share_links(person_id, token_hash, token_enc, expires_at, created_at) VALUES(?,?,?,?,?)",
      (person_id, token_hash, token_enc, expires_at, int(time.time())))

def delete_share(person_id: int) -> bool:
    with _lock:
        c = conn()
        cur = c.execute("DELETE FROM share_links WHERE person_id=?", (person_id,))
        c.commit()
        return cur.rowcount > 0
