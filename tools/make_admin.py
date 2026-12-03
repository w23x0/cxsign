import hashlib
import secrets
import sys

sys.path.insert(0, __file__.rsplit("/tools/", 1)[0])

from app import db

def main() -> None:
    name = sys.argv[1] if len(sys.argv) > 1 else "管理员"
    row = db.q1("SELECT * FROM persons WHERE name=?", (name,))
    if row:
        db.set_person_role(row["id"], "admin")
        print(f"已把 {name} 提升为管理员（口令不变，用原口令登录 /admin/）")
        return
    token = secrets.token_urlsafe(12)
    pid = db.create_person(name, hashlib.sha256(token.encode()).hexdigest(), role="admin")
    db.log_event(pid, None, "admin", True, f"创建管理员 {name}")
    line = f"{name}\t{token}"
    try:
        from app import config
        out = config.DATA_DIR / "tokens.txt"
        existed = out.exists()
        with open(out, "a", encoding="utf-8") as f:
            f.write(line + "\n")
        if not existed:
            out.chmod(0o600)
        print("（口令同时追加到了 " + str(out) + "）")
    except Exception:
        pass
    print(f"管理员 {name} 已创建，访问口令（只显示这一次）：\n  {token}")
    print("用它在签到页登录后点“管理”，或直接打开 /admin/ 登录。")

if __name__ == "__main__":
    main()
