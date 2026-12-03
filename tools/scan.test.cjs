'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');

function scanner() {
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, {
        style: {},
        addEventListener(type, handler) { this['on' + type] = handler; },
        classList: {
          add: (...names) => names.forEach((name) => classes.add(name)),
          remove: (...names) => names.forEach((name) => classes.delete(name)),
          contains: (name) => classes.has(name),
          toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
        },
      });
    }
    return elements.get(selector);
  }
  const stage = { getBoundingClientRect: () => ({ width: 360, height: 640 }) };
  Object.assign(element('#video'), { readyState: 2, videoWidth: 3840, videoHeight: 2160, parentElement: stage });
  element('#scanFrame').getBoundingClientRect = () => ({ width: 240, height: 320 });
  const pending = new Map();
  let sequence = 0, now = 1000;
  const page = {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      getElementById: (id) => element('#' + id),
    },
    localStorage: { getItem: () => null },
    Date: { now: () => now },
    requestAnimationFrame(fn) {
      pending.set(++sequence, fn);
      return sequence;
    },
    cancelAnimationFrame: (id) => pending.delete(id),
    clearTimeout,
  };
  const api = vm.runInNewContext(app + '\n;({ SCAN, WORKER, loopKeep, loopStop, liveFrameRegion })', page);
  api.SCAN.stream = {};
  api.WORKER.pending = true;
  function nextFrame() {
    assert.equal(pending.size, 1, 'exactly one scan should be scheduled');
    const [id, callback] = pending.entries().next().value;
    pending.delete(id);
    now += 120;
    return callback(now);
  }
  return { ...api, page, element, pending, nextFrame };
}

function cameraPage(getUserMedia, play = async () => {}) {
  const s = scanner();
  s.SCAN.stream = null;
  s.element('#scanView').classList.add('hidden');
  s.element('#video').play = play;
  s.page.window = { isSecureContext: true };
  s.page.navigator = { mediaDevices: { getUserMedia } };
  s.page.fetch = async (url) => { assert.equal(url, '/api/captcha/warm'); };
  s.page.pickedAccounts = () => [1];
  s.page.ensureWorker = () => {};
  return s;
}

function cameraStream() {
  const track = new EventTarget();
  track.readyState = 'live';
  track.stop = () => { track.readyState = 'ended'; };
  return { getTracks: () => [track], getVideoTracks: () => [track] };
}

test('首次拒绝后再请求一次，允许后直接取景', async () => {
  let attempts = 0;
  const stream = cameraStream();
  const s = cameraPage(async () => {
    if (++attempts === 1) throw new DOMException('denied', 'NotAllowedError');
    return stream;
  });
  await s.element('#scanBtn').onclick();
  assert.equal(attempts, 2);
  assert.equal(s.element('#video').srcObject, stream);
  assert.ok(s.element('#scanView').classList.contains('camera-ready'));
  assert.ok(s.element('#scanRecovery').classList.contains('hidden'));
});

test('浏览器记住拒绝时停止自动请求，拍照不覆盖提示，手动重试可恢复', async () => {
  let allowed = false, attempts = 0;
  const s = cameraPage(async () => {
    attempts++;
    if (!allowed) throw new DOMException('denied', 'NotAllowedError');
    return cameraStream();
  });
  await s.element('#scanBtn').onclick();
  assert.equal(attempts, 2);
  assert.equal(s.element('#scanRecovery').classList.contains('hidden'), false);
  assert.match(s.element('#scanCameraHelp').textContent, /权限设置/);
  await s.element('#scanShotBtn').onclick();
  assert.equal(s.element('#scanStatusTxt').textContent, '未获得摄像头权限');
  await s.element('#scanRetryBtn').onclick();
  assert.equal(attempts, 3);
  allowed = true;
  await s.element('#scanRetryBtn').onclick();
  assert.equal(attempts, 4);
  assert.ok(s.element('#scanView').classList.contains('camera-ready'));
});

