/* 平台管理台：只读查看任务、轨迹、Worker 和注册表；唯一的写操作是手动触发一次 Worker。 */
(function () {
  'use strict';

  var me = AgentOS.requireLogin(['admin']);
  if (!me) return;
  AgentOS.renderNav('admin');

  var esc = AgentOS.esc;
  var t = AgentOS.t;   // t('中文', 'English')：按当前语言取文字
  var EN = AgentOS.lang() === 'en';
  var LOCALE = EN ? 'en-GB' : 'zh-CN';
  var REFRESH_MS = 10000;
  var STATUS_ORDER = ['created', 'waiting_approval', 'queued', 'review_required', 'denied', 'completed'];
  var STATUS_KIND = {
    created: 'muted', waiting_approval: 'warn', queued: 'info',
    denied: 'danger', review_required: 'warn', completed: 'ok'
  };
  var DECISION = {
    allow: t('自动放行', 'Auto-allowed'),
    deny: t('拒绝', 'Denied'),
    approval_required: t('需要审批', 'Approval required')
  };
  var APPROVAL = {
    pending: t('等待审批', 'Pending'),
    approved: t('已批准', 'Approved'),
    rejected: t('已驳回', 'Rejected')
  };
  var REASON = {
    'invoice invalid': t('发票无效', 'Invoice invalid'),
    'duplicate invoice': t('重复发票', 'Duplicate invoice'),
    'budget exceeded': t('超出预算', 'Budget exceeded'),
    'missing approved policy evidence': t('缺少已批准的制度依据', 'Missing approved policy evidence'),
    'manager approval needed': t('金额超过 500 元，需要经理审批', 'Amount over ¥500 needs manager approval'),
    'low amount': t('金额较小，自动放行', 'Small amount, auto-allowed'),
    'approval rejected': t('经理驳回了审批', 'Manager rejected the approval'),
    'OPA baseline mismatch': t('OPA 策略结果与基线不一致', 'OPA result does not match the baseline'),
    'OPA unavailable or invalid': t('OPA 策略服务不可用或返回无效', 'OPA policy service unavailable or returned an invalid result')
  };
  // 审计记录里的 decision 既可能是策略决定，也可能是任务状态或步骤结果
  var AUDIT_DECISION = {
    allow: DECISION.allow, deny: DECISION.deny, approval_required: DECISION.approval_required,
    created: t('已创建', 'Created'),
    waiting_approval: t('待审批', 'Waiting for approval'),
    queued: t('排队执行', 'Queued'),
    denied: t('已拒绝', 'Denied'),
    review_required: t('需人工复核', 'Needs review'),
    completed: t('已完成', 'Completed'),
    draft: t('已起草', 'Drafted'),
    approved: t('已批准', 'Approved'),
    rejected: t('已驳回', 'Rejected'),
    written: t('已写入', 'Written'),
    'returned original': t('返回原记录', 'Returned original record'),
    blocked: t('已阻断', 'Blocked')
  };
  var POLICY_MODE = {
    local: t('本地规则', 'Local rules'),
    opa: t('OPA 策略服务', 'OPA policy service')
  };
  var COST_MODE = {
    offline: t('离线模拟', 'Offline simulation'),
    litellm: t('真实模型调用', 'Real model call (LiteLLM)')
  };
  var RISK = {
    low: [t('低', 'Low'), 'ok'],
    medium: [t('中', 'Medium'), 'warn'],
    high: [t('高', 'High'), 'danger']
  };
  // 注册表返回的 Agent 名称是中文；英文模式下给这三个已知名称换成英文，其他的原样显示
  var AGENT_TITLE_EN = {
    '财务报销': 'Expense claims',
    '制度查询': 'Policy lookup',
    '预算分析': 'Budget analysis'
  };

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
  // 英文模式下说明本身就是英文，和原始值几乎一样，所以只显示说明，不重复打印
  function labelWithRaw(map, value) {
    if (value === null || value === undefined || value === '') return '<span class="muted">—</span>';
    if (Object.prototype.hasOwnProperty.call(map, value)) {
      if (EN) return esc(map[value]);
      return esc(map[value]) + ' <span class="mono muted">' + esc(value) + '</span>';
    }
    return '<span class="mono">' + esc(value) + '</span>';
  }
  function agentTitle(title) {
    if (EN && Object.prototype.hasOwnProperty.call(AGENT_TITLE_EN, title)) return AGENT_TITLE_EN[title];
    return title;
  }
  function mono(value) {
    if (value === null || value === undefined || value === '') return '<span class="muted">—</span>';
    return '<span class="mono">' + esc(value) + '</span>';
  }
  function num(value) {
    if (value === null || value === undefined || isNaN(Number(value))) return '—';
    return Number(value).toLocaleString(LOCALE);
  }
  function errorBox(prefix, err) {
    var message = err && err.message ? err.message : String(err);
    return '<p class="notice error" role="alert">' + esc(t('{prefix}：{message}', '{prefix}: {message}', { prefix: prefix, message: message })) + '</p>';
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
    return new Date().toLocaleTimeString(LOCALE, { hour12: false });
  }

  /* ---------- 标签页 ---------- */

  var TABS = ['overview', 'tasks', 'registry'];

  function selectTab(name, focus) {
    state.tab = name;
    TABS.forEach(function (key) {
      var tab = $('tab-' + key);
      var active = key === name;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
      $('panel-' + key).hidden = !active;
      if (active && focus) tab.focus();
    });
    if (name === 'registry' && !state.registryLoaded) loadRegistry();
  }

  TABS.forEach(function (key, i) {
    var tab = $('tab-' + key);
    tab.addEventListener('click', function () { selectTab(key, false); });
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
      body.innerHTML = errorBox(t('统计数据加载失败', 'Could not load stats'), err);
      bars.innerHTML = errorBox(t('加载失败', 'Could not load'), err);
      return false;
    }
    var b = stats.budget || {};
    var cost = Number(stats.estimated_model_cost);
    body.innerHTML =
      '<div class="metrics">' +
        metric(t('任务总数', 'Total tasks'), num(stats.total_tasks), t('所有租户、所有状态', 'All tenants, all statuses')) +
        metric(t('已写入财务记录', 'Finance records written'), num(stats.total_orders), t('财务系统中的记录条数', 'Records in the finance system')) +
        metric(t('已写入金额', 'Amount written'), AgentOS.money(stats.written_amount), t('全部财务记录合计', 'Sum of all finance records')) +
        metric(t('模型成本', 'Model cost'), isNaN(cost) ? '—' : cost.toFixed(4), t('估算值，不是真实账单', 'Estimate, not a real bill')) +
      '</div>' +
      '<h3 class="section-title">' + t('demo-company 预算', 'demo-company budget') + '</h3>' +
      '<div class="metrics">' +
        metric(t('预算总额', 'Total budget'), AgentOS.money(b.budget), '') +
        metric(t('已使用', 'Spent'), AgentOS.money(b.spent), t('{n} 笔已写入', '{n} written', { n: num(b.count) })) +
        metric(t('剩余', 'Remaining'), AgentOS.money(b.remaining), b.remaining < 0 ? t('已超出预算', 'Over budget') : '') +
      '</div>' +
      budgetBar(b);

    var counts = stats.tasks_by_status || {};
    var keys = sortedStatuses(Object.keys(counts).filter(function (k) { return Number(counts[k]) > 0; }));
    var total = keys.reduce(function (s, k) { return s + Number(counts[k]); }, 0);
    if (!keys.length) {
      bars.innerHTML = emptyBox(t('还没有任何任务。员工提交报销后会显示在这里。', 'No tasks yet. Claims appear here after employees submit them.'));
    } else {
      bars.innerHTML = '<ul class="bars">' + keys.map(function (k) {
        var n = Number(counts[k]);
        var pct = total ? Math.round((n / total) * 1000) / 10 : 0;
        var barLabel = t('{status} 占 {pct}%', '{status}: {pct}%', { status: AgentOS.statusLabel(k), pct: pct });
        return '<li class="bar-row">' +
          '<span>' + esc(AgentOS.statusLabel(k)) + '</span>' +
          '<span class="bar-track" role="img" aria-label="' + esc(barLabel) + '">' +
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
    return '<div class="bar-row budget-row">' +
      '<span class="muted">' + t('使用比例', 'Used') + '</span>' +
      '<span class="bar-track" role="img" aria-label="' + esc(t('预算已使用 {pct}%', '{pct}% of budget used', { pct: pct })) + '">' +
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
      body.innerHTML = errorBox(t('Worker 状态加载失败', 'Could not load worker status'), err);
      return false;
    }
    var interval = Number(w.interval);
    var on = !!w.enabled && interval > 0;
    body.innerHTML =
      kv([
        [t('状态', 'Status'), on
          ? '<span class="badge ok">' + t('后台运行中', 'Running in background') + '</span>'
          : '<span class="badge muted">' + t('未启用', 'Not enabled') + '</span>'],
        [t('执行间隔', 'Interval'), on ? esc(t('{n} 秒', '{n} s', { n: interval })) : '<span class="muted">—</span>'],
        [t('上次运行', 'Last run'), esc(AgentOS.time(w.last_run))],
        [t('已处理任务', 'Tasks processed'), esc(num(w.processed))],
        [t('最近错误', 'Last error'), w.last_error
          ? '<span class="error-text mono">' + esc(w.last_error) + '</span>'
          : '<span class="muted">' + t('无', 'None') + '</span>']
      ]) +
      (on ? '' : '<p class="notice warn" style="margin-top:12px">' + t(
        '后台 Worker 没有启动（间隔为 0）。"排队执行"的任务不会自动写入，只有点击"立即执行一次"时才会处理。',
        'The background worker is not running (interval is 0). Queued tasks are not written automatically. They are processed only when you click "Run once now".'
      ) + '</p>');
    return true;
  }

  var OUTCOME = {
    written: [t('已写入', 'Written'), 'ok'],
    replayed: [t('重复请求·返回原记录', 'Duplicate request, returned original record'), 'info'],
    denied: [t('写入前复核未通过', 'Failed the pre-write check'), 'danger']
  };

  function outcomeBadge(outcome) {
    var o = String(outcome || '');
    if (OUTCOME[o]) return '<span class="badge ' + OUTCOME[o][1] + '">' + esc(OUTCOME[o][0]) + '</span>';
    if (o.indexOf('error:') === 0) {
      return '<span class="badge danger">' + esc(t('出错：{error}', 'Error: {error}', { error: o.slice(6) })) + '</span>';
    }
    return '<span class="badge muted">' + esc(o || t('未知', 'Unknown')) + '</span>';
  }

  $('run-once-btn').addEventListener('click', async function () {
    var btn = this;
    var box = $('run-once-result');
    btn.disabled = true;
    btn.textContent = t('正在执行…', 'Running…');
    box.innerHTML = '';
    try {
      var res = await AgentOS.api('POST', '/admin/worker/run-once');
      var results = (res && res.results) || [];
      if (!results.length) {
        box.innerHTML = '<p class="notice" style="margin-top:12px">' + t('没有排队中的任务，本次什么都没做。', 'No queued tasks. Nothing was processed.') + '</p>';
      } else {
        // 英文要区分单复数
        var heading = results.length === 1
          ? t('本次处理了 {n} 个任务', 'Processed {n} task', { n: results.length })
          : t('本次处理了 {n} 个任务', 'Processed {n} tasks', { n: results.length });
        box.innerHTML = '<h3 class="section-title">' + esc(heading) + '</h3>' +
          '<ul class="outcomes">' + results.map(function (r) {
            return '<li>' + mono(r.task_id) + ' → ' + outcomeBadge(r.outcome) + '</li>';
          }).join('') + '</ul>';
      }
      AgentOS.toast(t('Worker 已执行一次', 'Worker ran once'), 'ok');
    } catch (err) {
      box.innerHTML = errorBox(t('执行失败', 'Run failed'), err);
    } finally {
      btn.disabled = false;
      btn.textContent = t('立即执行一次', 'Run once now');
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
      var cur = state.tasks.filter(function (task) { return task.task_id === state.selectedId; })[0];
      if (cur && cur.updated_at !== state.selectedUpdatedAt) loadDetail(state.selectedId, false);
    }
    return !state.tasksError;
  }

  function filteredTasks() {
    var status = $('status-filter').value;
    var q = $('text-filter').value.trim().toLowerCase();
    return (state.tasks || []).filter(function (task) {
      if (status && task.status !== status) return false;
      if (!q) return true;
      return [task.task_id, task.employee_id, task.invoice_id].some(function (v) {
        return String(v || '').toLowerCase().indexOf(q) !== -1;
      });
    });
  }

  function renderTasks() {
    var body = $('tasks-body');
    var count = $('task-count');
    if (!state.tasks) {
      count.textContent = '';
      body.innerHTML = state.tasksError
        ? errorBox(t('任务列表加载失败', 'Could not load tasks'), state.tasksError)
        : emptyBox(t('正在加载任务…', 'Loading tasks…'));
      return;
    }
    var rows = filteredTasks();
    var countVars = { n: state.tasks.length, m: rows.length };
    count.textContent = rows.length !== state.tasks.length
      ? t('共 {n} 个，筛选后 {m} 个', '{n} total, {m} shown', countVars)
      : t('共 {n} 个', '{n} total', countVars);
    var stale = state.tasksError
      ? errorBox(t('最新数据加载失败，下面是上一次的结果', 'Showing earlier results. Could not load the latest data'), state.tasksError)
      : '';
    if (!state.tasks.length) {
      body.innerHTML = stale + emptyBox(t('还没有任何任务。员工提交报销后会显示在这里。', 'No tasks yet. Claims appear here after employees submit them.'));
      return;
    }
    if (!rows.length) { body.innerHTML = stale + emptyBox(t('没有符合筛选条件的任务。', 'No tasks match the filters.')); return; }

    // 记住焦点和表格横向滚动位置，重绘后恢复
    var active = document.activeElement;
    var focusId = active && active.dataset && active.dataset.taskId && body.contains(active) ? active.dataset.taskId : null;
    var oldWrap = body.querySelector('.table-wrap');
    var scrollLeft = oldWrap ? oldWrap.scrollLeft : 0;

    body.innerHTML = stale +
      '<div class="table-wrap"><table class="table">' +
      '<caption class="muted" style="text-align:left;padding-bottom:8px;font-size:13px">' +
        t('点击任务编号查看轨迹、审计和检查点。', 'Select a task ID to see its execution trace, audit log and checkpoints.') + '</caption>' +
      '<thead><tr>' +
        '<th scope="col">' + t('任务编号', 'Task ID') + '</th>' +
        '<th scope="col">' + t('员工', 'Employee') + '</th>' +
        '<th scope="col">' + t('租户', 'Tenant') + '</th>' +
        '<th scope="col">' + t('发票', 'Invoice') + '</th>' +
        '<th scope="col" class="num">' + t('金额', 'Amount') + '</th>' +
        '<th scope="col">' + t('状态', 'Status') + '</th>' +
        '<th scope="col">' + t('审批人', 'Approver') + '</th>' +
        '<th scope="col">' + t('财务记录号', 'Finance record') + '</th>' +
        '<th scope="col">' + t('更新时间', 'Updated') + '</th>' +
      '</tr></thead>' +
      '<tbody>' + rows.map(function (task) {
        var sel = task.task_id === state.selectedId;
        return '<tr class="clickable' + (sel ? ' selected' : '') + '" data-task-id="' + esc(task.task_id) + '">' +
          '<td><button type="button" class="row-btn mono" data-task-id="' + esc(task.task_id) + '"' + (sel ? ' aria-current="true"' : '') + '>' + esc(task.task_id) + '</button></td>' +
          '<td>' + mono(task.employee_id) + '</td>' +
          '<td>' + mono(task.tenant_id) + '</td>' +
          '<td>' + mono(task.invoice_id) + '</td>' +
          '<td class="num">' + esc(AgentOS.money(task.amount)) + '</td>' +
          '<td>' + AgentOS.statusBadge(task.status) + '</td>' +
          '<td>' + mono(task.approver) + '</td>' +
          '<td>' + mono(task.record_id) + '</td>' +
          '<td>' + esc(AgentOS.time(task.updated_at)) + '</td></tr>';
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
    $('detail-title').innerHTML = t('任务详情', 'Task details') + ' <span class="mono">' + esc(id) + '</span>';
    if (initial) {
      body.innerHTML = emptyBox(t('正在加载任务详情…', 'Loading task details…'));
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

    var loadFailed = t('加载失败', 'Could not load');
    body.innerHTML =
      '<h3 class="section-title" style="margin-top:0">' + t('概要', 'Summary') + '</h3>' +
      (detail.err ? errorBox(t('任务详情加载失败', 'Could not load task details'), detail.err) : summaryHtml(detail.ok)) +
      '<h3 class="section-title">' + t('执行轨迹', 'Execution trace') + '</h3>' +
      (trace.err ? errorBox(t('轨迹加载失败', 'Could not load the execution trace'), trace.err) : traceHtml(trace.ok.trace || [])) +
      '<div class="grid-2" style="margin-top:4px">' +
        '<div><h3 class="section-title">' + t('审计记录', 'Audit log') + '</h3>' +
          (trace.err ? errorBox(loadFailed, trace.err) : auditHtml(trace.ok.audit || [])) + '</div>' +
        '<div><h3 class="section-title">' + t('检查点', 'Checkpoints') + '</h3>' +
          (trace.err ? errorBox(loadFailed, trace.err) : checkpointHtml(trace.ok.checkpoints || [])) + '</div>' +
      '</div>' +
      (detail.ok
        ? '<details style="margin-top:18px"' + (rawOpen ? ' open' : '') + '><summary>' + t('原始 JSON（排查问题用）', 'Raw JSON (for troubleshooting)') + '</summary>' +
          '<pre class="raw" id="raw-json"></pre></details>'
        : '');
    var pre = $('raw-json');
    if (pre) pre.textContent = JSON.stringify(detail.ok.task, null, 2);
  }

  function summaryHtml(d) {
    var s = d.summary || {};
    var task = d.task || {};
    var policy = task.policy || {};
    var cost = task.cost || null;
    return kv([
      [t('状态', 'Status'), AgentOS.statusBadge(s.status || task.status)],
      [t('员工 / 租户', 'Employee / tenant'), mono(s.employee_id) + ' · ' + mono(s.tenant_id)],
      [t('发票 / 金额', 'Invoice / amount'), mono(s.invoice_id) + ' · ' + esc(AgentOS.money(s.amount))],
      [t('停止原因', 'Stop reason'), s.stop_reason
        ? labelWithRaw(REASON, s.stop_reason)
        : '<span class="muted">' + t('无（流程未被中止）', 'None (the flow was not stopped)') + '</span>'],
      [t('策略决定', 'Policy decision'), labelWithRaw(DECISION, s.policy_decision)],
      [t('策略理由', 'Policy reason'), labelWithRaw(REASON, s.policy_reason)],
      [t('策略版本', 'Policy version'), mono(policy.version)],
      [t('策略引擎', 'Policy engine'), labelWithRaw(POLICY_MODE, task.policy_mode)],
      [t('审批', 'Approval'), labelWithRaw(APPROVAL, s.approval_status) + (s.approver ? ' · ' + mono(s.approver) : '')],
      [t('写入尝试次数', 'Write attempts'), esc(num(task.attempts))],
      [t('财务记录号', 'Finance record'), mono(s.record_id)],
      [t('模型成本', 'Model cost'), cost
        ? mono(cost.model_profile) + ' · ' + labelWithRaw(COST_MODE, cost.mode) + ' · ' + esc(Number(cost.estimated_cost).toFixed(4)) +
          ' <span class="muted">' + t('（估算值，不是真实账单）', '(estimate, not a real bill)') + '</span>'
        : '<span class="muted">' + t('未调用模型', 'No model call') + '</span>'],
      [t('创建 / 更新', 'Created / updated'), esc(AgentOS.time(s.created_at)) + ' → ' + esc(AgentOS.time(s.updated_at))]
    ]);
  }

  function traceHtml(spans) {
    if (!spans.length) return emptyBox(t('这个任务还没有执行轨迹。', 'This task has no execution trace yet.'));
    var max = 0, total = 0, slowIdx = -1;
    spans.forEach(function (sp, i) {
      var ms = Number(sp.latency_ms) || 0;
      total += ms;
      if (ms > max) { max = ms; slowIdx = i; }
    });
    return '<div class="table-wrap"><table class="table">' +
      '<caption class="muted" style="text-align:left;padding-bottom:8px;font-size:13px">' + t(
        '每一行是一个执行步骤，条形长度按本任务最慢的一步折算，标黄的是最慢一步。',
        'Each row is one step. Bar length is relative to the slowest step in this task, which is shown in yellow.'
      ) + '</caption>' +
      '<thead><tr>' +
        '<th scope="col">' + t('步骤', 'Step') + '</th>' +
        '<th scope="col">' + t('结果', 'Result') + '</th>' +
        '<th scope="col" class="num">' + t('耗时（毫秒）', 'Latency (ms)') + '</th>' +
        '<th scope="col">' + t('相对耗时', 'Relative latency') + '</th>' +
      '</tr></thead><tbody>' +
      spans.map(function (sp, i) {
        var ms = Number(sp.latency_ms) || 0;
        var pct = max ? Math.max(1, Math.round((ms / max) * 100)) : 0;
        var ok = sp.status === 'ok';
        var result = ok ? t('成功', 'OK') : sp.status === 'error' ? t('出错', 'Error') : sp.status;
        return '<tr><td>' + mono(sp.node) + '</td>' +
          '<td><span class="badge ' + (ok ? 'ok' : 'danger') + '">' + esc(result) + '</span></td>' +
          '<td class="num">' + esc(ms.toFixed(3)) + '</td>' +
          '<td><span class="span-bar' + (i === slowIdx ? ' slowest' : '') + '" role="img" aria-label="' +
            esc(t('最慢一步的 {pct}%', '{pct}% of the slowest step', { pct: pct })) + '"><span style="width:' + pct + '%"></span></span></td></tr>';
      }).join('') +
      '</tbody><tfoot><tr><th scope="row" colspan="2">' + t('合计', 'Total') + '</th>' +
        '<td class="num"><strong>' + esc(total.toFixed(3)) + '</strong></td><td></td></tr></tfoot></table></div>';
  }

  function auditHtml(events) {
    if (!events.length) return emptyBox(t('暂无审计记录。', 'No audit log yet.'));
    return '<ol class="timeline">' + events.map(function (ev) {
      return '<li><div>' + mono(ev.actor) + ' → ' + mono(ev.action) + ' → ' + labelWithRaw(AUDIT_DECISION, ev.decision) + '</div>' +
        '<div class="hint">' + esc(AgentOS.time(ev.timestamp)) + '</div></li>';
    }).join('') + '</ol>';
  }

  function checkpointHtml(cps) {
    if (!cps.length) return emptyBox(t('暂无检查点。', 'No checkpoints yet.'));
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
      body.innerHTML = '<div class="card">' + errorBox(t('注册表加载失败', 'Could not load the registry'), err) +
        '<button class="btn small" type="button" id="registry-retry" style="margin-top:12px">' + t('重新加载', 'Reload') + '</button></div>';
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
      ? '<div class="table-wrap"><table class="table"><thead><tr>' +
          '<th scope="col">Agent</th>' +
          '<th scope="col">' + t('名称', 'Name') + '</th>' +
          '<th scope="col">' + t('负责团队', 'Owner') + '</th>' +
          '<th scope="col">' + t('可用工具', 'Allowed tools') + '</th>' +
          '<th scope="col">' + t('关联策略', 'Policies') + '</th>' +
        '</tr></thead><tbody>' +
        agents.map(function (a) {
          return '<tr><td>' + mono(a.agent_id) + '</td><td>' + esc(agentTitle(a.title)) + '</td><td>' + mono(a.owner) + '</td>' +
            '<td>' + chips(a.allowed_tools) + '</td><td>' + chips(a.policy_refs) + '</td></tr>';
        }).join('') + '</tbody></table></div>'
      : emptyBox(t('没有注册任何 Agent。', 'No agents registered.'));

    var toolsHtml = tools.length
      ? '<div class="table-wrap"><table class="table"><thead><tr>' +
          '<th scope="col">' + t('工具', 'Tool') + '</th>' +
          '<th scope="col">' + t('需要的角色', 'Required roles') + '</th>' +
          '<th scope="col">' + t('风险', 'Risk') + '</th>' +
          '<th scope="col">' + t('要求幂等', 'Idempotency required') + '</th>' +
        '</tr></thead><tbody>' +
        tools.map(function (tool) {
          var r = RISK[tool.risk];
          return '<tr><td>' + mono(tool.tool_id) + '</td><td>' + chips(tool.required_roles) + '</td>' +
            '<td>' + (r ? '<span class="badge ' + r[1] + '">' + esc(r[0]) + '</span>' : '<span class="badge muted">' + esc(tool.risk) + '</span>') + '</td>' +
            '<td>' + (tool.idempotency_required ? t('是', 'Yes') : '<span class="muted">' + t('否', 'No') + '</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>'
      : emptyBox(t('没有注册任何工具。', 'No tools registered.'));

    var matrixHtml = (agents.length && tools.length)
      ? '<div class="table-wrap"><table class="table matrix"><thead><tr><th scope="col">' + t('Agent \\ 工具', 'Agent \\ tool') + '</th>' +
        tools.map(function (tool) { return '<th scope="col" class="mono">' + esc(tool.tool_id) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        agents.map(function (a) {
          var allowed = a.allowed_tools || [];
          return '<tr><th scope="row" class="mono">' + esc(a.agent_id) + '</th>' + tools.map(function (tool) {
            return allowed.indexOf(tool.tool_id) !== -1
              ? '<td><span class="check" aria-label="' + t('可以调用', 'Allowed') + '">✓</span></td>'
              : '<td><span class="muted" aria-label="' + t('不可调用', 'Not allowed') + '">·</span></td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>'
      : emptyBox(t('Agent 或工具为空，无法生成矩阵。', 'No agents or no tools, so there is no matrix to show.'));

    var scenarioHtml = scenarios.length
      ? '<div class="chips">' + scenarios.map(function (s) { return '<span class="badge mono">' + esc(s) + '</span>'; }).join('') + '</div>'
      : emptyBox(t('没有注册任何场景。', 'No scenarios registered.'));

    body.innerHTML =
      '<div class="card"><div class="card-head"><h2>' + t('谁可以调用什么', 'Who can call what') + '</h2></div>' +
        '<p class="hint" style="margin-bottom:12px">' + t(
          '行是 Agent，列是工具，打勾表示该 Agent 被授权调用这个工具。',
          'Rows are agents and columns are tools. A check mark means the agent is allowed to call that tool.'
        ) + '</p>' + matrixHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>' + t('Agent', 'Agents') + '</h2>' +
        '<span class="muted">' + t('{n} 个', '{n} total', { n: agents.length }) + '</span></div>' + agentsHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>' + t('工具', 'Tools') + '</h2>' +
        '<span class="muted">' + t('{n} 个', '{n} total', { n: tools.length }) + '</span></div>' + toolsHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>' + t('业务场景', 'Scenarios') + '</h2></div>' +
        '<p class="hint" style="margin-bottom:12px">' + t('员工请求会按场景名分派给对应的 Agent。', 'Employee requests are routed to an agent by scenario name.') + '</p>' +
        scenarioHtml + '</div>';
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
      $('last-updated').textContent = allOk
        ? t('上次更新 {time}', 'Updated {time}', { time: nowText() })
        : t('上次更新 {time}（部分数据加载失败）', 'Updated {time} (some data failed to load)', { time: nowText() });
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
