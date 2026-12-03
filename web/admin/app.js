'use strict';
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const S = {
  token: localStorage.getItem('cx_token') || '',
  state: null,
  persons: [],
  filter: { ok: '', kind: '', person_id: '' },
};

function api(path, opts = {}) {
  opts.headers = Object.assign({}, opts.headers, { 'X-Cx-Token': S.token });
  if (opts.body && !(opts.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  return fetch(path, opts).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.detail || ('HTTP ' + r.status)), { status: r.status });
    return data;
  });
}

const KIND_LABEL = {
  qr: '扫码', general: '普通', location: '位置', photo: '拍照', gesture: '手势', code: '签到码',
  login: '登录', admin: '管理', selftest: '自检', init: '初始化', share: '帮忙链接', help: '帮忙链接',
  qr_help: '代签·扫码', general_help: '代签·普通', location_help: '代签·位置',
  photo_help: '代签·拍照', code_help: '代签·签到码', gesture_help: '代签·手势',
};

function fmtTime(ts) {
  if (!ts) return '从未';
  const d = new Date(ts * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function fmtAgo(ts) {
  if (!ts) return '从未登录';
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 90) return '刚刚登录';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前登录';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前登录';
  return fmtTime(ts) + ' 登录';
}

function toast(msg, type = '', ms = 2600) {
  const box = $('#toasts');
  const t = el('div', 'toast' + (type ? ' ' + type : ''));
  const txt = el('span', 'txt', msg);
  t.appendChild(txt);
  box.appendChild(t);
  const close = () => { t.classList.add('out'); setTimeout(() => t.remove(), 220); };
  if (ms > 0) setTimeout(close, ms);
  t.close = close;
  return t;
}

function dialog(opts) {
  const { title, body = '', ok = '确定', cancel = '取消', danger = false, input = null, token = false } = opts;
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
      host.appendChild(inp);
    }
    let tokenBox = null;
    if (token) {
      tokenBox = el('div', 'token-box');
      tokenBox.textContent = token;
      host.appendChild(tokenBox);
    }
    const okBtn = $('#modalOk');
    const cancelBtn = $('#modalCancel');
    okBtn.className = 'btn ' + (danger ? 'danger' : 'primary');
    cancelBtn.classList.remove('hidden');
    m.classList.remove('hidden');
    requestAnimationFrame(() => m.classList.add('on'));
    const done = (val) => {
      m.classList.remove('on');
      setTimeout(() => m.classList.add('hidden'), 220);
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      m.onclick = null;
      resolve(val);
    };
    if (token) {
      okBtn.textContent = '我已保存，关闭';
      cancelBtn.textContent = '复制口令';
      cancelBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(token);
          toast('口令已复制', 'ok');
        } catch (e) {
          const r = document.createRange();
          r.selectNodeContents(tokenBox);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          toast('复制失败，已全选，请手动复制', 'err', 4000);
        }
      };
      okBtn.onclick = () => done(true);
    } else {
      okBtn.textContent = ok;
      cancelBtn.textContent = cancel;
      okBtn.onclick = () => done(inp ? String(inp.value).trim() : true);
      cancelBtn.onclick = () => done(null);
      m.onclick = (e) => { if (e.target === m) done(null); };
    }
    if (inp) {
      setTimeout(() => inp.focus(), 120);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') okBtn.onclick(); });
    }
  });
}

function showView(id) {
  document.querySelectorAll('.view.on').forEach((v) => v.classList.remove('on'));
  const v = document.getElementById(id);
  v.classList.remove('on');
  void v.offsetWidth;
  v.classList.add('on');
}

function sheetOpen(elm) {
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
  setTimeout(() => {
    elm.classList.add('hidden');
    const mask = $('#sheetMask');
    mask.classList.remove('on');
    setTimeout(() => mask.classList.add('hidden'), 220);
  }, 260);
}

async function doLogin() {
  const token = $('#token').value.trim();
  if (!token) return;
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
    $('#loginMsg').textContent = e.status === 403 ? '这是普通用户口令，请用管理员口令' : e.message;
  } finally {
    btn.classList.remove('loading');
  }
}

