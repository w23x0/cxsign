import os
import pathlib
import secrets

BASE = pathlib.Path(os.environ.get("CXSIGN_HOME") or pathlib.Path(__file__).resolve().parent.parent).resolve()
DATA_DIR = pathlib.Path(os.environ.get("CXSIGN_DATA") or (BASE / "data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
FACE_DIR = DATA_DIR / "faces"
FACE_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "cxsign.db"
WEB_DIR = BASE / "web"

_SECRET_FILE = DATA_DIR / "secret.key"
if _SECRET_FILE.exists():
    SECRET = _SECRET_FILE.read_bytes()
else:
    SECRET = secrets.token_bytes(32)
    _SECRET_FILE.write_bytes(SECRET)
    os.chmod(_SECRET_FILE, 0o600)

USER_AGENT = (
    "Dalvik/2.1.0 (Linux; U; Android 12; SM-N9006 Build/8aba9e4.0) "
    "(schild:2d97f7b9439f21333c946878fc4d6ccb) (device:SM-N9006) Language/zh_CN "
    "com.chaoxing.mobile/ChaoXingStudy_3_6.7.5_android_phone_10941_314 (@Kalimdor)"
    "_68f184fd763546c1a04ab3a09b3deebb"
)

LOGIN_AES_KEY = b"u2oh6Vu^HWe4_AES"

CLIENT_ID_PUBKEY_B64 = (
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC79d8Ot0hCbxxSISC6x8SCwTBspFSzlLKHJUYqoFNu1TSR"
    "aw4hEYkOnvEaL1VyoxV6HXcDrzwYvaFZaZaPQPFnfCHZy5dQwxcmifgSHqS+oKXw40Ys4cVIqnU5d90S7EWS"
    "RdBglX489jlqVaNcQSkDx2TYmC+DbAq9FV/BU09ISQIDAQAB"
)

CAPTCHA_ID = "Qt9FIw9o4pwRjOyqM6yizZBh682qN2TU"
CAPTCHA_VERSION = "1.1.20"
CAPTCHA_X_TRANSFORM = os.environ.get("CAPTCHA_X_TRANSFORM", "raw")

PUBLIC_URL = os.environ.get("CXSIGN_PUBLIC_URL", "")
WEBHOOK_URL = os.environ.get("CXSIGN_WEBHOOK", "")
LISTEN_HOST = os.environ.get("CXSIGN_HOST", "127.0.0.1")
LISTEN_PORT = int(os.environ.get("CXSIGN_PORT", "8000"))
COOKIE_SECURE = os.environ.get("CXSIGN_COOKIE_SECURE", "1") == "1"
MAX_FACE_IMAGES = 5

LOCATION_JITTER = float(os.environ.get("CXSIGN_LOCATION_JITTER", "0.00005"))
LOCATION_JITTER_TIGHT = float(os.environ.get("CXSIGN_LOCATION_JITTER_TIGHT", "0.00001"))

USE_DATA_XXT_ROUTE = os.environ.get("CXSIGN_DATA_XXT", "1") == "1"

MAP_TILE_URL = os.environ.get(
    "CXSIGN_MAP_TILE_URL",
    "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
).strip()
MAP_TILE_SUBDOMAINS = os.environ.get("CXSIGN_MAP_TILE_SUBDOMAINS", "1234").strip()
MAP_TILE_ATTRIBUTION = os.environ.get("CXSIGN_MAP_TILE_ATTRIBUTION", "地图底图").strip()
MAP_TILE_MAX_ZOOM = int(os.environ.get("CXSIGN_MAP_TILE_MAX_ZOOM", "18"))
