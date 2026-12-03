'use strict';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

const HELP_MODE = (() => { const m = document.querySelector('meta[name="cx-mode"]'); return !!(m && m.content === 'help'); })();
const API = HELP_MODE ? '/api/help' : '/api';
const SEL_KEY = HELP_MODE ? 'cx_help_sel' : 'cx_sel';

const S = {
  token: localStorage.getItem('cx_token') || '',
  helpToken: localStorage.getItem('cx_help_token') || '',
  state: null,
  selected: new Set(),
  activities: null,
  activitiesAt: 0,
  activitiesFor: null,
  job: null, jobKind: '', jobTimer: 0,
  qrSettled: new Map(),
  qrCapRows: new Map(),
  qrOrder: [],
  qrAid: null,
  lastJob: null,
  lastPayload: null,
  triedSavedLoc: false,
  logOpen: new Set(),
  submitting: false,
  faceTarget: null,
};

function api(path, opts = {}) {
  opts.headers = Object.assign({}, opts.headers);
  if (HELP_MODE) opts.headers['X-Cx-Help'] = S.helpToken;
  else opts.headers['X-Cx-Token'] = S.token;
  if (opts.body && !(opts.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  return fetch(path, opts).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.detail || data.message || ('HTTP ' + r.status)), { status: r.status });
    return data;
  });
}

function toast(msg, type = '', ms = 2600) {
  const box = $('#toasts');
  const t = el('div', 'toast' + (type ? ' ' + type : ''));
  const txt = el('span', 'txt', msg);
  t.appendChild(txt);
  box.appendChild(t);
  const close = () => { t.classList.add('out'); setTimeout(() => t.remove(), 240); };
  if (ms > 0) setTimeout(close, ms);
  t.close = close; t.setText = (m) => { txt.textContent = m; };
  return t;
}

function dialog(opts) {
  const { title, body = '', ok = '确定', cancel = '取消', danger = false, input = null } = opts;
  return new Promise((resolve) => {
    const m = $('#modal');
    $('#modalTitle').textContent = title || '';
    const bd = $('#modalBody');
    bd.textContent = body || '';
    bd.classList.toggle('hidden', !body);
    const host = $('#modalInputHost');
    host.innerHTML = '';
    let inp = null;
    if (input) {
      inp = el('input');
      inp.type = input.type || 'text';
      inp.placeholder = input.placeholder || '';
      inp.value = input.value || '';
      inp.autocapitalize = 'off';
      host.appendChild(inp);
    }
    const okBtn = $('#modalOk');
    okBtn.textContent = ok;
    okBtn.className = 'btn ' + (danger ? 'danger' : 'primary');
    $('#modalCancel').textContent = cancel;
    m.classList.remove('hidden');
    requestAnimationFrame(() => m.classList.add('on'));
    if (inp) setTimeout(() => inp.focus(), 120);
    const done = (val) => {
      m.classList.remove('on');
      setTimeout(() => m.classList.add('hidden'), 240);
      okBtn.onclick = null; $('#modalCancel').onclick = null; m.onclick = null;
      resolve(val);
    };
    okBtn.onclick = () => done(inp ? String(inp.value).trim() : true);
    $('#modalCancel').onclick = () => done(null);
    m.onclick = (e) => { if (e.target === m) done(null); };
    if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') okBtn.onclick(); });
  });
}

function showView(id) {
  document.querySelectorAll('.view.on').forEach((v) => v.classList.remove('on'));
  const v = document.getElementById(id);
  v.classList.remove('on'); void v.offsetWidth;
  v.classList.add('on');
}

const OPEN_SHEETS = new Set();
function sheetOpen(elm) {
  OPEN_SHEETS.add(elm);
  if (elm.classList.contains('on')) return;
  elm.classList.remove('hidden');
  requestAnimationFrame(() => requestAnimationFrame(() => {
    elm.classList.add('on');
    const mask = $('#sheetMask');
    mask.classList.remove('hidden');
    requestAnimationFrame(() => mask.classList.add('on'));
  }));
}
function sheetClose(elm) {
  elm.classList.remove('on');
  OPEN_SHEETS.delete(elm);
  setTimeout(() => {
    elm.classList.add('hidden');
    if (OPEN_SHEETS.size === 0) {
      const mask = $('#sheetMask');
      mask.classList.remove('on');
      setTimeout(() => { if (OPEN_SHEETS.size === 0) mask.classList.add('hidden'); }, 240);
    }
  }, 290);
}
function isSheetOpen(elm) { return OPEN_SHEETS.has(elm); }

function skeletonRows(n, cls) {
  const box = el('div', cls || '');
  for (let i = 0; i < n; i++) {
    const row = el('div', 'skel-row');
    const ck = el('div', 'skel');
    ck.style.cssText = 'width:21px;height:21px;border-radius:7px;flex:none';
    const mid = el('div', '');
    mid.style.flex = '1';
    mid.appendChild(el('div', 'skel')).style.width = '45%';
    mid.appendChild(el('div', 'skel')).style.cssText = 'width:70%;margin-top:7px;height:10px';
    row.append(ck, mid);
    box.appendChild(row);
  }
  return box;
}

async function doLogin() {
  const token = $('#token').value.trim();
  if (!token) { $('#loginMsg').textContent = '先输入口令'; return; }
  const btn = $('#loginBtn');
  btn.classList.add('loading');
  $('#loginMsg').textContent = '';
  try {
    await api('/api/session', { method: 'POST', body: { token } });
    S.token = token;
    localStorage.setItem('cx_token', token);
    $('#token').value = '';
    await boot(true);
  } catch (e) {
    $('#loginMsg').textContent = e.status === 429 ? e.message : (e.message || '口令无效');
  } finally { btn.classList.remove('loading'); }
}

async function boot(first) {
  try {
    const st = await api(API + '/state');
    S.state = st;

    const ids = st.accounts.map((a) => a.id);
    const saved = JSON.parse(localStorage.getItem(SEL_KEY) || '[]');
    S.selected = new Set(saved.filter((x) => ids.includes(x)));
    if (!S.selected.size && ids.length) S.selected = new Set(ids);
    $('#who').textContent = st.person.name;
    const adminBtn = $('#adminBtn');
    if (adminBtn) adminBtn.classList.toggle('hidden', (st.person.role || 'user') !== 'admin');
    const banner = $('#helpBanner');
    if (banner) banner.textContent = '你在帮「' + st.person.name + '」签到 · 只能查看和签到，不能修改或增删账号';
    if (first) showView('viewMain');
    renderAccounts();
    renderEvents(st.events || []);

    setTimeout(() => { ensureWorker(); }, 1500);
  } catch (e) {
    if (HELP_MODE) {

      if (e.status === 401 && S.helpToken) {
        try {
          await api('/api/help/session', { method: 'POST', body: { token: S.helpToken } });
          return boot(first);
        } catch (e2) { helpGone(e2.message); return; }
      }
      helpGone(e.status === 403 ? e.message : '链接失效，让号主重新生成一个');
      return;
    }
    localStorage.removeItem('cx_token');
    S.token = '';
    showView('viewLogin');
    if (first) $('#loginMsg').textContent = e.status === 403 ? '账号已被停用' : '';
  }
}

function helpGone(msg) {
  const v = $('#viewHelpGone');
  if (!v) { showView('viewLogin'); return; }
  $('#helpGoneMsg').textContent = msg || '这个帮忙链接不存在、已过期或被撤销';
  showView('viewHelpGone');
}

function logout() {
  api(API + '/session', { method: 'DELETE' }).catch(() => {});
  clearTimeout(S.jobTimer); S.job = null;
  closeScan(true);
  closeSheet();
  CAP.items.clear(); CAP.hidden = false; $('#capList').innerHTML = ''; sheetClose($('#capSheet'));
  S.state = null; S.activities = null; S.activitiesFor = null; S.selected = new Set();
  S.qrSettled = new Map(); S.qrCapRows = new Map(); S.qrOrder = []; S.qrAid = null; S.lastJob = null;
  $('#jobHost').innerHTML = '';
  if (HELP_MODE) {
    localStorage.removeItem('cx_help_token');
    localStorage.removeItem(SEL_KEY);
    S.helpToken = '';
    helpGone('已退出。重新打开号主发的链接即可再次帮忙');
    return;
  }
  localStorage.removeItem('cx_token');
  localStorage.removeItem('cx_sel');
  S.token = '';
  showView('viewLogin');
}

function persistSel() {
  localStorage.setItem(SEL_KEY, JSON.stringify([...S.selected]));
}

function updateSelHint() {
  const total = (S.state && S.state.accounts.length) || 0;
  $('#accSelHint').textContent = total ? `已选 ${S.selected.size}/${total}` : '';
  const all = total > 0 && S.selected.size === total;
  $('#selAllBtn').textContent = all ? '全不选' : '全选';
  const dis = !total || !S.selected.size;
  $('#scanBtn').disabled = dis;
  document.querySelectorAll('#kindGrid .btn').forEach((b) => { b.disabled = dis; });
}

function renderAccounts() {
  const box = $('#accounts');
  box.innerHTML = '';
  const accounts = (S.state && S.state.accounts) || [];
  if (!accounts.length) {
    const e = el('div', 'empty');
    e.appendChild(el('div', null, HELP_MODE ? '号主还没有添加学习通账号，暂时帮不了' : '还没有学习通账号，先添加一个'));
    box.appendChild(e);
    if (!HELP_MODE) {
      $('#accAddForm').classList.remove('hidden');
      $('#accAddToggle').classList.add('hidden');
    }
    updateSelHint();
    return;
  }
  accounts.forEach((a) => {
    const sel = S.selected.has(a.id);
    const row = el('div', 'acc-row' + (sel ? ' sel' : ''));
    row.appendChild(el('div', 'ck', '✓'));

    const mid = el('div', 'acc-mid');
    const nm = el('div', 'acc-name', a.name || '未命名');
    if (!a.logged_in) nm.appendChild(el('span', 'tag warn', '未登录'));
    if (!a.has_face) nm.appendChild(el('span', 'tag err', '缺人脸照'));
    mid.appendChild(nm);
    const sub = el('div', 'acc-sub', a.phone);
    if (a.last_error) sub.appendChild(el('span', 'bad faint', a.last_error.slice(0, 40)));
    mid.appendChild(sub);
    row.appendChild(mid);

    if (!HELP_MODE) {
      const more = el('button', 'acc-more', '⋯');
      more.onclick = (e) => { e.stopPropagation(); accMenu(a); };
      row.appendChild(more);
    }

    row.onclick = () => {
      if (S.selected.has(a.id)) S.selected.delete(a.id); else S.selected.add(a.id);
      row.classList.toggle('sel', S.selected.has(a.id));
      persistSel(); updateSelHint();
    };
    box.appendChild(row);
  });
  updateSelHint();
}

function accMenu(a) {
  const body = $('#sheetBody');
  body.innerHTML = '';
  $('#sheetTitle').textContent = a.name || a.phone;
  $('#sheetBack').classList.add('hidden');
  sheetOpen($('#sheet'));

  const info = el('p', 'muted small');
  info.style.margin = '0 0 10px';
  info.textContent = a.phone + (a.has_face ? ' · 已有人脸照' : ' · 尚无人脸照');
  body.appendChild(info);

  const mk = (label, fn, cls) => {
    const b = el('button', 'btn ghost block' + (cls ? ' ' + cls : ''));
    b.style.marginBottom = '9px';
    b.textContent = label;
    b.onclick = fn;
    body.appendChild(b);
    return b;
  };
  mk(a.has_face ? '更换人脸照' : '上传人脸照', () => {
    S.faceTarget = a.id;
    $('#faceInput').value = '';
    $('#faceInput').click();
    closeSheet();
  });
  mk('取账号里已采集的人脸', async (e) => {
    const ok = await dialog({ title: '取已采集人脸', body: '从学习通账号里取出采集的人脸照（自动随机化处理）并保存到本站？', ok: '取' });
    if (!ok) return;
    e.target.classList.add('loading');
    try {
      const r = await api('/api/accounts/' + a.id + '/face/from-profile', { method: 'POST' });
      toast('人脸照已保存（' + Math.round((r.size || 0) / 1024) + 'KB）', 'ok');
      await boot();
    } catch (err) { toast(err.message, 'err', 4000); }
    closeSheet();
  });
  mk('删除账号', async () => {
    const ok = await dialog({ title: '删除账号', body: '删除 ' + (a.name || a.phone) + '？人脸照会一起删掉。', ok: '删除', danger: true });
    if (!ok) return;
    try {
      await api('/api/accounts/' + a.id, { method: 'DELETE' });
      S.selected.delete(a.id); persistSel();
      toast('已删除', 'ok');
      await boot();
    } catch (err) { toast(err.message, 'err', 4000); }
    closeSheet();
  }, 'danger');
}

async function addAccount(e) {
  e.preventDefault();
  const phone = $('#newPhone').value.trim();
  const password = $('#newPassword').value;
  const btn = $('#addBtn');
  if (!phone || !password) { $('#addMsg').textContent = '手机号和密码都要填'; return; }
  btn.classList.add('loading');
  $('#addMsg').textContent = '正在登录学习通（可能要几秒）…';
  $('#addMsg').className = 'form-msg muted';
  try {
    const r = await api('/api/accounts', { method: 'POST', body: { phone, password } });
    $('#addMsg').textContent = '已添加 ' + (r.account.name || phone);
    $('#addMsg').className = 'form-msg ok';
    $('#newPhone').value = ''; $('#newPassword').value = '';
    await boot();
    toast('账号已添加', 'ok');
  } catch (err) {
    $('#addMsg').textContent = err.message;
    $('#addMsg').className = 'form-msg err';
  } finally { btn.classList.remove('loading'); }
}

function shrinkImage(file, maxSide, quality) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        c.toBlob((blob) => { URL.revokeObjectURL(url); resolve(blob || file); }, 'image/jpeg', quality);
      } catch (err) { URL.revokeObjectURL(url); resolve(file); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}

function fileToB64(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = rej;
    fr.readAsDataURL(file);
  });
}

