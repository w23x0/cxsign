import json
import math
import random
import re
import threading
import time
import urllib.parse
from typing import Any, Callable

from . import config
from .captcha import CaptchaError
from . import captcha as captcha_mod
from .cx import Cx, CxError, SessionExpired
from .crypto import random_device_code

class AlreadySigned(Exception):
    pass

class SignBlocked(Exception):

    def __init__(self, challenge: dict, state: "SignRun", predicted: int | None = None):
        self.challenge = challenge
        self.state = state
        self.predicted = predicted

class ManualCaptcha(Exception):
    pass

class LocationRequired(Exception):

    def __init__(self, info: dict, course_id: int = 0, class_id: int = 0):
        self.info = info or {}
        self.course_id = int(course_id or 0)
        self.class_id = int(class_id or 0)

def parse_qr(raw: str) -> dict:
    raw = (raw or "").strip()
    if not raw:
        raise ValueError("二维码内容为空")
    if raw.startswith("SIGNIN:"):
        content = raw[len("SIGNIN:"):].split("-", 1)[0]
        params: dict[str, str] = {}
        for part in content.split("&"):
            if "=" not in part:
                continue
            k, v = part.split("=", 1)
            k = k.strip().lower()
            v = v.strip()
            if k and v:
                params[k] = v
        enc = params.get("enc", "")
        if not enc:
            raise ValueError("二维码中没有 enc 参数")
        aid = None
        for key in ("aid", "id"):
            if key in params:
                try:
                    aid = int(params[key])
                    break
                except ValueError:
                    pass
        code = params.get("code") or params.get("c") or None
        return {"aid": aid, "code": code, "enc": enc}

    parsed = urllib.parse.urlparse(raw)
    if not parsed.scheme:
        raise ValueError("无法识别的二维码内容")
    qs = urllib.parse.parse_qs(parsed.query)
    enc = (qs.get("enc") or [""])[0]
    if not enc:
        raise ValueError("二维码中没有 enc 参数")
    aid = None
    for key in ("id", "aid"):
        if qs.get(key):
            try:
                aid = int(qs[key][0])
                break
            except ValueError:
                pass
    return {"aid": aid, "code": (qs.get("c") or [None])[0], "enc": enc}

def _q(params: list[tuple[str, Any]]) -> list[tuple[str, str]]:
    out = []
    for k, v in params:
        if v is None:
            continue
        out.append((k, str(v)))
    return out

def _jitter(value: float, spread: float | None = None) -> float:
    if spread is None:
        spread = config.LOCATION_JITTER
    return round(value + random.uniform(-spread, spread), 6)

def location_json(lat: float, lon: float, address: str, *, include_mock: bool = True) -> str:
    payload: dict[str, Any] = {
        "result": 1,
        "latitude": float(f"{lat:.6f}"),
        "longitude": float(f"{lon:.6f}"),
        "address": address,
    }
    if include_mock:
        payload["mockData"] = "{\"strategy\":0,\"probability\":-1}"
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

def _extract_info_location(info: dict | None) -> tuple[float, float, str] | None:
    if not isinstance(info, dict):
        return None
    raw_lat = info.get("locationLatitude")
    raw_lon = info.get("locationLongitude")
    if raw_lat in (None, "") or raw_lon in (None, ""):
        return None
    try:
        lat = float(raw_lat)
        lon = float(raw_lon)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)):
        return None
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return None
    if (abs(lat) < 1e-6 and abs(lon) < 1e-6) or (lat == -1.0 and lon == -1.0):
        return None
    addr = str(info.get("locationText") or info.get("address") or "").strip()
    return lat, lon, addr