test('区分请求摄像头失败与已经拿到相机后的预览失败', async () => {
  const error = new Error('url is empty');
  const opening = cameraPage(async () => { throw error; });
  await opening.element('#scanBtn').onclick();
  assert.equal(opening.element('#scanStatusTxt').textContent, '摄像头打不开');
  assert.match(opening.element('#scanCameraHelp').textContent, /url is empty/);

  let attempts = 0;
  const stream = cameraStream();
  const playing = cameraPage(async () => { attempts++; return stream; }, async () => { throw error; });
  await playing.element('#scanBtn').onclick();
  assert.equal(attempts, 1);
  assert.equal(stream.getTracks()[0].readyState, 'ended');
  assert.equal(playing.element('#video').srcObject, null);
  assert.equal(playing.element('#scanStatusTxt').textContent, '摄像头预览启动失败');
  assert.match(playing.element('#scanCameraHelp').textContent, /url is empty/);
});

test('关闭扫码后才收到拒绝时不再请求相机', async () => {
  let reject, attempts = 0;
  const s = cameraPage(() => { attempts++; return new Promise((_, fail) => { reject = fail; }); });
  const opening = s.element('#scanBtn').onclick();
  s.page.closeScan(true);
  reject(new DOMException('denied', 'NotAllowedError'));
  await opening;
  assert.equal(attempts, 1);
  assert.equal(s.SCAN.stream, null);
  assert.ok(s.element('#scanView').classList.contains('hidden'));
});

test('预览没有视频帧时拍照显示相机恢复入口', async () => {
  const s = cameraPage(async () => cameraStream());
  await s.element('#scanBtn').onclick();
  s.element('#video').readyState = 0;
  await s.element('#scanShotBtn').onclick();
  assert.equal(s.element('#scanStatusTxt').textContent, '摄像头没有提供画面');
  assert.equal(s.element('#scanRecovery').classList.contains('hidden'), false);
  assert.equal(s.element('#scanView').classList.contains('camera-ready'), false);
});

test('持续取帧，直到读到后来进入画面的二维码', async () => {
  const s = scanner();
  let attempts = 0;
  const decoded = [];
  s.SCAN.detector = { detect: async () => ++attempts === 5 ? [{ rawValue: 'late QR' }] : [] };
  s.page.onQrDecoded = (text) => { decoded.push(text); s.loopStop(); };
  s.loopKeep();
  s.loopKeep();
  for (let i = 0; i < 5; i++) await s.nextFrame();
  assert.deepEqual(decoded, ['late QR']);
  assert.equal(s.pending.size, 0);
});

test('上一轮迟到的检测结果不能提交或打断重开的扫码', async () => {
  const s = scanner();
  let finish;
  s.SCAN.detector = { detect: () => new Promise((resolve) => { finish = resolve; }) };
  const decoded = [];
  s.page.onQrDecoded = (text) => decoded.push(text);
  s.loopKeep();
  const oldFrame = s.nextFrame();
  s.loopStop();
  s.loopKeep();
  s.SCAN.detector = { detect: async () => [{ rawValue: 'new QR' }] };
  finish([{ rawValue: 'old QR' }]);
  await oldFrame;
  await s.nextFrame();
  assert.deepEqual(decoded, ['new QR']);
});

test('竖屏预览按视频原像素读框，定期扩大搜索范围', () => {
  const s = scanner();

  const center = s.liveFrameRegion();
  assert.deepEqual([center.sx, center.sy, center.w, center.h], [1515, 540, 810, 1080]);
  assert.equal(center.w, center.cw);
  assert.equal(center.h, center.ch);
  s.SCAN.zoom = 2;
  assert.equal(s.liveFrameRegion().w, 405);
  s.SCAN.native = { max: 8 };
  assert.equal(s.liveFrameRegion().w, 810);
  const wide = s.liveFrameRegion();
  assert.deepEqual([wide.sx, wide.sy, wide.cw, wide.w], [0, 0, 3840, 1920]);
});