function uploadWithProgress(path, blob) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.setRequestHeader('X-Cx-Token', S.token);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && pt) pt.setText('上传人脸照 ' + Math.round(e.loaded / 1024) + '/' + Math.round(e.total / 1024) + 'KB');
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch (err) {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.detail || ('HTTP ' + xhr.status)));
    };
    xhr.onerror = () => reject(new Error('网络中断'));
    const fd = new FormData();
    fd.append('file', blob, 'photo.jpg');
    xhr.send(fd);
  });
}

let pt = null;
async function onFacePicked() {
  const inp = $('#faceInput');
  const f = inp.files && inp.files[0];
  if (!f || !S.faceTarget) return;
  pt = toast('正在压缩图片…', '', 120000);
  try {
    const blob = await shrinkImage(f, 800, 0.85);
    pt.setText('正在上传人脸照…');
    await uploadWithProgress('/api/accounts/' + S.faceTarget + '/face', blob);
    pt.close();
    toast('人脸照已保存', 'ok');
    await boot();
  } catch (e) {
    pt.close();
    toast('上传失败：' + e.message, 'err', 5000);
  } finally {
    inp.value = '';
    S.faceTarget = null;
  }
}

function shareUrlOf(token) { return location.origin + '/help.html#' + token; }

async function copyText(t) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(t); return true; }
  } catch (e) { }
  try {
    const ta = el('textarea');
    ta.value = t;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) { return false; }
}

function fmtRemain(expiresAt) {
  if (!expiresAt) return '长期有效';
  const s = expiresAt - Math.floor(Date.now() / 1000);
  if (s <= 0) return '已过期';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d > 0 ? ('剩 ' + d + ' 天' + (h ? ' ' + h + ' 小时' : '')) : ('剩 ' + Math.max(h, 1) + ' 小时');
}

function openShareSheet() {
  const body = $('#sheetBody');
  body.innerHTML = '';
  $('#sheetTitle').textContent = '请人帮忙';
  $('#sheetBack').classList.add('hidden');
  sheetOpen($('#sheet'));
  body.appendChild(skeletonRows(2));
  api('/api/share').then((r) => {
    if (!isSheetOpen($('#sheet'))) return;
    body.innerHTML = '';
    if (r && r.active && !r.expired) renderShareLink(body, r);
    else renderShareCreate(body);
  }).catch((e) => {
    closeSheet();
    toast(e.message, 'err', 4000);
  });
}

function renderShareCreate(body, note) {
  if (note) {
    const n = el('p', 'small warn');
    n.style.margin = '0 0 8px';
    n.textContent = note;
    body.appendChild(n);
  }
  const intro = el('p', 'muted small');
  intro.style.margin = '0 0 10px';
  intro.textContent = '生成一个临时链接发给同学/朋友：对方打开后能看到你的账号、帮你签到（扫码、滑块都行），但不能改密码、不能添加或删除账号。';
  body.appendChild(intro);

  const label = el('p', 'muted small', '链接有效期');
  label.style.margin = '0 0 6px';
  body.appendChild(label);
  const chips = el('div', 'chip-row');
  const opts = [[1, '1 天'], [7, '7 天'], [30, '30 天'], [0, '长期']];
  let pick = 7;
  opts.forEach(([d, txt]) => {
    const c = el('button', 'chip' + (d === pick ? ' on' : ''), txt);
    c.onclick = () => {
      pick = d;
      chips.querySelectorAll('.chip').forEach((x) => x.classList.remove('on'));
      c.classList.add('on');
    };
    chips.appendChild(c);
  });
  body.appendChild(chips);

  const go = el('button', 'btn primary block', '生成帮忙链接');
  go.style.marginTop = '14px';
  go.onclick = async () => {
    go.classList.add('loading');
    try {
      const r = await api('/api/share', { method: 'POST', body: { days: pick } });
      body.innerHTML = '';
      renderShareLink(body, { token: r.token, expires_at: r.expires_at });
      toast('链接已生成，复制发给要帮忙的人', 'ok');
    } catch (e) {
      toast(e.message, 'err', 4000);
    } finally {
      go.classList.remove('loading');
    }
  };
  body.appendChild(go);
}

function renderShareLink(body, r) {
  const url = shareUrlOf(r.token);

  const exp = el('p', 'small muted');
  exp.style.margin = '0 0 8px';
  exp.textContent = '有效期：' + fmtRemain(r.expires_at);
  body.appendChild(exp);

  const row = el('div', 'share-row');
  const inp = el('input');
  inp.readOnly = true;
  inp.value = url;
  inp.onclick = () => inp.select();
  const cp = el('button', 'btn small primary', '复制');
  cp.onclick = async () => {
    if (await copyText(url)) toast('已复制，发给要帮忙的人', 'ok');
    else { inp.select(); toast('复制失败，长按输入框手动复制', 'err', 5000); }
  };
  row.append(inp, cp);
  body.appendChild(row);

  const note = el('p', 'muted small');
  note.style.margin = '10px 0 12px';
  note.textContent = '对方打开链接即可帮你签到；链接谁拿到都能用，不用了记得撤销。';
  body.appendChild(note);

  const re = el('button', 'btn ghost block', '重新生成（旧链接作废）');
  re.style.marginBottom = '9px';
  re.onclick = async () => {
    const ok = await dialog({ title: '重新生成', body: '之前发给别人的链接会立刻失效。', ok: '重新生成' });
    if (!ok) return;
    body.innerHTML = '';
    renderShareCreate(body, '旧链接已作废，生成一个新的：');
  };
  body.appendChild(re);

  const off = el('button', 'btn ghost danger block', '撤销链接（立刻作废）');
  off.onclick = async () => {
    const ok = await dialog({ title: '撤销帮忙链接', body: '撤销后拿着链接的人立刻打不开，之后还能再生成新的。', ok: '撤销', danger: true });
    if (!ok) return;
    off.classList.add('loading');
    try {
      await api('/api/share', { method: 'DELETE' });
      toast('已撤销', 'ok');
      body.innerHTML = '';
      renderShareCreate(body);
    } catch (e) {
      off.classList.remove('loading');
      toast(e.message, 'err', 4000);
    }
  };
  body.appendChild(off);
}

const KIND_CN = { qr: '扫码', general: '普通', location: '位置', photo: '拍照', gesture: '手势', code: '签到码', login: '登录', admin: '管理', selftest: '自检', init: '初始化', share: '帮忙链接', help: '帮忙链接',
  qr_help: '代签·扫码', general_help: '代签·普通', location_help: '代签·位置', photo_help: '代签·拍照', code_help: '代签·签到码', gesture_help: '代签·手势' };

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = (x) => String(x).padStart(2, '0');
  const today = new Date();
  const same = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  if (same) return p(d.getHours()) + ':' + p(d.getMinutes());
  return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function renderEvents(evs) {
  const box = $('#events');
  box.innerHTML = '';
  if (!evs || !evs.length) {
    const e = el('div', 'empty');
    e.appendChild(el('div', null, '还没有记录'));
    box.appendChild(e);
    return;
  }
  evs.slice(0, 8).forEach((e) => box.appendChild(evRow(e)));
  if (evs.length > 8) {
    const more = el('button', 'link-btn', '展开全部 ' + evs.length + ' 条');
    more.onclick = () => {
      box.innerHTML = '';
      evs.forEach((e) => box.appendChild(evRow(e)));
    };
    box.appendChild(more);
  }
}

function evRow(e) {
  const row = el('div', 'ev');
  row.appendChild(el('span', 't', fmtTime(e.created_at)));
  const m = el('div', 'm');
  const l = el('div');
  l.appendChild(el('span', (e.ok ? 'ok' : 'err'), e.ok ? '✓' : '✗'));
  l.appendChild(document.createTextNode(' ' + (KIND_CN[e.kind] || e.kind)));
  if (e.account_label) l.appendChild(document.createTextNode(' · ' + e.account_label));
  m.appendChild(l);
  if (e.message) m.appendChild(el('div', 'msg', e.message));
  row.appendChild(m);
  return row;
}

const OTHER_KIND = { '0': 'photo', '2': 'qr', '3': 'gesture', '4': 'location', '5': 'code' };

const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;
function gcjOutOfChina(lat, lon) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
function gcjTransLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  r += (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3;
  return r;
}
function gcjTransLon(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  r += (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3;
  return r;
}
function wgs2gcj(lat, lon) {
  if (gcjOutOfChina(lat, lon)) return [lat, lon];
  let dLat = gcjTransLat(lon - 105, lat - 35);
  let dLon = gcjTransLon(lon - 105, lat - 35);
  const radLat = lat / 180 * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic) * Math.PI);
  dLon = (dLon * 180) / (GCJ_A / sqrtMagic * Math.cos(radLat) * Math.PI);
  return [lat + dLat, lon + dLon];
}

let _leafletReady = null;
function ensureLeaflet() {
  if (window.L) return Promise.resolve();
  if (!_leafletReady) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/leaflet/leaflet.css';
    document.head.appendChild(css);
    _leafletReady = loadScript('/vendor/leaflet/leaflet.js').catch((e) => {
      _leafletReady = null;
      throw e;
    });
  }
  return _leafletReady;
}

function openMapPicker(opts) {
  const o = opts || {};
  const onPick = o.onPick || (() => {});
  const teacher = (o.teacher && Number.isFinite(+o.teacher.lat) && Number.isFinite(+o.teacher.lon)) ? o.teacher : null;
  const pinSVG = '<svg viewBox="0 0 24 36" width="30" height="44" style="filter:drop-shadow(0 3px 4px rgba(0,0,0,.5))">'
    + '<path d="M12 1C6 1 1.5 5.6 1.5 11.6c0 7.9 8.6 16.4 10 17.8a.7.7 0 0 0 1 0c1.4-1.4 10-9.9 10-17.8C22.5 5.6 18 1 12 1z" fill="#4f8cff" stroke="#fff" stroke-width="1.6"/>'
    + '<circle cx="12" cy="11.4" r="3.9" fill="#fff"/></svg>';
  const pinIcon = () => L.divIcon({ className: 'map-pin', html: pinSVG, iconSize: [30, 44], iconAnchor: [15, 43] });
  const dotIcon = () => L.divIcon({ className: 'map-dot', html: '<span></span>', iconSize: [14, 14], iconAnchor: [7, 7] });

  const layer = el('div', 'mappick hidden');
  const head = el('div', 'mappick-head');
  const back = el('button', 'btn small ghost');
  back.textContent = '← 取消';
  back.onclick = () => close();
  const tt = el('div', 'mappick-tt');
  tt.textContent = '地图选点（GCJ-02）';
  const ph = el('div', 'ph');
  head.append(back, tt, ph);
  const mapDiv = el('div', 'mappick-map');
  const foot = el('div', 'mappick-foot');
  const hint = el('p', 'muted small mappick-hint');
  const readout = el('p', 'mappick-pos');
  readout.textContent = '点地图选个位置';
  const row = el('div', 'mappick-row');
  const gpsBtn = el('button', 'btn small ghost');
  gpsBtn.textContent = '我当前位置';
  const rnd = el('button', 'btn small ghost');
  rnd.textContent = '圈内随机';
  rnd.classList.add('hidden');
  const ok = el('button', 'btn primary');
  ok.textContent = '✓ 就选这里';
  ok.disabled = true;
  row.append(gpsBtn, rnd, ok);
  foot.append(hint, readout, row);
  layer.append(head, mapDiv, foot);
  document.body.appendChild(layer);

  let map = null, pin = null;
  const setPin = (lat, lon) => {
    const p = [Number(lat.toFixed(6)), Number(lon.toFixed(6))];
    if (pin) pin.setLatLng(p);
    else pin = L.marker(p, { icon: pinIcon(), draggable: true }).addTo(map)
      .on('dragend', () => setPin(pin.getLatLng().lat, pin.getLatLng().lng));
    ok.disabled = false;
    readout.textContent = p[0].toFixed(6) + ', ' + p[1].toFixed(6);
  };

  const closed = { v: false };
  function close() {
    if (closed.v) return;
    closed.v = true;
    if (map) { map.remove(); map = null; }
    layer.remove();
  }
  ok.onclick = () => {
    if (!pin) return;
    const p = pin.getLatLng();
    onPick(p.lat, p.lng);
    close();
  };

  requestAnimationFrame(() => requestAnimationFrame(() => {
    layer.classList.remove('hidden');
    layer.classList.add('on');
  }));

  ensureLeaflet().then(() => {
    if (closed.v) return;
    const mapCfg = (S.state && S.state.map) || {};
    const tileUrl = mapCfg.url !== undefined ? mapCfg.url : 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';
    const tileSub = mapCfg.subdomains !== undefined ? mapCfg.subdomains : '1234';
    const tileAttr = mapCfg.attribution || '地图底图';
    const tileMaxZoom = Number(mapCfg.max_zoom || 18);
    map = L.map(mapDiv, { zoomControl: true, attributionControl: true });
    if (tileUrl) {
      L.tileLayer(tileUrl, {
        subdomains: tileSub || undefined, minZoom: 3, maxZoom: tileMaxZoom, maxNativeZoom: tileMaxZoom,
        attribution: tileAttr
      }).addTo(map);
    }
    let center = [35.1, 105.4], zoom = 4;
    if (teacher) { center = [+teacher.lat, +teacher.lon]; zoom = 16; }
    else if (o.initial) { center = o.initial; zoom = 16; }
    map.setView(center, zoom);
    if (teacher) {
      const r = +teacher.range || 0;
      if (r > 0) {
        L.circle(center, { radius: r, color: '#34d399', weight: 1.5, opacity: .85, fillColor: '#34d399', fillOpacity: .12 })
          .addTo(map).bringToBack();
        hint.textContent = '绿圈 = 老师设定的签到范围（半径 ' + Math.round(r) + ' 米），在圈内点选即可';
        rnd.classList.remove('hidden');
        rnd.onclick = () => {

          const rr = r * Math.sqrt(Math.random()) * 0.85;
          const ang = Math.random() * 2 * Math.PI;
          const dLat = (rr * Math.cos(ang)) / 111320;
          const dLon = (rr * Math.sin(ang)) / (111320 * Math.cos(center[0] / 180 * Math.PI));
          setPin(center[0] + dLat, center[1] + dLon);
        };
      } else {
        hint.textContent = '老师设定了位置但活动没给半径，建议贴着中心点选';
      }
      L.marker(center, { icon: dotIcon(), interactive: false }).addTo(map);
      if (o.initial) setPin(o.initial[0], o.initial[1]);
    } else {
      hint.textContent = o.aid
        ? '这个签到活动还没有拉到老师设定的位置，先拉取或自己选'
        : '点地图任意位置选点，坐标与学习通同坐标系（GCJ-02）';
      if (o.initial) setPin(o.initial[0], o.initial[1]);
    }
    map.on('click', (e) => setPin(e.latlng.lat, e.latlng.lng));
    gpsBtn.onclick = () => {
      if (!navigator.geolocation) { toast('当前浏览器不支持定位', 'err'); return; }
      gpsBtn.classList.add('loading');
      navigator.geolocation.getCurrentPosition((p) => {
        gpsBtn.classList.remove('loading');
        const g = wgs2gcj(p.coords.latitude, p.coords.longitude);
        setPin(g[0], g[1]);
        map.setView([g[0], g[1]], 16);
      }, (e) => {
        gpsBtn.classList.remove('loading');
        toast('定位失败：' + (e.message || '没权限'), 'err', 4000);
      }, { enableHighAccuracy: true, timeout: 15000 });
    };
    requestAnimationFrame(() => map.invalidateSize());
  }).catch((e) => {
    close();
    toast('地图组件加载失败：' + (e.message || '网络问题'), 'err', 4000);
  });
}

