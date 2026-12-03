import base64
import hashlib
import json
import os
import uuid

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from . import config

def md5_hex(text: str) -> str:
    return hashlib.md5(text.encode("utf-8")).hexdigest()

def _pkcs7_pad(data: bytes, block: int = 16) -> bytes:
    n = block - len(data) % block
    return data + bytes([n]) * n

def _pkcs7_unpad(data: bytes) -> bytes:
    return data[:-data[-1]]

def aes_login_encrypt(text: str) -> str:
    key = config.LOGIN_AES_KEY
    enc = Cipher(algorithms.AES(key), modes.CBC(key)).encryptor()
    out = enc.update(_pkcs7_pad(text.encode("utf-8"))) + enc.finalize()
    return base64.b64encode(out).decode()

def aes_encrypt_at_rest(text: str) -> str:
    key = config.SECRET[:32]
    nonce = os.urandom(12)
    ct = AESGCM(key).encrypt(nonce, text.encode("utf-8"), b"cxsign")
    return base64.b64encode(nonce + ct).decode()

def aes_decrypt_at_rest(blob: str) -> str:
    raw = base64.b64decode(blob)
    key = config.SECRET[:32]
    return AESGCM(key).decrypt(raw[:12], raw[12:], b"cxsign").decode("utf-8")

def random_device_code() -> str:
    raw = hashlib.sha256(
        (uuid.uuid4().hex + uuid.uuid4().hex).encode()
    ).digest()
    return base64.b64encode(raw + raw).decode()

def decrypt_client_id(client_id: str) -> dict | None:
    if not client_id:
        return None
    try:
        der = base64.b64decode(client_id)
        pub = serialization.load_der_public_key(base64.b64decode(config.CLIENT_ID_PUBKEY_B64))
        nums = pub.public_numbers()
        n, e = nums.n, nums.e
        block_size = (n.bit_length() + 7) // 8
        out = bytearray()
        for offset in range(0, len(der), block_size):
            block = der[offset:offset + block_size]
            if len(block) < block_size:
                block = block + b"\x00" * (block_size - len(block))
            value = int.from_bytes(block, "big")
            plain = pow(value, e, n).to_bytes(block_size, "big")
            if not (len(plain) > 2 and plain[0] == 0 and plain[1] == 1):
                return None
            sep = plain.find(b"\x00", 2)
            if sep <= 2:
                return None
            out += plain[sep + 1:]
        return json.loads(out.decode("utf-8"))
    except Exception:
        return None

def face_sign_token(fields: dict, cxtime: str, cxcid: str, sc: str) -> str:
    signed = {str(k): str(v) for k, v in fields.items()}
    signed["cxtime"] = cxtime
    signed["cxcid"] = cxcid
    return md5_hex("".join(f"{k}{signed[k]}" for k in sorted(signed)) + sc)

DEVICE_TEMPLATE = {
    "mediaDrmId": "",
    "oaid": "",
    "platform": "android",
    "os_name": "android",
    "os_ver": "12",
    "os_lang": "zh-CN",
    "brand": "samsung",
    "board": "universal5420",
    "hardware": "exynos5",
    "model": "SM-N9006",
    "cpu_ar": "arm64-v8a,armeabi-v7a,armeabi",
    "app_name": "com.chaoxing.mobile",
    "app_ver": "6.7.5",
    "versionCode": "10941",
    "signatures": "1e27068798b6697821abbeb44a17da5483c4fb7fad7b9ce7890465ed04d0cbe0",
    "resolution": "1080*1920",
    "dpi": "2.75",
}
FINGERPRINT = "samsung/ha3gxx/ha3g:12/SP1A.210812.016/N9006XXUGBOJ1:user/release-keys"

def build_device_info(android_id: str) -> str:
    import time as _t
    from cryptography.hazmat.primitives.asymmetric import padding

    uid = hashlib.sha256(f"com.chaoxing.mobile:{android_id}:{FINGERPRINT}".encode()).hexdigest()
    obj = {
        "deviceUniqueId": uid,
        "cdid": uid,
        "device_id": uid,
        "android_id": android_id,
    }
    obj.update(DEVICE_TEMPLATE)
    obj["time_stamp"] = int(_t.time() * 1000)
    plain = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    pub = serialization.load_der_public_key(base64.b64decode(config.CLIENT_ID_PUBKEY_B64))
    out = bytearray()
    for i in range(0, len(plain), 117):
        out += pub.encrypt(plain[i:i + 117], padding.PKCS1v15())
    return base64.b64encode(bytes(out)).decode()
