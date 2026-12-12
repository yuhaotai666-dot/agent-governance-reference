/* 审批中心：部门经理查看待审批报销、理解依据、批准或拒绝。接口见 docs/WEB_CONTRACT.md 第 4 节。 */
(function () {
  'use strict';

  var me = AgentOS.requireLogin(['manager']);
  if (!me) return;
  AgentOS.renderNav('approvals');

  var esc = AgentOS.esc;
  var REFRESH_MS = 10000;

  var DECISION = { approval_required: '需要审批', allow: '自动放行', deny: '拒绝' };
  var SOURCE = { 'invoice.read': '发票', 'sql.budget': '预算', 'expense-policy': '报销制度', 'travel-policy': '差旅制度' };
  var REASON = {
    'manager approval needed': '金额超过 500 元，需要部门经理审批',
    'low amount': '金额不超过 500 元，自动放行',
    'invoice invalid': '发票无效或金额对不上',
    'duplicate invoice': '这张发票已经报销过',
    'budget exceeded': '超出部门剩余预算',
    'missing approved policy evidence': '没有找到有效的报销制度依据',
    'approval rejected': '经理拒绝了这笔报销',
    'policy version changed': '报销制度版本已变化，需要重新提交',
    'approval binding missing': '没有找到与这份内容绑定的批准',
    'patch integrity mismatch': '报销内容校验不一致'
  };
  var ACTION = {
    create_task: '创建报销任务',
    authorize_reads: '检查读取权限',
    collect_evidence: '收集发票、预算和制度',
    analyze_evidence: '模型分析证据',
    draft_business_patch: '起草报销内容',
    policy_check: '按报销制度检查',
    request_approval: '经理审批',
    write_guard: '写入前复核',
    write_back_finance: '写入财务记录',
    idempotent_replay: '重复执行，返回原记录',
    preparation_error: '准备过程出错'
  };
  var OUTCOME = {
    created: '已创建', draft: '已起草', approved: '批准', rejected: '拒绝', written: '已写入',
    blocked: '已中止', 'returned original': '返回原记录',
    approval_required: '需要审批', allow: '自动放行', deny: '拒绝'
  };

  function label(map, value) {
    if (value === null || value === undefined || value === '') return '—';
    return Object.prototype.hasOwnProperty.call(map, value) ? map[value] : String(value);
  }
  function outcomeLabel(value) {
    if (Object.prototype.hasOwnProperty.call(OUTCOME, value)) return OUTCOME[value];
    return AgentOS.statusLabel(value);
  }
  /* 中文解释 + 原文（原文对排查有用，但放在次要位置） */
  function reasonHtml(reason) {
    if (!reason) return '<span class="muted">—</span>';
    if (Object.prototype.hasOwnProperty.call(REASON, reason)) {
      return esc(REASON[reason]) + ' <span class="muted mono">（' + esc(reason) + '）</span>';
    }
    return esc(reason);
  }

  var el = {
    refresh: document.getElementById('refresh'),
    lastAction: document.getElementById('last-action'),
    tabs: Array.prototype.slice.call(document.querySelectorAll('[role="tab"]')),
    panel: document.getElementById('list-panel'),
    count: document.getElementById('pending-count'),
    listStatus: document.getElementById('list-status'),
    listUpdated: document.getElementById('list-updated'),
    listBody: document.getElementById('list-body'),
    detail: document.getElementById('detail'),
    detailStatus: document.getElementById('detail-status')
  };

  var state = {
    tab: 'pending',
    lists: { pending: null, done: null },
    errors: { pending: null, done: null },
    sig: { pending: null, done: null },
    loading: false,
    selectedId: null,
    detail: null,
    detailError: null,
    detailLoading: false,
    busy: false,
    confirming: false,
    actionError: null
  };

  /* ---------- 列表 ---------- */

  async function fetchPending() {
    var rows = await AgentOS.api('GET', '/approvals/pending');
    state.lists.pending = rows || [];
    state.errors.pending = null;
  }
  async function fetchDone() {
    var rows = await AgentOS.api('GET', '/tasks');
    state.lists.done = (rows || []).filter(function (t) { return t.status !== 'waiting_approval'; });
    state.errors.done = null;
  }

  /* silent=true 用于自动刷新：失败时保留旧列表，只在角落提示 */
  async function loadLists(silent) {
    if (state.loading) { state.again = state.again || (silent ? 'silent' : 'loud'); return; }
    state.loading = true;
    var tab = state.tab;
    if (!silent) {
      el.refresh.disabled = true;
      if (!state.lists[tab]) renderList();
    }
    var jobs = [fetchPending().catch(function (e) { state.errors.pending = e; })];
    if (tab === 'done' || state.lists.done) jobs.push(fetchDone().catch(function (e) { state.errors.done = e; }));
    await Promise.all(jobs);
    state.loading = false;
    el.refresh.disabled = false;

    tab = state.tab;
    var err = state.errors[tab];
    if (err && silent && state.lists[tab]) {
      el.listUpdated.textContent = '自动刷新失败';
      el.listUpdated.title = err.message;
    } else {
      el.listUpdated.textContent = err ? '' : '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
      el.listUpdated.title = '';
    }
    renderCount();
    renderList();
    checkSelectedStillPending();

    // 加载期间又有人要求刷新（例如切换了标签页），补一次
    if (state.again) {
      var mode = state.again;
      state.again = null;
      await loadLists(mode === 'silent');
    }
  }

  function renderCount() {
    var rows = state.lists.pending;
    if (rows && rows.length) {
      el.count.hidden = false;
      el.count.textContent = rows.length;
    } else {
      el.count.hidden = true;
    }
  }

  function signature(rows) {
    return JSON.stringify(rows) + '|' + state.selectedId;
  }

  function renderList(force) {
    var tab = state.tab;
    var rows = state.lists[tab];
    var err = state.errors[tab];

    if (!rows && !err) {
      el.listBody.setAttribute('aria-busy', 'true');
      el.listBody.innerHTML = '<p class="empty">正在加载…</p>';
      el.listStatus.textContent = '正在加载…';
      state.sig[tab] = null;
      return;
    }
    el.listBody.setAttribute('aria-busy', 'false');

    if (err && !rows) {
      el.listStatus.textContent = '加载失败';
      el.listBody.innerHTML =
        '<div class="notice error" role="alert"><p>列表没有加载出来：' + esc(err.message) + '</p>' +
        '<p style="margin-top:8px"><button class="btn small" type="button" data-retry>重新加载</button></p></div>';
      el.listBody.querySelector('[data-retry]').addEventListener('click', function () { loadLists(false); });
      state.sig[tab] = null;
      return;
    }

    el.listStatus.textContent = tab === 'pending'
      ? (rows.length ? '共 ' + rows.length + ' 条等你处理' : '没有待处理')
      : '共 ' + rows.length + ' 条';

    // 数据和选中项都没变就不重绘，保留滚动位置和焦点
    var sig = signature(rows);
    if (!force && sig === state.sig[tab]) return;
    state.sig[tab] = sig;

    if (!rows.length) {
      el.listBody.innerHTML = tab === 'pending'
        ? '<div class="empty"><p>目前没有待审批的报销</p><p class="hint" style="margin-top:6px">员工提交超过 500 元的报销后，会出现在这里等你决定。500 元及以下的报销由系统自动放行，不需要审批。</p></div>'
        : '<div class="empty"><p>还没有已处理的报销</p><p class="hint" style="margin-top:6px">你批准或拒绝过的报销、以及系统自动放行的报销会列在这里。</p></div>';
      return;
    }

    var oldList = el.listBody.querySelector('.ap-list');
    var scrollTop = oldList ? oldList.scrollTop : 0;
    var active = document.activeElement;
    var focusedId = active && active.classList && active.classList.contains('ap-item') ? active.dataset.id : null;

    el.listBody.innerHTML = '<ul class="ap-list">' + rows.map(function (t) {
      return '<li>' + (tab === 'pending' ? pendingItem(t) : doneItem(t)) + '</li>';
    }).join('') + '</ul>';

    var list = el.listBody.querySelector('.ap-list');
    list.scrollTop = scrollTop;
    if (focusedId) {
      var again = findItem(focusedId);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function pendingItem(t) {
    var current = t.task_id === state.selectedId;
    return '<button type="button" class="ap-item" data-id="' + esc(t.task_id) + '" aria-current="' + current + '">' +
      '<span class="who">' + esc(t.employee_id) + '</span>' +
      '<span class="amt">' + esc(AgentOS.money(t.amount)) + '</span>' +
      '<span class="meta">发票 ' + esc(t.invoice_id) + ' · 提交于 ' + esc(AgentOS.time(t.created_at)) + '</span>' +
      '</button>';
  }
  function doneItem(t) {
    var current = t.task_id === state.selectedId;
    var who = t.approver ? '审批人 ' + t.approver : (t.policy_decision === 'allow' ? '自动放行' : '');
    var parts = [who, t.record_id ? '记录 ' + t.record_id : '', '更新于 ' + AgentOS.time(t.updated_at)].filter(Boolean);
    return '<button type="button" class="ap-item" data-id="' + esc(t.task_id) + '" aria-current="' + current + '">' +
      '<span class="who">' + esc(t.employee_id) + ' · ' + esc(AgentOS.money(t.amount)) + '</span>' +
      '<span class="amt">' + AgentOS.statusBadge(t.status) + '</span>' +
      '<span class="meta">发票 ' + esc(t.invoice_id) + ' · ' + esc(parts.join(' · ')) + '</span>' +
      '</button>';
  }

  function findItem(id) {
    var items = el.listBody.querySelectorAll('.ap-item');
    for (var i = 0; i < items.length; i++) if (items[i].dataset.id === id) return items[i];
    return null;
  }

  function markSelected() {
    el.listBody.querySelectorAll('.ap-item').forEach(function (b) {
      b.setAttribute('aria-current', String(b.dataset.id === state.selectedId));
    });
    state.sig[state.tab] = state.lists[state.tab] ? signature(state.lists[state.tab]) : null;
  }

  el.listBody.addEventListener('click', function (event) {
    var item = event.target.closest('.ap-item');
    if (item) select(item.dataset.id, true);
  });
  // 上下方向键在列表里移动
  el.listBody.addEventListener('keydown', function (event) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    var items = Array.prototype.slice.call(el.listBody.querySelectorAll('.ap-item'));
    var i = items.indexOf(document.activeElement);
    if (i === -1) return;
    event.preventDefault();
    var next = items[Math.max(0, Math.min(items.length - 1, i + (event.key === 'ArrowDown' ? 1 : -1)))];
    next.focus();
  });

  /* 当前选中的待审批项被别人处理掉了：重新加载详情，按钮会自动消失 */
  function checkSelectedStillPending() {
    if (!state.selectedId || !state.detail || state.busy) return;
    if (state.detail.summary.status !== 'waiting_approval' || !state.lists.pending) return;
    var still = state.lists.pending.some(function (t) { return t.task_id === state.selectedId; });
    if (!still) {
      showLastAction('warn', '你正在看的报销 ' + state.selectedId + ' 已经不在待审批列表里了，可能已被其他人处理。下面已更新为最新状态。');
      loadDetail(state.selectedId);
    }
  }

  /* ---------- 标签页 ---------- */

  function setTab(tab, focus) {
    if (tab === state.tab) return;
    state.tab = tab;
    el.tabs.forEach(function (t) {
      var on = t.dataset.tab === tab;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      if (on) {
        el.panel.setAttribute('aria-labelledby', t.id);
        if (focus) t.focus();
      }
    });
    state.sig[tab] = null;
    renderList();
    loadLists(!!state.lists[tab]);
  }
  el.tabs.forEach(function (t) {
    t.addEventListener('click', function () { setTab(t.dataset.tab, false); });
    t.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        setTab(state.tab === 'pending' ? 'done' : 'pending', true);
      }
    });
  });

  /* ---------- 详情 ---------- */

  function select(id, fromUser) {
    if (state.busy) return;
    state.selectedId = id;
    state.confirming = false;
    state.actionError = null;
    markSelected();
    loadDetail(id);
    if (fromUser && window.matchMedia('(max-width: 820px)').matches) {
      el.detail.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  async function loadDetail(id) {
    state.detailLoading = true;
    state.detailError = null;
    if (!state.detail || state.detail.summary.task_id !== id) {
      state.detail = null;
      renderDetail();
    }
    try {
      var data = await AgentOS.api('GET', '/tasks/' + encodeURIComponent(id));
      if (state.selectedId !== id) return;
      state.detail = data;
      el.detailStatus.textContent = '已显示报销 ' + id + ' 的详情';
    } catch (e) {
      if (state.selectedId !== id) return;
      state.detail = null;
      state.detailError = e;
    }
    state.detailLoading = false;
    renderDetail();
  }

  function renderDetail() {
    var d = el.detail;
    if (!state.selectedId) {
      d.setAttribute('aria-busy', 'false');
      d.innerHTML = '<p class="empty">从左边选一条报销，这里会显示详细情况。</p>';
      return;
    }
    if (state.detailError) {
      d.setAttribute('aria-busy', 'false');
      var msg = state.detailError.status === 404
        ? '找不到这条报销，或者你没有权限查看它。'
        : '详情没有加载出来：' + state.detailError.message;
      d.innerHTML = '<div class="notice error" role="alert"><p>' + esc(msg) + '</p>' +
        '<p style="margin-top:8px"><button class="btn small" type="button" data-retry>重新加载</button></p></div>';
      d.querySelector('[data-retry]').addEventListener('click', function () { loadDetail(state.selectedId); });
      return;
    }
    if (!state.detail) {
      d.setAttribute('aria-busy', 'true');
      d.innerHTML = '<p class="empty">正在加载详情…</p>';
      return;
    }
    d.setAttribute('aria-busy', 'false');

    var s = state.detail.summary;
    var task = state.detail.task || {};
    var req = task.request || {};
    var pending = s.status === 'waiting_approval';

    var html = '';
    html += '<div class="card-head"><h2>' + esc(req.employee_id || s.employee_id) + ' 的报销</h2>' +
      AgentOS.statusBadge(s.status) + '<span class="spacer"></span>' +
      '<span class="mono muted">' + esc(s.task_id) + '</span></div>';

    if (!pending) html += resultSection(s, task);

    // 1. 谁在申请什么
    html += '<div>' +
      '<p class="ap-ask">' + esc(req.employee_id || s.employee_id) + ' 申请报销 <span class="money">' +
        esc(AgentOS.money(req.amount !== undefined ? req.amount : s.amount)) + '</span></p>' +
      '<dl class="kv" style="margin-top:10px">' +
        '<dt>员工</dt><dd>' + esc(req.employee_id || s.employee_id) + '</dd>' +
        '<dt>发票</dt><dd>' + esc(req.invoice_id || s.invoice_id) + '</dd>' +
        '<dt>金额</dt><dd>' + esc(AgentOS.money(req.amount !== undefined ? req.amount : s.amount)) + '</dd>' +
        '<dt>提交时间</dt><dd>' + esc(AgentOS.time(s.created_at)) + '</dd>' +
      '</dl></div>';

    // 2. 为什么需要审批
    var policy = task.policy;
    html += '<div class="ap-section"><h3>' + (pending ? '为什么需要你审批' : '制度检查结果') + '</h3>';
    if (policy) {
      var kind = policy.decision === 'allow' ? 'ok' : policy.decision === 'deny' ? 'danger' : 'warn';
      html += '<dl class="kv">' +
        '<dt>检查结果</dt><dd><span class="badge ' + kind + '">' + esc(label(DECISION, policy.decision)) + '</span></dd>' +
        '<dt>原因</dt><dd>' + reasonHtml(policy.reason) + '</dd>' +
        '<dt>制度版本</dt><dd class="mono">' + esc(policy.version || '—') + '</dd>' +
      '</dl>';
    } else {
      html += '<p class="muted">这条报销没有走到制度检查这一步。</p>';
    }
    html += '</div>';

    // 3. 证据
    var refs = (task.patch && task.patch.evidence_refs) || [];
    html += '<div class="ap-section"><h3>Agent 收集到的证据</h3>';
    if (refs.length) {
      html += '<ul class="ap-evidence">' + refs.map(function (r) {
        return '<li>' +
          '<div class="row"><span class="src">' + esc(label(SOURCE, r.source)) + '</span>' +
            (r.version ? '<span class="badge muted">版本 ' + esc(r.version) + '</span>' : '') + '</div>' +
          '<div class="summary">' + esc(r.summary) + '</div>' +
          '<div class="uri mono">' + esc(r.uri) + '</div>' +
        '</li>';
      }).join('') + '</ul>';
    } else {
      html += '<p class="muted">没有收集到证据。</p>';
    }
    html += '</div>';

    // 4. 模型建议
    html += '<div class="ap-section"><div class="row" style="margin-bottom:8px"><h3>模型建议</h3>' +
      '<span class="badge info">仅供参考，不是决定</span></div>';
    if (task.advice) {
      html += '<div class="ap-advice">' + esc(task.advice) + '</div>';
      if (task.cost) {
        html += '<p class="hint" style="margin-top:6px">模型：' + esc(task.cost.model_profile) +
          ' · 预估成本 ' + esc(task.cost.estimated_cost) + '</p>';
      }
    } else {
      html += '<p class="muted">这次没有模型建议。</p>';
    }
    html += '<p class="hint" style="margin-top:6px">模型不会自己批准或写入任何东西，最终由你决定。</p></div>';

    // 5. 内容指纹
    var digest = task.patch_digest || (task.approval && task.approval.patch_digest) || '';
    html += '<div class="ap-section"><h3>内容指纹</h3>';
    if (digest) {
      html += '<p><span class="ap-digest" title="' + esc(digest) + '">' + esc(digest.slice(0, 12)) + '</span> ' +
        '批准只对上面这份内容生效：如果内容在批准后被改动，指纹就对不上，系统不会写入财务。</p>';
      if (task.approval && task.patch_digest && task.approval.patch_digest !== task.patch_digest) {
        html += '<p class="notice error" style="margin-top:8px">审批单上的指纹和当前内容不一致，这条报销不能被批准。</p>';
      }
    } else {
      html += '<p class="muted">这条报销还没有生成可审批的内容。</p>';
    }
    html += '</div>';

    // 6. 处理过程
    var audit = task.audit || [];
    html += '<div class="ap-section"><h3>处理过程</h3>';
    if (audit.length) {
      html += '<ol class="timeline">' + audit.map(function (a) {
        // 中间步骤记录的 created 只表示"继续往下走"
        var outcome = a.decision === 'created' && a.action !== 'create_task' ? '通过' : outcomeLabel(a.decision);
        return '<li><div><strong>' + esc(label(ACTION, a.action)) + '</strong> · ' + esc(outcome) + '</div>' +
          '<div class="step-actor">' + esc(a.actor) + ' · <span class="step-time">' + esc(AgentOS.time(a.timestamp)) + '</span></div></li>';
      }).join('') + '</ol>';
    } else {
      html += '<p class="muted">还没有记录。</p>';
    }
    html += '</div>';

    // 操作
    if (pending) html += actionsHtml();

    d.innerHTML = html;
    if (pending) bindActions();
  }

  function resultSection(s, task) {
    var text;
    if (s.status === 'queued') {
      text = (s.approver ? '已由 ' + s.approver + ' 批准。' : '金额较小，系统已自动放行。') +
        '现在排队等待后台程序写入财务记录，写好后会变成「已完成」。';
    } else if (s.status === 'completed') {
      text = '已写入财务记录。';
    } else if (s.status === 'denied') {
      text = '这笔报销没有通过，不会写入财务。';
    } else if (s.status === 'review_required') {
      text = '系统没能自动完成，需要人工复核。';
    } else {
      text = '当前状态：' + AgentOS.statusLabel(s.status) + '。';
    }
    var kind = s.status === 'denied' ? 'error' : s.status === 'review_required' ? 'warn' : '';
    var html = '<div class="notice ' + kind + '" style="margin-bottom:14px"><p>' + esc(text) + '</p>';
    html += '<dl class="kv" style="margin-top:8px">' +
      '<dt>审批人</dt><dd>' + esc(s.approver || (task.approval ? '—' : '不需要审批')) + '</dd>' +
      '<dt>财务记录</dt><dd class="mono">' + esc(s.record_id || '—') + '</dd>';
    if (s.stop_reason) html += '<dt>原因</dt><dd>' + reasonHtml(s.stop_reason) + '</dd>';
    html += '<dt>最后更新</dt><dd>' + esc(AgentOS.time(s.updated_at)) + '</dd></dl></div>';
    return html;
  }

  function actionsHtml() {
    var dis = state.busy ? ' disabled' : '';
    var html = '<div class="ap-actions">';
    html += '<div class="row">' +
      '<button class="btn primary" type="button" data-act="approve"' + dis + '>' + (state.busy === 'approved' ? '正在批准…' : '批准') + '</button>' +
      '<button class="btn danger" type="button" data-act="reject"' + dis + (state.confirming ? ' aria-expanded="true"' : ' aria-expanded="false"') + ' aria-controls="reject-confirm">拒绝</button>' +
      '</div>';
    html += '<p class="hint" style="margin-top:6px">批准后任务进入「排队执行」，由后台程序稍后写入财务记录。</p>';
    if (state.confirming) {
      html += '<div class="ap-confirm" id="reject-confirm" role="group" aria-label="确认拒绝">' +
        '<p>确定拒绝这笔报销吗？拒绝后不会写入财务，员工需要重新提交。</p>' +
        '<div class="row" style="margin-top:8px">' +
          '<button class="btn danger" type="button" data-act="confirm-reject"' + dis + '>' + (state.busy === 'rejected' ? '正在拒绝…' : '确认拒绝') + '</button>' +
          '<button class="btn ghost" type="button" data-act="cancel-reject"' + dis + '>取消</button>' +
        '</div></div>';
    }
    if (state.actionError) {
      html += '<p class="error-text" role="alert" style="margin-top:8px">' + esc(state.actionError) + '</p>';
    }
    return html + '</div>';
  }

  function bindActions() {
    el.detail.querySelectorAll('[data-act]').forEach(function (b) {
      b.addEventListener('click', function () {
        var act = b.dataset.act;
        if (act === 'approve') decide('approved');
        else if (act === 'reject') { state.confirming = true; state.actionError = null; renderDetail(); focusAct('confirm-reject'); }
        else if (act === 'cancel-reject') { state.confirming = false; renderDetail(); focusAct('reject'); }
        else if (act === 'confirm-reject') decide('rejected');
      });
    });
  }
  function focusAct(name) {
    var b = el.detail.querySelector('[data-act="' + name + '"]');
    if (b) b.focus();
  }

  /* ---------- 批准 / 拒绝 ---------- */

  async function decide(decision) {
    if (state.busy || !state.detail) return;
    var s = state.detail.summary;
    var id = s.task_id;
    state.busy = decision;
    state.actionError = null;
    renderDetail();
    try {
      await AgentOS.api('POST', '/tasks/' + encodeURIComponent(id) + '/approve', { decision: decision });
    } catch (e) {
      state.busy = false;
      if (e.status === 409) {
        state.confirming = false;
        AgentOS.toast('这条报销的状态已经变了，可能别人已经处理过。', 'error');
        showLastAction('warn', '报销 ' + id + ' 没能' + (decision === 'approved' ? '批准' : '拒绝') +
          '：它的状态已经变了（可能已经有人处理过）。列表已刷新，下面显示的是最新情况。');
        state.sig.pending = null;
        loadLists(false);
        loadDetail(id);
      } else {
        state.actionError = (e.status === 403 ? '没有权限执行这个操作：' : '操作没有成功：') + e.message;
        renderDetail();
      }
      return;
    }

    // 成功：从待审批列表移除并选中下一条
    state.busy = false;
    state.confirming = false;
    var list = state.lists.pending || [];
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].task_id === id) idx = i;
    if (idx !== -1) list.splice(idx, 1);
    state.lists.done = null;       // 已处理列表需要重新拉
    state.sig.pending = null;
    renderCount();

    var who = s.employee_id + ' · ' + AgentOS.money(s.amount);
    if (decision === 'approved') {
      AgentOS.toast('已批准，任务进入排队执行', 'ok');
      showLastAction('', '已批准报销 ' + id + '（' + who + '）。它现在处于「排队执行」：后台程序会在稍后写入财务记录，批准的这一刻还没有写入。可以在「已处理」里看它变成「已完成」。');
    } else {
      AgentOS.toast('已拒绝这笔报销', 'ok');
      showLastAction('', '已拒绝报销 ' + id + '（' + who + '）。它不会写入财务，员工会在工作台看到「已拒绝」。');
    }

    var next = list.length ? list[Math.min(Math.max(idx, 0), list.length - 1)] : null;
    if (state.tab === 'pending') {
      state.selectedId = null;
      renderList(true);
    }
    if (next && state.tab === 'pending') {
      select(next.task_id, false);
      var btn = findItem(next.task_id);
      if (btn) btn.focus();
    } else {
      state.selectedId = null;
      state.detail = null;
      el.detail.innerHTML = '<div class="empty"><p>待审批的报销都处理完了。</p>' +
        '<p class="hint" style="margin-top:6px">有新的报销提交时，列表会自动刷新。</p></div>';
      el.refresh.focus();
    }
  }

  function showLastAction(kind, text) {
    el.lastAction.innerHTML = '<div class="notice ' + kind + '"><p>' + esc(text) + '</p>' +
      '<button class="btn small ghost" type="button" aria-label="关闭这条提示">关闭</button></div>';
    el.lastAction.querySelector('button').addEventListener('click', function () { el.lastAction.innerHTML = ''; });
  }

  /* ---------- 刷新 ---------- */

  el.refresh.addEventListener('click', function () { loadLists(false); });

  setInterval(function () {
    if (document.hidden || state.busy) return;
    loadLists(true);
  }, REFRESH_MS);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && !state.busy) loadLists(true);
  });

  /* ---------- 启动 ---------- */

  (async function init() {
    await loadLists(false);
    var rows = state.lists.pending;
    if (!state.selectedId && rows && rows.length) select(rows[0].task_id, false);
  })();
})();
