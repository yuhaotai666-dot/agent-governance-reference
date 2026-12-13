/* 审批中心：部门经理查看待审批报销、理解依据、批准或拒绝。接口见 docs/WEB_CONTRACT.md 第 4 节。 */
(function () {
  'use strict';

  var me = AgentOS.requireLogin(['manager']);
  if (!me) return;
  AgentOS.renderNav('approvals');

  var esc = AgentOS.esc;
  var t = AgentOS.t;   // t('中文', 'English')：按当前语言取一个
  var REFRESH_MS = 10000;

  var DECISION = {
    approval_required: t('需要审批', 'Needs approval'),
    allow: t('自动放行', 'Auto-allowed'),
    deny: t('拒绝', 'Denied')
  };
  var SOURCE = {
    'invoice.read': t('发票', 'Invoice'),
    'sql.budget': t('预算', 'Budget'),
    'expense-policy': t('报销制度', 'Expense policy'),
    'travel-policy': t('差旅制度', 'Travel policy')
  };
  var REASON = {
    'manager approval needed': t('金额超过 500 元，需要部门经理审批', 'The amount is over ¥500, so a manager must approve it'),
    'low amount': t('金额不超过 500 元，自动放行', 'The amount is ¥500 or less, so it was auto-allowed'),
    'invoice invalid': t('发票无效或金额对不上', 'The invoice is invalid or its amount doesn’t match'),
    'duplicate invoice': t('这张发票已经报销过', 'This invoice has already been claimed'),
    'budget exceeded': t('超出部门剩余预算', 'The claim is more than the department’s remaining budget'),
    'missing approved policy evidence': t('没有找到有效的报销制度依据', 'No valid expense policy was found to support this claim'),
    'approval rejected': t('经理拒绝了这笔报销', 'The manager rejected this claim'),
    'policy version changed': t('报销制度版本已变化，需要重新提交', 'The expense policy has changed, so the claim must be submitted again'),
    'approval binding missing': t('没有找到与这份内容绑定的批准', 'No approval was found for this exact content'),
    'patch integrity mismatch': t('报销内容校验不一致', 'The claim content failed its integrity check')
  };
  var ACTION = {
    create_task: t('创建报销任务', 'Create claim'),
    authorize_reads: t('检查读取权限', 'Check read permissions'),
    collect_evidence: t('收集发票、预算和制度', 'Collect invoice, budget and policy'),
    analyze_evidence: t('模型分析证据', 'Model reviews evidence'),
    draft_business_patch: t('起草报销内容', 'Draft claim'),
    policy_check: t('按报销制度检查', 'Check against expense policy'),
    request_approval: t('经理审批', 'Manager approval'),
    write_guard: t('写入前复核', 'Check before writing'),
    write_back_finance: t('写入财务记录', 'Write finance record'),
    idempotent_replay: t('重复执行，返回原记录', 'Repeat run, original record returned'),
    preparation_error: t('准备过程出错', 'Preparation error')
  };
  var OUTCOME = {
    created: t('已创建', 'Created'),
    draft: t('已起草', 'Drafted'),
    approved: t('批准', 'Approved'),
    rejected: t('拒绝', 'Rejected'),
    written: t('已写入', 'Written'),
    blocked: t('已中止', 'Stopped'),
    'returned original': t('返回原记录', 'Original returned'),
    approval_required: t('需要审批', 'Needs approval'),
    allow: t('自动放行', 'Auto-allowed'),
    deny: t('拒绝', 'Denied')
  };

  function label(map, value) {
    if (value === null || value === undefined || value === '') return '—';
    return Object.prototype.hasOwnProperty.call(map, value) ? map[value] : String(value);
  }
  function outcomeLabel(value) {
    if (Object.prototype.hasOwnProperty.call(OUTCOME, value)) return OUTCOME[value];
    return AgentOS.statusLabel(value);
  }
  /* 中文解释 + 原文（原文对排查有用，但放在次要位置）。
     英文模式下解释本身就是英文，原文只是重复，所以不再显示。 */
  function reasonHtml(reason) {
    if (!reason) return '<span class="muted">—</span>';
    if (Object.prototype.hasOwnProperty.call(REASON, reason)) {
      if (AgentOS.lang() === 'en') return esc(REASON[reason]);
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
    state.lists.done = (rows || []).filter(function (task) { return task.status !== 'waiting_approval'; });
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
      el.listUpdated.textContent = t('自动刷新失败', 'Auto-refresh failed');
      el.listUpdated.title = err.message;
    } else {
      var now = new Date().toLocaleTimeString(AgentOS.lang() === 'en' ? 'en-GB' : 'zh-CN', { hour12: false });
      el.listUpdated.textContent = err ? '' : t('更新于 {time}', 'Updated {time}', { time: now });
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
      el.listBody.innerHTML = '<p class="empty">' + esc(t('正在加载…', 'Loading…')) + '</p>';
      el.listStatus.textContent = t('正在加载…', 'Loading…');
      state.sig[tab] = null;
      return;
    }
    el.listBody.setAttribute('aria-busy', 'false');

    if (err && !rows) {
      el.listStatus.textContent = t('加载失败', 'Couldn’t load');
      el.listBody.innerHTML =
        '<div class="notice error" role="alert"><p>' +
          esc(t('列表没有加载出来：{msg}', 'The list didn’t load: {msg}', { msg: err.message })) + '</p>' +
        '<p style="margin-top:8px"><button class="btn small" type="button" data-retry>' +
          esc(t('重新加载', 'Try again')) + '</button></p></div>';
      el.listBody.querySelector('[data-retry]').addEventListener('click', function () { loadLists(false); });
      state.sig[tab] = null;
      return;
    }

    // 英文要区分单复数：1 claim / 2 claims
    var n = rows.length;
    el.listStatus.textContent = tab === 'pending'
      ? (n ? t('共 {n} 条等你处理', '{n} waiting for you', { n: n }) : t('没有待处理', 'Nothing waiting'))
      : t('共 {n} 条', n === 1 ? '{n} claim' : '{n} claims', { n: n });

    // 数据和选中项都没变就不重绘，保留滚动位置和焦点
    var sig = signature(rows);
    if (!force && sig === state.sig[tab]) return;
    state.sig[tab] = sig;

    if (!rows.length) {
      var emptyTitle = tab === 'pending'
        ? t('目前没有待审批的报销', 'No claims are waiting for approval')
        : t('还没有已处理的报销', 'No decided claims yet');
      var emptyHint = tab === 'pending'
        ? t('员工提交超过 500 元的报销后，会出现在这里等你决定。500 元及以下的报销由系统自动放行，不需要审批。',
            'When an employee submits a claim over ¥500, it appears here for you to decide. Claims of ¥500 or less are auto-allowed and don’t need approval.')
        : t('你批准或拒绝过的报销、以及系统自动放行的报销会列在这里。',
            'Claims you approved or rejected, and claims that were auto-allowed, are listed here.');
      el.listBody.innerHTML = '<div class="empty"><p>' + esc(emptyTitle) + '</p>' +
        '<p class="hint" style="margin-top:6px">' + esc(emptyHint) + '</p></div>';
      return;
    }

    var oldList = el.listBody.querySelector('.ap-list');
    var scrollTop = oldList ? oldList.scrollTop : 0;
    var active = document.activeElement;
    var focusedId = active && active.classList && active.classList.contains('ap-item') ? active.dataset.id : null;

    el.listBody.innerHTML = '<ul class="ap-list">' + rows.map(function (task) {
      return '<li>' + (tab === 'pending' ? pendingItem(task) : doneItem(task)) + '</li>';
    }).join('') + '</ul>';

    var list = el.listBody.querySelector('.ap-list');
    list.scrollTop = scrollTop;
    if (focusedId) {
      var again = findItem(focusedId);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function pendingItem(task) {
    var current = task.task_id === state.selectedId;
    var meta = t('发票 {invoice} · 提交于 {time}', 'Invoice {invoice} · Submitted {time}', {
      invoice: task.invoice_id,
      time: AgentOS.time(task.created_at)
    });
    return '<button type="button" class="ap-item" data-id="' + esc(task.task_id) + '" aria-current="' + current + '">' +
      '<span class="who">' + esc(task.employee_id) + '</span>' +
      '<span class="amt">' + esc(AgentOS.money(task.amount)) + '</span>' +
      '<span class="meta">' + esc(meta) + '</span>' +
      '</button>';
  }
  function doneItem(task) {
    var current = task.task_id === state.selectedId;
    var who = task.approver
      ? t('审批人 {name}', 'Approver {name}', { name: task.approver })
      : (task.policy_decision === 'allow' ? t('自动放行', 'Auto-allowed') : '');
    var parts = [
      t('发票 {invoice}', 'Invoice {invoice}', { invoice: task.invoice_id }),
      who,
      task.record_id ? t('记录 {id}', 'Record {id}', { id: task.record_id }) : '',
      t('更新于 {time}', 'Updated {time}', { time: AgentOS.time(task.updated_at) })
    ].filter(Boolean);
    return '<button type="button" class="ap-item" data-id="' + esc(task.task_id) + '" aria-current="' + current + '">' +
      '<span class="who">' + esc(task.employee_id) + ' · ' + esc(AgentOS.money(task.amount)) + '</span>' +
      '<span class="amt">' + AgentOS.statusBadge(task.status) + '</span>' +
      '<span class="meta">' + esc(parts.join(' · ')) + '</span>' +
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
    var still = state.lists.pending.some(function (task) { return task.task_id === state.selectedId; });
    if (!still) {
      showLastAction('warn', t(
        '你正在看的报销 {id} 已经不在待审批列表里了，可能已被其他人处理。下面已更新为最新状态。',
        'Claim {id} is no longer waiting for approval. Someone else may have decided it. The details below are now up to date.',
        { id: state.selectedId }
      ));
      loadDetail(state.selectedId);
    }
  }

  /* ---------- 标签页 ---------- */

  function setTab(tab, focus) {
    if (tab === state.tab) return;
    state.tab = tab;
    el.tabs.forEach(function (tabBtn) {
      var on = tabBtn.dataset.tab === tab;
      tabBtn.classList.toggle('active', on);
      tabBtn.setAttribute('aria-selected', String(on));
      tabBtn.tabIndex = on ? 0 : -1;
      if (on) {
        el.panel.setAttribute('aria-labelledby', tabBtn.id);
        if (focus) tabBtn.focus();
      }
    });
    state.sig[tab] = null;
    renderList();
    loadLists(!!state.lists[tab]);
  }
  el.tabs.forEach(function (tabBtn) {
    tabBtn.addEventListener('click', function () { setTab(tabBtn.dataset.tab, false); });
    tabBtn.addEventListener('keydown', function (event) {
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
      el.detailStatus.textContent = t('已显示报销 {id} 的详情', 'Showing details for claim {id}', { id: id });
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
      d.innerHTML = '<p class="empty">' +
        esc(t('从左边选一条报销，这里会显示详细情况。', 'Select a claim from the list to see its details here.')) + '</p>';
      return;
    }
    if (state.detailError) {
      d.setAttribute('aria-busy', 'false');
      var msg = state.detailError.status === 404
        ? t('找不到这条报销，或者你没有权限查看它。', 'This claim wasn’t found, or you don’t have permission to view it.')
        : t('详情没有加载出来：{msg}', 'The details didn’t load: {msg}', { msg: state.detailError.message });
      d.innerHTML = '<div class="notice error" role="alert"><p>' + esc(msg) + '</p>' +
        '<p style="margin-top:8px"><button class="btn small" type="button" data-retry>' +
          esc(t('重新加载', 'Try again')) + '</button></p></div>';
      d.querySelector('[data-retry]').addEventListener('click', function () { loadDetail(state.selectedId); });
      return;
    }
    if (!state.detail) {
      d.setAttribute('aria-busy', 'true');
      d.innerHTML = '<p class="empty">' + esc(t('正在加载详情…', 'Loading details…')) + '</p>';
      return;
    }
    d.setAttribute('aria-busy', 'false');

    var s = state.detail.summary;
    var task = state.detail.task || {};
    var req = task.request || {};
    var pending = s.status === 'waiting_approval';

    var who = req.employee_id || s.employee_id;
    var amount = AgentOS.money(req.amount !== undefined ? req.amount : s.amount);

    var html = '';
    html += '<div class="card-head"><h2>' + esc(t('{name} 的报销', 'Claim from {name}', { name: who })) + '</h2>' +
      AgentOS.statusBadge(s.status) + '<span class="spacer"></span>' +
      '<span class="mono muted">' + esc(s.task_id) + '</span></div>';

    if (!pending) html += resultSection(s, task);

    // 1. 谁在申请什么（金额要单独加样式，所以这里填的是已转义的 HTML）
    html += '<div>' +
      '<p class="ap-ask">' + t('{name} 申请报销 {amount}', '{name} is claiming {amount}', {
        name: esc(who),
        amount: '<span class="money">' + esc(amount) + '</span>'
      }) + '</p>' +
      '<dl class="kv" style="margin-top:10px">' +
        '<dt>' + esc(t('员工', 'Employee')) + '</dt><dd>' + esc(who) + '</dd>' +
        '<dt>' + esc(t('发票', 'Invoice')) + '</dt><dd>' + esc(req.invoice_id || s.invoice_id) + '</dd>' +
        '<dt>' + esc(t('金额', 'Amount')) + '</dt><dd>' + esc(amount) + '</dd>' +
        '<dt>' + esc(t('提交时间', 'Submitted')) + '</dt><dd>' + esc(AgentOS.time(s.created_at)) + '</dd>' +
      '</dl></div>';

    // 2. 为什么需要审批
    var policy = task.policy;
    html += '<div class="ap-section"><h3>' +
      esc(pending ? t('为什么需要你审批', 'Why this needs your approval') : t('制度检查结果', 'Policy check result')) + '</h3>';
    if (policy) {
      var kind = policy.decision === 'allow' ? 'ok' : policy.decision === 'deny' ? 'danger' : 'warn';
      html += '<dl class="kv">' +
        '<dt>' + esc(t('检查结果', 'Result')) + '</dt><dd><span class="badge ' + kind + '">' + esc(label(DECISION, policy.decision)) + '</span></dd>' +
        '<dt>' + esc(t('原因', 'Reason')) + '</dt><dd>' + reasonHtml(policy.reason) + '</dd>' +
        '<dt>' + esc(t('制度版本', 'Policy version')) + '</dt><dd class="mono">' + esc(policy.version || '—') + '</dd>' +
      '</dl>';
    } else {
      html += '<p class="muted">' + esc(t('这条报销没有走到制度检查这一步。', 'This claim didn’t reach the policy check.')) + '</p>';
    }
    html += '</div>';

    // 3. 证据
    var refs = (task.patch && task.patch.evidence_refs) || [];
    html += '<div class="ap-section"><h3>' + esc(t('Agent 收集到的证据', 'Evidence the agent collected')) + '</h3>';
    if (refs.length) {
      html += '<ul class="ap-evidence">' + refs.map(function (r) {
        return '<li>' +
          '<div class="row"><span class="src">' + esc(label(SOURCE, r.source)) + '</span>' +
            (r.version ? '<span class="badge muted">' + esc(t('版本 {v}', 'Version {v}', { v: r.version })) + '</span>' : '') + '</div>' +
          '<div class="summary">' + esc(AgentOS.evidenceSummary(r)) + '</div>' +
          '<div class="uri mono">' + esc(r.uri) + '</div>' +
        '</li>';
      }).join('') + '</ul>';
    } else {
      html += '<p class="muted">' + esc(t('没有收集到证据。', 'No evidence was collected.')) + '</p>';
    }
    html += '</div>';

    // 4. 模型建议
    html += '<div class="ap-section"><div class="row" style="margin-bottom:8px"><h3>' + esc(t('模型建议', 'Model advice')) + '</h3>' +
      '<span class="badge info">' + esc(t('仅供参考，不是决定', 'For reference only, not a decision')) + '</span></div>';
    if (task.advice) {
      html += '<div class="ap-advice">' + esc(task.advice) + '</div>';
      if (task.cost) {
        html += '<p class="hint" style="margin-top:6px">' + esc(t('模型：{model} · 预估成本 {cost}', 'Model: {model} · Estimated cost {cost}', {
          model: task.cost.model_profile,
          cost: task.cost.estimated_cost
        })) + '</p>';
      }
    } else {
      html += '<p class="muted">' + esc(t('这次没有模型建议。', 'No model advice this time.')) + '</p>';
    }
    html += '<p class="hint" style="margin-top:6px">' +
      esc(t('模型不会自己批准或写入任何东西，最终由你决定。', 'The model can’t approve or write anything on its own. You make the final decision.')) + '</p></div>';

    // 5. 内容指纹
    var digest = task.patch_digest || (task.approval && task.approval.patch_digest) || '';
    html += '<div class="ap-section"><h3>' + esc(t('内容指纹', 'Content fingerprint')) + '</h3>';
    if (digest) {
      html += '<p><span class="ap-digest" title="' + esc(digest) + '">' + esc(digest.slice(0, 12)) + '</span> ' +
        esc(t('批准只对上面这份内容生效：如果内容在批准后被改动，指纹就对不上，系统不会写入财务。',
          'Your approval covers only this exact content. If the content changes after you approve, the fingerprint won’t match and nothing is written to finance.')) + '</p>';
      if (task.approval && task.patch_digest && task.approval.patch_digest !== task.patch_digest) {
        html += '<p class="notice error" style="margin-top:8px">' +
          esc(t('审批单上的指纹和当前内容不一致，这条报销不能被批准。',
            'The fingerprint on the approval doesn’t match the current content, so this claim can’t be approved.')) + '</p>';
      }
    } else {
      html += '<p class="muted">' + esc(t('这条报销还没有生成可审批的内容。', 'This claim has no content ready for approval yet.')) + '</p>';
    }
    html += '</div>';

    // 6. 处理过程
    var audit = task.audit || [];
    html += '<div class="ap-section"><h3>' + esc(t('处理过程', 'History')) + '</h3>';
    if (audit.length) {
      html += '<ol class="timeline">' + audit.map(function (a) {
        // 中间步骤记录的 created 只表示"继续往下走"
        var outcome = a.decision === 'created' && a.action !== 'create_task' ? t('通过', 'Passed') : outcomeLabel(a.decision);
        return '<li><div><strong>' + esc(label(ACTION, a.action)) + '</strong> · ' + esc(outcome) + '</div>' +
          '<div class="step-actor">' + esc(a.actor) + ' · <span class="step-time">' + esc(AgentOS.time(a.timestamp)) + '</span></div></li>';
      }).join('') + '</ol>';
    } else {
      html += '<p class="muted">' + esc(t('还没有记录。', 'No entries yet.')) + '</p>';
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
      text = s.approver
        ? t('已由 {name} 批准。现在排队等待后台程序写入财务记录，写好后会变成「已完成」。',
            'Approved by {name}. It’s queued for the background worker to write the finance record, then it changes to “Completed”.',
            { name: s.approver })
        : t('金额较小，系统已自动放行。现在排队等待后台程序写入财务记录，写好后会变成「已完成」。',
            'The amount is small, so it was auto-allowed. It’s queued for the background worker to write the finance record, then it changes to “Completed”.');
    } else if (s.status === 'completed') {
      text = t('已写入财务记录。', 'The finance record has been written.');
    } else if (s.status === 'denied') {
      text = t('这笔报销没有通过，不会写入财务。', 'This claim didn’t go through. Nothing will be written to finance.');
    } else if (s.status === 'review_required') {
      text = t('系统没能自动完成，需要人工复核。', 'The system couldn’t finish this claim on its own. It needs review.');
    } else {
      text = t('当前状态：{status}。', 'Current status: {status}.', { status: AgentOS.statusLabel(s.status) });
    }
    var kind = s.status === 'denied' ? 'error' : s.status === 'review_required' ? 'warn' : '';
    var html = '<div class="notice ' + kind + '" style="margin-bottom:14px"><p>' + esc(text) + '</p>';
    html += '<dl class="kv" style="margin-top:8px">' +
      '<dt>' + esc(t('审批人', 'Approver')) + '</dt><dd>' + esc(s.approver || (task.approval ? '—' : t('不需要审批', 'Not required'))) + '</dd>' +
      '<dt>' + esc(t('财务记录', 'Finance record')) + '</dt><dd class="mono">' + esc(s.record_id || '—') + '</dd>';
    if (s.stop_reason) html += '<dt>' + esc(t('原因', 'Reason')) + '</dt><dd>' + reasonHtml(s.stop_reason) + '</dd>';
    html += '<dt>' + esc(t('最后更新', 'Last updated')) + '</dt><dd>' + esc(AgentOS.time(s.updated_at)) + '</dd></dl></div>';
    return html;
  }

  function actionsHtml() {
    var dis = state.busy ? ' disabled' : '';
    var html = '<div class="ap-actions">';
    html += '<div class="row">' +
      '<button class="btn primary" type="button" data-act="approve"' + dis + '>' +
        esc(state.busy === 'approved' ? t('正在批准…', 'Approving…') : t('批准', 'Approve')) + '</button>' +
      '<button class="btn danger" type="button" data-act="reject"' + dis + (state.confirming ? ' aria-expanded="true"' : ' aria-expanded="false"') + ' aria-controls="reject-confirm">' +
        esc(t('拒绝', 'Reject')) + '</button>' +
      '</div>';
    html += '<p class="hint" style="margin-top:6px">' +
      esc(t('批准后任务进入「排队执行」，由后台程序稍后写入财务记录。',
        'Once approved, the claim is “Queued” and the background worker writes the finance record shortly after.')) + '</p>';
    if (state.confirming) {
      html += '<div class="ap-confirm" id="reject-confirm" role="group" aria-label="' + esc(t('确认拒绝', 'Confirm rejection')) + '">' +
        '<p>' + esc(t('确定拒绝这笔报销吗？拒绝后不会写入财务，员工需要重新提交。',
          'Reject this claim? Nothing will be written to finance, and the employee will need to submit it again.')) + '</p>' +
        '<div class="row" style="margin-top:8px">' +
          '<button class="btn danger" type="button" data-act="confirm-reject"' + dis + '>' +
            esc(state.busy === 'rejected' ? t('正在拒绝…', 'Rejecting…') : t('确认拒绝', 'Reject claim')) + '</button>' +
          '<button class="btn ghost" type="button" data-act="cancel-reject"' + dis + '>' + esc(t('取消', 'Cancel')) + '</button>' +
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
        AgentOS.toast(t('这条报销的状态已经变了，可能别人已经处理过。', 'This claim’s status has changed. Someone else may have decided it.'), 'error');
        // 批准和拒绝各写一整句，方便英文调整语序
        showLastAction('warn', decision === 'approved'
          ? t('报销 {id} 没能批准：它的状态已经变了（可能已经有人处理过）。列表已刷新，下面显示的是最新情况。',
              'Couldn’t approve claim {id}: its status has changed (someone may have already decided it). The list is refreshed and the latest details are shown below.',
              { id: id })
          : t('报销 {id} 没能拒绝：它的状态已经变了（可能已经有人处理过）。列表已刷新，下面显示的是最新情况。',
              'Couldn’t reject claim {id}: its status has changed (someone may have already decided it). The list is refreshed and the latest details are shown below.',
              { id: id }));
        state.sig.pending = null;
        loadLists(false);
        loadDetail(id);
      } else {
        state.actionError = e.status === 403
          ? t('没有权限执行这个操作：{msg}', 'You don’t have permission to do this: {msg}', { msg: e.message })
          : t('操作没有成功：{msg}', 'That didn’t work: {msg}', { msg: e.message });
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
      AgentOS.toast(t('已批准，任务进入排队执行', 'Approved. The claim is queued.'), 'ok');
      showLastAction('', t(
        '已批准报销 {id}（{who}）。它现在处于「排队执行」：后台程序会在稍后写入财务记录，批准的这一刻还没有写入。可以在「已处理」里看它变成「已完成」。',
        'Approved claim {id} ({who}). It’s now “Queued”: the background worker will write the finance record shortly, so nothing is written yet. You can watch it change to “Completed” under “Decided”.',
        { id: id, who: who }
      ));
    } else {
      AgentOS.toast(t('已拒绝这笔报销', 'Claim rejected'), 'ok');
      showLastAction('', t(
        '已拒绝报销 {id}（{who}）。它不会写入财务，员工会在工作台看到「已拒绝」。',
        'Rejected claim {id} ({who}). Nothing will be written to finance, and the employee will see “Denied” in their workspace.',
        { id: id, who: who }
      ));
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
      el.detail.innerHTML = '<div class="empty"><p>' + esc(t('待审批的报销都处理完了。', 'You’ve decided every waiting claim.')) + '</p>' +
        '<p class="hint" style="margin-top:6px">' +
          esc(t('有新的报销提交时，列表会自动刷新。', 'The list refreshes on its own when new claims come in.')) + '</p></div>';
      el.refresh.focus();
    }
  }

  function showLastAction(kind, text) {
    el.lastAction.innerHTML = '<div class="notice ' + kind + '"><p>' + esc(text) + '</p>' +
      '<button class="btn small ghost" type="button" aria-label="' + esc(t('关闭这条提示', 'Dismiss this message')) + '">' +
        esc(t('关闭', 'Dismiss')) + '</button></div>';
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
