import base64
import hashlib
import json
import re
import threading
import time
import urllib.parse
import uuid
from typing import Any

import httpx

from . import config
from .crypto import (aes_login_encrypt, build_device_info, decrypt_client_id, face_sign_token,
                     md5_hex, random_device_code)

HOST_ORIGIN = "mobilelearn.chaoxing.com"
HOST_DATA_XXT = "data-xxt.aichaoxing.com"

URL_LOGIN = "https://passport2.chaoxing.com/fanyalogin"
URL_USER_INFO = "https://sso.chaoxing.com/apis/login/userLogin4Uname.do"
URL_COURSE_LIST = "https://mooc1-api.chaoxing.com/mycourse/backclazzdata"
URL_ACTIVITY = "https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist"
URL_SIGN_INFO = "https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo"
URL_PRESIGN = "https://mobilelearn.chaoxing.com/newsign/preSign"
URL_ANALYSIS = "https://mobilelearn.chaoxing.com/pptSign/analysis"
URL_ANALYSIS2 = "https://mobilelearn.chaoxing.com/pptSign/analysis2"
URL_SIGN = "https://mobilelearn.chaoxing.com/pptSign/stuSignajax"
URL_SIGN_DETAIL = "https://mobilelearn.chaoxing.com/newsign/signDetail"
URL_CHECK_FACE_RESULT = "https://mobilelearn.chaoxing.com/pptSign/check-face-result"
URL_FACE_PROFILE = "https://mobilelearn.chaoxing.com/v2/apis/sign/collectionfilephotoEnc"
URL_SHARED_IMAGE = "https://p.cldisk.com/star4/%s/origin.jpg"
URL_CLOUD_TOKEN = "https://pan-yz.chaoxing.com/api/token/uservalid"
URL_CLOUD_UPLOAD = "https://pan-yz.chaoxing.com/upload"
URL_CHECK_SIGN_CODE = "https://mobilelearn.chaoxing.com/widget/sign/pcStuSignController/checkSignCode"

_CLOUD_TOKENS: dict[int, tuple[str, float]] = {}
_CLOUD_LOCK = threading.Lock()

STATUS_PATTERNS = (
    re.compile(r'"primaryAttend"\s*:\s*\{[^{}]*?"status"\s*:\s*(\d+)'),
    re.compile(r"signstatus\s*=\s*(\d+)"),
)
SIGNED_STATUSES = {1, 2, 3, 9}

class CxError(Exception):
    pass

class SessionExpired(CxError):
    pass

def _is_login_response(resp: httpx.Response) -> bool:
    if resp.status_code in (401, 403):
        return True
    url = str(resp.url)
    loc = resp.headers.get("location", "")
    for target in (url, loc):
        if "passport2.chaoxing.com" in target or "/mlogin" in target:
            return True
    text = resp.text or ""
    return "fanyalogin" in text and "passport2" in text