function classLocKey(classId) { return 'cx_loc_' + classId; }
function getSavedClassLocation(classId) {
  if (!classId) return null;
  try {
    const raw = localStorage.getItem(classLocKey(classId));
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (d && Number.isFinite(+d.lat) && Number.isFinite(+d.lon)) {
      return { lat: +d.lat, lon: +d.lon, address: String(d.address || '') };
    }
  } catch (e) {}
  return null;
}
function saveClassLocation(classId, lat, lon, address) {
  if (!classId || !Number.isFinite(+lat) || !Number.isFinite(+lon)) return;
  try {
    localStorage.setItem(classLocKey(classId), JSON.stringify({
      lat: Number((+lat).toFixed(6)),
      lon: Number((+lon).toFixed(6)),
      address: String(address || ''),
    }));
  } catch (e) {}
}

function pickLocationForSign(locInfo, onPicked) {
  const info = locInfo || {};
  const classId = Number(info.class_id || 0);
  const teacher = (info.location_latitude != null && info.location_longitude != null) ? {
    lat: Number(info.location_latitude),
    lon: Number(info.location_longitude),
    range: Number(info.location_range) || 0,
  } : null;
  const saved = getSavedClassLocation(classId);
  const initial = SCAN.location
    ? [SCAN.location.lat, SCAN.location.lon]
    : saved
      ? [saved.lat, saved.lon]
      : teacher
        ? [teacher.lat, teacher.lon]
        : null;
  openMapPicker({
    teacher,
    initial,
    aid: info.active_id || S.qrAid || null,
    onPick: (lat, lon) => {
      const addr = (info.location_text || (saved && saved.address) || (SCAN.location && SCAN.location.address) || '');
      if (classId) saveClassLocation(classId, lat, lon, addr);
      SCAN.location = { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)), address: addr };
      if (onPicked) onPicked(SCAN.location.lat, SCAN.location.lon, addr);
    },
  });
}

const KIND_LABEL = { general: '普通签到', location: '位置签到', photo: '拍照签到', code: '签到码', gesture: '手势签到', qr: '扫码签到' };
const KIND_CN_SHORT = { photo: '拍照', qr: '二维码', gesture: '手势', location: '位置', code: '签到码' };

function pickedAccounts() {
  const ids = [...S.selected];
  if (!ids.length) { toast('先在上方勾选要签到的账号', 'err'); return null; }
  return ids;
}

function kindOfActivity(a) { return OTHER_KIND[String(a.other_id)] || 'general'; }

const SIGN_INFO_AT = 60000;
const SIGN_INFO_CACHE = new Map();
async function fetchSignInfo(aid) {
  const ids = [...S.selected];
  if (!ids.length || !aid) return null;
  const key = ids[0] + ':' + aid;
  const hit = SIGN_INFO_CACHE.get(key);
  if (hit && (Date.now() - hit.at < SIGN_INFO_AT)) return hit.info;
  try {
    const r = await api(API + '/accounts/' + ids[0] + '/signinfo?aid=' + encodeURIComponent(aid));
    const info = r.info || null;
    SIGN_INFO_CACHE.set(key, { info, at: Date.now() });
    return info;
  } catch (e) { return null; }
}

async function scanActivities() {
  const ids = pickedAccounts();
  if (!ids) return null;
  try { return await api(API + '/accounts/' + ids[0] + '/active'); }
  catch (e) { throw e; }
}

function openActivitySheet(kind) {
  const ids = pickedAccounts();
  if (!ids) return;
  const body = $('#sheetBody');
  body.innerHTML = '';
  $('#sheetTitle').textContent = KIND_LABEL[kind] || '选择签到';
  $('#sheetBack').classList.add('hidden');
  sheetOpen($('#sheet'));
  renderActStep1(body, kind);
}

function renderActStep1(body, kind) {
  body.innerHTML = '';
  const ids = [...S.selected];
  const fresh = S.activities && S.activitiesFor === ids[0] && (Date.now() - S.activitiesAt < 45000);
  const renderList = () => {
    const list = (S.activities || []).slice().sort((a, b) => {
      const ka = kindOfActivity(a) === kind ? 0 : 1;
      const kb = kindOfActivity(b) === kind ? 0 : 1;
      return ka - kb;
    });
    if (!list.length) {
      const e = el('div', 'empty');
      e.appendChild(el('div', null, '没有进行中的签到'));
      body.appendChild(e);
    } else {
      const hint = el('p', 'muted small');
      hint.style.margin = '0 0 6px';
      hint.textContent = '点一个活动去签' + (kind ? '（' + (KIND_LABEL[kind] || kind) + '排在最前）' : '');
      body.appendChild(hint);
      list.forEach((a) => body.appendChild(actRow(a)));
    }
    body.appendChild(manualEntry(body, kind));
  };

  if (fresh) { renderList(); return; }

  const status = el('p', 'muted small');
  status.style.margin = '0 0 4px';
  body.append(status, skeletonRows(3));
  const t0 = Date.now();
  const tick = setInterval(() => { status.textContent = '正在扫描所有课程的进行中签到… ' + Math.round((Date.now() - t0) / 1000) + 's'; }, 500);
  status.textContent = '正在扫描所有课程的进行中签到…';
  scanActivities().then((r) => {
    clearInterval(tick);
    S.activities = r.activities || [];
    S.activitiesAt = Date.now();
    S.activitiesFor = ids[0] || null;
    if (!isSheetOpen($('#sheet'))) return;
    renderList();
  }).catch((e) => {
    clearInterval(tick);
    if (!isSheetOpen($('#sheet'))) return;
    body.innerHTML = '';
    const er = el('div', 'empty');
    er.appendChild(el('div', 'err', '扫描失败：' + e.message));
    body.appendChild(er);
    body.appendChild(manualEntry(body, kind, true));
  });
}

function actRow(a) {
  const k = kindOfActivity(a);
  const row = el('div', 'act-row');
  const mid = el('div', 'act-mid');
  const course = el('div', 'act-course', a.course_name || '未知课程');
  course.appendChild(el('span', 'tag' + (k === 'qr' ? ' acc-c' : ''), KIND_CN_SHORT[k] || '普通'));
  if (a.name_four) course.appendChild(el('span', 'tag', a.name_four));
  mid.appendChild(course);
  mid.appendChild(el('div', 'act-name', a.name || ('活动 ' + a.active_id)));
  row.appendChild(mid);
  row.appendChild(el('span', 'act-go', '›'));
  row.onclick = () => {
    if (k === 'qr') {
      closeSheet();
      toast('二维码签到需要扫码，正在打开摄像头…');
      setTimeout(() => openScan({ aid: a.active_id, classId: a.class_id, courseId: a.course_id }), 250);
      return;
    }
    renderActStep2(a, k);
  };
  return row;
}

function manualEntry(body, kind, emphasize) {
  const d = el('div');
  d.style.marginTop = '12px';
  const b = el('button', 'btn ghost block');
  b.textContent = '手动填活动 ID' + (emphasize ? '（扫描失败时用这个）' : '');
  b.onclick = () => { sheetBackToStep1(kind); renderActForm(null, kind); };
  d.appendChild(b);
  return d;
}

function sheetBackToStep1(kind) {
  const back = $('#sheetBack');
  back.classList.remove('hidden');
  back.onclick = () => {
    back.classList.add('hidden');
    $('#sheetTitle').textContent = KIND_LABEL[kind] || '选择签到';
    renderActStep1($('#sheetBody'), kind);
  };
}

function renderActStep2(a, kind) {
  sheetBackToStep1(kind);
  $('#sheetTitle').textContent = KIND_LABEL[kind] || '签到';
  renderActForm(a, kind);
}