async function boot(first) {
  try {
    S.state = await api('/api/admin/state');
    if ($('#who') && S.state.me) $('#who').textContent = S.state.me.name;
    renderStats();
    renderSystem();
    if (first) showView('viewMain');
    await Promise.all([loadPersons(), loadEvents()]);
  } catch (e) {
    localStorage.removeItem('cx_token');
    S.token = '';
    showView('viewLogin');
    if (first) {
      $('#loginMsg').textContent = e.status === 403 ? e.message : (e.message === '未登录' ? '请先输入管理员口令' : e.message);
    }
  }
}

function logout() {
  api('/api/session', { method: 'DELETE' }).catch(() => {});
  localStorage.removeItem('cx_token');
  S.token = '';
  sheetClose($('#detail'));
  showView('viewLogin');
}

function renderStats() {
  const st = S.state;
  $('#stUsers').textContent = st.persons.active + '/' + st.persons.total;
  $('#stAccounts').textContent = st.accounts;
  const t = st.events_today;
  $('#stToday').innerHTML = '';
  const n = el('span', t.total ? 'ok' : '', String(t.ok));
  $('#stToday').append(n, el('span', null, ' / ' + t.total));
  const pool = st.captcha_pool || {};
  $('#stPool').textContent = pool.target === 0 ? '关' : (pool.size + '/' + pool.target);
  $('#stPool').className = 'n' + (pool.target !== 0 && pool.size > 0 ? ' ok' : '');
}

function renderSystem() {
  const st = S.state || {};
  const sys = st.system || {};
  const box = $('#sysTags');
  if (!box) return;
  box.innerHTML = '';
  const addTag = (text, cls) => box.appendChild(el('span', 'tag' + (cls ? ' ' + cls : ''), text));
  addTag(sys.cookie_secure ? 'HTTPS Cookie' : 'HTTP Cookie', sys.cookie_secure ? 'ok' : 'warn');
  addTag(sys.data_xxt ? 'Data-XXT 路由' : '标准直连', sys.data_xxt ? 'ok' : '');
  addTag(sys.webhook_configured ? 'Webhook 已配置' : 'Webhook 未配置', sys.webhook_configured ? 'ok' : '');
  addTag('生效帮忙链接 ' + (st.shares_active || 0), st.shares_active ? 'share' : '');
  const wbBtn = $('#webhookTestBtn');
  if (wbBtn) wbBtn.disabled = !sys.webhook_configured;
}

async function runSelfTest(testWebhook) {
  const btn = testWebhook ? $('#webhookTestBtn') : $('#selfTestBtn');
  const resBox = $('#sysResult');
  btn.classList.add('loading');
  try {
    const data = await api('/api/admin/selftest', { method: 'POST', body: { test_webhook: !!testWebhook } });
    const lines = [];
    const cx = data.chaoxing || {};
    lines.push(cx.ok
      ? `超星接口可达（HTTP ${cx.status}，${cx.latency_ms} ms）`
      : `超星接口异常：${cx.error || ('HTTP ' + cx.status)}`);
    if (data.webhook_test) {
      lines.push(data.webhook_test.ok
        ? `Webhook 推送成功（${data.webhook_test.detail}）`
        : `Webhook 推送失败：${data.webhook_test.detail}`);
    }
    resBox.textContent = lines.join(' · ');
    resBox.className = 'sys-res ' + (cx.ok && (!data.webhook_test || data.webhook_test.ok) ? 'ok' : 'err');
    if (data.webhook_test) {
      toast(data.webhook_test.ok ? '测试推送已发送' : '推送失败', data.webhook_test.ok ? 'ok' : 'err');
    } else {
      toast(cx.ok ? '连通正常' : '连通异常', cx.ok ? 'ok' : 'err');
    }
  } catch (e) {
    toast(e.message, 'err', 4000);
  } finally {
    btn.classList.remove('loading');
  }
}

async function loadPersons() {
  const data = await api('/api/admin/persons');
  S.persons = data.persons;
  const cnt = $('#personCount');
  if (cnt) cnt.textContent = S.persons.length + ' 人';
  syncPersonFilter();
  renderPersons();
}