class SignRun:
    def __init__(self, cx: Cx, acc: dict, kind: str, active_id: int, *, enc: str = "",
                 code: str = None, course_id: int = 0, class_id: int = 0,
                 lat: float | None = None, lon: float | None = None, address: str = "",
                 object_id: str = "", sign_code: str = "", face_loader: Callable[[dict], bytes] | None = None,
                 on_progress: Callable[[str, str], None] | None = None,
                 prepared: dict | None = None):
        self.cx = cx
        self.acc = acc
        self.kind = kind
        self.active_id = int(active_id)
        self.enc = enc
        self.code = code
        self.course_id = int(course_id or 0)
        self.class_id = int(class_id or 0)
        self.lat = lat
        self.lon = lon
        self.address = address or ""
        self.loc_tightened = False
        self.location_failed = False
        self.object_id = object_id
        self.sign_code = sign_code
        self.face_loader = face_loader
        self.enc2: str | None = None
        self.validate: str | None = None
        self.face_obj: str | None = None
        self.face_code: str = ""
        self.face_fail_code: int | None = None
        self.face_fail_confirmed: str = "0"
        self.info: dict = {}
        self.log: list[str] = []
        self.face_attempts = 0
        self.last_face_error = ""
        self.on_progress = on_progress
        self.face_force_upload = False
        self.prepared_in = prepared
        self._presign_done = False
        self._analysis_ok = False
        self._face_enc_cached: tuple[str, str, float] | None = None
        self._face_enc_done: threading.Event | None = None
        self._face_enc_box: list[Any] | None = None
        self._face_enc_for: str | None = None

    def _p(self, stage: str, message: str = "") -> None:
        if self.on_progress:
            try:
                self.on_progress(stage, message)
            except Exception:
                pass

    def export_prepared(self) -> dict | None:
        if not self.info or not self._presign_done or not self._analysis_ok:
            return None
        out = {
            "active_id": self.active_id,
            "info": self.info,
            "course_id": self.course_id,
            "class_id": self.class_id,
            "presign_done": self._presign_done,
            "analysis_ok": self._analysis_ok,
            "ts": time.time(),
        }
        if self.face_obj and self._face_enc_cached:
            out["face_obj"] = self.face_obj
            out["face_enc"] = self._face_enc_cached[0]
            out["face_code"] = self._face_enc_cached[1]
            out["face_enc_ts"] = self._face_enc_cached[2]
        return out

    def prepare(self) -> None:
        if self.kind == "location" and (self.lat is None or self.lon is None):
            raise CxError("位置签到需要填写经纬度")

        p = self.prepared_in
        if p and p.get("active_id") == self.active_id and p.get("presign_done") and p.get("info"):
            self.info = p["info"]
            self.class_id = self.class_id or int(p.get("class_id") or 0)
            self.course_id = self.course_id or int(p.get("course_id") or 0)
            self._presign_done = True
            self._analysis_ok = bool(p.get("analysis_ok"))
            self.log.append("命中准备缓存（跳过拉活动与预签，直达提交）")
            if self._want_face():
                try:
                    self.ensure_face()
                except CxError as e:
                    self.log.append(f"人脸准备失败：{e}")
                if self.face_obj:
                    f_ts = float(p.get("face_enc_ts") or 0)
                    if (
                        p.get("face_obj") == self.face_obj
                        and p.get("face_enc")
                        and (time.time() - f_ts < 45)
                    ):
                        self._face_enc_cached = (str(p["face_enc"]), str(p.get("face_code") or ""), f_ts)
                    else:
                        self._start_face_enc(self.face_obj)
            if self.sign_code and self.kind in ("code", "gesture"):
                if not self.cx.check_sign_code(self.active_id, self.sign_code):
                    raise CxError("签到码/手势不正确")
            if int(self.info.get("ifNeedVCode") or 0) == 1:
                captcha_mod.ensure_pool()
            self._apply_info_location()
            return

        self._p("准备", "拉取签到活动信息")
        self.info = self.cx.sign_info(self.active_id)
        self.class_id = self.class_id or int(self.info.get("clazzid") or self.info.get("classId") or 0)
        self.course_id = self.course_id or int(self.info.get("courseId") or 0)
        self.log.append(f"活动信息：otherId={self.info.get('otherId')} 人脸={self.info.get('openCheckFaceFlag')} "
                        f"验证码={self.info.get('ifNeedVCode')} 位置={self.info.get('ifopenAddress')}")
        if self._want_face():
            try:
                self.ensure_face()
            except CxError as e:
                self.log.append(f"人脸准备失败：{e}")
            if self.face_obj:
                self._start_face_enc(self.face_obj)

        self._p("准备", "预签（打开签到页）")
        status = self.cx.presign_status(self.cx.presign(self.course_id, self.class_id, self.active_id))
        self.log.append(f"预签状态：{status}")
        if status == "expired":
            raise CxError("签到已截止")
        if status == "signed":
            raise AlreadySigned("已经签到过了")
        self._presign_done = True
        if self.sign_code and self.kind in ("code", "gesture"):
            if not self.cx.check_sign_code(self.active_id, self.sign_code):
                raise CxError("签到码/手势不正确")
        self._run_analysis()
        if int(self.info.get("ifNeedVCode") or 0) == 1:
            captcha_mod.ensure_pool()
        self._apply_info_location()

    def location_info_dict(self) -> dict[str, Any]:
        info = self.info or {}
        loc = _extract_info_location(info)
        return {
            "active_id": self.active_id,
            "course_id": self.course_id or int(info.get("courseId") or 0),
            "class_id": self.class_id or int(info.get("clazzid") or info.get("classId") or 0),
            "if_open_address": int(info.get("ifopenAddress") or 0) == 1,
            "location_latitude": loc[0] if loc else None,
            "location_longitude": loc[1] if loc else None,
            "location_range": info.get("locationRange"),
            "location_text": loc[2] if loc else str(info.get("locationText") or info.get("address") or "").strip(),
        }

    def _apply_info_location(self) -> None:
        if int(self.info.get("ifopenAddress") or 0) != 1:
            return
        if self.lat is not None and self.lon is not None:
            return
        loc = _extract_info_location(self.info)
        if loc is not None:
            lat, lon, addr = loc
            self.lat = lat
            self.lon = lon
            if not self.address and addr:
                self.address = addr
            self.log.append(f"活动开启位置限制，已自动填入老师预设坐标（{lat:.6f}, {lon:.6f}）")
            return
        self.log.append("活动开启位置限制，但未下发老师预设坐标，需要手动选点")
        raise LocationRequired(self.info, self.course_id, self.class_id)

    def _run_analysis(self) -> None:
        ref = self._referer()
        try:
            res = self.cx.analysis(self.active_id, referer=ref)
        except TypeError:
            res = self.cx.analysis(self.active_id)
        if isinstance(res, tuple):
            ok, detail = res
            self._analysis_ok = bool(ok)
            if ok:
                self.log.append("签到分析打点完成")
            else:
                self.log.append(f"签到分析打点异常：{detail}")
        else:
            self._analysis_ok = True

    @property
    def _loc_spread(self) -> float:
        return config.LOCATION_JITTER_TIGHT if self.loc_tightened else config.LOCATION_JITTER

    def _want_face(self) -> bool:
        return int(self.info.get("openCheckFaceFlag") or 0) == 1

    def ensure_face(self) -> str:
        if self.face_obj:
            return self.face_obj
        if not self.face_force_upload:
            cached = (self.acc.get("face_obj_id") or "").strip()
            if cached:
                self.face_obj = cached
                self.log.append(f"复用人脸照片 ID：{cached}")
                return cached
        self._p("人脸", "上传人脸照片到超星云盘")
        content = None
        if self.face_loader:
            content = self.face_loader(self.acc)
        if not content:
            raise CxError("需要人脸校验，但这个账号还没有上传人脸照片")
        self.face_obj = self.cx.upload_image(content)
        self.acc["face_obj_id"] = self.face_obj
        self.log.append(f"人脸照片已上传：{self.face_obj}")
        return self.face_obj

    def build_params(self) -> list[tuple[str, str]]:
        c = self.cx
        fid = c.fid
        face_ready = bool(self.face_obj) and (self.face_obj is not None)
        face_params: list[tuple[str, Any]] = []
        if face_ready:
            try:
                enc, face_code = self._take_face_enc()
                self.face_code = face_code
                face_params = [
                    ("currentFaceId", self.face_obj),
                    ("ifCFP", "0"),
                    ("faceEnc", enc),
                    ("faceCode", face_code),
                    ("faceFailConfirmed", self.face_fail_confirmed),
                ]
                if self.face_fail_code is not None:
                    face_params.append(("faceFailCode", str(self.face_fail_code)))
            except CxError as e:
                self.last_face_error = str(e)
                hint = "" if self.cx.client_id else "（该账号没拿到 clientId，人脸签名信息缺失）"
                self.log.append(f"人脸凭证获取失败：{e}{hint}")

        j_lat: float | None = None
        j_lon: float | None = None
        loc_params: list[tuple[str, Any]] = []
        if self.lat is not None and self.lon is not None:
            j_lat = _jitter(self.lat, self._loc_spread)
            j_lon = _jitter(self.lon, self._loc_spread)
            jl_result = location_json(j_lat, j_lon, self.address, include_mock=True)
            if self.kind == "location":
                loc_params = [("locationResult", jl_result)]
            else:
                jl_plain = location_json(j_lat, j_lon, self.address, include_mock=False)
                loc_params = [("location", jl_plain), ("locationResult", jl_result)]

        if self.kind == "qr":
            base = [
                ("enc", self.enc), ("name", c.name), ("activeId", self.active_id),
                ("uid", c.puid), ("clientip", ""), ("latitude", "-1"), ("longitude", "-1"),
                ("fid", fid), ("appType", "15"), ("deviceCode", c.device_code),
                ("vpProbability", "-1"), ("vpStrategy", ""), ("courseId", self.course_id),
            ]
        elif self.kind == "location":
            base = [
                ("name", c.name), ("address", self.address), ("activeId", self.active_id),
                ("courseId", self.course_id), ("uid", c.puid), ("clientip", ""),
                ("latitude", j_lat if j_lat is not None else _jitter(self.lat or 0, self._loc_spread)),
                ("longitude", j_lon if j_lon is not None else _jitter(self.lon or 0, self._loc_spread)),
                ("fid", fid), ("appType", "15"), ("ifTiJiao", "1"),
                ("deviceCode", c.device_code), ("vpProbability", "-1"), ("vpStrategy", ""),
            ]
        elif self.kind == "photo":
            base = [
                ("activeId", self.active_id), ("courseId", self.course_id), ("uid", c.puid),
                ("clientip", ""), ("useragent", ""), ("latitude", "-1"), ("longitude", "-1"),
                ("appType", "15"), ("fid", fid),
            ]
            if self.object_id:
                base.append(("objectId", self.object_id))
            base += [("name", c.name), ("deviceCode", c.device_code)]
        else:
            base = [
                ("activeId", self.active_id), ("courseId", self.course_id), ("uid", c.puid),
                ("clientip", ""),
                ("latitude", j_lat if j_lat is not None else "-1"),
                ("longitude", j_lon if j_lon is not None else "-1"),
                ("appType", "15"), ("fid", fid), ("name", c.name),
            ]
            if self.sign_code:
                base.append(("signCode", self.sign_code))
            base.append(("deviceCode", c.device_code))

        params = _q(base)
        if self.enc2:
            params.append(("enc2", self.enc2))
        if self.validate:
            params.append(("validate", self.validate))
        if loc_params:
            params += _q(loc_params)
        params += _q(face_params)
        return params

    def attempt(self) -> tuple[str, str]:
        self._p("提交", "提交签到请求")
        params = self.build_params()
        try:
            body = self.cx.raw_sign(params, referer=self._referer())
        except TypeError:
            body = self.cx.raw_sign(params)
        self.log.append(f"提交 -> {body[:120]!r}")
        return self._classify(body)

    def _classify(self, body: str) -> tuple[str, str]:
        if body == "success":
            return "ok", "签到成功"
        if body == "success2":
            return "fail", "签到已结束（可能是迟到的签到）"
        if body == "fail-need-qrcode":
            return "fail", "签到失败：服务端要求提交二维码参数（enc），请重新扫描二维码"
        if "您已签到" in body:
            return "ok", "已经签到过了"
        if "同一设备不允许重复签到" in body:
            self.cx.device_code = random_device_code()
            self.log.append("检测到同设备限制，已更换设备标识后重试")
            return "retry", "更换设备标识重试"
        if body.startswith("faceFail_"):
            raw_code = body[len("faceFail_"):].strip()
            try:
                fail_code = int(raw_code)
            except ValueError:
                fail_code = None
            reason = "活体检测失败" if fail_code == 2 else "未通过人脸校验"
            if self.face_fail_confirmed == "0" and fail_code is not None:
                self.face_fail_code = fail_code
                self.face_fail_confirmed = "1"
                self.log.append(f"人脸提示 {body}，附带 faceFailConfirmed=1 重试")
                return "retry", "确认人脸结果后重试"
            return "fail", f"人脸校验失败：{reason}"
        if body.startswith("checkFace_"):
            rest = body[len("checkFace_"):].strip()
            if rest:
                self.enc2 = rest
            if self.face_attempts >= 2:
                extra = f"：{self.last_face_error}" if self.last_face_error else ""
                return "fail", f"人脸校验未通过（已重试）{extra}"
            self.face_attempts += 1
            self._face_enc_cached = None
            if self.face_obj:
                self.log.append("上一次人脸未通过，重新上传照片")
                self.face_obj = None
                self.face_force_upload = True
                self.acc["face_obj_id"] = ""
            return "need_face", "需要人脸校验"
        if body.startswith("validate"):
            rest = body[len("validate_"):].strip() if body.startswith("validate_") else body[len("validate"):].strip()
            if rest:
                self.enc2 = rest
            return "need_captcha", "需要滑块验证"
        if body.startswith("[face]"):
            msg = body[len("[face]"):].strip()
            self._face_enc_cached = None
            if self.face_obj:
                self.face_obj = None
                self.face_force_upload = True
                self.acc["face_obj_id"] = ""
            if self.face_attempts < 2:
                self.face_attempts += 1
                return "need_face", f"人脸校验失败：{msg}"
            return "fail", f"人脸校验失败：{msg}"
        if body.startswith("errorLocation"):
            parts = body.split("_")
            dist = parts[1] if len(parts) > 1 else ""
            hint = f"（差 {dist} 米）" if dist else ""
            if (self.lat is not None and self.lon is not None) and not self.loc_tightened:
                self.loc_tightened = True
                self.log.append("位置不在范围内，收紧坐标随机偏移后重试")
                return "retry", f"位置不在签到范围内{hint}，已收紧偏移重试"
            self.location_failed = True
            return "fail", f"位置不在签到范围内{hint}"
        if "重新扫描" in body or "二维码已过期" in body:
            return "fail", "二维码已过期，请重新扫码"
        if "非法请求" in body:
            raise SessionExpired("请求被拒绝（会话可能过期，请重新登录）")
        low = body.lower()
        if "fanyalogin" in low or "passport2.chaoxing.com" in low or low.startswith("<!doctype") or low.startswith("<html"):
            raise SessionExpired("会话已失效，请重新登录")
        return "fail", body or "未知错误"

    def _fail_result(self, message: str) -> dict:
        out: dict[str, Any] = {"ok": False, "message": message, "log": self.log}
        if self.location_failed:
            out["location_error"] = True
            out["location_info"] = self.location_info_dict()
        return out

    def run(self, captcha_solver: Callable[[Cx, dict], int | None] | None = None,
            max_steps: int = 8) -> dict:
        self.prepare()
        for _ in range(max_steps):
            status, message = self.attempt()
            if status == "ok":
                return {"ok": True, "message": message, "log": self.log}
            if status == "fail":
                return self._fail_result(message)
            if status == "retry":
                continue
            if status == "need_face":
                try:
                    self.ensure_face()
                except CxError as e:
                    return {"ok": False, "message": str(e), "log": self.log}
                continue
            if status == "need_captcha":
                if captcha_solver is None:
                    raise ManualCaptcha()
                solved = False
                last_x: int | None = None
                for _try in range(3):
                    self._p("滑块", f"自动解滑块（第 {_try + 1} 次）")
                    challenge = captcha_mod.take_pooled()
                    if challenge is None:
                        challenge = captcha_mod.fetch(self.cx, self._referer())
                        x = captcha_solver(self.cx, challenge)
                    else:
                        x = challenge.get("solved_x")
                        if x is None:
                            x = captcha_solver(self.cx, challenge)
                    if x is None:
                        self.log.append("滑块求解失败，重试")
                        continue
                    last_x = x
                    ok, validate, msg = captcha_mod.submit(self.cx, challenge, x, self._referer())
                    self.log.append(f"滑块自动求解 x={x} -> {msg} ({'通过' if ok else '未通过'})")
                    if ok and validate:
                        self.validate = validate
                        solved = True
                        break
                if solved:
                    continue
                self._p("等待滑块", "需要你手动拖一下拼图")
                raise SignBlocked(captcha_mod.fetch(self.cx, self._referer()), self, predicted=last_x)
        return {"ok": False, "message": "重试次数过多", "log": self.log}

    def _fetch_face_enc(self, face_obj: str) -> tuple[str, str]:
        ref = self._referer()
        try:
            res = self.cx.face_enc(face_obj, self.active_id, referer=ref)
        except TypeError:
            res = self.cx.face_enc(face_obj, self.active_id)
        if isinstance(res, tuple):
            return str(res[0]), str(res[1] or "")
        return str(res), ""

    def _start_face_enc(self, face_obj: str) -> None:
        done = threading.Event()
        box: list[Any] = [None]

        def work() -> None:
            try:
                box[0] = self._fetch_face_enc(face_obj)
            except Exception:
                pass
            finally:
                done.set()

        self._face_enc_for = face_obj
        self._face_enc_done = done
        self._face_enc_box = box
        threading.Thread(target=work, daemon=True).start()

    def _take_face_enc(self) -> tuple[str, str]:
        if self._face_enc_cached and not self.face_force_upload:
            enc, code, ts = self._face_enc_cached
            if enc and time.time() - ts < 45:
                return enc, code
        done = self._face_enc_done
        box = self._face_enc_box
        if done is not None and box is not None and self._face_enc_for == self.face_obj:
            self._face_enc_done = None
            self._face_enc_box = None
            if done.wait(timeout=20) and box[0]:
                enc, code = box[0]
                self._face_enc_cached = (enc, code, time.time())
                return enc, code
        enc, code = self._fetch_face_enc(self.face_obj)
        self._face_enc_cached = (enc, code, time.time())
        return enc, code

    def _referer(self) -> str:
        return ("https://mobilelearn.chaoxing.com/newsign/preSign?courseId=%s&classId=%s"
                "&activePrimaryId=%s&general=1&sys=1&ls=1&appType=15&uid=%s&isTeacherViewOpen=0"
                % (self.course_id, self.class_id, self.active_id, self.cx.puid))

    def resume_with_x(self, challenge: dict, x: int) -> dict:
        ok, validate, msg = captcha_mod.submit(self.cx, challenge, x, self._referer())
        self.log.append(f"手动滑块 x={x} -> {msg} ({'通过' if ok else '未通过'})")
        if not ok or not validate:
            return {"ok": False, "message": f"滑块验证未通过（{msg}）", "log": self.log}
        self.validate = validate
        for _ in range(6):
            status, message = self.attempt()
            if status == "ok":
                return {"ok": True, "message": message, "log": self.log}
            if status == "fail":
                return self._fail_result(message)
            if status == "retry":
                continue
            if status == "need_face":
                try:
                    self.ensure_face()
                except CxError as e:
                    return {"ok": False, "message": str(e), "log": self.log}
                continue
            if status == "need_captcha":
                return {"ok": False, "message": "又需要一次滑块验证，请重新发起签到", "log": self.log}
        return {"ok": False, "message": "重试次数过多", "log": self.log}

def auto_solve(cx: Cx, challenge: dict) -> int | None:
    try:
        x, dbg = captcha_mod.solve(challenge["shade"], challenge["cutout"])
        if x is None:
            return None
        return x
    except Exception:
        return None