function renderActForm(activity, kind) {
  const body = $('#sheetBody');
  body.innerHTML = '';
  const summary = el('p', 'muted small');
  summary.style.margin = '0 0 8px';
  summary.textContent = activity
    ? (activity.course_name || '') + ' · ' + (KIND_CN_SHORT[kind] || '普通') + (activity.name ? ' · ' + activity.name : '')
    : '手动模式：填活动 ID（二维码链接里的 id / aid 参数）';
  body.appendChild(summary);

  let aidInput = null;
  if (!activity) {
    const kindSel = el('select');
    kindSel.style.marginBottom = '8px';
    [['general', '普通签到'], ['location', '位置签到'], ['photo', '拍照签到'], ['code', '签到码'], ['gesture', '手势签到']].forEach(([kv, kl]) => {
      const op = el('option'); op.value = kv; op.textContent = kl;
      if (kv === kind) op.selected = true;
      kindSel.appendChild(op);
    });
    kindSel.onchange = () => {
      $('#sheetTitle').textContent = KIND_LABEL[kindSel.value] || '签到';
      renderActForm(null, kindSel.value);
    };
    aidInput = el('input');
    aidInput.type = 'number';
    aidInput.placeholder = '活动 ID';
    body.append(kindSel, aidInput);
  }

  let latInput, lonInput, addrInput, codeInput, photoFile = null, locationSignInfo = null;
  let extraLoc = null;
  if (kind === 'location') {
    const mkInp = (ph, step) => { const i = el('input'); i.type = 'number'; i.step = step || 'any'; i.placeholder = ph; return i; };
    latInput = mkInp('纬度，例如 39.9042', '0.000001');
    lonInput = mkInp('经度，例如 116.4074', '0.000001');
    addrInput = el('input'); addrInput.placeholder = '地址（老师端会显示）';
    const target = el('p', 'muted small');
    target.style.margin = '6px 0 2px';
    target.textContent = '知道老师设定的位置就填中心坐标，不知道可以点下面拉取';
    body.append(target, latInput, lonInput, addrInput);
    let signInfo = null;
    const fillTarget = (info) => {
      if (!info || info.location_latitude == null || info.location_longitude == null) return false;
      signInfo = info;
      locationSignInfo = info;
      target.textContent = '老师设定的位置：' + Number(info.location_latitude).toFixed(6) + ', '
        + Number(info.location_longitude).toFixed(6)
        + (info.location_range ? ' · 半径 ' + info.location_range + ' 米' : '') + '，已填入中心坐标';
      if (!latInput.value) latInput.value = Number(info.location_latitude).toFixed(6);
      if (!lonInput.value) lonInput.value = Number(info.location_longitude).toFixed(6);
      return true;
    };
    const here = el('button', 'btn ghost small');
    here.textContent = '用我当前位置';
    here.style.marginTop = '8px';
    here.onclick = () => {
      here.classList.add('loading');
      navigator.geolocation.getCurrentPosition((p) => {
        here.classList.remove('loading');

        const g = wgs2gcj(p.coords.latitude, p.coords.longitude);
        latInput.value = g[0].toFixed(6);
        lonInput.value = g[1].toFixed(6);
        if (!addrInput.value) addrInput.value = '当前位置';
        toast('GPS 坐标已转 GCJ-02（学习通坐标系）填入', 'ok', 2600);
      }, (e) => {
        here.classList.remove('loading');
        toast('定位失败：' + (e.message || '没权限'), 'err', 4000);
      }, { enableHighAccuracy: true, timeout: 15000 });
    };
    body.appendChild(here);
    const curCoords = () => {
      const la = parseFloat(latInput.value), lo = parseFloat(lonInput.value);
      return (Number.isFinite(la) && Number.isFinite(lo)) ? [la, lo] : null;
    };
    const openPicker = () => {
      const teacher = signInfo ? {
        lat: Number(signInfo.location_latitude), lon: Number(signInfo.location_longitude),
        range: Number(signInfo.location_range) || 0,
      } : null;
      openMapPicker({
        teacher,
        initial: curCoords(),
        onPick: (lat, lon) => {
          latInput.value = lat.toFixed(6);
          lonInput.value = lon.toFixed(6);
          target.textContent = (teacher ? '老师范围圈内' : '地图') + '已选点，坐标已填入（GCJ-02，与学习通一致）';
        },
      });
    };
    const mapBtn = el('button', 'btn ghost small');
    mapBtn.textContent = '地图选点';
    mapBtn.style.margin = '8px 0 0 8px';
    mapBtn.onclick = openPicker;
    body.appendChild(mapBtn);
    if (activity) {
      fetchSignInfo(activity.active_id).then(fillTarget);
    } else {
      const tgt = el('button', 'btn ghost small');
      tgt.textContent = '拉取老师设定的位置';
      tgt.style.margin = '8px 0 0 8px';
      tgt.onclick = () => {
        const aid = Number(aidInput.value);
        if (!aid) { toast('先填活动 ID', 'err'); return; }
        tgt.classList.add('loading');
        fetchSignInfo(aid).then((info) => {
          tgt.classList.remove('loading');
          if (!fillTarget(info)) toast('活动里没有位置信息（确认是位置签到？）', 'err', 4000);
        });
      };
      body.appendChild(tgt);
    }
  }
  if (kind === 'photo') {
    const note = el('p', 'muted small');
    note.style.margin = '4px 0 8px';
    note.textContent = '选一张图片上传，老师端会看到这张图';
    body.appendChild(note);
    const pickRow = el('div', 'row');
    pickRow.style.cssText = 'display:flex;gap:10px;align-items:center';
    const pick = el('button', 'btn ghost', '选择图片');
    const prev = el('div', 'muted small');
    prev.style.flex = '1';
    prev.textContent = '未选择';
    const prevImg = el('img');
    prevImg.style.cssText = 'max-height:72px;border-radius:9px;display:none';
    pickRow.append(pick, prev);
    body.append(pickRow, prevImg);
    pick.onclick = () => {
      const inp = $('#photoInput');
      inp.value = '';
      inp.onchange = () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        photoFile = f;
        prev.textContent = f.name.slice(0, 24) + ' · ' + Math.round(f.size / 1024) + 'KB';
        if (prevImg.dataset.url) URL.revokeObjectURL(prevImg.dataset.url);
        const u = URL.createObjectURL(f);
        prevImg.dataset.url = u;
        prevImg.src = u;
        prevImg.style.display = 'block';
      };
      inp.click();
    };
  }
  if (kind === 'code' || kind === 'gesture') {
    codeInput = el('input');
    codeInput.inputMode = 'numeric';
    codeInput.autocomplete = 'off';
    codeInput.placeholder = kind === 'code' ? '签到码（老师公布的数字）' : '手势顺序，例如 1235789';
    body.appendChild(codeInput);
    if (kind === 'gesture') {
      body.appendChild(el('p', 'gest-note', '手势图案需要自己已知，程序不做破解'));
      const grid = el('div', 'gest-grid');
      for (let i = 1; i <= 9; i++) grid.appendChild(el('span', null, String(i)));
      body.appendChild(grid);
      body.appendChild(el('p', 'gest-note', '九宫格编号如上，按划过的顺序输入，例如 L 形 = 14789'));
    }
    if (kind === 'code') {
      const cntNote = el('p', 'gest-note');
      body.appendChild(cntNote);
      const applyCount = (n) => {
        if (n && n > 0) {
          codeInput.placeholder = '签到码（' + n + ' 位数字）';
          codeInput.maxLength = n;
          cntNote.textContent = '这个签到要求 ' + n + ' 位数字';
        } else {
          cntNote.textContent = ' ';
        }
      };
      if (activity) fetchSignInfo(activity.active_id).then((info) => applyCount(info && Number(info.number_count)));
      else applyCount(0);
    }
  }

  if (kind !== 'location') {
    const extraBox = el('div', 'hidden');
    extraBox.style.marginTop = '10px';
    const extraNote = el('p', 'muted small');
    extraNote.style.margin = '4px 0 6px';
    const extraBtns = el('div');
    extraBtns.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
    const extraHere = el('button', 'btn ghost small', '用我当前位置');
    const extraMap = el('button', 'btn ghost small', '地图选点');
    extraBtns.append(extraHere, extraMap);
    extraBox.append(extraNote, extraBtns);
    body.appendChild(extraBox);

    const setExtra = (lat, lon, addr, label) => {
      extraLoc = { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)), address: addr || '' };
      extraNote.textContent = label + '：' + extraLoc.lat.toFixed(6) + ', ' + extraLoc.lon.toFixed(6);
    };
    const applyExtraInfo = (info) => {
      if (!info || !info.if_open_address) return;
      locationSignInfo = info;
      extraBox.classList.remove('hidden');
      const cid = Number(info.class_id || (activity && activity.class_id) || 0);
      if (info.location_latitude != null && info.location_longitude != null) {
        setExtra(Number(info.location_latitude), Number(info.location_longitude), info.location_text || '',
          '活动要求位置 · 已自动填入老师中心点');
      } else {
        const saved = getSavedClassLocation(cid);
        if (saved) {
          setExtra(saved.lat, saved.lon, saved.address, '活动要求位置 · 已复用本课上次选点');
        } else {
          extraNote.textContent = '活动开启了位置限制（未设中心点），可点下方选点或提交时自动弹地图';
        }
      }
    };
    extraHere.onclick = () => {
      if (!navigator.geolocation) { toast('当前浏览器不支持定位', 'err'); return; }
      extraHere.classList.add('loading');
      navigator.geolocation.getCurrentPosition((p) => {
        extraHere.classList.remove('loading');
        const g = wgs2gcj(p.coords.latitude, p.coords.longitude);
        setExtra(g[0], g[1], '当前位置', '已填入当前位置（GCJ-02）');
      }, (e) => {
        extraHere.classList.remove('loading');
        toast('定位失败：' + (e.message || '没权限'), 'err', 4000);
      }, { enableHighAccuracy: true, timeout: 15000 });
    };
    extraMap.onclick = () => {
      const info = locationSignInfo || {};
      const teacher = (info.location_latitude != null && info.location_longitude != null) ? {
        lat: Number(info.location_latitude), lon: Number(info.location_longitude),
        range: Number(info.location_range) || 0,
      } : null;
      openMapPicker({
        teacher,
        initial: extraLoc ? [extraLoc.lat, extraLoc.lon] : (teacher ? [teacher.lat, teacher.lon] : null),
        onPick: (lat, lon) => setExtra(lat, lon, (extraLoc && extraLoc.address) || info.location_text || '', '已手动选点'),
      });
    };
    if (activity) {
      fetchSignInfo(activity.active_id).then(applyExtraInfo);
    } else if (aidInput) {
      aidInput.addEventListener('change', () => {
        const aid = Number(aidInput.value);
        if (aid) fetchSignInfo(aid).then(applyExtraInfo);
      });
    }
  }

  const go = el('button', 'btn primary block');
  go.style.marginTop = '12px';
  go.textContent = '开始签到';
  go.onclick = async () => {
    const ids = pickedAccounts();
    if (!ids) return;
    const aid = activity ? activity.active_id : Number(aidInput.value);
    if (!aid) { toast('需要活动 ID', 'err'); return; }
    const payload = { account_ids: ids, kind, aid };
    const cid = Number((activity && activity.class_id) || (locationSignInfo && locationSignInfo.class_id) || 0);
    if (kind === 'location') {
      const lat = parseFloat(latInput.value);
      const lon = parseFloat(lonInput.value);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) { toast('经纬度要填', 'err'); return; }
      if (lat < -90 || lat > 90) { toast('纬度应在 -90 ~ 90 之间', 'err'); return; }
      if (lon < -180 || lon > 180) { toast('经度应在 -180 ~ 180 之间', 'err'); return; }
      payload.lat = lat;
      payload.lon = lon;
      payload.address = addrInput.value || '';
      if (cid) saveClassLocation(cid, lat, lon, payload.address);
    } else if (extraLoc) {
      payload.lat = extraLoc.lat;
      payload.lon = extraLoc.lon;
      payload.address = extraLoc.address || '';
      if (cid) saveClassLocation(cid, extraLoc.lat, extraLoc.lon, payload.address);
    }
    if (kind === 'photo') {
      if (!photoFile) { toast('先选一张图片', 'err'); return; }
      go.classList.add('loading');
      const blob = await shrinkImage(photoFile, 1280, 0.82);
      payload.photo_b64 = await fileToB64(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
      go.classList.remove('loading');
    }
    if (codeInput) {
      payload.sign_code = codeInput.value.trim();
      if (!payload.sign_code) { toast(kind === 'code' ? '要填签到码' : '要填手势', 'err'); return; }
      if (kind === 'code' && !/^\d+$/.test(payload.sign_code)) { toast('签到码只能是数字', 'err'); return; }
      if (kind === 'gesture' && !/^[1-9]+$/.test(payload.sign_code)) { toast('手势只能是 1~9 的数字（九宫格编号）', 'err'); return; }
      if (kind === 'gesture' && new Set(payload.sign_code).size !== payload.sign_code.length) { toast('手势不会重复经过同一个点', 'err'); return; }
    }
    closeSheet();
    sendSign(payload);
  };
  body.appendChild(go);
}

function closeSheet() { sheetClose($('#sheet')); }

let _refreshingEvents = false;
async function refreshEvents() {
  if (_refreshingEvents || !S.state) return;
  _refreshingEvents = true;
  try {
    const st = await api(API + '/state');
    if (!S.state) return;
    S.state.events = st.events || [];
    renderEvents(S.state.events);
  } catch (e) {
  } finally { _refreshingEvents = false; }
}

function mergeJobState(st) {
  if (!st) return st;
  const rows = st.results || [];
  if (S.jobKind === 'qr') {
    rows.forEach((r) => {
      if (r.ok === true) {
        S.qrSettled.set(r.account_id, r);
        S.qrCapRows.delete(r.account_id);
      } else if (r.stage === '等待滑块' && r.captcha) {
        S.qrCapRows.set(r.account_id, r);
      } else if (r.ok === false) {
        S.qrCapRows.delete(r.account_id);
      }
    });
    if (S.qrOrder.length) {
      const byId = new Map(rows.map((r) => [r.account_id, r]));
      const seen = new Set();
      const merged = [];
      S.qrOrder.forEach((id) => {
        const r = byId.get(id) || S.qrSettled.get(id) || S.qrCapRows.get(id);
        if (r) { merged.push(r); seen.add(id); }
      });
      rows.forEach((r) => { if (!seen.has(r.account_id)) merged.push(r); });
      return Object.assign({}, st, { results: merged });
    }
  }
  return st;
}

async function sendSign(payload) {
  if (S.submitting) return;
  S.submitting = true;
  if (payload && payload.lat == null) S.triedSavedLoc = false;
  S.lastPayload = payload;
  const t = toast('正在提交签到任务…', '', 15000);
  try {
    const r = await api(API + '/sign', { method: 'POST', body: payload });
    t.close();
    if (!r.job) { toast('提交失败：没有返回任务号', 'err', 5000); return; }
    S.qrSettled = new Map();
    S.qrCapRows = new Map();
    S.qrOrder = [...(r.accounts || payload.account_ids || [])];
    S.qrAid = payload.aid || null;
    S.job = r.job;
    S.jobKind = payload.kind;
    S.logOpen = new Set();
    const init = initialJob(payload, r.accounts);
    S.lastJob = init;
    renderJobCard(init);
    pollJob();
    if (!$('#scanView').classList.contains('hidden')) return;
    $('#jobHost').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    t.close();
    if (HELP_MODE && (e.status === 401 || e.status === 403)) { helpGone(e.message); return; }
    if (String(e.message).includes('缺少签到活动')) {
      const aid = await dialog({
        title: '缺活动 ID', body: '二维码里没有活动 ID，请手动输入（二维码链接里的 id / aid 参数）',
        input: { placeholder: '活动 ID', type: 'number' },
      });
      if (aid) { payload.aid = Number(aid); S.submitting = false; return sendSign(payload); }
      return;
    }
    toast(e.message, 'err', 5000);
  } finally { S.submitting = false; }
}

function initialJob(payload, accounts) {
  const names = new Map(((S.state && S.state.accounts) || []).map((a) => [a.id, a.name || a.phone]));
  const ids = (accounts && accounts.length ? accounts : payload.account_ids) || [];
  return {
    done: false,
    results: ids.map((id) => ({
      account_id: id, account_name: names.get(id) || ('账号 ' + id),
      ok: null, stage: '排队中', message: '', log: [],
    })),
  };
}

const MAX_AUTO_QR = 10;
const QR_FRESH_MS = 2200;
const QR_PREEMPT_MS = 900;

function isExpiredMsg(msg) { return /过期|重新扫描/.test(msg || ''); }
function isFatalSignMsg(msg) { return /环境异常|已截止|不在班级|会话已失效|缺|账号不存在|未知的签到类型|位置不在签到范围内|需要选择签到位置/.test(msg || ''); }

function retryWithPickedLocation(locInfo) {
  pickLocationForSign(locInfo, (lat, lon, addr) => {
    if (S.jobKind === 'qr' && SCAN.submittedText && !$('#scanView').classList.contains('hidden')) {
      SCAN.fatalStop = false;
      submitQr(SCAN.submittedText, null, true);
    } else if (S.lastPayload) {
      sendSign(Object.assign({}, S.lastPayload, { lat, lon, address: addr }));
    }
  });
}

function freshSeen(maxAgeMs = QR_FRESH_MS) {
  if (!SCAN.seen) return null;
  if (Date.now() - (SCAN.seen.seenAt || 0) > maxAgeMs) {
    SCAN.seen = null;
    return null;
  }
  return SCAN.seen;
}

