import hashlib
import secrets
import sys

sys.path.insert(0, __file__.rsplit("/tools/", 1)[0])

from app import db

name = sys.argv[1]
row = db.q1("SELECT id FROM persons WHERE name=?", (name,))
if not row:
    rows = db.q("SELECT name FROM persons")
    print("没有这个使用人，现有：", [r["name"] for r in rows])
    raise SystemExit(1)
token = secrets.token_urlsafe(12)
db.x("UPDATE persons SET token_hash=? WHERE id=?", (hashlib.sha256(token.encode()).hexdigest(), row["id"]))
print(f"{name}\t{token}")
