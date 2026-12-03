import hashlib
import secrets

from . import db

def _h(t: str) -> str:
    return hashlib.sha256(t.encode()).hexdigest()

def _mk(name: str, role: str) -> str:
    token = secrets.token_urlsafe(12)
    pid = db.create_person(name, _h(token), role=role)
    db.log_event(pid, None, "admin" if role == "admin" else "init", True, f"创建使用人 {name}")
    return token

def main() -> None:
    rows = db.q("SELECT id FROM persons")
    if rows:
        print("已有使用人，跳过（新管理员用 tools/make_admin.py 建）")
        return
    lines = [f"管理员\t{_mk('管理员', 'admin')}"]
    for i in (1, 2):
        lines.append(f"用户{i}\t{_mk(f'用户{i}', 'user')}")
    print("已创建 1 管理员 + 2 使用人，访问口令如下（只显示这一次，也写入了 data/tokens.txt）：")
    for line in lines:
        print("  " + line)
    print("管理员口令登录后进入 /admin/ 管理平台。")
    from . import config
    out = config.DATA_DIR / "tokens.txt"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    out.chmod(0o600)

if __name__ == "__main__":
    main()