async function pollJob() {
  clearTimeout(S.jobTimer);
  const jobId = S.job;
  if (!jobId) return;
  let st;
  try {
    st = await api(API + '/sign/job/' + jobId);
  } catch (e) {
    if (jobId !== S.job) return;
    if (HELP_MODE && (e.status === 401 || e.status === 403)) { closeScan(true); helpGone(e.message); return; }

    if (SCAN.watch) S.jobTimer = setTimeout(pollJob, 1500);
    else renderJobError(e.message);
    return;
  }
  if (jobId !== S.job) return;
  const merged = mergeJobState(st);
  S.lastJob = merged;
  renderJobCard(merged);
  if (SCAN.watch && !$('#scanView').classList.contains('hidden')) renderScanProgress(merged);
  syncCaptchas(merged.results);
  const rows = merged.results || [];
  const allOk = rows.length >= (S.qrOrder.length || rows.length)
    && rows.length > 0 && rows.every((r) => r.ok === true) && CAP.items.size === 0;
  if (!merged.done) {
    if (SCAN.watch) {
      const okN = rows.filter((r) => r.ok === true).length;
      scanStatus('run', '守望中 · 镜头保持开启', '成功 ' + okN + '/' + rows.length + (freshSeen() ? ' · 已捕获新码' : ''));
    }
    const fast = SCAN.watch && (Date.now() - (SCAN.submittedAt || 0) < 3000);
    S.jobTimer = setTimeout(pollJob, fast ? 250 : 600);
    return;
  }
  refreshEvents();
  const locRow = rows.find((r) => r.ok === false && r.need_location);
  if (locRow) {
    const locInfo = locRow.location_info || { active_id: S.qrAid, class_id: SCAN.classId };
    const classId = Number(locInfo.class_id || SCAN.classId || 0);
    const triedSaved = S.jobKind === 'qr' ? SCAN.triedSavedLoc : S.triedSavedLoc;
    const saved = !triedSaved ? getSavedClassLocation(classId) : null;
    if (saved) {
      if (S.jobKind === 'qr') {
        SCAN.triedSavedLoc = true;
        SCAN.location = saved;
        if (SCAN.submittedText) {
          toast('已复用本课上次位置，正在重试…');
          submitQr(SCAN.submittedText, null, true);
          return;
        }
      } else if (S.lastPayload) {
        S.triedSavedLoc = true;
        toast('已复用本课上次位置，正在重试…');
        sendSign(Object.assign({}, S.lastPayload, { lat: saved.lat, lon: saved.lon, address: saved.address || '' }));
        return;
      }
    }
    if (SCAN.watch && !$('#scanView').classList.contains('hidden')) {
      SCAN.awaitFresh = false;
      SCAN.fatalStop = true;
      scanStatus('warn', '此签到需要位置', '请在地图上选点后继续');
      scanHint('老师开启了位置限制且未设中心点，选点后将自动重签');
    }
    retryWithPickedLocation(locInfo);
    return;
  }
  if (SCAN.watch && !$('#scanView').classList.contains('hidden')) {
    if (allOk) {
      SCAN.watch = false;
      SCAN.awaitFresh = false;
      loopStop();
      scanStatus('ok', '全部签到成功', '');
      showScanDone(true, '全部签到成功', rows.length + ' 个账号');
      const session = SCAN.session;
      setTimeout(() => { if (SCAN.session === session) closeScan(); }, 1400);
      return;
    }
    const expired = rows.some((r) => r.ok === false && isExpiredMsg(r.message));
    const hasCap = rows.some((r) => r.stage === '等待滑块');
    const onlyFatal = !expired && !hasCap && rows.some((r) => r.ok === false && isFatalSignMsg(r.message));
    if (onlyFatal) {
      SCAN.awaitFresh = false;
      SCAN.fatalStop = true;
      const firstErr = (rows.find((r) => r.ok === false) || {}).message || '有失败';
      scanStatus('warn', firstErr, '已停止自动重试');
      scanHint('遇到非过期类异常，请按提示处理后手动重试');
      return;
    }
    if (expired && SCAN.auto < MAX_AUTO_QR) {
      SCAN.awaitFresh = true;
      if (freshSeen()) { autoResubmit(); return; }
      scanStatus('warn', '二维码已过期', '对准新码自动重发 · 剩 ' + (MAX_AUTO_QR - SCAN.auto) + ' 次');
      scanHint('二维码过期了，屏幕刷新出新码后自动重签');
      return;
    }
    SCAN.awaitFresh = false;
    scanStatus('warn', '有失败', '成功 ' + rows.filter((r) => r.ok === true).length + '/' + rows.length);
    scanHint(SCAN.auto >= MAX_AUTO_QR ? '已达自动重发上限，对准新码后可手动重发' : '');
    return;
  }
}

function renderJobError(msg) {
  const box = $('#jobHost');
  if (!box.firstChild) return;
  const head = box.querySelector('.job-head');
  if (head) {
    head.classList.remove('done-ok', 'done-warn');
    head.textContent = '获取进度失败：' + msg;
  }
}

function renderJobCard(st) {
  const box = $('#jobHost');
  box.innerHTML = '';
  const card = el('div', 'card');
  const rows = st.results || [];
  const okN = rows.filter((r) => r.ok === true).length;
  const failN = rows.filter((r) => r.ok === false).length;

  const head = el('div', 'job-head');
  if (!st.done) {
    head.appendChild(el('span', 'spin'));
    head.appendChild(el('span', null, '签到中…'));
    head.appendChild(el('span', 'sub', (KIND_CN[S.jobKind] || S.jobKind || '') + ' · 成功 ' + okN + '/' + rows.length));
  } else if (failN === 0) {
    head.className = 'job-head done-ok';
    head.appendChild(el('span', null, '✓ 全部成功'));
    head.appendChild(el('span', 'sub', (KIND_CN[S.jobKind] || '') + ' · ' + rows.length + ' 个账号'));
  } else {
    head.className = 'job-head done-warn';
    head.appendChild(el('span', null, '✗ 有失败'));
    head.appendChild(el('span', 'sub', '成功 ' + okN + ' · 失败 ' + failN));
  }
  card.appendChild(head);

  rows.forEach((r) => {
    const cls = r.ok === true ? 'ok' : r.ok === false ? 'fail' : (r.stage === '等待滑块' ? 'ask' : 'run');
    const row = el('div', 'jn ' + cls);
    row.appendChild(el('span', 'st-dot'));
    const body = el('div', 'body');
    const l1 = el('div', 'l1');
    l1.appendChild(el('span', 'nm', r.account_name || ('账号 ' + r.account_id)));
    if (r.stage) l1.appendChild(el('span', 'stage ' + cls, r.stage));
    body.appendChild(l1);
    if (r.message) body.appendChild(el('div', 'msg', r.message));
    if (r.log && r.log.length) {
      const d = el('details', 'logd');
      if (S.logOpen.has(r.account_id)) d.open = true;
      d.appendChild(el('summary', null, '过程日志（' + r.log.length + ' 行）'));
      const pre = el('pre', 'log');
      pre.textContent = r.log.join('\n');
      d.appendChild(pre);
      d.addEventListener('toggle', () => {
        if (d.open) S.logOpen.add(r.account_id); else S.logOpen.delete(r.account_id);
      });
      body.appendChild(d);
    }
    if (r.stage === '等待滑块') {
      row.style.cursor = 'pointer';
      row.onclick = () => openCapSheet(true);
    }
    row.appendChild(body);
    card.appendChild(row);
  });

  if (st.done && S.jobKind === 'qr' && rows.some((r) => r.ok === false && /过期/.test(r.message || ''))) {
    const re = el('button', 'btn primary small');
    re.textContent = '重新扫码';
    re.style.marginTop = '10px';
    re.style.marginRight = '8px';
    re.onclick = () => openScan({ aid: S.qrAid, settled: S.qrSettled });
    card.appendChild(re);
  }
  const locFailRow = st.done ? rows.find((r) => r.ok === false && (r.need_location || r.location_error || /位置不在签到范围内|需要选择签到位置/.test(r.message || ''))) : null;
  if (locFailRow && S.lastPayload) {
    const locBtn = el('button', 'btn primary small');
    locBtn.textContent = '选位置重签';
    locBtn.style.marginTop = '10px';
    locBtn.onclick = () => retryWithPickedLocation(locFailRow.location_info || { active_id: S.qrAid, class_id: SCAN.classId });
    card.appendChild(locBtn);
  }
  box.appendChild(card);
}

const CAP = { items: new Map(), hidden: false };

function capLeft(x) { return (x + 8) * (231 / 280); }

function openCapSheet(force) {
  if (!CAP.items.size && !force) return;
  CAP.hidden = false;
  sheetOpen($('#capSheet'));
}

function addCaptchaCard(cap) {
  if (CAP.items.has(cap.ticket)) return;
  const wrap = el('div', 'cap-item');
  const name = el('div', 'cap-name');
  name.appendChild(el('span', null, cap.name || '账号'));
  const state = el('span', 'st', '等待拖动');
  name.appendChild(state);
  wrap.appendChild(name);

  const stage = el('div', 'cap-stage');
  const shade = el('img'); shade.src = 'data:image/jpeg;base64,' + cap.shade;
  const cut = el('img', 'cap-cut'); cut.src = 'data:image/jpeg;base64,' + cap.cutout;
  stage.append(shade, cut);
  wrap.appendChild(stage);

  const slider = el('input');
  slider.type = 'range'; slider.min = -8; slider.max = 272; slider.step = 1;
  const hasPred = cap.predicted !== null && cap.predicted !== undefined;
  slider.value = hasPred ? Math.round(cap.predicted) : -8;
  const applyPos = () => { cut.style.left = capLeft(parseFloat(slider.value)) + 'px'; };
  slider.oninput = applyPos;
  wrap.appendChild(slider);
  wrap.appendChild(el('p', 'cap-hint',
    hasPred ? '已预填自动识别的位置，对不齐就微调后提交' : '拖动滑块，把缺口块对齐到阴影位置'));

  const foot = el('div', 'cap-foot');
  const btn = el('button', 'btn primary small', '提交验证');
  const msg = el('span', 'msg err');
  foot.append(btn, msg);
  wrap.appendChild(foot);
  applyPos();

  CAP.items.set(cap.ticket, { cap, wrap, slider, btn, msg, state });
  btn.onclick = () => submitCaptcha(cap.ticket);
  $('#capList').appendChild(wrap);
  $('#capTitle').textContent = CAP.items.size > 1
    ? ('滑块验证 · ' + CAP.items.size + ' 个账号') : '滑块验证';
  if (CAP.hidden) {
    toast('有账号需要完成滑块验证', 'warn', 4200);
  } else {
    openCapSheet();
  }
}

async function submitCaptcha(ticket) {
  const item = CAP.items.get(ticket);
  if (!item || item.btn.disabled) return;
  const x = parseInt(item.slider.value, 10);
  item.btn.disabled = true;
  item.btn.classList.add('loading');
  item.state.textContent = '校验中…';
  item.msg.textContent = '';
  let capRes;
  try {
    capRes = await api(API + '/sign/captcha', { method: 'POST', body: { ticket, x } });
  } catch (e) {
    item.btn.disabled = false;
    item.btn.classList.remove('loading');
    item.state.textContent = '等待拖动';
    item.msg.textContent = e.message;
    return;
  }
  const accId = item.cap && item.cap.account_id;
  CAP.items.delete(ticket);
  item.wrap.remove();
  if (S.jobKind === 'qr' && accId != null && capRes) {
    if (capRes.captcha) {
      const cap2 = Object.assign({}, capRes.captcha, { account_id: accId, account_name: capRes.account_name || item.cap.name || '' });
      S.qrCapRows.set(accId, {
        account_id: accId, account_name: cap2.account_name, ok: null,
        stage: '等待滑块', message: '还需要再验证一次', log: capRes.log || [], captcha: cap2,
      });
      addCaptchaCard(Object.assign({}, cap2, { name: cap2.account_name }));
    } else {
      S.qrCapRows.delete(accId);
      if (capRes.ok === true) {
        S.qrSettled.set(accId, {
          account_id: accId, account_name: capRes.account_name || item.cap.name || '',
          ok: true, stage: '完成', message: capRes.message || '签到成功', log: capRes.log || [],
        });
      }
    }
  }

  if (!CAP.items.size) sheetClose($('#capSheet'));
  pollJob();
}

function syncCaptchas(results) {
  const need = (results || []).filter((r) => r.captcha && r.stage === '等待滑块');
  need.forEach((r) => {
    const cap = Object.assign({}, r.captcha, { name: r.account_name });
    addCaptchaCard(cap);
  });
  const live = new Set(need.map((r) => r.captcha.ticket));
  for (const [ticket, item] of Array.from(CAP.items.entries())) {
    if (!live.has(ticket)) {
      CAP.items.delete(ticket);
      item.wrap.remove();
    }
  }
  $('#capTitle').textContent = CAP.items.size > 1
    ? ('滑块验证 · ' + CAP.items.size + ' 个账号') : '滑块验证';
  if (CAP.items.size) {
    if (!CAP.hidden && !isSheetOpen($('#capSheet'))) sheetOpen($('#capSheet'));
  } else if (isSheetOpen($('#capSheet'))) {
    sheetClose($('#capSheet'));
  }
}

const SCAN_RESOLUTION = { width: { ideal: 3840 }, height: { ideal: 2160 } };
const SCAN = {
  stream: null, openingCamera: false, raf: null, tries: 0, zoom: 1, decoding: false,
  torch: false, detector: null, zxing: null, busy: false,
  watch: false, auto: 0, submitted: null, submittedAt: 0, seen: null, awaitFresh: false,
  fatalStop: false, ids: [], watchBeat: 0, submittedText: '', session: 0,
  aidOverride: null, retryCtx: null, submitting: false, badText: '', badAt: 0,
  location: null, classId: null, triedSavedLoc: false,
  native: null, controls: null, cams: [], camIdx: 0, n: 0, detBeat: 0,
};

const WORKER = {
  w: null, ok: false, failed: false, pending: false, inflight: null,
  reqId: 0, shot: new Map(), timer: 0,
};
let SEND_BITMAP = true;

function scanStatus(cls, txt, cnt) {
  const box = $('#scanStatus');
  box.className = 'scan-status ' + (cls || 'run');
  $('#scanStatusTxt').textContent = txt || '';
  $('#scanStatusCnt').textContent = cnt || '';
}

function scanHint(txt) {
  const h = $('#scanHint');
  h.textContent = txt || '';
  h.style.opacity = txt ? '1' : '0';
}

function scanTitle(t) { $('#scanTitle').textContent = t; }

