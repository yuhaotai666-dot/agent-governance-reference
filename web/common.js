/* AgentOS Web 公共脚本：会话、接口调用、导航和小工具。约定见 docs/WEB_CONTRACT.md 第 5 节。 */
(function () {
  'use strict';

  var KEY = 'agentos.session';
  var LANG_KEY = 'agentos.lang';

  // ---------- 中英文 ----------
  // 语言的决定顺序：网址里的 ?lang=en → 上次的选择 → 浏览器语言（中文浏览器用中文，其他用英文）
  function detectLang() {
    var fromUrl = null;
    try { fromUrl = new URLSearchParams(location.search).get('lang'); } catch (e) { /* 老浏览器忽略 */ }
    if (fromUrl === 'zh' || fromUrl === 'en') {
      try { localStorage.setItem(LANG_KEY, fromUrl); } catch (e) { /* 存不了也照常使用 */ }
      return fromUrl;
    }
    try {
      var saved = localStorage.getItem(LANG_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
    } catch (e) { /* 读不了就看浏览器语言 */ }
    return /^zh/i.test(navigator.language || '') ? 'zh' : 'en';
  }
  var LANG = detectLang();

  // t('中文', 'English')：按当前语言返回其中一个。
  // 第三个参数用来填空：t('共 {n} 条', '{n} items', { n: 3 })
  function t(zh, en, vars) {
    var text = (LANG === 'en' && en !== undefined && en !== null) ? en : zh;
    if (vars) {
      text = text.replace(/\{(\w+)\}/g, function (whole, name) {
        return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : whole;
      });
    }
    return text;
  }
  function lang() { return LANG; }
  function setLang(next) {
    try { localStorage.setItem(LANG_KEY, next); } catch (e) { /* 存不了就只对这次有效 */ }
    var url = new URL(location.href);
    url.searchParams.set('lang', next);
    location.href = url.toString();
  }
  // 页面里写死的文字：HTML 里保留中文，英文写在 data-en 等属性上，英文模式下在这里替换。
  //   data-en="..."              替换元素的文字
  //   data-en-html="..."         替换元素的 HTML（只用于元素里还带标签的情况）
  //   data-en-placeholder / data-en-aria-label / data-en-title   替换对应属性
  function applyStatic(root) {
    if (LANG !== 'en') return;
    root = root || document;
    root.querySelectorAll('[data-en]').forEach(function (el) { el.textContent = el.getAttribute('data-en'); });
    root.querySelectorAll('[data-en-html]').forEach(function (el) { el.innerHTML = el.getAttribute('data-en-html'); });
    [['data-en-placeholder', 'placeholder'], ['data-en-aria-label', 'aria-label'], ['data-en-title', 'title']].forEach(function (pair) {
      root.querySelectorAll('[' + pair[0] + ']').forEach(function (el) { el.setAttribute(pair[1], el.getAttribute(pair[0])); });
    });
  }
  document.documentElement.lang = LANG === 'en' ? 'en' : 'zh-CN';
  applyStatic(document);   // 本脚本放在 body 末尾，此时页面上的元素都已就绪

  var STATUS = {
    created: [t('已创建', 'Created'), 'muted'],
    waiting_approval: [t('待审批', 'Waiting for approval'), 'warn'],
    queued: [t('排队执行', 'Queued'), 'info'],
    denied: [t('已拒绝', 'Denied'), 'danger'],
    review_required: [t('需人工复核', 'Needs review'), 'warn'],
    completed: [t('已完成', 'Completed'), 'ok']
  };
  var PAGES = [
    { id: 'workspace', href: 'workspace.html', label: t('员工工作台', 'Workspace'), roles: ['employee'] },
    { id: 'approvals', href: 'approvals.html', label: t('审批中心', 'Approvals'), roles: ['manager'] },
    { id: 'admin', href: 'admin.html', label: t('平台管理台', 'Control Panel'), roles: ['admin'] }
  ];

  // 品牌标记：一个对勾，表示"经过核对和批准"
  var MARK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.6l3.1 3.1 6.5-7.2"/></svg>';

  function readSession() {
    try { return JSON.parse(sessionStorage.getItem(KEY)); } catch (e) { return null; }
  }
  function writeSession(value) {
    try {
      if (value) sessionStorage.setItem(KEY, JSON.stringify(value));
      else sessionStorage.removeItem(KEY);
    } catch (e) { /* 存不了就当作未登录 */ }
  }
  function hasAnyRole(user, roles) {
    return roles.some(function (r) { return user.roles.indexOf(r) !== -1; });
  }
  function homeFor(user) {
    for (var i = 0; i < PAGES.length; i++) {
      if (hasAnyRole(user, PAGES[i].roles)) return PAGES[i].href;
    }
    return 'index.html';
  }
  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function api(method, path, body) {
    var session = readSession();
    var headers = {};
    if (session) headers['Authorization'] = 'Bearer ' + session.token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    var response;
    try {
      response = await fetch('/api' + path, {
        method: method, headers: headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (e) {
      var offline = new Error(t('连不上服务器，请确认后端已启动。', 'Cannot reach the server. Check that the backend is running.'));
      offline.status = 0;
      throw offline;
    }
    var data = null;
    try { data = await response.json(); } catch (e) { /* 没有响应体 */ }
    if (response.ok) return data;
    var detail = data && data.detail;
    if (Array.isArray(detail)) {
      detail = detail.map(function (d) { return d.msg || JSON.stringify(d); }).join(t('；', '; '));
    }
    var error = new Error(detail || t('请求失败（{code}）', 'Request failed ({code})', { code: response.status }));
    error.status = response.status;
    if (response.status === 401 && path !== '/login') {
      writeSession(null);
      location.href = 'index.html';
    }
    throw error;
  }

  async function login(userId, password) {
    var result = await api('POST', '/login', { user_id: userId, password: password });
    writeSession(result);
    return result.user;
  }
  async function logout() {
    try { await api('POST', '/logout'); } catch (e) { /* 令牌已失效也照常退出 */ }
    writeSession(null);
    location.href = 'index.html';
  }
  function user() {
    var session = readSession();
    return session ? session.user : null;
  }
  function requireLogin(roles) {
    var current = user();
    if (!current) { location.href = 'index.html'; return null; }
    if (roles && roles.length && !hasAnyRole(current, roles)) {
      location.href = homeFor(current);
      return null;
    }
    return current;
  }

  function renderNav(active) {
    var host = document.getElementById('nav');
    var current = user();
    if (!host || !current) return;
    var links = PAGES.filter(function (p) { return hasAnyRole(current, p.roles); }).map(function (p) {
      return '<a href="' + p.href + '"' + (p.id === active ? ' class="active" aria-current="page"' : '') + '>' + p.label + '</a>';
    }).join('');
    host.innerHTML =
      '<a class="skip-link" href="#main">' + t('跳到正文', 'Skip to content') + '</a>' +
      '<div class="nav-inner">' +
        '<div class="nav-brand"><span class="nav-mark" aria-hidden="true">' + MARK + '</span>' +
          '<span class="nav-brand-name">Governed Agent</span>' +
          '<span class="nav-demo" title="' + t('所有账号和业务数据都是模拟的', 'All accounts and business data are simulated') + '">' + t('演示', 'Demo') + '</span></div>' +
        '<nav class="nav-links" aria-label="' + t('主导航', 'Main navigation') + '">' + links + '</nav>' +
        '<div class="nav-user"><div class="nav-who"><b>' + esc(current.user_id) + '</b>' +
          '<span class="nav-tenant">' + esc(current.tenant_id) + '</span></div>' +
        langButton('nav-lang') +
        '<button class="btn small ghost" type="button" id="nav-logout">' + t('退出', 'Sign out') + '</button></div>' +
      '</div>';
    document.getElementById('nav-logout').addEventListener('click', logout);
    bindLangButton('nav-lang');
    // 让"跳到正文"链接有落点
    var main = document.querySelector('main');
    if (main && !main.id) main.id = 'main';
  }

  // 语言切换按钮：按钮上写的是"另一种语言"
  function langButton(id) {
    return '<button class="btn small ghost" type="button" id="' + id + '" lang="' + (LANG === 'en' ? 'zh-CN' : 'en') + '"' +
      ' aria-label="' + t('切换到英文', 'Switch to Chinese') + '">' + (LANG === 'en' ? '中文' : 'EN') + '</button>';
  }
  function bindLangButton(id) {
    var button = document.getElementById(id);
    if (button) button.addEventListener('click', function () { setLang(LANG === 'en' ? 'zh' : 'en'); });
  }

  function statusLabel(status) {
    return STATUS[status] ? STATUS[status][0] : String(status || t('未知', 'Unknown'));
  }
  function statusBadge(status) {
    var kind = STATUS[status] ? STATUS[status][1] : 'muted';
    return '<span class="badge ' + kind + '">' + esc(statusLabel(status)) + '</span>';
  }
  function money(n) {
    if (n === null || n === undefined || n === '') return '—';
    return '¥' + Number(n).toLocaleString(LANG === 'en' ? 'en-GB' : 'zh-CN');
  }
  // 仅转换已知格式；其他证据保留原文，交给调用方转义。
  function evidenceSummary(ref) {
    var raw = ref.summary;
    if (typeof raw !== 'string') return raw;
    var match;
    if (ref.source === 'invoice.read') {
      match = /^valid=(True|False); amount=(-?\d+(?:\.\d{1,2})?)$/.exec(raw);
      if (match && Number.isSafeInteger(Math.trunc(Number(match[2])))) {
        var valid = match[1] === 'True';
        return t(valid ? '发票有效，金额 {amount}' : '发票无效，金额 {amount}',
          valid ? 'Invoice is valid, amount {amount}' : 'Invoice is invalid, amount {amount}',
          { amount: money(match[2]) });
      }
    } else if (ref.source === 'sql.budget') {
      match = /^remaining=(-?\d+(?:\.\d{1,2})?) CNY; count=(\d+)$/.exec(raw);
      if (match && Number.isSafeInteger(Math.trunc(Number(match[1])))) {
        return t('预算还剩 {amount}，已有 {count} 笔写入',
          match[2] === '1' ? '{amount} of budget left, {count} claim written' :
            '{amount} of budget left, {count} claims written',
          { amount: money(match[1]), count: match[2] });
      }
    }
    return raw;
  }
  function time(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString(LANG === 'en' ? 'en-GB' : 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }
  function toast(message, kind) {
    var host = document.getElementById('toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toasts';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      document.body.appendChild(host);
    }
    var item = document.createElement('div');
    item.className = 'toast' + (kind && kind !== 'info' ? ' ' + kind : '');
    item.textContent = message;
    host.appendChild(item);
    setTimeout(function () { item.remove(); }, kind === 'error' ? 6000 : 3500);
  }

  window.AgentOS = {
    api: api, login: login, logout: logout, user: user, requireLogin: requireLogin, homeFor: homeFor,
    renderNav: renderNav, esc: esc, statusLabel: statusLabel, statusBadge: statusBadge,
    money: money, evidenceSummary: evidenceSummary, time: time, toast: toast,
    t: t, lang: lang, setLang: setLang, applyStatic: applyStatic, langButton: langButton, bindLangButton: bindLangButton
  };
})();