function syncPersonFilter() {
  const sel = $('#evPersonFilter');
  if (!sel) return;
  const prev = S.filter.person_id;
  sel.innerHTML = '';
  sel.appendChild(el('option', null, '全部使用人')).value = '';
  S.persons.forEach((p) => {
    const opt = el('option', null, p.name);
    opt.value = String(p.id);
    sel.appendChild(opt);
  });
  sel.value = prev;
}

function renderPersons() {
  const box = $('#persons');
  box.innerHTML = '';
  if (!S.persons.length) {
    const e = el('div', 'empty');
    e.textContent = '还没有使用人，点击右上「＋ 新建」';
    box.appendChild(e);
    return;
  }
  S.persons.forEach((p) => {
    const row = el('div', 'p-row');
    const main = el('div', 'p-main');
    const name = el('div', 'p-name', p.name);
    if (p.role === 'admin') name.appendChild(el('span', 'tag role', '管理员'));
    if (!p.is_active) name.appendChild(el('span', 'tag off', '已停用'));
    if (p.share_active) name.appendChild(el('span', 'tag share', '帮忙链接中'));
    main.appendChild(name);
    main.appendChild(el('div', 'p-meta',
      p.account_count + ' 个账号 · ' + fmtAgo(p.last_login_at) + (p.note ? ' · ' + p.note : '')));
    const right = el('div', 'p-right');
    const resetBtn = el('button', 'btn small ghost', '重置口令');
    resetBtn.onclick = (e) => {
      e.stopPropagation();
      resetToken(p);
    };
    right.append(resetBtn, el('span', 'p-arrow'));
    row.append(main, right);
    row.onclick = () => openDetail(p.id);
    box.appendChild(row);
  });
}

async function createPerson(e) {
  e.preventDefault();
  const name = $('#newName').value.trim();
  const role = $('#newRole').value;
  if (!name) { $('#newMsg').textContent = '名字不能为空'; return; }
  const go = $('#newGo');
  go.classList.add('loading');
  $('#newMsg').textContent = '';
  try {
    const data = await api('/api/admin/persons', { method: 'POST', body: { name, role } });
    $('#newName').value = '';
    $('#newForm').classList.add('hidden');
    showToken('已创建 ' + name, data.token);
    await refreshDashboard();
  } catch (err) {
    $('#newMsg').textContent = err.message;
  } finally {
    go.classList.remove('loading');
  }
}