async function openScan(retryCtx = null) {
  const ids = pickedAccounts();
  if (!ids) return;
  const sv = $('#scanView');
  if (!sv.classList.contains('hidden') && !sv.classList.contains('closing')) return;
  const session = ++SCAN.session;
  SCAN.decoding = false; SCAN.tries = 0; SCAN.submitting = false;
  SCAN.watch = false; SCAN.auto = 0; SCAN.submitted = null; SCAN.submittedAt = 0;
  SCAN.seen = null; SCAN.awaitFresh = false; SCAN.fatalStop = false;
  SCAN.watchBeat = 0; SCAN.submittedText = ''; SCAN.ids = ids;
  SCAN.aidOverride = (retryCtx && retryCtx.aid && !(retryCtx.settled && retryCtx.settled.size)) ? retryCtx.aid : null;
  SCAN.badText = ''; SCAN.badAt = 0;
  SCAN.location = null; SCAN.triedSavedLoc = false;
  SCAN.classId = (retryCtx && retryCtx.classId) || null;
  SCAN.retryCtx = (retryCtx && retryCtx.aid && retryCtx.settled && retryCtx.settled.size)
    ? { aid: retryCtx.aid, settled: new Map(retryCtx.settled) }
    : null;
  $('#scanProg').classList.add('hidden');
  $('#scanProg').innerHTML = '';
  $('#scanDone').classList.remove('on');
  SCAN.zoom = 1; SCAN.native = null; SCAN.cams = []; SCAN.camIdx = 0; SCAN.n = 0; SCAN.detBeat = 0;
  const zin = $('#zoom');
  zin.min = 1; zin.max = 4; zin.step = 0.1; zin.value = 1;
  $('#zoomLabel').textContent = '1.0x';
  $('#video').style.transform = 'scale(1)';
  const lensBtn = $('#scanLensBtn');
  if (lensBtn) { lensBtn.classList.add('hidden'); lensBtn.disabled = false; }
  const warmH = { 'Content-Type': 'application/json' };
  if (HELP_MODE) warmH['X-Cx-Help'] = S.helpToken; else warmH['X-Cx-Token'] = S.token;
  fetch('/api/captcha/warm', {
    method: 'POST',
    headers: warmH,
    body: JSON.stringify({ account_ids: ids, aid: (retryCtx && retryCtx.aid) || null }),
  }).catch(() => {});
  sv.classList.remove('hidden', 'closing');
  requestAnimationFrame(() => { if (SCAN.session === session) sv.classList.add('on'); });

  ensureWorker();
  if ('BarcodeDetector' in window) {
    try { SCAN.detector = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { SCAN.detector = null; }
  }
  return startScanCamera(true);
}

function stopScanCamera() {
  loopStop();
  SCAN.controls = null;
  const stream = SCAN.stream;
  SCAN.stream = null;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  $('#video').srcObject = null;
  $('#scanView').classList.remove('camera-ready');
}

function cameraError(title, help) {
  stopScanCamera();
  scanStatus('warn', title);
  scanHint('');
  $('#scanCameraHelp').textContent = help;
  $('#scanRecovery').classList.remove('hidden');
}

function cameraPermissionDenied(error) {
  return error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError';
}

async function requestScanStream(session, retryDenial) {
  const constraints = { audio: false, video: { ...SCAN_RESOLUTION, facingMode: { ideal: 'environment' } } };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    if (!retryDenial || !cameraPermissionDenied(error) || SCAN.session !== session) throw error;

    scanStatus('run', '正在重新请求摄像头权限…');
    return navigator.mediaDevices.getUserMedia(constraints);
  }
}

async function startScanCamera(retryDenial = false) {
  if (SCAN.openingCamera || SCAN.stream) return;
  const session = SCAN.session;
  $('#scanRecovery').classList.add('hidden');
  scanTitle('扫码签到');
  scanStatus('run', '正在启动摄像头…');
  scanHint('');
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraError('当前页面无法调用摄像头', window.isSecureContext === false
      ? '请用 HTTPS 打开此页面。' : '请用手机的系统浏览器打开此页面。');
    return;
  }
  SCAN.openingCamera = true;
  try {
    const stream = await requestScanStream(session, retryDenial);
    if (SCAN.session !== session) { stream.getTracks().forEach((t) => t.stop()); return; }
    await startScanPreview(stream);
    if (SCAN.stream === stream) listBackCams();
  } catch (error) {
    if (SCAN.session !== session) return;
    if (cameraPermissionDenied(error)) {
      cameraError('未获得摄像头权限', '若没有弹出询问，请在本站的权限设置中允许摄像头，并确认手机已允许浏览器使用相机。');
    } else {
      cameraError('摄像头打不开', error.message || '请重新打开摄像头。');
    }
  } finally {
    if (SCAN.session === session) SCAN.openingCamera = false;
  }
}

async function startScanPreview(stream) {
  SCAN.stream = stream;
  const track = stream.getVideoTracks()[0];
  if (!track || track.readyState === 'ended') {
    cameraError('摄像头没有提供画面', '请重新打开摄像头。');
    return;
  }
  track.addEventListener('ended', () => {
    if (SCAN.stream === stream) cameraError('摄像头已停止', '请重新打开摄像头以恢复取景。');
  }, { once: true });
  try {
    const video = $('#video');
    video.srcObject = stream;
    await video.play();
    if (SCAN.stream !== stream) return;
    setupCamera();
    $('#scanView').classList.add('camera-ready');
    scanTitle(SCAN.watch ? '守望中 · 二维码刷新自动重签' : '扫码签到');
    loopKeep();
  } catch (error) {
    if (SCAN.stream === stream) {
      cameraError('摄像头预览启动失败', error.message ? '浏览器提示「' + error.message + '」' : '请重新打开摄像头。');
    }
  }
}

function setupCamera() {
  const video = $('#video');
  const track = SCAN.stream && SCAN.stream.getVideoTracks()[0];
  if (!track) return;
  const s = track.getSettings ? track.getSettings() : {};
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  $('#scanTorchBtn').classList.toggle('hidden', !caps.torch);
  SCAN.torch = s.torch === true;
  $('#scanTorchBtn').classList.toggle('on', SCAN.torch);
  const z = caps.zoom;
  SCAN.native = (z && typeof z.max === 'number' && z.max - (z.min || 1) > 0.05)
    ? { min: z.min != null ? z.min : 1, max: Math.min(z.max, 12), step: z.step || 0.1 }
    : null;
  const zin = $('#zoom');
  if (SCAN.native) {
    zin.min = SCAN.native.min; zin.max = SCAN.native.max;
    zin.step = (SCAN.native.step > 0 ? SCAN.native.step : (SCAN.native.max - SCAN.native.min) / 60) || 0.1;
  } else { zin.min = 1; zin.max = 4; zin.step = 0.1; }
  zin.value = SCAN.native ? (s.zoom || 1) : 1;
  SCAN.zoom = Number(zin.value);
  $('#zoomLabel').textContent = SCAN.zoom.toFixed(1) + 'x';
  video.style.transform = 'scale(1)';
  scanStatus('run', '识别中 · 分辨率 ' + (s.width || video.videoWidth) + '×' + (s.height || video.videoHeight)
    + (SCAN.native ? ' · 可调相机变焦' : ''));
  scanHint('把远处的二维码对准框中央');
  const controls = {
    track, base: track.getConstraints?.() || {}, sequence: 0, pending: Promise.resolve(),
    focus: caps.focusMode?.includes('continuous'),
    zoom: SCAN.native && typeof s.zoom === 'number' ? s.zoom : undefined,
    torch: undefined,
  };
  SCAN.controls = controls;
  if (controls.zoom !== undefined && controls.zoom < 2) {

    zin.value = Math.min(2, SCAN.native.max);
    controls.zoom = Number(zin.value);
    zin.value = SCAN.zoom;
  }
  if (controls.focus || (controls.zoom !== undefined && controls.zoom !== s.zoom)) applyCameraControls();
}

function applyCameraControls() {
  const c = SCAN.controls;
  if (!c) return;
  const sequence = ++c.sequence;
  c.pending = c.pending.then(async () => {
    if (SCAN.controls !== c || sequence !== c.sequence) return;
    const advanced = [];
    if (c.focus) advanced.push({ focusMode: 'continuous' });
    if (c.zoom !== undefined) advanced.push({ zoom: c.zoom });
    if (c.torch !== undefined) advanced.push({ torch: c.torch });
    let applied = true;
    try { await c.track.applyConstraints({ ...c.base, advanced }); } catch (e) { applied = false; }
    if (SCAN.controls !== c || sequence !== c.sequence) return;
    const actual = c.track.getSettings?.() || {};
    if (c.zoom !== undefined) {
      SCAN.zoom = actual.zoom ?? (applied ? c.zoom : SCAN.zoom);
      c.zoom = SCAN.zoom;
      $('#zoom').value = SCAN.zoom;
      $('#zoomLabel').textContent = SCAN.zoom.toFixed(1) + 'x';
    }
    if (c.torch !== undefined) {
      SCAN.torch = actual.torch ?? (applied ? c.torch : SCAN.torch);
      if (SCAN.torch !== c.torch) toast('摄像头未能切换手电筒', 'err');
      c.torch = SCAN.torch;
      $('#scanTorchBtn').classList.toggle('on', SCAN.torch);
    }
  });
  return c.pending;
}

async function listBackCams() {
  SCAN.cams = []; SCAN.camIdx = 0;
  const btn = $('#scanLensBtn');
  if (btn) btn.classList.add('hidden');
  try {
    if (!navigator.mediaDevices.enumerateDevices) return;
    const stream = SCAN.stream;
    const track = stream && stream.getVideoTracks()[0];
    const cur = (track && track.getSettings && track.getSettings().deviceId) || '';
    const devs = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'videoinput' && d.deviceId);
    if (SCAN.stream !== stream || !devs.length) return;
    const back = devs.filter((d) => !/front|前置|前摄/i.test(d.label || ''));
    SCAN.cams = back.length ? back : devs;
    SCAN.camIdx = Math.max(0, SCAN.cams.findIndex((d) => d.deviceId === cur));
    if (SCAN.cams.length > 1 && btn) { btn.classList.remove('hidden'); lensLabel(); }
  } catch (e) { }
}

function lensLabel() {
  const label = $('#lensLabel');
  if (label && SCAN.cams.length) label.textContent = '镜头 ' + (SCAN.camIdx + 1) + '/' + SCAN.cams.length;
}

async function switchLens() {
  const previous = SCAN.stream;
  const btn = $('#scanLensBtn');
  if (!previous || SCAN.cams.length < 2 || btn.disabled) return;
  btn.disabled = true;
  const next = (SCAN.camIdx + 1) % SCAN.cams.length;
  const dev = SCAN.cams[next];
  loopStop();
  scanStatus('run', '正在切换镜头…');
  scanHint('');
  let ns = null;
  try {
    ns = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { ...SCAN_RESOLUTION, deviceId: { exact: dev.deviceId } },
    });
    if (!ns.getVideoTracks().length) { ns.getTracks().forEach((t) => t.stop()); throw new Error('no track'); }
  } catch (e) { ns = null; }

  if (SCAN.stream !== previous) { if (ns) ns.getTracks().forEach((t) => t.stop()); return; }
  if (!ns) {
    btn.disabled = false;
    toast('这个镜头打不开，换下一个试试', 'err');
    SCAN.cams.splice(next, 1);
    const track = SCAN.stream.getVideoTracks()[0];
    const curId = (track.getSettings && track.getSettings().deviceId) || '';
    SCAN.camIdx = Math.max(0, SCAN.cams.findIndex((d) => d.deviceId === curId));
    if (SCAN.cams.length < 2) btn.classList.add('hidden');
    lensLabel();
    scanStatus('run', '识别中');
    loopKeep();
    return;
  }
  stopScanCamera();
  SCAN.camIdx = next;
  lensLabel();
  btn.disabled = false;
  await startScanPreview(ns);
}

function closeScan(silent) {
  const session = ++SCAN.session;
  SCAN.openingCamera = false;
  stopScanCamera();
  SCAN.watch = false; SCAN.awaitFresh = false; SCAN.submitted = null; SCAN.seen = null;
  SCAN.submittedText = ''; SCAN.submitting = false; SCAN.aidOverride = null; SCAN.retryCtx = null;
  const sv = $('#scanView');
  if (sv.classList.contains('hidden')) return;
  if (silent) { sv.classList.add('hidden'); sv.classList.remove('on'); return; }
  sv.classList.add('closing');
  setTimeout(() => {
    if (SCAN.session === session) { sv.classList.add('hidden'); sv.classList.remove('on', 'closing'); }
  }, 240);
  scanTitle('扫码签到');
}

function showScanDone(ok, title, sub) {
  $('#doneIcon').className = 'circ ' + (ok ? 'ok' : 'err');
  $('#doneIcon').textContent = ok ? '✓' : '✗';
  $('#doneTitle').textContent = title;
  $('#doneSub').textContent = sub || '';
  $('#scanDone').classList.add('on');
}

function frameRegion(target, zoom = 1, maxSide = Infinity) {
  const v = $('#video');
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return null;
  let cw = vw, ch = vh;
  if (target) {
    const stage = v.parentElement.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const cover = Math.max(stage.width / vw, stage.height / vh) * zoom;
    if (cover > 0 && box.width > 0 && box.height > 0) {
      cw = Math.min(vw, Math.max(1, Math.round(box.width / cover)));
      ch = Math.min(vh, Math.max(1, Math.round(box.height / cover)));
    }
  }
  const sx = Math.round((vw - cw) / 2), sy = Math.round((vh - ch) / 2);
  const scale = Math.min(1, maxSide / Math.max(cw, ch));
  const w = Math.max(1, Math.round(cw * scale)), h = Math.max(1, Math.round(ch * scale));
  return { sx, sy, cw, ch, w, h };
}

function liveFrameRegion() {
  const zoom = SCAN.native ? 1 : SCAN.zoom;
  if (++SCAN.tries % 4 === 0) {
    return frameRegion(zoom > 1 ? $('#video').parentElement : null, zoom, 1920);
  }
  const region = frameRegion($('#scanFrame'), zoom);

  if (region && SCAN.tries % 4 === 2) {
    const cw = Math.min(region.cw, 768), ch = Math.min(region.ch, 768);
    region.sx += Math.round((region.cw - cw) / 2);
    region.sy += Math.round((region.ch - ch) / 2);
    region.cw = region.w = cw;
    region.ch = region.h = ch;
  }
  return region;
}

function grabFrame(region) {
  if (!region) return null;
  const { sx, sy, cw, ch, w, h } = region;
  const c = $('#scanCanvas');
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage($('#video'), sx, sy, cw, ch, 0, 0, w, h);
  return { canvas: c, img: ctx.getImageData(0, 0, w, h), w, h };
}

async function decodeFrame(frame, still = false) {
  if (!frame) return null;

  if (SCAN.zxing) {
    try {
      const res = await SCAN.zxing.readBarcodes(frame.img, {
        formats: ['QRCode'], tryHarder: true, tryRotate: true, tryInvert: true, maxNumberOfSymbols: 1,
      });
      if (res && res.length && res[0].text) return res[0].text;
    } catch (e) {  }
  }

  if (SCAN.detector) {
    try {
      const r = await SCAN.detector.detect(frame.canvas);
      if (r && r.length && r[0].rawValue) return r[0].rawValue;
    } catch (e) { }
  }

  if (window.jsQR) {
    const r = window.jsQR(frame.img.data, frame.w, frame.h, { inversionAttempts: 'attemptBoth' });
    if (r && r.data) return r.data;
  }
  try {
    const { readWeChat } = await import('/scan-detail.js?v=8');
    return await readWeChat(frame.img, still);
  } catch (e) { return null; }
}