function qrWorkflow(fetchImpl) {
  const elements = new Map();
  function makeNode(tag) {
    const classes = new Set();
    const children = [];
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      style: {},
      dataset: {},
      children,
      append(...items) { items.forEach((x) => { if (x != null) children.push(x); }); },
      appendChild(x) { children.push(x); return x; },
      remove() {},
      scrollIntoView() {},
      addEventListener(type, handler) { this['on' + type] = handler; },
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
      },
      querySelector(sel) {
        if (sel === 'button') return findButton(node);
        return null;
      },
    };
    Object.defineProperty(node, 'innerHTML', {
      get() { return ''; },
      set(v) { if (v === '') children.length = 0; },
    });
    return node;
  }
  function findButton(root) {
    for (const c of root.children || []) {
      if (c && c.tagName === 'BUTTON') return c;
      const hit = findButton(c);
      if (hit) return hit;
    }
    return null;
  }
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, makeNode('div'));
    return elements.get(selector);
  }
  element('#scanView').classList.add('hidden');
  const timers = [];
  const page = {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      getElementById: (id) => element('#' + id),
      createElement: (tag) => makeNode(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: t }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { isSecureContext: true },
    navigator: {},
    Date,
    URL,
    FormData: class FormData {},
    fetch: fetchImpl,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
  };
  const api = vm.runInNewContext(
    app + '\n;({ S, CAP, SCAN, qrKey, freshSeen, openScan, closeScan, onQrDecoded, submitQr, pollJob, renderScanProgress })',
    page,
  );
  api.S.state = {
    person: { id: 1, name: 'tester' },
    accounts: [
      { id: 1, name: '杨志明', phone: '13800000001' },
      { id: 2, name: '蒋志国', phone: '13800000002' },
      { id: 3, name: '王子豪', phone: '13800000003' },
    ],
  };
  api.S.selected = new Set([1, 2, 3]);
  api.page = page;
  api.element = element;
  api.timers = timers;
  return api;
}

test('qrKey 解析学习通码并拒绝非学习通纯文本码', () => {
  const wf = qrWorkflow(async () => ({ ok: true, json: async () => ({}) }));
  const key = (t) => ({ ...wf.qrKey(t) });
  assert.deepEqual(key('SIGNIN:aid=9988&source=15&Code=123&enc=abc123'), { enc: 'abc123', aid: 9988 });
  assert.deepEqual(key('https://mobilelearn.chaoxing.com/widget/sign/e?id=5566&enc=xyz'), { enc: 'xyz', aid: 5566 });
  assert.deepEqual(key('hello world plain text'), { enc: '', aid: null });
  assert.deepEqual(key('https://example.com/no-enc?id=123'), { enc: '', aid: 123 });
});

test('非学习通二维码不发请求，守望模式遇到过期后自动重发只提交未成功账号', async () => {
  const signCalls = [];
  let jobSeq = 0;
  const jobs = new Map();
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/captcha/warm') return { ok: true, json: async () => ({ ok: true }) };
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      const jid = 'job_' + (++jobSeq);
      if (jobSeq === 1) {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            { account_id: 1, account_name: '杨志明', ok: true, stage: '完成', message: '已经签到过了', log: [] },
            { account_id: 2, account_name: '蒋志国', ok: true, stage: '完成', message: '已经签到过了', log: [] },
            { account_id: 3, account_name: '王子豪', ok: false, stage: '失败', message: '二维码已过期，请重新扫码', log: [] },
          ],
        });
      } else {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            { account_id: 3, account_name: '王子豪', ok: true, stage: '完成', message: '签到成功', log: [] },
          ],
        });
      }
      return { ok: true, json: async () => ({ ok: true, job: jid, accounts: body.account_ids }) };
    }
    if (url.startsWith('/api/sign/job/')) {
      const jid = url.split('/').pop();
      return { ok: true, json: async () => jobs.get(jid) };
    }
    if (url === '/api/state') {
      return { ok: true, json: async () => ({ events: [] }) };
    }
    throw new Error('unexpected fetch: ' + url);
  });

  wf.element('#scanView').classList.remove('hidden');
  wf.SCAN.ids = [1, 2, 3];
  wf.SCAN.session = 1;

  await wf.onQrDecoded('not a chaoxing qr');
  assert.equal(signCalls.length, 0);
  assert.equal(wf.element('#scanStatusTxt').textContent, '这不是学习通签到二维码');

  await wf.onQrDecoded('SIGNIN:aid=1001&source=15&enc=ENC1');
  assert.equal(signCalls.length, 1);
  assert.deepEqual(signCalls[0].account_ids, [1, 2, 3]);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wf.SCAN.awaitFresh, true);
  assert.equal(wf.S.qrSettled.size, 2);

  await wf.onQrDecoded('random text qr');
  assert.equal(wf.SCAN.seen, null);

  await wf.onQrDecoded('SIGNIN:aid=1001&source=15&enc=ENC2');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(signCalls.length, 2);
  assert.deepEqual(signCalls[1].account_ids, [3]);

  assert.equal(wf.S.lastJob.results.length, 3);
  assert.ok(wf.S.lastJob.results.every((r) => r.ok === true));
  assert.equal(wf.element('#doneTitle').textContent, '全部签到成功');
  assert.equal(wf.element('#doneSub').textContent, '3 个账号');
  assert.equal(wf.SCAN.watch, false);
});

