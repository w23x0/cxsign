import os
import pathlib
import sys
import tempfile
import time
import unittest
from unittest import mock

from fastapi import HTTPException

ROOT = pathlib.Path(__file__).resolve().parent.parent
TMPDIR = tempfile.TemporaryDirectory()
os.environ["CXSIGN_DATA"] = TMPDIR.name
sys.path.insert(0, str(ROOT))

from app import admin as admin_mod, auth, crypto, db, main
from app.cx import Cx, CxError, SessionExpired
from app.flow import AlreadySigned, SignRun

class _DummyCx:
    def __init__(self, *, presign_state="ready", raw_bodies=None, raise_on_raw=None, active_list=None):
        self.cookies = {"k": "v"}
        self.device_code = "dev1"
        self.fid = 100
        self.puid = 200
        self.uid = 300
        self.name = "杨志明"
        self.client_id = ""
        self.presign_state = presign_state
        self.raw_bodies = list(raw_bodies or ["success"])
        self.raise_on_raw = raise_on_raw
        self.active_list = active_list or []
        self.closed = False

    def close(self):
        self.closed = True

    def clear_cookies(self):
        self.cookies.clear()

    def cookies_snapshot(self):
        return dict(self.cookies)

    def sign_info(self, aid):
        return {"otherId": 2, "courseId": 11, "clazzid": 22}

    def presign(self, course_id, class_id, active_id):
        return f"presign:{self.presign_state}"

    def presign_status(self, body):
        return self.presign_state

    def analysis(self, active_id):
        return None

    def raw_sign(self, params):
        if self.raise_on_raw:
            raise self.raise_on_raw
        return self.raw_bodies.pop(0)

    def courses(self):
        return [{"name": "高等数学", "course_id": 11, "class_id": 22}]

    def activities(self, course_id, class_id):
        return list(self.active_list)

class BackendTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        TMPDIR.cleanup()

    def setUp(self):
        db.x("DELETE FROM events")
        db.x("DELETE FROM accounts")
        db.x("DELETE FROM persons")
        with main._pending_lock:
            main.PENDING.clear()
        with main._jobs_lock:
            main.JOBS.clear()
        self.pid = db.create_person("测试人", auth.hash_token("tok-" + str(time.time_ns())))
        self.person = main.person_from(self.pid)
        self.acc_id = db.upsert_account(self.pid, "13800001111", crypto.aes_encrypt_at_rest("pw123"))
        acc = db.get_account(self.acc_id)
        acc.update({"score_name": "杨志明", "cookies": {"old": "1"}, "puid": 200, "uid": 300, "fid": 100})
        db.save_account(acc)
        self.acc = db.get_account(self.acc_id)

    def test_already_signed_in_presign_is_success(self):
        dummy = _DummyCx(presign_state="signed")
        body = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=999, enc="abc")
        with mock.patch.object(main, "ensure_login", return_value=dummy):
            res = main.run_sign(self.person, dict(self.acc), body, main.PENDING)
        self.assertTrue(res["ok"])
        self.assertEqual(res["message"], "已经签到过了")
        self.assertTrue(dummy.closed)
        evs = db.recent_events(self.pid, 10)
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["ok"], 1)
        self.assertEqual(evs[0]["message"], "已经签到过了")
        self.assertEqual(evs[0]["account_label"], "杨志明")

    def test_session_expired_relogins_and_retries_once(self):
        stale = _DummyCx(raise_on_raw=SessionExpired("会话已失效，请重新登录"))
        fresh = _DummyCx(presign_state="ready", raw_bodies=["success"])
        body = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=999, enc="abc")
        with mock.patch.object(main, "ensure_login", side_effect=[stale, fresh]) as m_login:
            res = main.run_sign(self.person, dict(self.acc), body, main.PENDING)
        self.assertEqual(m_login.call_count, 2)
        self.assertTrue(res["ok"])
        self.assertEqual(res["message"], "签到成功")
        self.assertTrue(stale.closed)
        self.assertTrue(fresh.closed)

    def test_session_expired_clears_cached_cookies_when_retry_fails(self):
        stale1 = _DummyCx(raise_on_raw=SessionExpired("会话已失效，请重新登录"))
        stale2 = _DummyCx(raise_on_raw=SessionExpired("会话已失效，请重新登录"))
        body = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=999, enc="abc")
        with mock.patch.object(main, "ensure_login", side_effect=[stale1, stale2]):
            res = main.run_sign(self.person, dict(self.acc), body, main.PENDING)
        self.assertFalse(res["ok"])
        saved = db.get_account(self.acc_id)
        self.assertEqual(saved["cookies"], {})
        self.assertIn("会话已失效", saved["last_error"])

    def test_sign_impl_deduplicates_account_ids(self):
        body = main.SignIn(account_ids=[self.acc_id, self.acc_id], kind="general", aid=123)
        with mock.patch.object(main, "run_sign", return_value={"ok": True, "message": "签到成功", "log": []}) as m_run:
            resp = main._sign_impl(self.person, body)
            deadline = time.time() + 2.0
            while time.time() < deadline:
                st = main._job_get(resp["job"], self.pid)
                if st and st["done"]:
                    break
                time.sleep(0.01)
        self.assertEqual(resp["accounts"], [self.acc_id])
        self.assertTrue(st["done"], st)
        self.assertEqual(m_run.call_count, 1, st)

    def test_captcha_ticket_is_single_use(self):
        dummy = _DummyCx()
        run = SignRun(dummy, dict(self.acc), "qr", 999, enc="abc")
        main.PENDING["tk1"] = {
            "run": run,
            "challenge": {"token": "t", "iv": "iv", "captcha_key": "ck", "shade": b"1", "cutout": b"2"},
            "person_id": self.pid,
            "account_id": self.acc_id,
            "ts": time.time(),
            "on_progress": None,
        }
        with mock.patch.object(run, "resume_with_x", return_value={"ok": True, "message": "签到成功", "log": []}):
            r1 = main._captcha_impl(self.person, main.CaptchaIn(ticket="tk1", x=100))
        self.assertTrue(r1["ok"])
        self.assertTrue(dummy.closed)
        with self.assertRaises(HTTPException):
            main._captcha_impl(self.person, main.CaptchaIn(ticket="tk1", x=100))

    def test_recent_events_and_admin_events_include_all_sign_labels(self):
        db.log_event(self.pid, self.acc_id, "location", True, "签到成功")
        db.log_event(self.pid, None, "share", True, "生成帮忙链接")
        evs = db.recent_events(self.pid, 10)
        by_kind = {e["kind"]: e for e in evs}
        self.assertEqual(by_kind["location"]["account_label"], "杨志明")
        self.assertNotIn("account_label", by_kind["share"])
        admin_evs = db.admin_events(10)
        self.assertEqual({e["kind"]: e.get("account_label") for e in admin_evs}["location"], "杨志明")

    def test_active_activities_skips_manually_ended_status_2(self):
        dummy = _DummyCx(active_list=[
            {"active_id": 1, "status": 1, "end_time": 0, "name": "进行中"},
            {"active_id": 2, "status": 2, "end_time": 0, "name": "老师已手动结束"},
        ])
        with mock.patch.object(main, "ensure_login", return_value=dummy):
            acts = main._active_activities(self.pid, self.acc_id)
        self.assertEqual([a["active_id"] for a in acts], [1])
        self.assertTrue(dummy.closed)

    def test_classify_variants(self):
        run = SignRun(_DummyCx(), dict(self.acc), "qr", 1, enc="e")
        self.assertEqual(run._classify("您已签到过了"), ("ok", "已经签到过了"))
        self.assertEqual(run._classify("签到失败，请重新扫描"), ("fail", "二维码已过期，请重新扫码"))
        with self.assertRaises(SessionExpired):
            run._classify("非法请求")
        with self.assertRaises(SessionExpired):
            run._classify("<!DOCTYPE html><html><title>用户登录</title></html>")

    def test_multi_account_runs_independently_in_parallel(self):
        import threading

        acc2_id = db.upsert_account(self.pid, "13800002222", crypto.aes_encrypt_at_rest("pw2"))
        acc3_id = db.upsert_account(self.pid, "13800003333", crypto.aes_encrypt_at_rest("pw3"))
        for aid, name in ((acc2_id, "蒋志国"), (acc3_id, "王子豪")):
            a = db.get_account(aid)
            a.update({"score_name": name, "cookies": {"k": str(aid)}, "puid": aid, "uid": aid, "fid": 100})
            db.save_account(a)

        barrier = threading.Barrier(3, timeout=2.0)

        class _ParallelCx(_DummyCx):
            def __init__(self, aid, name, **kw):
                super().__init__(**kw)
                self.name = name
                self.puid = aid
                self.uid = aid
                self.cookies = {"k": str(aid)}

            def raw_sign(self, params):
                barrier.wait()
                return super().raw_sign(params)

        def fake_login(acc):
            if acc["id"] == self.acc_id:
                return _ParallelCx(acc["id"], "杨志明", presign_state="ready", raw_bodies=["success"])
            if acc["id"] == acc2_id:
                return _ParallelCx(acc["id"], "蒋志国", presign_state="ready", raw_bodies=["签到失败，请重新扫描。"])
            return _ParallelCx(acc["id"], "王子豪", presign_state="ready", raw_bodies=["success"])

        body = main.SignIn(account_ids=[self.acc_id, acc2_id, acc3_id], kind="qr", aid=777, enc="ENC")
        with mock.patch.object(main, "ensure_login", side_effect=fake_login):
            resp = main._sign_impl(self.person, body)
            deadline = time.time() + 3.0
            while time.time() < deadline:
                st = main._job_get(resp["job"], self.pid)
                if st and st["done"]:
                    break
                time.sleep(0.01)

        self.assertTrue(st["done"], st)
        by_id = {r["account_id"]: r for r in st["results"]}
        self.assertTrue(by_id[self.acc_id]["ok"])
        self.assertFalse(by_id[acc2_id]["ok"])
        self.assertEqual(by_id[acc2_id]["message"], "二维码已过期，请重新扫码")
        self.assertTrue(by_id[acc3_id]["ok"])
        self.assertEqual(db.get_account(self.acc_id)["cookies"], {"k": str(self.acc_id)})
        self.assertEqual(db.get_account(acc2_id)["cookies"], {"k": str(acc2_id)})
        self.assertEqual(db.get_account(acc3_id)["cookies"], {"k": str(acc3_id)})

    def test_cx_analysis_preserves_query_params_and_post_sign(self):
        import httpx
        recorded = []

        def handler(req: httpx.Request) -> httpx.Response:
            recorded.append((req.method, str(req.url), dict(req.headers), req.content.decode("utf-8", "ignore")))
            if req.url.path == "/pptSign/analysis":
                self.assertEqual(req.url.params.get("vs"), "1")
                self.assertEqual(req.url.params.get("DB_STRATEGY"), "RANDOM")
                self.assertEqual(req.url.params.get("aid"), "555")
                return httpx.Response(200, text="$.ajax({url:'/pptSign/analysis2?DB_STRATEGY=RANDOM&code='+'deadbeef12'});")
            if req.url.path == "/pptSign/analysis2":
                self.assertEqual(req.url.params.get("DB_STRATEGY"), "RANDOM")
                self.assertEqual(req.url.params.get("code"), "deadbeef12")
                return httpx.Response(200, text="success")
            if req.url.path == "/pptSign/stuSignajax":
                self.assertEqual(req.method, "POST")
                self.assertEqual(req.headers.get("x-requested-with"), "XMLHttpRequest")
                self.assertIn("preSign", req.headers.get("referer", ""))
                return httpx.Response(200, text="success")
            return httpx.Response(404)

        cx = Cx(cookies={"UID": "1"}, puid=200)
        cx._http = httpx.Client(transport=httpx.MockTransport(handler))
        try:
            ok, code = cx.analysis(555, referer="https://mobilelearn.chaoxing.com/newsign/preSign?activePrimaryId=555")
            self.assertTrue(ok)
            self.assertEqual(code, "deadbeef12")
            res = cx.raw_sign([("activeId", "555"), ("enc", "E1")],
                              referer="https://mobilelearn.chaoxing.com/newsign/preSign?activePrimaryId=555")
            self.assertEqual(res, "success")
        finally:
            cx.close()
        self.assertEqual([r[0] for r in recorded], ["GET", "GET", "POST"])

    def test_face_code_and_face_fail_confirmed_retry(self):
        calls = []

        class _FaceCx(_DummyCx):
            def sign_info(self, aid):
                return {"otherId": 2, "courseId": 11, "clazzid": 22, "openCheckFaceFlag": 1}

            def face_enc(self, obj_id, active_id, referer=""):
                self.last_face_referer = referer
                return "FENC1", "FCODE1"

            def raw_sign(self, params, referer=""):
                calls.append(dict(params))
                return "faceFail_2" if len(calls) == 1 else "success"

        cx = _FaceCx()
        acc = dict(self.acc, face_obj_id="OBJ999")
        run = SignRun(cx, acc, "qr", 888, enc="E1")
        res = run.run()
        self.assertTrue(res["ok"])
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["faceCode"], "FCODE1")
        self.assertEqual(calls[0]["faceFailConfirmed"], "0")
        self.assertEqual(calls[1]["faceFailConfirmed"], "1")
        self.assertEqual(calls[1]["faceFailCode"], "2")
        self.assertEqual(run._classify("fail-need-qrcode")[0], "fail")

    def test_prepared_cache_skips_prepare_requests_on_qr_retry(self):
        counts = {"info": 0, "presign": 0, "analysis": 0, "sign": 0}
        encs = []

        class _CountingCx(_DummyCx):
            def sign_info(self, aid):
                counts["info"] += 1
                return super().sign_info(aid)

            def presign(self, course_id, class_id, active_id):
                counts["presign"] += 1
                return super().presign(course_id, class_id, active_id)

            def analysis(self, active_id, referer=""):
                counts["analysis"] += 1
                return True, "c1"

            def raw_sign(self, params, referer=""):
                counts["sign"] += 1
                encs.append(dict(params).get("enc"))
                return "签到失败，请重新扫描。" if counts["sign"] == 1 else "success"

        cx = _CountingCx()
        run1 = SignRun(cx, dict(self.acc), "qr", 701, enc="ENC_A")
        r1 = run1.run()
        self.assertFalse(r1["ok"])
        prep = run1.export_prepared()
        self.assertIsNotNone(prep)

        run2 = SignRun(cx, dict(self.acc), "qr", 701, enc="ENC_B", prepared=prep)
        r2 = run2.run()
        self.assertTrue(r2["ok"])
        self.assertEqual(counts, {"info": 1, "presign": 1, "analysis": 1, "sign": 2})
        self.assertEqual(encs, ["ENC_A", "ENC_B"])

    def test_failed_analysis_is_not_cached_and_env_error_evicts_prepared(self):
        class _BadAnalysisCx(_DummyCx):
            def analysis(self, active_id, referer=""):
                return False, "analysis HTTP 500"

        run = SignRun(_BadAnalysisCx(), dict(self.acc), "qr", 702, enc="E1")
        run.run()
        self.assertIsNone(run.export_prepared())

        main._save_prepared(self.acc_id, 703, {"active_id": 703, "presign_done": True, "analysis_ok": True, "info": {"otherId": 2}, "ts": time.time()})
        env_cx = _DummyCx(presign_state="ready", raw_bodies=["签到环境异常，请重新进入签到页"])
        body = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=703, enc="E2")
        with mock.patch.object(main, "ensure_login", return_value=env_cx):
            res = main.run_sign(self.person, dict(self.acc), body, main.PENDING)
        self.assertFalse(res["ok"])
        self.assertIsNone(main._get_prepared(self.acc_id, 703))

    def test_admin_share_revoke_events_filter_and_selftest(self):
        pid = self.person["id"]
        admin_id = db.create_person("管理员", auth.hash_token("adm-tok"), role="admin")
        db.save_share(pid, auth.hash_token("share1"), crypto.aes_encrypt_at_rest("share1"), 0)
        db.log_event(pid, self.acc_id, "qr", False, "失败记录")
        db.log_event(pid, self.acc_id, "qr", True, "成功记录")
        db.log_event(admin_id, None, "admin", True, "管理记录")

        fake_req = mock.MagicMock()
        fake_req.headers = {"x-cx-token": "adm-tok"}
        fake_req.cookies = {}

        persons = admin_mod.list_persons(fake_req)["persons"]
        user_row = next(p for p in persons if p["id"] == pid)
        self.assertTrue(user_row["share_active"])

        only_fail = admin_mod.all_events(fake_req, ok=0)["events"]
        self.assertEqual(len(only_fail), 1)
        self.assertEqual(only_fail[0]["message"], "失败记录")

        only_qr = admin_mod.all_events(fake_req, kind="qr")["events"]
        self.assertEqual(len(only_qr), 2)

        rev = admin_mod.revoke_person_share(pid, fake_req)
        self.assertTrue(rev["removed"])
        self.assertIsNone(db.get_share(pid))

        with mock.patch("httpx.get", return_value=mock.MagicMock(status_code=200)):
            st = admin_mod.admin_selftest(fake_req, {"test_webhook": True})
        self.assertTrue(st["chaoxing"]["ok"])
        self.assertIsNotNone(st["webhook_test"])
        self.assertFalse(st["webhook_test"]["ok"])

    def test_qr_and_combo_location_autofill_and_error_retry(self):
        from app.flow import parse_qr
        import json as _json

        parsed = parse_qr("SIGNIN:aid=1001&enc=ENC_MID&c=CODE9")
        self.assertEqual(parsed, {"aid": 1001, "code": "CODE9", "enc": "ENC_MID"})

        calls = []

        class _QrLocCx(_DummyCx):
            def sign_info(self, aid):
                return {
                    "otherId": 2, "courseId": 11, "clazzid": 22,
                    "ifopenAddress": 1,
                    "locationLatitude": 31.230416,
                    "locationLongitude": 121.473701,
                    "locationRange": 200,
                    "locationText": "教学楼A",
                }

            def raw_sign(self, params, referer=""):
                calls.append(dict(params))
                return "errorLocation_12" if len(calls) == 1 else "success"

        cx = _QrLocCx()
        run = SignRun(cx, dict(self.acc), "qr", 1001, enc="E1")
        res = run.run()
        self.assertTrue(res["ok"])
        self.assertEqual(len(calls), 2)
        self.assertTrue(run.loc_tightened)
        for p in calls:
            self.assertEqual(p["latitude"], "-1")
            self.assertEqual(p["longitude"], "-1")
            loc = _json.loads(p["location"])
            loc_res = _json.loads(p["locationResult"])
            self.assertNotIn("mockData", loc)
            self.assertIn("mockData", loc_res)
            self.assertEqual(loc["latitude"], loc_res["latitude"])
            self.assertEqual(loc["longitude"], loc_res["longitude"])
            self.assertEqual(loc["address"], "教学楼A")

        prep = {
            "active_id": 1001, "course_id": 11, "class_id": 22,
            "presign_done": True, "analysis_ok": True, "ts": time.time(),
            "info": cx.sign_info(1001),
        }
        calls.clear()

        class _QrCachedCx(_QrLocCx):
            def raw_sign(self, params, referer=""):
                calls.append(dict(params))
                return "success"

        run_cached = SignRun(_QrCachedCx(), dict(self.acc), "qr", 1001, enc="E2", prepared=prep)
        res_cached = run_cached.run()
        self.assertTrue(res_cached["ok"])
        self.assertIn("locationResult", calls[0])

        code_calls = []

        class _CodeLocCx(_QrLocCx):
            def check_sign_code(self, aid, sc):
                return True

            def raw_sign(self, params, referer=""):
                code_calls.append(dict(params))
                return "success"

        run_code = SignRun(_CodeLocCx(), dict(self.acc), "code", 1002, sign_code="1234")
        res_code = run_code.run()
        self.assertTrue(res_code["ok"])
        self.assertNotEqual(code_calls[0]["latitude"], "-1")
        self.assertEqual(float(code_calls[0]["latitude"]), _json.loads(code_calls[0]["locationResult"])["latitude"])

    def test_location_required_fallback_and_out_of_range_metadata(self):
        class _NoCenterCx(_DummyCx):
            def sign_info(self, aid):
                return {"otherId": 2, "courseId": 33, "clazzid": 44, "ifopenAddress": 1}

            def raw_sign(self, params, referer=""):
                p = dict(params)
                return "success" if "locationResult" in p else "errorLocation"

        cx = _NoCenterCx()
        body = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=1003, enc="E1")
        with mock.patch.object(main, "ensure_login", return_value=cx):
            res = main.run_sign(self.person, dict(self.acc), body, main.PENDING)
        self.assertFalse(res["ok"])
        self.assertTrue(res.get("need_location"))
        self.assertEqual(res["location_info"]["class_id"], 44)
        self.assertIsNotNone(main._get_prepared(self.acc_id, 1003))

        body2 = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=1003, enc="E2",
                            lat=31.230416, lon=121.473701, address="自选地点")
        with mock.patch.object(main, "ensure_login", return_value=cx):
            res2 = main.run_sign(self.person, dict(self.acc), body2, main.PENDING)
        self.assertTrue(res2["ok"])

        class _AlwaysFarCx(_DummyCx):
            def sign_info(self, aid):
                return {
                    "otherId": 2, "courseId": 33, "clazzid": 44, "ifopenAddress": 1,
                    "locationLatitude": 31.230416, "locationLongitude": 121.473701, "locationRange": 50,
                }

            def raw_sign(self, params, referer=""):
                return "errorLocation_180"

        body3 = main.SignIn(account_ids=[self.acc_id], kind="qr", aid=1004, enc="E3")
        with mock.patch.object(main, "ensure_login", return_value=_AlwaysFarCx()):
            res3 = main.run_sign(self.person, dict(self.acc), body3, main.PENDING)
        self.assertFalse(res3["ok"])
        self.assertTrue(res3.get("location_error"))
        self.assertEqual(res3["location_info"]["location_range"], 50)

if __name__ == "__main__":
    unittest.main(verbosity=2)