function loopKeep() {
  if (SCAN.raf !== null || !SCAN.stream || SCAN.decoding) return;
  const id = requestAnimationFrame(async () => {
    try {
      await scanLoop(id);
    } finally {

      if (SCAN.raf === id) {
        SCAN.raf = null;
        loopKeep();
      }
    }
  });
  SCAN.raf = id;
}
function loopStop() {
  if (SCAN.raf !== null) cancelAnimationFrame(SCAN.raf);
  SCAN.raf = null;
  clearTimeout(WORKER.timer);
  WORKER.inflight = null;
}

function ensureWorker() {
  if (WORKER.failed || WORKER.w) return;
  if (typeof Worker === 'undefined') { workerFail(); return; }
  try {
    WORKER.pending = true;
    const w = new Worker('/scan-worker.js?v=8');
    WORKER.w = w;
    w.onmessage = onWorkerMsg;
    w.onerror = () => workerFail();
    w.postMessage({ type: 'init' });
    setTimeout(() => { if (WORKER.pending && !WORKER.ok && !WORKER.failed) workerFail(); }, 8000);
  } catch (e) { workerFail(); }
}

function workerFail() {
  WORKER.failed = true; WORKER.ok = false; WORKER.pending = false; WORKER.inflight = null;
  clearTimeout(WORKER.timer);
  WORKER.shot.forEach((res) => res(null));
  WORKER.shot.clear();
  if (WORKER.w) { try { WORKER.w.terminate(); } catch (e) { } WORKER.w = null; }

  ensureDecoders().catch(() => {});
}

function onWorkerMsg(e) {
  const m = e.data || {};
  if (m.type === 'ready') {
    WORKER.pending = false;
    WORKER.ok = !!(m.zxing || m.jsqr);
    if (m.bitmap === false) SEND_BITMAP = false;
    if (!WORKER.ok) workerFail();
    return;
  }
  if (m.type === 'result' && m.kind === 'shot') {
    const res = WORKER.shot.get(m.id);
    if (res) { WORKER.shot.delete(m.id); res(m.text || null); }
    return;
  }
  if (m.type === 'result' && m.kind === 'scan') {
    if (m.id !== WORKER.inflight) return;
    clearTimeout(WORKER.timer);
    WORKER.inflight = null;
    if (m.text) onQrDecoded(m.text).catch(() => {});
  }
}

async function sendWorkerFrame() {
  const w = WORKER.w;
  if (!w || !WORKER.ok || WORKER.inflight) return;
  const v = $('#video');
  const region = liveFrameRegion();
  if (!region) return;
  const id = ++WORKER.reqId;
  WORKER.inflight = id;
  clearTimeout(WORKER.timer);
  WORKER.timer = setTimeout(() => { WORKER.inflight = null; }, 6000);
  if (SEND_BITMAP) {
    let bmp;
    try {
      bmp = await createImageBitmap(v, region.sx, region.sy, region.cw, region.ch);
      if (WORKER.inflight !== id) { bmp.close(); return; }
      const maxSide = Math.max(region.w, region.h);
      w.postMessage({ type: 'frame', kind: 'scan', id, bitmap: bmp, maxSide }, [bmp]);
      return;
    } catch (e) {
      if (bmp) bmp.close();
      if (WORKER.inflight !== id) return;
      SEND_BITMAP = false;
    }
  }
  if (WORKER.inflight !== id) return;
  const f = grabFrame(region);
  if (!f) { WORKER.inflight = null; clearTimeout(WORKER.timer); return; }
  try { w.postMessage({ type: 'frame', kind: 'scan', id, buf: f.img.data.buffer, w: f.w, h: f.h }, [f.img.data.buffer]); }
  catch (e) { workerFail(); }
}

function workerDecodePhoto(bmp, levels, maxSide) {
  if (!WORKER.w || !WORKER.ok || !bmp || !bmp.width) return Promise.resolve(null);
  const id = ++WORKER.reqId;
  return new Promise((res) => {
    WORKER.shot.set(id, res);
    setTimeout(() => { if (WORKER.shot.has(id)) { WORKER.shot.delete(id); res(null); } }, 20000);
    try { WORKER.w.postMessage({ type: 'photo', kind: 'shot', id, bitmap: bmp, levels, maxSide }, [bmp]); }
    catch (e) { WORKER.shot.delete(id); res(null); }
  });
}

function workerDecodeFrameBuf(f) {
  if (!WORKER.w || !WORKER.ok || !f) return Promise.resolve(null);
  const id = ++WORKER.reqId;
  return new Promise((res) => {
    WORKER.shot.set(id, res);
    setTimeout(() => { if (WORKER.shot.has(id)) { WORKER.shot.delete(id); res(null); } }, 12000);
    try { WORKER.w.postMessage({ type: 'frame', kind: 'shot', id, buf: f.img.data.buffer, w: f.w, h: f.h }, [f.img.data.buffer]); }
    catch (e) { WORKER.shot.delete(id); res(null); }
  });
}

async function scanLoop(id) {
  if (!SCAN.stream || SCAN.decoding || $('#scanView').classList.contains('hidden')) { loopStop(); return; }
  const now = Date.now();
  if (SCAN.watch && now - SCAN.watchBeat < 250) return;
  SCAN.n++;
  const v = $('#video');
  if (v.readyState < 2) return;

  if (SCAN.detector && now - SCAN.detBeat > 100) {
    SCAN.detBeat = now;
    try {
      const r = await SCAN.detector.detect(v);
      if (SCAN.raf !== id) return;
      if (r && r.length && r[0].rawValue) {
        await onQrDecoded(r[0].rawValue);
        return;
      }
    } catch (e) { if (SCAN.raf === id) SCAN.detector = null; }
  }
  if (SCAN.raf !== id) return;

  if (WORKER.ok) {
    if (!WORKER.inflight && (!SCAN.detector || SCAN.n % 3 === 0)) sendWorkerFrame().catch(() => {});
  } else if (!WORKER.pending && !SCAN.busy) {

    SCAN.busy = true;
    try {
      await ensureDecoders().catch(() => {});
      if (SCAN.raf !== id) return;
      const text = await decodeFrame(grabFrame(liveFrameRegion()));
      if (text && SCAN.raf === id) {
        await onQrDecoded(text);
      }
    } finally { SCAN.busy = false; }
  }
}

function qrKey(text) {
  const t = String(text || '').trim();
  try {
    if (t.startsWith('SIGNIN:')) {
      const content = t.slice(7).split('-', 1)[0];
      const map = {};
      content.split('&').forEach((part) => {
        const idx = part.indexOf('=');
        if (idx <= 0) return;
        const k = part.slice(0, idx).trim().toLowerCase();
        const v = part.slice(idx + 1).trim();
        if (k && v) map[k] = v;
      });
      const idRaw = map.aid || map.id || '';
      const aidNum = idRaw ? parseInt(idRaw, 10) : NaN;
      return { enc: map.enc || '', aid: Number.isFinite(aidNum) ? aidNum : null };
    }
    const u = new URL(t);
    const idRaw = u.searchParams.get('id') !== null ? u.searchParams.get('id') : u.searchParams.get('aid');
    const aidNum = idRaw ? parseInt(idRaw, 10) : NaN;
    return { enc: u.searchParams.get('enc') || '', aid: Number.isFinite(aidNum) ? aidNum : null };
  } catch (e) { return { enc: '', aid: null }; }
}

function recordSeen(text) {
  const now = Date.now();
  SCAN.watchBeat = now;
  const k = qrKey(text);
  if (!k.enc) return;
  if (SCAN.submitted && k.aid !== null && SCAN.submitted.aid !== null && k.aid !== SCAN.submitted.aid) return;
  if (SCAN.submitted && k.enc === SCAN.submitted.enc) return;
  const prevFresh = freshSeen();
  if (prevFresh && prevFresh.enc === k.enc) return;
  SCAN.seen = { text, enc: k.enc, aid: k.aid, seenAt: now };
  scanHint('发现新码 ' + (SCAN.awaitFresh ? '· 自动重签' : '· 点「用新码重发」可换码'));
  if (SCAN.awaitFresh) {
    autoResubmit();
    return;
  }

  const inflight = S.lastJob && !S.lastJob.done;
  if (inflight && !SCAN.fatalStop && !SCAN.submitting && SCAN.auto < MAX_AUTO_QR && (now - (SCAN.submittedAt || 0) >= QR_PREEMPT_MS)) {
    SCAN.awaitFresh = true;
    autoResubmit(true);
    return;
  }
  if (S.lastJob && S.lastJob.done && !$('#scanView').classList.contains('hidden')) {
    renderScanProgress(S.lastJob);
  }
}

function autoResubmit(preempt = false) {
  const seen = freshSeen();
  if (!SCAN.awaitFresh || !seen || SCAN.auto >= MAX_AUTO_QR || SCAN.submitting) return;
  SCAN.awaitFresh = false;
  SCAN.auto++;
  const text = seen.text;
  SCAN.seen = null;
  scanStatus('run', (preempt ? '捕获到新码，抢先提交' : '码已刷新，自动重签') + '（第 ' + SCAN.auto + ' 次）');
  submitQr(text, null, true);
}

async function submitQr(text, aidOverride, isRetry = false) {
  if (SCAN.submitting) return;
  if (!SCAN.ids.length) SCAN.ids = [...S.selected];
  if (!S.qrOrder.length) S.qrOrder = [...SCAN.ids];
  const effAid = aidOverride || SCAN.aidOverride || undefined;
  const waitingCapIds = new Set();
  CAP.items.forEach((item) => {
    if (item && item.cap && item.cap.account_id != null) waitingCapIds.add(item.cap.account_id);
  });
  const targetIds = (isRetry || S.qrSettled.size)
    ? SCAN.ids.filter((id) => !S.qrSettled.has(id) && !(isRetry && waitingCapIds.has(id)))
    : [...SCAN.ids];

  if (!targetIds.length) {
    if (waitingCapIds.size) {
      scanStatus('warn', '请先完成滑块验证', waitingCapIds.size + ' 个账号等待拖动');
      return;
    }
    const merged = mergeJobState({ done: true, results: [] });
    S.jobKind = 'qr';
    S.lastJob = merged;
    renderJobCard(merged);
    if (!$('#scanView').classList.contains('hidden')) renderScanProgress(merged);
    SCAN.watch = false; SCAN.awaitFresh = false; SCAN.decoding = false;
    loopStop();
    scanStatus('ok', '全部签到成功', '');
    showScanDone(true, '全部签到成功', merged.results.length + ' 个账号');
    const session = SCAN.session;
    setTimeout(() => { if (SCAN.session === session) closeScan(); }, 1400);
    return;
  }

  SCAN.submitting = true;
  SCAN.fatalStop = false;
  const session = SCAN.session;
  let retryWithAid = null;
  try {
    const qrBody = { account_ids: targetIds, kind: 'qr', qr: text, aid: effAid };
    if (SCAN.location) {
      qrBody.lat = SCAN.location.lat;
      qrBody.lon = SCAN.location.lon;
      qrBody.address = SCAN.location.address || '';
    }
    S.lastPayload = qrBody;
    const r = await api(API + '/sign', {
      method: 'POST',
      body: qrBody,
    });
    if (!r.job) throw new Error('没有返回任务号');
    if (aidOverride) { SCAN.aidOverride = aidOverride; S.qrAid = aidOverride; }
    S.job = r.job; S.jobKind = 'qr';
    S.logOpen = new Set();
    SCAN.submitted = qrKey(text);
    SCAN.submittedAt = Date.now();
    SCAN.submittedText = String(text);
    SCAN.seen = null; SCAN.awaitFresh = false;
    const init = mergeJobState(initialJob({ kind: 'qr', account_ids: targetIds }, targetIds));
    S.lastJob = init;
    renderJobCard(init);
    if (SCAN.session === session && !$('#scanView').classList.contains('hidden')) {
      SCAN.watch = true;
      SCAN.decoding = false;
      scanTitle('守望中 · 二维码刷新自动重签');
      scanStatus('run', '已识别，正在签到…');
      scanHint('');
      renderScanProgress(init);
      loopKeep();
    } else {
      SCAN.watch = false;
      SCAN.decoding = false;
    }
    pollJob();
  } catch (e) {
    if (String(e.message).includes('缺少签到活动') && SCAN.session === session) {
      const aid = await dialog({
        title: '缺活动 ID', body: '这个二维码里没有活动 ID，请手动输入（二维码链接里的 id / aid 参数）：',
        input: { placeholder: '活动 ID', type: 'number' },
      });
      if (aid && SCAN.session === session) {
        retryWithAid = Number(aid);
      } else {
        SCAN.decoding = false;
        scanStatus('warn', '缺少活动 ID，没提交', '重新扫一个完整的二维码');
        if (SCAN.session === session) loopKeep();
      }
      return;
    }
    SCAN.decoding = false;
    if (isRetry && SCAN.session === session && !$('#scanView').classList.contains('hidden')) {
      SCAN.watch = true;
      SCAN.awaitFresh = false;
      scanStatus('warn', '重发失败：' + e.message, '点按钮可再试');
      if (S.lastJob) renderScanProgress(S.lastJob);
    } else {
      SCAN.watch = false; SCAN.awaitFresh = false;
      scanStatus('warn', '提交失败：' + e.message, '再扫一次即可');
    }
    if (SCAN.session === session) loopKeep();
  } finally {
    SCAN.submitting = false;
    if (retryWithAid) submitQr(text, retryWithAid, isRetry);
  }
}

async function onQrDecoded(text) {
  if (SCAN.watch) { recordSeen(text); return; }
  const k = qrKey(text);
  if (!k.enc) {
    const now = Date.now();
    if (text !== SCAN.badText || now - SCAN.badAt > 2000) {
      SCAN.badText = text;
      SCAN.badAt = now;
      scanStatus('warn', '这不是学习通签到二维码', '请对准课堂签到二维码');
    }
    return;
  }
  if (SCAN.decoding || SCAN.submitting) return;
  SCAN.decoding = true;
  loopStop();
  SCAN.ids = [...S.selected];
  SCAN.auto = 0; SCAN.seen = null; SCAN.awaitFresh = false;
  if (k.aid !== null) SCAN.aidOverride = null;
  S.qrCapRows = new Map();
  if (SCAN.retryCtx && k.aid !== null && k.aid === SCAN.retryCtx.aid) {
    S.qrSettled = new Map(SCAN.retryCtx.settled);
  } else {
    S.qrSettled = new Map();
  }
  SCAN.retryCtx = null;
  S.qrOrder = [...SCAN.ids];
  S.qrAid = k.aid;
  scanStatus('run', '已识别二维码，正在提交…');
  scanHint('');
  await submitQr(text, null, false);
}