test('手动点用新码重发也只提交未成功的账号', async () => {
  const signCalls = [];
  let jobSeq = 0;
  const jobs = new Map();
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      const jid = 'job_' + (++jobSeq);
      if (jobSeq === 1) {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            { account_id: 1, account_name: '杨志明', ok: true, stage: '完成', message: '签到成功', log: [] },
            { account_id: 2, account_name: '蒋志国', ok: false, stage: '失败', message: '人脸校验未通过', log: [] },
          ],
        });
      } else {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            { account_id: 2, account_name: '蒋志国', ok: true, stage: '完成', message: '签到成功', log: [] },
          ],
        });
      }
      return { ok: true, json: async () => ({ ok: true, job: jid, accounts: body.account_ids }) };
    }
    if (url.startsWith('/api/sign/job/')) {
      return { ok: true, json: async () => jobs.get(url.split('/').pop()) };
    }
    if (url === '/api/state') {
      return { ok: true, json: async () => ({ events: [] }) };
    }
    throw new Error('unexpected fetch: ' + url);
  });

  wf.element('#scanView').classList.remove('hidden');
  wf.S.selected = new Set([1, 2]);
  wf.SCAN.ids = [1, 2];
  wf.SCAN.session = 1;

  await wf.onQrDecoded('SIGNIN:aid=2002&source=15&enc=ENC1');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wf.SCAN.awaitFresh, false);

  await wf.onQrDecoded('SIGNIN:aid=2002&source=15&enc=ENC2');
  const retryBtn = wf.element('#scanProg').querySelector('button');
  assert.equal(retryBtn.textContent, '用新码重发');
  retryBtn.onclick();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(signCalls.length, 2);
  assert.deepEqual(signCalls[1].account_ids, [2]);
  assert.equal(wf.element('#doneTitle').textContent, '全部签到成功');
});