async function resetToken(p) {
  const ok = await dialog({
    title: '重置口令',
    body: '重置「' + p.name + '」的访问口令？\n旧口令立即失效，新口令只显示一次。',
    ok: '重置',
    danger: true,
  });
  if (!ok) return;
  try {
    const data = await api('/api/admin/persons/' + p.id + '/token', { method: 'POST', body: {} });
    showToken('已重置「' + p.name + '」的口令', data.token);
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

async function toggleActive(p) {
  const next = !p.is_active;
  const ok = await dialog({
    title: next ? '启用使用人' : '停用使用人',
    body: next ? '启用「' + p.name + '」？' : '停用「' + p.name + '」？\n停用后此人立即无法登录和使用。',
    ok: next ? '启用' : '停用',
    danger: !next,
  });
  if (!ok) return;
  try {
    await api('/api/admin/persons/' + p.id + '/active', { method: 'POST', body: { active: next } });
    toast(next ? '已启用' : '已停用', 'ok');
    await Promise.all([refreshDashboard(), openDetail(p.id)]);
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

async function revokeShare(p) {
  const ok = await dialog({
    title: '撤销帮忙链接',
    body: '撤销「' + p.name + '」当前的帮忙链接？\n朋友手里的链接将立即失效。',
    ok: '撤销',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/admin/persons/' + p.id + '/share', { method: 'DELETE' });
    toast('已撤销帮忙链接', 'ok');
    await Promise.all([refreshDashboard(), openDetail(p.id)]);
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

async function removePerson(p) {
  const ok = await dialog({
    title: '删除使用人',
    body: '删除「' + p.name + '」？\n其名下 ' + p.account_count + ' 个学习通账号、人脸照和全部记录都会一起删除，不可恢复。',
    ok: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/admin/persons/' + p.id, { method: 'DELETE' });
    toast('已删除', 'ok');
    sheetClose($('#detail'));
    await refreshDashboard();
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

let DETAIL_ID = null;

async function openDetail(pid) {
  DETAIL_ID = pid;
  let data;
  try {
    data = await api('/api/admin/persons/' + pid);
  } catch (e) {
    toast(e.message, 'err', 4000);
    return;
  }
  const p = data.person;
  $('#detailTitle').textContent = p.name + (p.is_active ? '' : '（已停用）');
  const body = $('#detailBody');
  body.innerHTML = '';

  const dact = el('div', 'dact-grid');
  const mk = (label, fn, cls) => {
    const b = el('button', 'btn small ' + (cls || 'ghost'), label);
    b.onclick = fn;
    return b;
  };
  dact.append(
    mk('重置口令', () => resetToken(p)),
    mk(p.is_active ? '停用账号' : '启用账号', () => toggleActive(p), p.is_active ? 'ghost danger' : 'ghost'),
    mk('改名', () => renamePerson(p)),
    mk('改备注', () => editNote(p)),
    mk(p.role === 'admin' ? '降为普通用户' : '设为管理员', () => toggleRole(p)),
    mk('删除使用人', () => removePerson(p), 'ghost danger'),
  );
  if (p.share_active) {
    const expTxt = p.share_expires_at ? ('到期 ' + fmtTime(p.share_expires_at)) : '长期有效';
    dact.append(mk('撤销帮忙链接（' + expTxt + '）', () => revokeShare(p), 'ghost danger span2'));
  }
  body.appendChild(dact);
  if (p.note) {
    const noteP = el('p', 'muted small', '备注：' + p.note);
    noteP.style.margin = '8px 2px 0';
    body.appendChild(noteP);
  }

  body.appendChild(el('h3', null, '名下账号 ' + (data.accounts.length || '')));
  if (!data.accounts.length) body.appendChild(el('div', 'muted small', '名下没有学习通账号'));
  data.accounts.forEach((a) => {
    const row = el('div', 'dacc');
    const nm = el('div', 'nm');
    nm.appendChild(el('span', null, a.name || '未登录'));
    nm.appendChild(el('span', 'muted', a.phone));
    if (a.logged_in) nm.appendChild(el('span', 'ok small', '会话有效'));
    else nm.appendChild(el('span', 'warn small', '未登录'));
    if (a.has_face) nm.appendChild(el('span', 'tag', '有人脸照'));
    row.appendChild(nm);
    row.appendChild(el('div', 'sub',
      '最近更新 ' + (a.updated_at ? fmtTime(a.updated_at) : '从未') + (a.last_error ? ' · 上次错误：' + a.last_error : '')));
    body.appendChild(row);
  });

  body.appendChild(el('h3', null, '最近记录'));
  const evs = el('div');
  body.appendChild(evs);
  renderEventsInto(evs, data.events, false);
  sheetOpen($('#detail'));
}

async function renamePerson(p) {
  const name = await dialog({ title: '改名', body: '给「' + p.name + '」改个新名字：', input: { value: p.name, placeholder: '名字' }, ok: '保存' });
  if (name === null || !name) return;
  try {
    await api('/api/admin/persons/' + DETAIL_ID, { method: 'PATCH', body: { name } });
    toast('已改名', 'ok');
    await Promise.all([loadPersons(), openDetail(DETAIL_ID)]);
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

async function editNote(p) {
  const note = await dialog({ title: '改备注', body: '「' + p.name + '」的备注（留空 = 清除）：', input: { value: p.note || '', placeholder: '备注' }, ok: '保存' });
  if (note === null) return;
  try {
    await api('/api/admin/persons/' + DETAIL_ID, { method: 'PATCH', body: { note } });
    toast('已保存', 'ok');
    await Promise.all([loadPersons(), openDetail(DETAIL_ID)]);
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

async function toggleRole(p) {
  const role = p.role === 'admin' ? 'user' : 'admin';
  const ok = await dialog({
    title: role === 'admin' ? '设为管理员' : '降为普通用户',
    body: role === 'admin' ? '把「' + p.name + '」设为管理员？\n管理员可以管理所有使用人和口令。' : '把「' + p.name + '」降为普通用户？',
    ok: role === 'admin' ? '设为管理员' : '降级',
    danger: role !== 'admin',
  });
  if (!ok) return;
  try {
    await api('/api/admin/persons/' + DETAIL_ID + '/role', { method: 'POST', body: { role } });
    toast('已调整角色', 'ok');
    await Promise.all([loadPersons(), openDetail(DETAIL_ID)]);
  } catch (e) {
    toast(e.message, 'err', 4000);
  }
}

function showToken(title, token) {
  dialog({ title, body: '口令只显示这一次，请立刻复制并交给本人保管：', token });
}

async function loadEvents() {
  try {
    const qs = new URLSearchParams({ limit: '100' });
    if (S.filter.ok !== '') qs.set('ok', S.filter.ok);
    if (S.filter.kind) qs.set('kind', S.filter.kind);
    if (S.filter.person_id) qs.set('person_id', S.filter.person_id);
    const data = await api('/api/admin/events?' + qs.toString());
    renderEventsInto($('#events'), data.events, true);
  } catch (e) {
    $('#events').innerHTML = '';
    $('#events').appendChild(el('div', 'empty', e.message));
  }
}

function renderEventsInto(box, events, withPerson) {
  box.innerHTML = '';
  if (!events || !events.length) {
    box.appendChild(el('div', 'empty', '暂无符合条件的记录'));
    return;
  }
  events.forEach((e) => {
    const row = el('div', 'e-row');
    const line = el('div');
    line.appendChild(el('span', 't', fmtTime(e.created_at)));
    if (withPerson && e.person_name) line.appendChild(el('span', 'who', e.person_name));
    line.appendChild(el('span', null, (KIND_LABEL[e.kind] || e.kind) + ' · '));
    line.appendChild(el('span', e.ok ? 'ok' : 'err', e.ok ? '成功' : '失败'));
    if (e.account_label) line.appendChild(document.createTextNode(' · ' + e.account_label));
    row.appendChild(line);
    if (e.message) row.appendChild(el('div', 'msg', e.message));
    box.appendChild(row);
  });
}

async function refreshDashboard() {
  S.state = await api('/api/admin/state');
  renderStats();
  renderSystem();
  await Promise.all([loadPersons(), loadEvents()]);
}

$('#loginBtn').onclick = doLogin;
$('#token').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
$('#logoutBtn').onclick = () => {
  dialog({ title: '退出登录', body: '退出后需要重新输入口令。', ok: '退出' }).then((ok) => { if (ok) logout(); });
};
$('#userBtn').onclick = () => { location.href = '/'; };
$('#newBtn').onclick = () => {
  $('#newForm').classList.toggle('hidden');
  if (!$('#newForm').classList.contains('hidden')) $('#newName').focus();
};
$('#newCancel').onclick = () => $('#newForm').classList.add('hidden');
$('#newForm').addEventListener('submit', createPerson);
$('#detailClose').onclick = () => sheetClose($('#detail'));
$('#sheetMask').onclick = () => sheetClose($('#detail'));
$('#selfTestBtn').onclick = () => runSelfTest(false);
$('#webhookTestBtn').onclick = () => runSelfTest(true);
$('#refreshBtn').onclick = async (e) => {
  e.target.classList.add('loading');
  try {
    await refreshDashboard();
  } catch (err) {
    toast(err.message, 'err', 4000);
  } finally {
    e.target.classList.remove('loading');
  }
};
$('#evOkChips').addEventListener('click', (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  S.filter.ok = btn.dataset.ok || '';
  $('#evOkChips').querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === btn));
  loadEvents();
});
$('#evKindFilter').onchange = (e) => {
  S.filter.kind = e.target.value;
  loadEvents();
};
$('#evPersonFilter').onchange = (e) => {
  S.filter.person_id = e.target.value;
  loadEvents();
};

(function start() {
  if (S.token) boot(true);
  else showView('viewLogin');
})();
