/* AgentOS Web 公共脚本：会话、接口调用、导航和小工具。约定见 docs/WEB_CONTRACT.md 第 5 节。 */
(function () {
  'use strict';

  var KEY = 'agentos.session';
  var STATUS = {
    created: ['已创建', 'muted'],
    waiting_approval: ['待审批', 'warn'],
    queued: ['排队执行', 'info'],
    denied: ['已拒绝', 'danger'],
    review_required: ['需人工复核', 'warn'],
    completed: ['已完成', 'ok']
  };
  var PAGES = [
    { id: 'workspace', href: 'workspace.html', label: '员工工作台', roles: ['employee'] },
    { id: 'approvals', href: 'approvals.html', label: '审批中心', roles: ['manager'] },
    { id: 'admin', href: 'admin.html', label: '平台管理台', roles: ['admin'] }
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
      var offline = new Error('连不上服务器，请确认后端已启动。');
      offline.status = 0;
      throw offline;
    }
    var data = null;
    try { data = await response.json(); } catch (e) { /* 没有响应体 */ }
    if (response.ok) return data;
    var detail = data && data.detail;
    if (Array.isArray(detail)) {
      detail = detail.map(function (d) { return d.msg || JSON.stringify(d); }).join('；');
    }
    var error = new Error(detail || ('请求失败（' + response.status + '）'));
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
      '<a class="skip-link" href="#main">跳到正文</a>' +
      '<div class="nav-inner">' +
        '<div class="nav-brand"><span class="nav-mark" aria-hidden="true">' + MARK + '</span>' +
          '<span class="nav-brand-name">AgentOS</span>' +
          '<span class="nav-demo" title="所有账号和业务数据都是模拟的">教学演示</span></div>' +
        '<nav class="nav-links" aria-label="主导航">' + links + '</nav>' +
        '<div class="nav-user"><div class="nav-who"><b>' + esc(current.user_id) + '</b>' +
          '<span class="nav-tenant">' + esc(current.tenant_id) + '</span></div>' +
        '<button class="btn small ghost" type="button" id="nav-logout">退出</button></div>' +
      '</div>';
    document.getElementById('nav-logout').addEventListener('click', logout);
    // 让"跳到正文"链接有落点
    var main = document.querySelector('main');
    if (main && !main.id) main.id = 'main';
  }

  function statusLabel(status) {
    return STATUS[status] ? STATUS[status][0] : String(status || '未知');
  }
  function statusBadge(status) {
    var kind = STATUS[status] ? STATUS[status][1] : 'muted';
    return '<span class="badge ' + kind + '">' + esc(statusLabel(status)) + '</span>';
  }
  function money(n) {
    if (n === null || n === undefined || n === '') return '—';
    return '¥' + Number(n).toLocaleString('zh-CN');
  }
  function time(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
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
    money: money, time: time, toast: toast
  };
})();