class Cx:

    def __init__(self, cookies: dict | None = None, device_code: str = "", fid: int = 0,
                 puid: int = 0, name: str = "", client_id: str = "", uid: int = 0):
        self.cookies: dict[str, str] = dict(cookies or {})
        self.device_code = device_code or random_device_code()
        self.fid = fid
        self.puid = puid
        self.uid = uid
        self.name = name
        self.client_id = client_id
        self._face_token: dict | None = None
        self._cookie_lock = threading.Lock()
        self._http = httpx.Client(
            timeout=httpx.Timeout(20.0, connect=10.0),
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10, keepalive_expiry=120.0),
            follow_redirects=True,
            trust_env=False,
            headers={"User-Agent": config.USER_AGENT},
        )

    def close(self) -> None:
        try:
            self._http.close()
        except Exception:
            pass

    def clear_cookies(self) -> None:
        with self._cookie_lock:
            self.cookies.clear()

    def cookies_snapshot(self) -> dict[str, str]:
        with self._cookie_lock:
            return dict(self.cookies)

    def _headers(self, extra: dict | None = None) -> dict:
        h = {"User-Agent": config.USER_AGENT}
        with self._cookie_lock:
            if self.cookies:
                h["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        if extra:
            h.update(extra)
        return h

    def _absorb_cookies(self, resp: httpx.Response) -> None:
        raw_list = resp.headers.get_list("set-cookie")
        if not raw_list:
            return
        with self._cookie_lock:
            for raw in raw_list:
                first = raw.split(";", 1)[0]
                if "=" not in first:
                    continue
                k, v = first.split("=", 1)
                k, v = k.strip(), v.strip()
                if not k:
                    continue
                if v in ("", "deleted"):
                    self.cookies.pop(k, None)
                else:
                    self.cookies[k] = v

    def _request(self, method: str, url: str, params: Any = None, data: Any = None,
                 content: Any = None, files: Any = None, headers: dict | None = None, **kw) -> httpx.Response:
        parsed = urllib.parse.urlparse(url)
        if config.USE_DATA_XXT_ROUTE and parsed.netloc == HOST_ORIGIN and "follow_redirects" not in kw:
            routed_url = urllib.parse.urlunparse(parsed._replace(netloc=HOST_DATA_XXT))
            routed_headers = self._headers(headers)
            routed_headers["Host"] = HOST_ORIGIN
            try:
                r = self._http.request(
                    method, routed_url, params=params, data=data, content=content, files=files,
                    headers=routed_headers, follow_redirects=False, **kw,
                )
                self._absorb_cookies(r)
                if r.status_code in (301, 302, 303, 307, 308):
                    loc = r.headers.get("location", "")
                    if "passport2.chaoxing.com" in loc or "/mlogin" in loc:
                        return r
                    if loc:
                        abs_loc = urllib.parse.urljoin(url, loc)
                        r2 = self._http.get(abs_loc, headers=self._headers(headers), follow_redirects=True, **kw)
                        self._absorb_cookies(r2)
                        return r2
                if r.status_code not in (404, 502, 503, 504):
                    return r
            except httpx.RequestError:
                pass
        r = self._http.request(
            method, url, params=params, data=data, content=content, files=files,
            headers=self._headers(headers), **kw,
        )
        self._absorb_cookies(r)
        return r

    def get(self, url: str, params: Any = None, headers: dict | None = None, **kw) -> httpx.Response:
        return self._request("GET", url, params=params, headers=headers, **kw)

    def post(self, url: str, data: Any = None, content: Any = None, files: Any = None,
             headers: dict | None = None, params: Any = None, **kw) -> httpx.Response:
        return self._request("POST", url, params=params, data=data, content=content, files=files, headers=headers, **kw)

    def login(self, phone: str, password: str) -> None:
        data = {
            "fid": "-1",
            "uname": aes_login_encrypt(phone),
            "password": aes_login_encrypt(password),
            "refer": "https%3A%2F%2Fi.chaoxing.com",
            "t": "true",
            "forbidotherlogin": "0",
            "validate": "",
            "doubleFactorLogin": "0",
            "independentId": "0",
            "independentNameId": "0",
        }
        r = self.post(URL_LOGIN, data=data, headers={"X-Requested-With": "XMLHttpRequest"})
        try:
            j = r.json()
        except Exception:
            raise CxError(f"登录响应无法解析（HTTP {r.status_code}）")
        if not j.get("status"):
            msg = j.get("msg2") or j.get("msg") or "登录失败"
            raise CxError(str(msg))

    def fetch_user_info(self) -> dict:
        android_id = hashlib.sha256((self.uid and str(self.uid) or "cxsign").encode()).hexdigest()[:16]
        try:
            data = {"data": build_device_info(android_id)}
            r = self.post(URL_USER_INFO, data=data)
        except Exception:
            r = self.get(URL_USER_INFO)
        try:
            j = r.json()
        except Exception:
            raise CxError(f"获取用户信息失败（HTTP {r.status_code}）")
        msg = j.get("msg")
        if not isinstance(msg, dict):
            raise CxError(f"获取用户信息失败：{j.get('errorMsg') or r.text[:200]}")
        self.name = msg.get("name") or self.name
        self.puid = int(msg.get("puid") or 0)
        self.uid = int(msg.get("uid") or 0)
        self.fid = int(msg.get("fid") or 0)
        cid = msg.get("clientId") or ""
        if cid:
            self.client_id = cid
        return msg

    def courses(self) -> list[dict]:
        r = self.get(URL_COURSE_LIST, params={"view": "json", "rss": "1"})
        if _is_login_response(r):
            raise SessionExpired("会话已失效，请重新登录")
        try:
            j = r.json()
        except Exception:
            raise CxError(f"课程列表解析失败（HTTP {r.status_code}）：{r.text[:200]}")
        if "channelList" not in j and int(j.get("result") or 1) == 0:
            raise SessionExpired("会话已失效，请重新登录")
        out = []
        for ch in j.get("channelList") or []:
            content = ch.get("content") or {}
            if "course" not in content or "cataName" not in ch:
                continue
            try:
                cc = (content["course"].get("data") or [{}])[0]
            except Exception:
                continue
            if not cc.get("id"):
                continue
            out.append({
                "name": cc.get("name") or content.get("name") or "",
                "teacher": cc.get("teacherfactor") or "",
                "course_id": int(cc["id"]),
                "class_id": int(content.get("id") or 0),
                "image": cc.get("imageurl") or "",
            })
        return out

    def activities(self, course_id: int, class_id: int) -> list[dict]:
        r = self.get(URL_ACTIVITY, params={"courseId": course_id, "classId": class_id,
                                          "fid": self.fid, "showNotStartedActive": "0"})
        if _is_login_response(r):
            raise SessionExpired("会话已失效，请重新登录")
        try:
            j = r.json()
        except Exception:
            raise CxError(f"活动列表解析失败（HTTP {r.status_code}）：{r.text[:200]}")
        data = j.get("data")
        if not isinstance(data, dict):
            raise CxError(j.get("errorMsg") or "获取活动列表失败")
        out = []
        for a in data.get("activeList") or []:
            if a.get("type") not in (2, 74):
                continue
            out.append({
                "active_id": int(a.get("id") or 0),
                "other_id": str(a.get("otherId")),
                "name": a.get("nameOne") or "",
                "name_four": a.get("nameFour") or "",
                "start_time": a.get("startTime") or 0,
                "end_time": a.get("endTime") or 0,
                "status": a.get("status"),
                "user_status": a.get("userStatus"),
                "active_type": a.get("activeType"),
            })
        return out

    def sign_info(self, active_id: int) -> dict:
        r = self.get(URL_SIGN_INFO, params={"activeId": active_id})
        if _is_login_response(r):
            raise SessionExpired("会话已失效，请重新登录")
        try:
            j = r.json()
        except Exception:
            raise CxError(f"签到信息解析失败（HTTP {r.status_code}）：{r.text[:200]}")
        data = j.get("data")
        if not isinstance(data, dict):
            msg = j.get("errorMsg") or j.get("msg") or ""
            if not msg or msg == "no data":
                msg = "签到活动不存在或已失效（请用最新二维码重试）"
            raise CxError(str(msg))
        return data

    def presign_url(self, course_id: int, class_id: int, active_id: int) -> str:
        return (
            f"https://{HOST_ORIGIN}/newsign/preSign"
            f"?courseId={int(course_id or 0)}&classId={int(class_id or 0)}"
            f"&activePrimaryId={int(active_id)}&general=1&sys=1&ls=1&appType=15"
            f"&uid={int(self.puid)}&isTeacherViewOpen=0"
        )

    def presign(self, course_id: int, class_id: int, active_id: int, ext: str = "") -> str:
        r = self.post(
            URL_PRESIGN,
            params={
                "courseId": int(course_id or 0),
                "classId": int(class_id or 0),
                "activePrimaryId": int(active_id),
                "general": "1",
                "sys": "1",
                "ls": "1",
                "appType": "15",
                "uid": self.puid,
                "isTeacherViewOpen": "0",
            },
            data={"ext": ext or ""},
            headers={"Referer": f"https://{HOST_ORIGIN}"},
        )
        if _is_login_response(r):
            raise SessionExpired("会话已失效，请重新登录")
        if "校验失败，未查询到活动数据" in (r.text or ""):
            raise CxError("此用户不在班级或活动不存在")
        return r.text

    def analysis(self, active_id: int, referer: str = "") -> tuple[bool, str]:
        hdrs = {"Referer": referer} if referer else None
        try:
            r = self.get(URL_ANALYSIS, params={"vs": "1", "DB_STRATEGY": "RANDOM", "aid": int(active_id)}, headers=hdrs)
            if _is_login_response(r):
                raise SessionExpired("会话已失效，请重新登录")
            if r.status_code != 200:
                return False, f"analysis HTTP {r.status_code}"
            m = re.search(r"code='\+'([a-f0-9]+)'", r.text) or re.search(r"code='\+'([0-9a-zA-Z]+)'", r.text)
            if not m:
                m2 = re.search(r"code\s*=\s*'?\+?'?([0-9a-zA-Z]{6,})", r.text)
                if not m2:
                    return False, "analysis 未返回 code"
                code = m2.group(1)
            else:
                code = m.group(1)
            r2 = self.get(URL_ANALYSIS2, params={"DB_STRATEGY": "RANDOM", "code": code}, headers=hdrs)
            if r2.status_code != 200:
                return False, f"analysis2 HTTP {r2.status_code}"
            return True, code
        except SessionExpired:
            raise
        except Exception as e:
            return False, str(e)

    @staticmethod
    def presign_status(body: str) -> str:
        if "下次早点哦" in body:
            return "expired"
        for pat in STATUS_PATTERNS:
            m = pat.search(body)
            if m and int(m.group(1)) in SIGNED_STATUSES:
                return "signed"
        return "ready"

    def cloud_token(self, refresh: bool = False) -> str:
        cache_key = self.uid or self.puid
        if cache_key and not refresh:
            with _CLOUD_LOCK:
                cached = _CLOUD_TOKENS.get(cache_key)
                if cached and time.time() - cached[1] < 600:
                    return cached[0]
        r = self.get(URL_CLOUD_TOKEN)
        if _is_login_response(r):
            raise SessionExpired("获取云盘 token 失败（登录态已失效）")
        try:
            j = r.json()
        except Exception:
            raise CxError(f"获取云盘 token 失败（HTTP {r.status_code}）")
        token = j.get("_token")
        if not token:
            raise SessionExpired("获取云盘 token 失败（登录态可能已失效）")
        if cache_key:
            with _CLOUD_LOCK:
                _CLOUD_TOKENS[cache_key] = (str(token), time.time())
        return str(token)

    def upload_image(self, content: bytes, filename: str | None = None) -> str:
        fname = filename or f"{uuid.uuid4()}.jpg"
        last_err = ""
        for refresh in (False, True):
            token = self.cloud_token(refresh=refresh)
            files = {"file": (fname, content, "image/jpeg")}
            r = self.post(
                URL_CLOUD_UPLOAD,
                params={"_from": "mobilelearn", "_token": token},
                data={"puid": str(self.puid)},
                files=files,
            )
            try:
                j = r.json()
            except Exception:
                last_err = f"上传图片失败（HTTP {r.status_code}）：{r.text[:200]}"
                continue
            object_id = j.get("objectId")
            if object_id:
                return str(object_id)
            last_err = f"上传图片失败：{j.get('msg') or r.text[:200]}"
        raise CxError(last_err or "上传图片失败")

    def face_token(self) -> dict | None:
        if self._face_token is not None:
            return self._face_token or None
        info = decrypt_client_id(self.client_id or "")
        if not info:
            self._face_token = {}
            return None
        cid, sc = info.get("cid"), info.get("sc")
        if not cid or not sc:
            self._face_token = {}
            return None
        self._face_token = {"cxcid": str(cid), "sc": str(sc)}
        return self._face_token

    def face_enc(self, object_id: str, active_id: int, referer: str = "") -> tuple[str, str]:
        cxtime = str(int(time.time() * 1000))
        fields = {"currentFaceId": object_id, "LiveDetectionStatus": "1", "collectStatus": "1"}
        payload: dict[str, Any] = {
            "currentFaceId": object_id,
            "LiveDetectionStatus": 1,
            "collectStatus": 1,
            "cxtime": cxtime,
        }
        tok = self.face_token()
        if tok:
            payload["cxcid"] = tok["cxcid"]
            payload["signToken"] = face_sign_token(fields, cxtime, tok["cxcid"], tok["sc"])
        hdrs = {"Referer": referer} if referer else None
        r = self.get(URL_CHECK_FACE_RESULT, params={
            "DB_STRATEGY": "PRIMARY_KEY",
            "STRATEGY_PARA": "activeId",
            "activeId": active_id,
            "faceResult": json.dumps(payload, separators=(",", ":"), ensure_ascii=False),
        }, headers=hdrs)
        try:
            j = r.json()
        except Exception:
            raise CxError(f"获取人脸凭证失败（HTTP {r.status_code}）：{r.text[:200]}")
        enc = j.get("enc")
        if not enc:
            raise CxError(f"获取人脸凭证失败：{j.get('msg') or r.text[:200]}")
        return str(enc), str(j.get("code") or "")

    def profile_face_bytes(self) -> bytes:
        r = self.get(URL_FACE_PROFILE, params={"DB_STRATEGY": "DEFAULT"})
        if _is_login_response(r):
            raise SessionExpired("会话已失效，请重新登录")
        try:
            j = r.json()
        except Exception:
            raise CxError(f"获取人脸资料失败（HTTP {r.status_code}）")
        data = j.get("data") or {}
        old = data.get("oldObjectId") or ""
        if not old:
            raise CxError("该账号没有已采集的人脸照片")
        r2 = self._http.get(URL_SHARED_IMAGE % old, headers=self._headers())
        r2.raise_for_status()
        return r2.content

    def raw_sign(self, params: list[tuple[str, str]], referer: str = "") -> str:
        encoded = urllib.parse.urlencode(params).encode("utf-8")
        r = self.post(
            URL_SIGN,
            content=encoded,
            headers={
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "Referer": referer or f"https://{HOST_ORIGIN}",
                "X-Requested-With": "XMLHttpRequest",
            },
        )
        if _is_login_response(r):
            raise SessionExpired("会话已失效，请重新登录")
        return (r.text or "").strip()

    def sign_detail(self, active_id: int, code: str) -> dict | None:
        try:
            r = self.get(URL_SIGN_DETAIL, params={
                "activePrimaryId": active_id, "type": "1", "msg": code,
            })
            return r.json()
        except Exception:
            return None

    def check_sign_code(self, active_id: int, sign_code: str) -> bool:
        try:
            r = self.get(URL_CHECK_SIGN_CODE, params={"activeId": active_id, "signCode": sign_code})
            return int(r.json().get("result") or 0) == 1
        except Exception as e:
            raise CxError(f"签到码校验请求失败：{e}")
