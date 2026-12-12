/* 平台管理台：只读查看任务、轨迹、Worker 和注册表；唯一的写操作是手动触发一次 Worker。 */
(function () {
  'use strict';

  var me = AgentOS.requireLogin(['admin']);
  if (!me) return;
  AgentOS.renderNav('admin');

  var esc = AgentOS.esc;
  var REFRESH_MS = 10000;
  var STATUS_ORDER = ['created', 'waiting_approval', 'queued', 'review_required', 'denied', 'completed'];
  var STATUS_KIND = {
    created: 'muted', waiting_approval: 'warn', queued: 'info',
    denied: 'danger', review_required: 'warn', completed: 'ok'
  };
  var DECISION = { allow: '自动放行', deny: '拒绝', approval_required: '需要审批' };
  var APPROVAL = { pending: '等待审批', approved: '已批准', rejected: '已驳回' };
  var REASON = {
    'invoice invalid': '发票无效',
    'duplicate invoice': '重复发票',
    'budget exceeded': '超出预算',
    'missing approved policy evidence': '缺少已批准的制度依据',
    'manager approval needed': '金额超过 500 元，需要经理审批',
    'low amount': '金额较小，自动放行',
    'approval rejected': '经理驳回了审批',
    'OPA baseline mismatch': 'OPA 策略结果与基线不一致',
    'OPA unavailable or invalid': 'OPA 策略服务不可用或返回无效'
  };
  // 审计记录里的 decision 既可能是策略决定，也可能是任务状态或步骤结果
  var AUDIT_DECISION = {
    allow: '自动放行', deny: '拒绝', approval_required: '需要审批',
    created: '已创建', waiting_approval: '待审批', queued: '排队执行', denied: '已拒绝',
    review_required: '需人工复核', completed: '已完成',
    draft: '已起草', approved: '已批准', rejected: '已驳回', written: '已写入',
    'returned original': '返回原记录', blocked: '已阻断'
  };
  var POLICY_MODE ={ local: '本地规则', opa: 'OPA 策略服务' };
  var COST_MODE = { offline: '离线模拟', litellm: '真实模型调用' };
  var RISK = { low: ['低', 'ok'], medium: ['中', 'warn'], high: ['高', 'danger'] };

  var state = {
    tab: 'overview',
    tasks: null,          // 最近一次成功拿到的任务列表
    selectedId: null,
    selectedUpdatedAt: null,
    detailSeq: 0,
    registryLoaded: false,
    timer: null,
    refreshing: false
  };

  var $ = function (id) { return document.getElementById(id); };

  /* ---------- 小工具 ---------- */

  function label(map, value) {
    if (value === null || value === undefined || value === '') return '—';
    return Object.prototype.hasOwnProperty.call(map, value) ? map[value] : String(value);
  }
  // 中文说明 + 原始值（原始值以等宽小字附在后面，方便对照日志）
  function labelWithRaw(map, value) {
    if (value === null || value === undefined || value === '') return '<span class="muted">—</span>';
    if (Object.prototype.hasOwnProperty.call(map, value)) {
      return esc(map[value]) + ' <span class="mono muted">' + esc(value) + '</span>';
    }
    return '<span class="mono">' + esc(value) + '</span>';
  }
  function mono(value) {
    if (value === null || value === undefined || value === '') return '<span class="muted">—</span>';
    return '<span class="mono">' + esc(value) + '</span>';
  }
  function num(value) {
    if (value === null || value === undefined || isNaN(Number(value))) return '—';
    return Number(value).toLocaleString('zh-CN');
  }
  function errorBox(prefix, err) {
    return '<p class="notice error" role="alert">' + esc(prefix) + '：' + esc(err && err.message ? err.message : String(err)) + '</p>';
  }
  function emptyBox(text) { return '<p class="empty">' + esc(text) + '</p>'; }
  function kv(pairs) {
    return '<dl class="kv">' + pairs.map(function (p) {
      return '<dt>' + esc(p[0]) + '</dt><dd>' + p[1] + '</dd>';
    }).join('') + '</dl>';
  }
  function sortedStatuses(keys) {
    return keys.slice().sort(function (a, b) {
      var ia = STATUS_ORDER.indexOf(a), ib = STATUS_ORDER.indexOf(b);
      if (ia === -1) ia = 99;
      if (ib === -1) ib = 99;
      return ia - ib || String(a).localeCompare(String(b));
    });
  }
  function nowText() {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }

  /* ---------- 标签页 ---------- */

  var TABS = ['overview', 'tasks', 'registry'];

  function selectTab(name, focus) {
    state.tab = name;
    TABS.forEach(function (t) {
      var tab = $('tab-' + t);
      var active = t === name;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
      $('panel-' + t).hidden = !active;
      if (active && focus) tab.focus();
    });
    if (name === 'registry' && !state.registryLoaded) loadRegistry();
  }

  TABS.forEach(function (t, i) {
    var tab = $('tab-' + t);
    tab.addEventListener('click', function () { selectTab(t, false); });
    tab.addEventListener('keydown', function (e) {
      var next = null;
      if (e.key === 'ArrowRight') next = TABS[(i + 1) % TABS.length];
      else if (e.key === 'ArrowLeft') next = TABS[(i - 1 + TABS.length) % TABS.length];
      else if (e.key === 'Home') next = TABS[0];
      else if (e.key === 'End') next = TABS[TABS.length - 1];
      if (next) { e.preventDefault(); selectTab(next, true); }
    });
  });

  /* ---------- 概览：统计 ---------- */

  async function loadStats() {
    var body = $('stats-body');
    var bars = $('status-bars');
    var stats;
    try {
      stats = await AgentOS.api('GET', '/admin/stats');
    } catch (err) {
      body.innerHTML = errorBox('统计数据加载失败', err);
      bars.innerHTML = errorBox('加载失败', err);
      return false;
    }
    var b = stats.budget || {};
    var cost = Number(stats.estimated_model_cost);
    body.innerHTML =
      '<div class="metrics">' +
        metric('任务总数', num(stats.total_tasks), '所有租户、所有状态') +
        metric('已写入财务记录', num(stats.total_orders), '财务系统中的记录条数') +
        metric('已写入金额', AgentOS.money(stats.written_amount), '全部财务记录合计') +
        metric('模型成本', isNaN(cost) ? '—' : cost.toFixed(4), '估算值，不是真实账单') +
      '</div>' +
      '<h3 class="section-title">demo-company 预算</h3>' +
      '<div class="metrics">' +
        metric('预算总额', AgentOS.money(b.budget), '') +
        metric('已使用', AgentOS.money(b.spent), num(b.count) + ' 笔已写入') +
        metric('剩余', AgentOS.money(b.remaining), b.remaining < 0 ? '已超出预算' : '') +
      '</div>' +
      budgetBar(b);

    var counts = stats.tasks_by_status || {};
    var keys = sortedStatuses(Object.keys(counts).filter(function (k) { return Number(counts[k]) > 0; }));
    var total = keys.reduce(function (s, k) { return s + Number(counts[k]); }, 0);
    if (!keys.length) {
      bars.innerHTML = emptyBox('还没有任何任务。员工提交报销后会显示在这里。');
    } else {
      bars.innerHTML = '<ul class="bars">' + keys.map(function (k) {
        var n = Number(counts[k]);
        var pct = total ? Math.round((n / total) * 1000) / 10 : 0;
        return '<li class="bar-row">' +
          '<span>' + esc(AgentOS.statusLabel(k)) + '</span>' +
          '<span class="bar-track" role="img" aria-label="' + esc(AgentOS.statusLabel(k) + ' 占 ' + pct + '%') + '">' +
            '<span class="bar-fill ' + (STATUS_KIND[k] || 'muted') + '" style="width:' + pct + '%"></span></span>' +
          '<span class="num">' + esc(n) + '</span></li>';
      }).join('') + '</ul>';
    }
    return true;
  }

  function metric(name, value, note) {
    return '<div class="metric"><div class="label">' + esc(name) + '</div>' +
      '<div class="value">' + esc(value) + '</div>' +
      (note ? '<div class="note">' + esc(note) + '</div>' : '') + '</div>';
  }
  function budgetBar(b) {
    var total = Number(b.budget), spent = Number(b.spent);
    if (!total || isNaN(spent)) return '';
    var pct = Math.max(0, Math.min(100, Math.round((spent / total) * 1000) / 10));
    var kind = pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : 'ok';
    return '<div class="bar-row" style="margin-top:12px;grid-template-columns:6.5em minmax(0,1fr) 3.5em">' +
      '<span class="muted">使用比例</span>' +
      '<span class="bar-track" role="img" aria-label="' + esc('预算已使用 ' + pct + '%') + '">' +
        '<span class="bar-fill ' + kind + '" style="width:' + pct + '%"></span></span>' +
      '<span class="num">' + esc(pct) + '%</span></div>';
  }

  /* ---------- 概览：Worker ---------- */

  async function loadWorker() {
    var body = $('worker-body');
    var w;
    try {
      w = await AgentOS.api('GET', '/admin/worker');
    } catch (err) {
      body.innerHTML = errorBox('Worker 状态加载失败', err);
      return false;
    }
    var interval = Number(w.interval);
    var on = !!w.enabled && interval > 0;
    body.innerHTML =
      kv([
        ['状态', on ? '<span class="badge ok">后台运行中</span>' : '<span class="badge muted">未启用</span>'],
        ['执行间隔', on ? esc(interval) + ' 秒' : '<span class="muted">—</span>'],
        ['上次运行', esc(AgentOS.time(w.last_run))],
        ['已处理任务', esc(num(w.processed))],
        ['最近错误', w.last_error ? '<span class="error-text mono">' + esc(w.last_error) + '</span>' : '<span class="muted">无</span>']
      ]) +
      (on ? '' : '<p class="notice warn" style="margin-top:12px">后台 Worker 没有启动（间隔为 0）。"排队执行"的任务不会自动写入，只有点击"立即执行一次"时才会处理。</p>');
    return true;
  }

  var OUTCOME = { written: ['已写入', 'ok'], replayed: ['重复请求·返回原记录', 'info'], denied: ['写入前复核未通过', 'danger'] };

  function outcomeBadge(outcome) {
    var o = String(outcome || '');
    if (OUTCOME[o]) return '<span class="badge ' + OUTCOME[o][1] + '">' + esc(OUTCOME[o][0]) + '</span>';
    if (o.indexOf('error:') === 0) return '<span class="badge danger">出错：' + esc(o.slice(6)) + '</span>';
    return '<span class="badge muted">' + esc(o || '未知') + '</span>';
  }

  $('run-once-btn').addEventListener('click', async function () {
    var btn = this;
    var box = $('run-once-result');
    btn.disabled = true;
    btn.textContent = '正在执行…';
    box.innerHTML = '';
    try {
      var res = await AgentOS.api('POST', '/admin/worker/run-once');
      var results = (res && res.results) || [];
      if (!results.length) {
        box.innerHTML = '<p class="notice" style="margin-top:12px">没有排队中的任务，本次什么都没做。</p>';
      } else {
        box.innerHTML = '<h3 class="section-title">本次处理了 ' + esc(results.length) + ' 个任务</h3>' +
          '<ul class="outcomes">' + results.map(function (r) {
            return '<li>' + mono(r.task_id) + ' → ' + outcomeBadge(r.outcome) + '</li>';
          }).join('') + '</ul>';
      }
      AgentOS.toast('Worker 已执行一次', 'ok');
    } catch (err) {
      box.innerHTML = errorBox('执行失败', err);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即执行一次';
    }
    refreshAll(true);
  });

  /* ---------- 任务列表 ---------- */

  (function fillStatusFilter() {
    var sel = $('status-filter');
    STATUS_ORDER.forEach(function (s) {
      var opt = document.createElement('option');
      opt.value = s;
      opt.textContent = AgentOS.statusLabel(s);
      sel.appendChild(opt);
    });
  })();

  async function loadTasks() {
    try {
      state.tasks = await AgentOS.api('GET', '/tasks');
      state.tasksError = null;
    } catch (err) {
      state.tasksError = err;
    }
    renderTasks();
    // 选中的任务有变化时刷新详情
    if (state.selectedId && state.tasks) {
      var cur = state.tasks.filter(function (t) { return t.task_id === state.selectedId; })[0];
      if (cur && cur.updated_at !== state.selectedUpdatedAt) loadDetail(state.selectedId, false);
    }
    return !state.tasksError;
  }

  function filteredTasks() {
    var status = $('status-filter').value;
    var q = $('text-filter').value.trim().toLowerCase();
    return (state.tasks || []).filter(function (t) {
      if (status && t.status !== status) return false;
      if (!q) return true;
      return [t.task_id, t.employee_id, t.invoice_id].some(function (v) {
        return String(v || '').toLowerCase().indexOf(q) !== -1;
      });
    });
  }

  function renderTasks() {
    var body = $('tasks-body');
    var count = $('task-count');
    if (!state.tasks) {
      count.textContent = '';
      body.innerHTML = state.tasksError ? errorBox('任务列表加载失败', state.tasksError) : emptyBox('正在加载任务…');
      return;
    }
    var rows = filteredTasks();
    count.textContent = '共 ' + state.tasks.length + ' 个' + (rows.length !== state.tasks.length ? '，筛选后 ' + rows.length + ' 个' : '');
    var stale = state.tasksError ? errorBox('最新数据加载失败，下面是上一次的结果', state.tasksError) : '';
    if (!state.tasks.length) { body.innerHTML = stale + emptyBox('还没有任何任务。员工提交报销后会显示在这里。'); return; }
    if (!rows.length) { body.innerHTML = stale + emptyBox('没有符合筛选条件的任务。'); return; }

    // 记住焦点和表格横向滚动位置，重绘后恢复
    var active = document.activeElement;
    var focusId = active && active.dataset && active.dataset.taskId && body.contains(active) ? active.dataset.taskId : null;
    var oldWrap = body.querySelector('.table-wrap');
    var scrollLeft = oldWrap ? oldWrap.scrollLeft : 0;

    body.innerHTML = stale +
      '<div class="table-wrap"><table class="table">' +
      '<caption class="muted" style="text-align:left;padding-bottom:8px;font-size:13px">点击任务编号查看轨迹、审计和检查点。</caption>' +
      '<thead><tr><th scope="col">任务编号</th><th scope="col">员工</th><th scope="col">租户</th><th scope="col">发票</th>' +
      '<th scope="col" class="num">金额</th><th scope="col">状态</th><th scope="col">审批人</th><th scope="col">财务记录号</th><th scope="col">更新时间</th></tr></thead>' +
      '<tbody>' + rows.map(function (t) {
        var sel = t.task_id === state.selectedId;
        return '<tr class="clickable' + (sel ? ' selected' : '') + '" data-task-id="' + esc(t.task_id) + '">' +
          '<td><button type="button" class="row-btn mono" data-task-id="' + esc(t.task_id) + '"' + (sel ? ' aria-current="true"' : '') + '>' + esc(t.task_id) + '</button></td>' +
          '<td>' + mono(t.employee_id) + '</td>' +
          '<td>' + mono(t.tenant_id) + '</td>' +
          '<td>' + mono(t.invoice_id) + '</td>' +
          '<td class="num">' + esc(AgentOS.money(t.amount)) + '</td>' +
          '<td>' + AgentOS.statusBadge(t.status) + '</td>' +
          '<td>' + mono(t.approver) + '</td>' +
          '<td>' + mono(t.record_id) + '</td>' +
          '<td>' + esc(AgentOS.time(t.updated_at)) + '</td></tr>';
      }).join('') + '</tbody></table></div>';

    var wrap = body.querySelector('.table-wrap');
    if (wrap) wrap.scrollLeft = scrollLeft;
    if (focusId) {
      var btns = body.querySelectorAll('button.row-btn');
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].dataset.taskId === focusId) { btns[i].focus({ preventScroll: true }); break; }
      }
    }
  }

  $('tasks-body').addEventListener('click', function (e) {
    var row = e.target.closest('tr[data-task-id]');
    if (!row) return;
    selectTask(row.dataset.taskId);
  });
  $('status-filter').addEventListener('change', renderTasks);
  $('text-filter').addEventListener('input', renderTasks);

  function selectTask(id) {
    state.selectedId = id;
    state.selectedUpdatedAt = null;
    renderTasks();
    loadDetail(id, true);
  }

  $('detail-close').addEventListener('click', function () {
    var id = state.selectedId;
    state.selectedId = null;
    state.detailSeq++;
    $('detail-card').hidden = true;
    renderTasks();
    var btns = $('tasks-body').querySelectorAll('button.row-btn');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].dataset.taskId === id) { btns[i].focus(); break; }
    }
  });

  /* ---------- 任务详情 ---------- */

  async function loadDetail(id, initial) {
    var seq = ++state.detailSeq;
    var card = $('detail-card');
    var body = $('detail-body');
    var rawOpen = !!body.querySelector('details[open]');
    card.hidden = false;
    $('detail-title').innerHTML = '任务详情 <span class="mono">' + esc(id) + '</span>';
    if (initial) {
      body.innerHTML = emptyBox('正在加载任务详情…');
      card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      $('detail-title').focus({ preventScroll: true });
    }
    var path = '/tasks/' + encodeURIComponent(id);
    var results = await Promise.all([
      AgentOS.api('GET', path).then(function (v) { return { ok: v }; }, function (e) { return { err: e }; }),
      AgentOS.api('GET', path + '/trace').then(function (v) { return { ok: v }; }, function (e) { return { err: e }; })
    ]);
    if (seq !== state.detailSeq) return; // 期间又点了别的任务
    var detail = results[0], trace = results[1];
    if (detail.ok && detail.ok.summary) state.selectedUpdatedAt = detail.ok.summary.updated_at;

    body.innerHTML =
      '<h3 class="section-title" style="margin-top:0">概要</h3>' +
      (detail.err ? errorBox('任务详情加载失败', detail.err) : summaryHtml(detail.ok)) +
      '<h3 class="section-title">执行轨迹</h3>' +
      (trace.err ? errorBox('轨迹加载失败', trace.err) : traceHtml(trace.ok.trace || [])) +
      '<div class="grid-2" style="margin-top:4px">' +
        '<div><h3 class="section-title">审计记录</h3>' + (trace.err ? errorBox('加载失败', trace.err) : auditHtml(trace.ok.audit || [])) + '</div>' +
        '<div><h3 class="section-title">检查点</h3>' + (trace.err ? errorBox('加载失败', trace.err) : checkpointHtml(trace.ok.checkpoints || [])) + '</div>' +
      '</div>' +
      (detail.ok ? '<details style="margin-top:18px"' + (rawOpen ? ' open' : '') + '><summary>原始 JSON（排查问题用）</summary><pre class="raw" id="raw-json"></pre></details>' : '');
    var pre = $('raw-json');
    if (pre) pre.textContent = JSON.stringify(detail.ok.task, null, 2);
  }

  function summaryHtml(d) {
    var s = d.summary || {};
    var t = d.task || {};
    var policy = t.policy || {};
    var cost = t.cost || null;
    return kv([
      ['状态', AgentOS.statusBadge(s.status || t.status)],
      ['员工 / 租户', mono(s.employee_id) + ' · ' + mono(s.tenant_id)],
      ['发票 / 金额', mono(s.invoice_id) + ' · ' + esc(AgentOS.money(s.amount))],
      ['停止原因', s.stop_reason ? labelWithRaw(REASON, s.stop_reason) : '<span class="muted">无（流程未被中止）</span>'],
      ['策略决定', labelWithRaw(DECISION, s.policy_decision)],
      ['策略理由', labelWithRaw(REASON, s.policy_reason)],
      ['策略版本', mono(policy.version)],
      ['策略引擎', labelWithRaw(POLICY_MODE, t.policy_mode)],
      ['审批', labelWithRaw(APPROVAL, s.approval_status) + (s.approver ? ' · ' + mono(s.approver) : '')],
      ['写入尝试次数', esc(num(t.attempts))],
      ['财务记录号', mono(s.record_id)],
      ['模型成本', cost
        ? mono(cost.model_profile) + ' · ' + labelWithRaw(COST_MODE, cost.mode) + ' · ' + esc(Number(cost.estimated_cost).toFixed(4)) + ' <span class="muted">（估算值，不是真实账单）</span>'
        : '<span class="muted">未调用模型</span>'],
      ['创建 / 更新', esc(AgentOS.time(s.created_at)) + ' → ' + esc(AgentOS.time(s.updated_at))]
    ]);
  }

  function traceHtml(spans) {
    if (!spans.length) return emptyBox('这个任务还没有执行轨迹。');
    var max = 0, total = 0, slowIdx = -1;
    spans.forEach(function (sp, i) {
      var ms = Number(sp.latency_ms) || 0;
      total += ms;
      if (ms > max) { max = ms; slowIdx = i; }
    });
    return '<div class="table-wrap"><table class="table">' +
      '<caption class="muted" style="text-align:left;padding-bottom:8px;font-size:13px">每一行是一个执行步骤，条形长度按本任务最慢的一步折算，标黄的是最慢一步。</caption>' +
      '<thead><tr><th scope="col">步骤</th><th scope="col">结果</th><th scope="col" class="num">耗时（毫秒）</th><th scope="col">相对耗时</th></tr></thead><tbody>' +
      spans.map(function (sp, i) {
        var ms = Number(sp.latency_ms) || 0;
        var pct = max ? Math.max(1, Math.round((ms / max) * 100)) : 0;
        var ok = sp.status === 'ok';
        return '<tr><td>' + mono(sp.node) + '</td>' +
          '<td><span class="badge ' + (ok ? 'ok' : 'danger') + '">' + esc(ok ? '成功' : sp.status === 'error' ? '出错' : sp.status) + '</span></td>' +
          '<td class="num">' + esc(ms.toFixed(3)) + '</td>' +
          '<td><span class="span-bar' + (i === slowIdx ? ' slowest' : '') + '" role="img" aria-label="' + esc('最慢一步的 ' + pct + '%') + '"><span style="width:' + pct + '%"></span></span></td></tr>';
      }).join('') +
      '</tbody><tfoot><tr><th scope="row" colspan="2">合计</th><td class="num"><strong>' + esc(total.toFixed(3)) + '</strong></td><td></td></tr></tfoot></table></div>';
  }

  function auditHtml(events) {
    if (!events.length) return emptyBox('暂无审计记录。');
    return '<ol class="timeline">' + events.map(function (ev) {
      return '<li><div>' + mono(ev.actor) + ' → ' + mono(ev.action) + ' → ' + labelWithRaw(AUDIT_DECISION, ev.decision) + '</div>' +
        '<div class="hint">' + esc(AgentOS.time(ev.timestamp)) + '</div></li>';
    }).join('') + '</ol>';
  }

  function checkpointHtml(cps) {
    if (!cps.length) return emptyBox('暂无检查点。');
    return '<ol class="timeline">' + cps.map(function (cp, i) {
      return '<li><span class="muted">' + (i + 1) + '.</span> ' + mono(cp.step) + ' ' + AgentOS.statusBadge(cp.status) + '</li>';
    }).join('') + '</ol>';
  }

  /* ---------- 注册表 ---------- */

  async function loadRegistry() {
    var body = $('registry-body');
    var reg;
    try {
      reg = await AgentOS.api('GET', '/admin/registry');
    } catch (err) {
      body.innerHTML = '<div class="card">' + errorBox('注册表加载失败', err) +
        '<button class="btn small" type="button" id="registry-retry" style="margin-top:12px">重新加载</button></div>';
      $('registry-retry').addEventListener('click', loadRegistry);
      return;
    }
    state.registryLoaded = true;
    var agents = reg.agents || [], tools = reg.tools || [], scenarios = reg.scenarios || [];

    function chips(list) {
      if (!list || !list.length) return '<span class="muted">—</span>';
      return '<span class="chips">' + list.map(function (x) { return '<span class="badge mono">' + esc(x) + '</span>'; }).join('') + '</span>';
    }

    var agentsHtml = agents.length
      ? '<div class="table-wrap"><table class="table"><thead><tr><th scope="col">Agent</th><th scope="col">名称</th><th scope="col">负责团队</th><th scope="col">可用工具</th><th scope="col">关联策略</th></tr></thead><tbody>' +
        agents.map(function (a) {
          return '<tr><td>' + mono(a.agent_id) + '</td><td>' + esc(a.title) + '</td><td>' + mono(a.owner) + '</td>' +
            '<td>' + chips(a.allowed_tools) + '</td><td>' + chips(a.policy_refs) + '</td></tr>';
        }).join('') + '</tbody></table></div>'
      : emptyBox('没有注册任何 Agent。');

    var toolsHtml = tools.length
      ? '<div class="table-wrap"><table class="table"><thead><tr><th scope="col">工具</th><th scope="col">需要的角色</th><th scope="col">风险</th><th scope="col">要求幂等</th></tr></thead><tbody>' +
        tools.map(function (t) {
          var r = RISK[t.risk];
          return '<tr><td>' + mono(t.tool_id) + '</td><td>' + chips(t.required_roles) + '</td>' +
            '<td>' + (r ? '<span class="badge ' + r[1] + '">' + esc(r[0]) + '</span>' : '<span class="badge muted">' + esc(t.risk) + '</span>') + '</td>' +
            '<td>' + (t.idempotency_required ? '是' : '<span class="muted">否</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>'
      : emptyBox('没有注册任何工具。');

    var matrixHtml = (agents.length && tools.length)
      ? '<div class="table-wrap"><table class="table matrix"><thead><tr><th scope="col">Agent \\ 工具</th>' +
        tools.map(function (t) { return '<th scope="col" class="mono">' + esc(t.tool_id) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        agents.map(function (a) {
          var allowed = a.allowed_tools || [];
          return '<tr><th scope="row" class="mono">' + esc(a.agent_id) + '</th>' + tools.map(function (t) {
            return allowed.indexOf(t.tool_id) !== -1
              ? '<td><span class="check" aria-label="可以调用">✓</span></td>'
              : '<td><span class="muted" aria-label="不可调用">·</span></td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>'
      : emptyBox('Agent 或工具为空，无法生成矩阵。');

    var scenarioHtml = scenarios.length
      ? '<div class="chips">' + scenarios.map(function (s) { return '<span class="badge mono">' + esc(s) + '</span>'; }).join('') + '</div>'
      : emptyBox('没有注册任何场景。');

    body.innerHTML =
      '<div class="card"><div class="card-head"><h2>谁可以调用什么</h2></div>' +
        '<p class="hint" style="margin-bottom:12px">行是 Agent，列是工具，打勾表示该 Agent 被授权调用这个工具。</p>' + matrixHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>Agent</h2><span class="muted">' + agents.length + ' 个</span></div>' + agentsHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>工具</h2><span class="muted">' + tools.length + ' 个</span></div>' + toolsHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>业务场景</h2></div>' +
        '<p class="hint" style="margin-bottom:12px">员工请求会按场景名分派给对应的 Agent。</p>' + scenarioHtml + '</div>';
  }

  /* ---------- 刷新 ---------- */

  async function refreshAll(manual) {
    if (state.refreshing) { if (manual) state.pending = manual; return; }
    state.refreshing = true;
    var btn = $('refresh-btn');
    btn.disabled = true;
    try {
      var ok = await Promise.all([loadStats(), loadWorker(), loadTasks()]);
      var allOk = ok.every(Boolean);
      $('last-updated').textContent = '上次更新 ' + nowText() + (allOk ? '' : '（部分数据加载失败）');
      if (manual === 'button' && state.registryLoaded) loadRegistry();
    } finally {
      state.refreshing = false;
      btn.disabled = false;
    }
    // 刷新期间又有人点了刷新或执行了 Worker：再刷一次，保证看到最新结果
    if (state.pending) { var again = state.pending; state.pending = null; refreshAll(again); }
  }

  function schedule() {
    clearInterval(state.timer);
    state.timer = null;
    if (!document.hidden) state.timer = setInterval(function () { refreshAll(false); }, REFRESH_MS);
  }

  $('refresh-btn').addEventListener('click', function () { refreshAll('button'); });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { clearInterval(state.timer); state.timer = null; }
    else { refreshAll(false); schedule(); }
  });

  refreshAll(false);
  schedule();
})();