test('重新扫码同活动跳过已成功账号，新活动则全量重签；过期轮询不覆盖新任务', async () => {
  const signCalls = [];
  let jobSeq = 0;
  let resolveStaleJob;
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/captcha/warm') return { ok: true, json: async () => ({ ok: true }) };
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      return { ok: true, json: async () => ({ ok: true, job: 'j' + (++jobSeq), accounts: body.account_ids }) };
    }
    if (url === '/api/sign/job/j1') {
      return new Promise((res) => { resolveStaleJob = res; });
    }
    if (url === '/api/sign/job/j2') {
      return {
        ok: true,
        json: async () => ({
          job: 'j2', done: true,
          results: [{ account_id: 2, account_name: '蒋志国', ok: true, stage: '完成', message: '签到成功', log: [] }],
        }),
      };
    }
    if (url === '/api/sign/job/j3') {
      return {
        ok: true,
        json: async () => ({
          job: 'j3', done: true,
          results: [
            { account_id: 1, account_name: '杨志明', ok: true, stage: '完成', message: '签到成功', log: [] },
            { account_id: 2, account_name: '蒋志国', ok: true, stage: '完成', message: '签到成功', log: [] },
          ],
        }),
      };
    }
    if (url === '/api/state') return { ok: true, json: async () => ({ events: [] }) };
    throw new Error('unexpected fetch: ' + url);
  });

  wf.S.selected = new Set([1, 2]);
  wf.SCAN.ids = [1, 2];

  await wf.openScan({ aid: 3003, settled: new Map([[1, { account_id: 1, account_name: '杨志明', ok: true, stage: '完成', message: '已经签到过了', log: [] }]]) });
  await wf.onQrDecoded('SIGNIN:aid=3003&source=15&enc=E1');

  await wf.submitQr('SIGNIN:aid=3003&source=15&enc=E2', null, true);
  resolveStaleJob({
    ok: true,
    json: async () => ({
      job: 'j1', done: true,
      results: [{ account_id: 2, account_name: '蒋志国', ok: false, stage: '失败', message: '过期', log: [] }],
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(signCalls[0].account_ids, [2]);
  assert.deepEqual(signCalls[1].account_ids, [2]);
  assert.equal(wf.S.job, 'j2');
  assert.equal(wf.element('#doneTitle').textContent, '全部签到成功');

  wf.closeScan(true);
  await wf.openScan({ aid: 3003, settled: new Map([[1, { account_id: 1, ok: true }]]) });
  await wf.onQrDecoded('SIGNIN:aid=4004&source=15&enc=E3');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(signCalls[2].account_ids, [1, 2]);
});

test('遇到环境异常等非过期风控错误时熔断停止自动重发', async () => {
  const signCalls = [];
  const jobs = new Map();
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      jobs.set('j_env', {
        job: 'j_env', done: true,
        results: [
          { account_id: 1, account_name: '杨志明', ok: false, stage: '失败', message: '签到环境异常，请重新进入签到页', log: [] },
        ],
      });
      return { ok: true, json: async () => ({ ok: true, job: 'j_env', accounts: body.account_ids }) };
    }
    if (url === '/api/sign/job/j_env') return { ok: true, json: async () => jobs.get('j_env') };
    if (url === '/api/state') return { ok: true, json: async () => ({ events: [] }) };
    throw new Error('unexpected fetch: ' + url);
  });

  wf.element('#scanView').classList.remove('hidden');
  wf.S.selected = new Set([1]);
  wf.SCAN.ids = [1];
  wf.SCAN.session = 1;

  await wf.onQrDecoded('SIGNIN:aid=5005&source=15&enc=E1');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wf.SCAN.awaitFresh, false);
  assert.equal(wf.SCAN.fatalStop, true);
  assert.match(wf.element('#scanStatusTxt').textContent, /签到环境异常/);

  await wf.onQrDecoded('SIGNIN:aid=5005&source=15&enc=E2');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(signCalls.length, 1);
});

test('在途旧码超时阈值后扫到新码立即抢先提交，过期的 seen 缓存会被丢弃', async () => {
  const signCalls = [];
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      return { ok: true, json: async () => ({ ok: true, job: 'job_' + signCalls.length, accounts: body.account_ids }) };
    }
    if (url.startsWith('/api/sign/job/')) {
      return new Promise(() => {});
    }
    if (url === '/api/state') return { ok: true, json: async () => ({ events: [] }) };
    throw new Error('unexpected fetch: ' + url);
  });

  wf.element('#scanView').classList.remove('hidden');
  wf.S.selected = new Set([1]);
  wf.SCAN.ids = [1];
  wf.SCAN.session = 1;

  await wf.onQrDecoded('SIGNIN:aid=6006&source=15&enc=ENC1');
  assert.equal(signCalls.length, 1);

  wf.SCAN.submittedAt = Date.now() - 1200;
  await wf.onQrDecoded('SIGNIN:aid=6006&source=15&enc=ENC2');
  assert.equal(signCalls.length, 2);
  assert.match(signCalls[1].qr, /ENC2/);

  wf.SCAN.seen = { text: 'SIGNIN:aid=6006&enc=OLD', enc: 'OLD', aid: 6006, seenAt: Date.now() - 3000 };
  assert.equal(wf.freshSeen(), null);
  assert.equal(wf.SCAN.seen, null);
});

