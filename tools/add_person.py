import hashlib
import secrets
import sys
import time

sys.path.insert(0, __file__.rsplit("/tools/", 1)[0])

from app import db

name = sys.argv[1] if len(sys.argv) > 1 else f"用户{int(time.time()) % 1000}"
token = secrets.token_urlsafe(12)
db.x("INSERT INTO persons(name, token_hash, created_at) VALUES(?,?,?)",
     (name, hashlib.sha256(token.encode()).hexdigest(), int(time.time())))
print(f"{name}\t{token}")