async function handleManualQrDecode(text) {
  if (SCAN.watch) {
    const k = qrKey(text);
    if (!k.enc) {
      scanStatus('warn', '这不是学习通签到二维码', '请对准课堂签到二维码');
      loopKeep();
      return;
    }
    if (SCAN.submitted && k.enc === SCAN.submitted.enc) {
      scanStatus('warn', '这还是刚才那个码', '等大屏刷新出新码后再试');
      loopKeep();
      return;
    }
  }
  await onQrDecoded(text);
}

async function decodeBitmapMain(src, levels, maxSide) {
  if (!src || !src.width) return null;
  if (!WORKER.ok) await ensureDecoders().catch(() => {});
  const base = Math.min(1, (maxSide || 3200) / Math.max(src.width, src.height));
  for (const lv of levels) {
    const s = base * Math.min(1, lv);
    const w = Math.max(1, Math.round(src.width * s)), h = Math.max(1, Math.round(src.height * s));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, w, h);
    try {
      const frame = { canvas: c, img: ctx.getImageData(0, 0, w, h), w, h };
      const t = WORKER.ok ? await workerDecodeFrameBuf(frame) : await decodeFrame(frame, true);
      if (t) return t;
    } catch (e) { }
  }
  return null;
}

function loadImgFile(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const i = new Image();
    i.onload = () => { URL.revokeObjectURL(url); res(i); };
    i.onerror = (e) => { URL.revokeObjectURL(url); rej(e); };
    i.src = url;
  });
}

async function scanFromShot() {
  const stream = SCAN.stream;
  if (!stream || !SCAN.controls) return;
  const session = SCAN.session;
  const active = () => SCAN.session === session && SCAN.stream === stream;
  scanStatus('run', '正在抓取高清画面识别…');
  let bmp = null;
  try {
    const track = stream.getVideoTracks()[0];
    if (track && window.ImageCapture) {
      const cap = new window.ImageCapture(track);
      const ph = cap.takePhoto();

      const blob = await Promise.race([
        ph,
        new Promise((_, rej) => setTimeout(() => rej(new Error('photo timeout')), 3000)),
      ]);
      if (blob && blob.size) bmp = await createImageBitmap(blob);
    }
  } catch (e) { bmp = null; }
  if (!active()) { if (bmp) bmp.close(); return; }
  if (bmp && bmp.width) {
    scanStatus('run', '已抓到 ' + bmp.width + '×' + bmp.height + ' 高清图，识别中…');
    let t = null;
    if (SCAN.detector) {
      try { const r = await SCAN.detector.detect(bmp); t = r && r.length && r[0].rawValue; } catch (e) { }
    }
    if (!t && WORKER.ok && SEND_BITMAP) t = await workerDecodePhoto(bmp, [1, 0.5, 0.25], 3200);
    else if (!t) t = await decodeBitmapMain(bmp, [1, 0.5, 0.25], 3200);
    bmp.close();
    if (!active()) return;
    if (t) { handleManualQrDecode(t); return; }
  } else {

    const video = $('#video');
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      cameraError('摄像头没有提供画面', '请重新打开摄像头。');
      return;
    }
    const levels = [1, 1.5, 2, 2.8, 4];
    for (const z of levels) {
      const f = grabFrame(frameRegion(z === 1 ? null : $('#video').parentElement, z, 1600));
      if (!f) continue;
      const t = WORKER.ok ? await workerDecodeFrameBuf(f) : await decodeFrame(f, true);
      if (!active()) return;
      if (t) { handleManualQrDecode(t); return; }
    }
  }
  scanStatus('run', '这一帧没识别到', '靠近一点或拉大变焦再拍');
  loopKeep();
}

async function scanFromImageFile(file) {
  let src = null, isBmp = false;
  try { src = await createImageBitmap(file); isBmp = true; } catch (e) { src = null; }
  if (!src) {
    try { src = await loadImgFile(file); } catch (e) { return null; }
  }
  const levels = [1, 0.65, 0.42, 0.28];
  let t = null;
  if (SCAN.detector) {
    try { const r = await SCAN.detector.detect(src); t = r && r.length && r[0].rawValue; } catch (e) { }
  }
  if (!t) {
    if (isBmp && WORKER.ok && SEND_BITMAP) t = await workerDecodePhoto(src, levels, 2560);
    else t = await decodeBitmapMain(src, levels, 2560);
  }
  if (isBmp) src.close();
  return t;
}

function toggleTorch() {
  const c = SCAN.controls;
  if (!c) return;
  c.torch = !(c.torch ?? SCAN.torch);
  return applyCameraControls();
}

function renderScanProgress(st) {
  const box = $('#scanProg');
  box.classList.remove('hidden');
  const keep = box.scrollTop;
  box.innerHTML = '';
  const rows = st.results || [];
  const okN = rows.filter((r) => r.ok === true).length;
  const head = el('div', 'jn');
  head.appendChild(el('span', 'st-dot ' + (st.done ? (okN === rows.length ? 'ok' : 'fail') : 'run')));
  const hb = el('div', 'body');
  hb.appendChild(el('div', null,
    (st.done ? (okN === rows.length ? '全部成功' : '有失败') : '进行中') + ' · 成功 ' + okN + '/' + rows.length));
  head.appendChild(hb);
  box.appendChild(head);

  rows.forEach((r) => {
    const cls = r.ok === true ? 'ok' : r.ok === false ? 'fail' : (r.stage === '等待滑块' ? 'ask' : 'run');
    const row = el('div', 'jn ' + cls);
    row.appendChild(el('span', 'st-dot'));
    const body = el('div', 'body');
    const l1 = el('div', 'l1');
    l1.appendChild(el('span', 'nm', r.account_name || ('账号 ' + r.account_id)));
    if (r.stage) l1.appendChild(el('span', 'stage ' + cls, r.stage));
    body.appendChild(l1);
    if (r.message) body.appendChild(el('div', 'msg', r.message));
    if (r.log && r.log.length) {
      const d = el('details', 'logd');
      if (S.logOpen.has(r.account_id)) d.open = true;
      d.appendChild(el('summary', null, '日志'));
      const pre = el('pre', 'log');
      pre.textContent = r.log.join('\n');
      d.appendChild(pre);
      d.addEventListener('toggle', () => {
        if (d.open) S.logOpen.add(r.account_id); else S.logOpen.delete(r.account_id);
      });
      body.appendChild(d);
    }
    if (r.stage === '等待滑块') {
      row.style.cursor = 'pointer';
      row.onclick = () => openCapSheet(true);
    }
    row.appendChild(body);
    box.appendChild(row);
  });

  if (st.done && okN < rows.length) {
    const foot = el('div', 'sp-foot');
    const fresh = freshSeen(4000);
    const btn = el('button', 'btn primary small', fresh ? '用新码重发' : '重发当前码');
    btn.onclick = () => {
      const f = freshSeen(4000);
      if (f) {
        SCAN.seen = null;
        SCAN.fatalStop = false;
        submitQr(f.text, null, true);
        return;
      }
      if (!SCAN.submittedText) { scanHint('没有可重发的码，先扫一个'); return; }
      const hadExpired = rows.some((r) => r.ok === false && isExpiredMsg(r.message));
      if (hadExpired && !SCAN.fatalStop) {
        SCAN.awaitFresh = true;
        scanStatus('run', '等待屏幕刷新新码…', '识别到新码立即重发');
        scanHint('当前码已过期，请保持镜头对准大屏新二维码');
        return;
      }
      SCAN.fatalStop = false;
      submitQr(SCAN.submittedText, null, true);
    };
    foot.appendChild(btn);
    const locFailRow = rows.find((r) => r.ok === false && (r.need_location || r.location_error || /位置不在签到范围内|需要选择签到位置/.test(r.message || '')));
    if (locFailRow) {
      const locBtn = el('button', 'btn ghost small', '选位置重签');
      locBtn.onclick = () => retryWithPickedLocation(locFailRow.location_info || { active_id: S.qrAid, class_id: SCAN.classId });
      foot.appendChild(locBtn);
    }
    if (!fresh) foot.appendChild(el('span', 'muted small', '对准二维码，识别到新码后自动或点此重发'));
    box.appendChild(foot);
  }
  box.scrollTop = keep;
}

let DECODERS = null;
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.defer = false;
    s.onload = () => res();
    s.onerror = () => rej(new Error('加载失败 ' + src));
    document.head.appendChild(s);
  });
}

function ensureDecoders() {
  if (DECODERS) return DECODERS;
  DECODERS = (async () => {
    if (!window.jsQR) await loadScript('/vendor/jsqr.js');
    if (!window.ZXingWASM) await loadScript('/vendor/zxing-reader.js');
    if (window.ZXingWASM) {
      window.ZXingWASM.prepareZXingModule({ overrides: { locateFile: (p) => '/vendor/' + p } });
      SCAN.zxing = window.ZXingWASM;

      try {
        const c = document.createElement('canvas');
        c.width = 8; c.height = 8;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        const d = ctx.getImageData(0, 0, 8, 8);
        await SCAN.zxing.readBarcodes(d, { formats: ['QRCode'], maxNumberOfSymbols: 1 });
      } catch (e) { }
    }
    return true;
  })();
  DECODERS.catch(() => { DECODERS = null; });
  return DECODERS;
}

function bind(sel, ev, fn) {
  const n = $(sel);
  if (n) n.addEventListener(ev, fn);
}
bind('#loginBtn', 'click', doLogin);
bind('#token', 'keydown', (e) => { if (e.key === 'Enter') doLogin(); });
bind('#logoutBtn', 'click', () => {
  const d = HELP_MODE
    ? { title: '退出帮忙', body: '退出后重新打开号主发的链接即可再次进入。', ok: '退出' }
    : { title: '退出登录', body: '退出后需要重新输入口令进入。', ok: '退出' };
  dialog(d).then((ok) => { if (ok) logout(); });
});
bind('#adminBtn', 'click', () => { location.href = '/admin/'; });
bind('#shareBtn', 'click', openShareSheet);
bind('#selAllBtn', 'click', () => {
  const ids = (S.state && S.state.accounts.map((a) => a.id)) || [];
  if (!ids.length) return;
  if (S.selected.size === ids.length) S.selected.clear();
  else S.selected = new Set(ids);
  persistSel(); renderAccounts();
});
bind('#accAddToggle', 'click', () => {
  $('#accAddForm').classList.remove('hidden');
  $('#accAddToggle').classList.add('hidden');
  $('#newPhone').focus();
});
bind('#accAddCancel', 'click', () => {
  $('#accAddForm').classList.add('hidden');
  if (S.state && S.state.accounts.length) $('#accAddToggle').classList.remove('hidden');
});
bind('#accAddForm', 'submit', addAccount);
bind('#eventsRefreshBtn', 'click', async (e) => {
  e.target.classList.add('loading');
  try { await boot(); toast('已刷新', 'ok', 1500); } finally { e.target.classList.remove('loading'); }
});
bind('#faceInput', 'change', onFacePicked);

$('#scanBtn').onclick = () => openScan();
document.querySelectorAll('#kindGrid .btn').forEach((btn) => {
  btn.onclick = () => openActivitySheet(btn.dataset.kind);
});

$('#sheetClose').onclick = closeSheet;
$('#capClose').onclick = () => { CAP.hidden = true; sheetClose($('#capSheet')); };
$('#sheetMask').onclick = () => {
  if (isSheetOpen($('#capSheet'))) { CAP.hidden = true; sheetClose($('#capSheet')); }
  else if (isSheetOpen($('#sheet'))) closeSheet();
};
$('#sheetBack').onclick = () => { closeSheet(); };
$('#scanClose').onclick = () => closeScan();
bind('#scanRetryBtn', 'click', () => startScanCamera());
$('#zoom').oninput = (e) => {
  const zoom = Number(e.target.value) || 1;
  if (SCAN.native && SCAN.controls) {
    SCAN.controls.zoom = zoom;
    applyCameraControls();
  } else {
    SCAN.zoom = zoom;
    $('#zoomLabel').textContent = zoom.toFixed(1) + 'x';
    $('#video').style.transform = 'scale(' + zoom + ')';
  }
};
$('#scanShotBtn').onclick = scanFromShot;
$('#scanTorchBtn').onclick = toggleTorch;
bind('#scanLensBtn', 'click', switchLens);
$('#scanAlbumBtn').onclick = () => {
  const session = SCAN.session;
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*';
  inp.style.cssText = 'position:fixed;left:-9999px';
  document.body.appendChild(inp);
  inp.onchange = async () => {
    const f = inp.files && inp.files[0];
    inp.remove();
    if (!f || SCAN.session !== session) return;
    scanStatus('run', '正在从图片识别…');
    const t = await scanFromImageFile(f);
    if (SCAN.session !== session) return;
    if (t) handleManualQrDecode(t);
    else scanStatus('run', '这张图里没找到二维码', '换一张清楚的');
  };
  inp.click();
};

(function start() {
  if (HELP_MODE) {

    const h = location.hash.replace(/^#/, '').trim();
    if (h) {
      S.helpToken = h;
      localStorage.setItem('cx_help_token', h);
      history.replaceState(null, '', location.pathname);
    } else {
      S.helpToken = localStorage.getItem('cx_help_token') || '';
    }
    if (!S.helpToken) { helpGone('链接不完整：请用号主发给你的完整链接打开'); return; }
    showView('viewMain');
    $('#accounts').innerHTML = '';
    $('#accounts').appendChild(skeletonRows(2));
    $('#events').innerHTML = '';
    $('#events').appendChild(skeletonRows(3));
    boot(false);
    return;
  }
  if (S.token) {

    showView('viewMain');
    $('#accounts').innerHTML = '';
    $('#accounts').appendChild(skeletonRows(2));
    $('#events').innerHTML = '';
    $('#events').appendChild(skeletonRows(3));
    boot(false);
  } else {
    showView('viewLogin');
  }
})();