test('重发新码时保留另一账号等待手动滑块的状态与弹层', async () => {
  const signCalls = [];
  let jobSeq = 0;
  const jobs = new Map();
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      const jid = 'capjob_' + (++jobSeq);
      if (jobSeq === 1) {
        jobs.set(jid, {
          job: jid, done: false,
          results: [
            { account_id: 1, account_name: '杨志明', ok: null, stage: '等待滑块', message: '需要拖动', log: [],
              captcha: { ticket: 'tk_1', shade: 'YQ==', cutout: 'Yg==', account_id: 1, account_name: '杨志明' } },
            { account_id: 2, account_name: '蒋志国', ok: false, stage: '失败', message: '二维码已过期，请重新扫码', log: [] },
          ],
        });
      } else {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            { account_id: 2, account_name: '蒋志国', ok: true, stage: '完成', message: '签到成功', log: [] },
          ],
        });
      }
      return { ok: true, json: async () => ({ ok: true, job: jid, accounts: body.account_ids }) };
    }
    if (url.startsWith('/api/sign/job/')) return { ok: true, json: async () => jobs.get(url.split('/').pop()) };
    if (url === '/api/state') return { ok: true, json: async () => ({ events: [] }) };
    throw new Error('unexpected fetch: ' + url);
  });

  wf.element('#scanView').classList.remove('hidden');
  wf.S.selected = new Set([1, 2]);
  wf.SCAN.ids = [1, 2];
  wf.SCAN.session = 1;

  await wf.onQrDecoded('SIGNIN:aid=7007&source=15&enc=ENC1');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wf.CAP.items.has('tk_1'), true);

  wf.SCAN.submittedAt = Date.now() - 1200;
  await wf.onQrDecoded('SIGNIN:aid=7007&source=15&enc=ENC2');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(signCalls[1].account_ids, [2]);

  assert.equal(wf.CAP.items.has('tk_1'), true);
  assert.equal(wf.SCAN.watch, true);
});

test('扫码遇到 need_location 时优先复用同课程历史位置重签，location_error 停止自动重发并展示选位置重签', async () => {
  const store = new Map();
  store.set('cx_loc_44', JSON.stringify({ lat: 31.230416, lon: 121.473701, address: '教学楼A' }));
  const signCalls = [];
  let jobSeq = 0;
  const jobs = new Map();
  const wf = qrWorkflow(async (url, opts) => {
    if (url === '/api/sign') {
      const body = JSON.parse(opts.body);
      signCalls.push(body);
      const jid = 'locjob_' + (++jobSeq);
      if (jobSeq === 1) {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            {
              account_id: 1, account_name: '杨志明', ok: false, stage: '等待位置',
              message: '需要选择签到位置', need_location: true,
              location_info: { active_id: 8001, class_id: 44, if_open_address: true }, log: [],
            },
          ],
        });
      } else {
        jobs.set(jid, {
          job: jid, done: true,
          results: [
            {
              account_id: 1, account_name: '杨志明', ok: false, stage: '失败',
              message: '位置不在签到范围内（差 120 米）', location_error: true,
              location_info: { active_id: 8001, class_id: 44, if_open_address: true }, log: [],
            },
          ],
        });
      }
      return { ok: true, json: async () => ({ ok: true, job: jid, accounts: body.account_ids }) };
    }
    if (url.startsWith('/api/sign/job/')) return { ok: true, json: async () => jobs.get(url.split('/').pop()) };
    if (url === '/api/state') return { ok: true, json: async () => ({ events: [] }) };
    throw new Error('unexpected fetch: ' + url);
  });
  wf.page.localStorage.getItem = (k) => (store.has(k) ? store.get(k) : null);
  wf.page.localStorage.setItem = (k, v) => store.set(k, v);

  assert.deepEqual({ ...wf.qrKey('SIGNIN:aid=8001&enc=ENC_X&c=99') }, { enc: 'ENC_X', aid: 8001 });

  wf.element('#scanView').classList.remove('hidden');
  wf.S.selected = new Set([1]);
  wf.SCAN.ids = [1];
  wf.SCAN.session = 1;

  await wf.onQrDecoded('SIGNIN:aid=8001&enc=ENC_X&c=99');
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(signCalls.length, 2);
  assert.equal(signCalls[0].lat, undefined);
  assert.equal(signCalls[1].lat, 31.230416);
  assert.equal(signCalls[1].lon, 121.473701);
  assert.equal(signCalls[1].address, '教学楼A');

  assert.equal(wf.SCAN.fatalStop, true);
  assert.equal(wf.SCAN.awaitFresh, false);
  const allText = JSON.stringify(wf.element('#scanProg'));
  assert.ok(allText.includes('选位置重签'));
});
