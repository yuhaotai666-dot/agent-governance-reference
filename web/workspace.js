/* 员工工作台：一句话说需求 → 助手填表 → 员工确认后自己提交。助手从不自动提交。 */
(function () {
  'use strict';

  var me = AgentOS.requireLogin(['employee']);
  if (!me) return;
  AgentOS.renderNav('workspace');

  var esc = AgentOS.esc;
  var $ = function (id) { return document.getElementById(id); };
  var OTHER = '__other__';
  var POLL_MS = 3000;

  // ---------- 文案映射 ----------
  var DECISION = { approval_required: '需要经理审批', allow: '自动放行', deny: '拒绝' };
  var APPROVAL = { pending: '等待经理审批', approved: '经理已批准', rejected: '经理已驳回' };
  var SOURCE = { 'invoice.read': '发票', 'sql.budget': '预算', 'expense-policy': '报销制度', 'travel-policy': '差旅制度' };
  var REASON = {
    'invoice invalid': '发票无效，或报销金额与发票金额不一致',
    'duplicate invoice': '这张发票已经报销过了',
    'budget exceeded': '金额超过了部门剩余预算',
    'missing approved policy evidence': '没有找到已批准的报销制度，无法自动判断',
    'manager approval needed': '金额超过 500 元，需要部门经理审批',
    'low amount': '金额在 500 元以内，且发票、预算、制度检查都通过',
    'approval rejected': '部门经理驳回了这笔报销',
    'approval binding missing': '缺少有效的经理审批记录',
    'policy version changed': '报销制度版本发生了变化，需要重新提交',
    'patch integrity mismatch': '报销内容校验不一致，已被拦截',
    'tenant mismatch': '你所在的公司与该资源不匹配，系统拒绝访问',
    'role denied': '你的角色没有这项权限',
    'tool not delegated': '该助手没有被授权使用这项工具',
    'OPA baseline mismatch': '外部策略引擎的结论与本地规则不一致',
    'OPA unavailable or invalid': '外部策略引擎不可用'
  };
  var ACTION = {
    create_task: '创建报销任务',
    authorize_reads: '检查读取权限',
    collect_evidence: '收集发票、预算和制度证据',
    analyze_evidence: '分析证据',
    draft_business_patch: '起草报销单',
    policy_check: '按报销规则判断',
    request_approval: '经理审批',
    restore_and_reauthorize: '写入前重新校验',
    write_guard: '写入前复核',
    write_back_finance: '写入财务系统',
    idempotent_replay: '重复请求，返回原结果',
    preparation_error: '处理出错'
  };
  var AUDIT_DECISION = {
    created: '已创建', draft: '已起草', denied: '已拒绝', queued: '排队执行', waiting_approval: '待审批',
    review_required: '需人工复核', completed: '已完成', approved: '批准', rejected: '驳回', written: '已写入',
    allow: '自动放行', deny: '拒绝', approval_required: '需要经理审批', blocked: '已中止',
    'returned original': '返回原记录'
  };
  function map(table, value) {
    if (value === null || value === undefined || value === '') return '—';
    return Object.prototype.hasOwnProperty.call(table, value) ? table[value] : String(value);
  }
  function reasonText(reason) {
    if (!reason) return '';
    if (REASON[reason]) return REASON[reason];
    if (reason.indexOf('preparation error') === 0) return '系统处理时出错（' + reason + '）';
    return reason;
  }
  function sourceLabel(source) { return map(SOURCE, source); }

  // 把接口错误转成员工能看懂的话
  function friendly(err, what) {
    var msg = err && err.message ? err.message : String(err);
    if (err && err.status === 403) {
      return '没有权限' + (what ? what : '') + '：' + reasonText(msg) +
        '。如果你使用的是其他公司的演示账号（如 EMP-OTHER），这是预期的跨公司拦截。';
    }
    if (err && err.status === 404) return '找不到这条记录，或你无权查看。';
    if (err && err.status === 0) return msg;
    if (err && err.status === 502) return '大模型识别暂时不可用：' + msg + '。可以直接填写下面的表单。';
    return (what ? what + '失败：' : '') + reasonText(msg);
  }
  function errorBox(text) {
    return '<p class="notice error" role="alert">' + esc(text) + '</p>';
  }

  // ---------- 状态说明 ----------
  function explain(s) {
    var reason = reasonText(s.stop_reason || s.policy_reason || '');
    switch (s.status) {
      case 'waiting_approval':
        return { kind: 'warn', title: '超过限额，等待经理审批',
          body: '这笔报销超过 500 元，已提交给部门经理审批。',
          next: '经理批准后，系统会自动写入财务系统；驳回则流程结束。本页会自动刷新状态。' };
      case 'queued':
        if (s.approval_status === 'approved') {
          return { kind: 'info', title: '经理已批准，等待后台写入',
            body: '部门经理' + (s.approver ? '（' + s.approver + '）' : '') + '已批准这笔报销。',
            next: '后台正在把记录写入财务系统，通常几秒内完成。' };
        }
        return { kind: 'info', title: '已自动放行，等待后台执行写入',
          body: '金额在 500 元以内，发票、预算和制度检查都通过，无需经理审批。',
          next: '后台正在把记录写入财务系统，通常几秒内完成。' };
      case 'denied':
        return { kind: 'danger', title: '报销被拒绝',
          body: '原因：' + (reason || '未说明') + '。',
          next: '请检查发票编号和金额后重新提交；如有疑问请联系财务。' };
      case 'review_required':
        return { kind: 'warn', title: '需要人工复核',
          body: '系统无法自动判断：' + (reason || '未说明') + '。',
          next: '这笔报销不会自动写入，请联系财务人工处理。' };
      case 'completed':
        return { kind: 'ok', title: '已完成，已写入财务系统',
          body: '财务记录编号：' + (s.record_id || '—') + '。',
          next: '流程已结束，无需其他操作。' };
      case 'created':
        return { kind: 'info', title: '已创建，正在处理', body: '系统正在检查这笔报销。', next: '请稍候。' };
      default:
        return { kind: 'info', title: AgentOS.statusLabel(s.status), body: '', next: '' };
    }
  }
  function isActive(status) { return status === 'waiting_approval' || status === 'queued' || status === 'created'; }

  // ---------- 表单 ----------
  var invoiceSelect = $('invoice-select');
  var invoiceOther = $('invoice-other');
  var amountInput = $('amount-input');
  var invoices = [];          // [{invoice_id, amount}]
  var suggestedAmount = null; // 上次自动建议的金额；用户改过就不再覆盖

  $('applicant').textContent = '申请人：' + me.user_id + '（来自登录身份）';

  function invoiceAmount(id) {
    for (var i = 0; i < invoices.length; i++) if (invoices[i].invoice_id === id) return invoices[i].amount;
    return null;
  }
  function currentInvoice() {
    return invoiceSelect.value === OTHER ? invoiceOther.value.trim() : invoiceSelect.value;
  }
  function setInvoice(id) {
    if (!id) { invoiceSelect.value = ''; invoiceOther.value = ''; invoiceOther.hidden = true; updateInvoiceHint(); return; }
    if (invoiceAmount(id) !== null) {
      invoiceSelect.value = id; invoiceOther.hidden = true; invoiceOther.value = '';
    } else {
      invoiceSelect.value = OTHER; invoiceOther.hidden = false; invoiceOther.value = id;
    }
    updateInvoiceHint();
  }
  function updateInvoiceHint() {
    var hint = $('invoice-hint');
    var id = currentInvoice();
    var amt = invoiceAmount(id);
    if (invoiceSelect.value === OTHER) {
      hint.textContent = amt !== null ? '发票金额 ' + AgentOS.money(amt) + '。'
        : '这张发票不在你的发票列表里，提交后系统会核验它是否有效。';
    } else if (amt !== null) {
      hint.textContent = '发票金额 ' + AgentOS.money(amt) + '，已建议为报销金额（可修改）。';
    } else {
      hint.textContent = '从列表选择，或选“其他”手动输入编号。';
    }
  }
  function suggestAmount() {
    var amt = invoiceAmount(currentInvoice());
    if (amt === null) return;
    if (amountInput.value.trim() === '' || String(suggestedAmount) === amountInput.value.trim()) {
      amountInput.value = String(amt);
      suggestedAmount = amt;
      clearAmountError();
    }
  }
  invoiceSelect.addEventListener('change', function () {
    invoiceOther.hidden = invoiceSelect.value !== OTHER;
    if (invoiceSelect.value === OTHER) invoiceOther.focus();
    clearMarks('invoice');
    updateInvoiceHint();
    suggestAmount();
  });
  invoiceOther.addEventListener('input', function () { clearMarks('invoice'); updateInvoiceHint(); suggestAmount(); });
  amountInput.addEventListener('input', function () { clearMarks('amount'); clearAmountError(); });

  async function loadInvoices() {
    try {
      invoices = await AgentOS.api('GET', '/invoices') || [];
      var html = '<option value="">请选择发票</option>';
      invoices.forEach(function (inv) {
        html += '<option value="' + esc(inv.invoice_id) + '">' + esc(inv.invoice_id) + ' · ' + esc(AgentOS.money(inv.amount)) + '</option>';
      });
      html += '<option value="' + OTHER + '">其他（手动输入编号）</option>';
      var keep = currentInvoice();
      invoiceSelect.innerHTML = html;
      if (keep) setInvoice(keep);
      updateInvoiceHint();
    } catch (err) {
      invoiceSelect.innerHTML = '<option value="">发票列表加载失败</option><option value="' + OTHER + '">手动输入编号</option>';
      $('invoice-hint').textContent = friendly(err, '读取发票列表');
    }
  }

  function parseAmount() {
    var raw = amountInput.value.trim();
    if (raw === '') return { error: '请填写报销金额。' };
    if (!/^\d+$/.test(raw)) return { error: '金额必须是整数元，不能有小数、负号或其他字符。' };
    var n = Number(raw);
    if (n <= 0) return { error: '金额必须大于 0。' };
    if (!Number.isSafeInteger(n)) return { error: '金额太大了。' };
    return { value: n };
  }
  function showAmountError(text) { var e = $('amount-error'); e.textContent = text; e.hidden = false; amountInput.setAttribute('aria-invalid', 'true'); }
  function clearAmountError() { $('amount-error').hidden = true; amountInput.removeAttribute('aria-invalid'); }

  // 助手填写 / 缺失 标记
  function mark(field, state) {
    var box = $('field-' + field);
    var tag = $('tag-' + field);
    box.classList.remove('filled', 'missing');
    tag.textContent = '';
    if (state === 'filled') { box.classList.add('filled'); tag.textContent = '· 助手已填写'; }
    if (state === 'missing') { box.classList.add('missing'); tag.textContent = '· 助手未识别，请填写或确认'; }
  }
  function clearMarks(field) {
    if (field) { mark(field, null); return; }
    mark('invoice', null); mark('amount', null);
  }

  $('reset-btn').addEventListener('click', function () {
    setInvoice(''); amountInput.value = ''; suggestedAmount = null;
    clearMarks(); clearAmountError(); $('form-error').hidden = true;
  });

  var submitBtn = $('submit-btn');
  $('expense-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var formError = $('form-error');
    formError.hidden = true;
    clearAmountError();
    var invoiceId = currentInvoice();
    if (!invoiceId) {
      formError.textContent = '请选择或输入发票编号。'; formError.hidden = false;
      (invoiceSelect.value === OTHER ? invoiceOther : invoiceSelect).focus();
      return;
    }
    var amount = parseAmount();
    if (amount.error) { showAmountError(amount.error); amountInput.focus(); return; }

    submitBtn.disabled = true;
    submitBtn.textContent = '正在提交…';
    try {
      var detail = await AgentOS.api('POST', '/tasks', { invoice_id: invoiceId, amount: amount.value });
      clearMarks();
      showResult(detail.summary);
      var st = detail.summary.status;
      AgentOS.toast('已提交：' + AgentOS.statusLabel(st), st === 'denied' ? 'error' : st === 'review_required' ? 'info' : 'ok');
      loadClaims();
      if (isActive(detail.summary.status)) startPolling(detail.summary.task_id);
      else stopPolling();
      if (detail.summary.status === 'completed' || detail.summary.status === 'queued') loadBudgetIfVisible();
    } catch (err) {
      formError.textContent = friendly(err, '提交报销');
      formError.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交报销';
    }
  });

  // ---------- 结果卡片 + 轮询 ----------
  var resultBox = $('result');
  var pollId = null;      // 正在轮询的任务
  var pollTimer = null;

  function showResult(s) {
    var e = explain(s);
    resultBox.hidden = false;
    resultBox.dataset.status = s.status;
    resultBox.className = 'card result-card ' + e.kind;
    resultBox.innerHTML =
      '<div class="card-head"><h2>' + esc(e.title) + '</h2>' + AgentOS.statusBadge(s.status) +
        '<span class="spacer"></span><button class="btn small ghost" type="button" id="result-close">关闭</button></div>' +
      '<div class="stack" style="gap:8px">' +
        '<p>' + esc(e.body) + '</p>' +
        (e.next ? '<p class="muted">下一步：' + esc(e.next) + '</p>' : '') +
        '<dl class="kv">' +
          '<dt>任务编号</dt><dd class="mono">' + esc(s.task_id) + '</dd>' +
          '<dt>发票 / 金额</dt><dd>' + esc(s.invoice_id) + ' · ' + esc(AgentOS.money(s.amount)) + '</dd>' +
          (s.record_id ? '<dt>财务记录</dt><dd class="mono">' + esc(s.record_id) + '</dd>' : '') +
          '<dt>更新时间</dt><dd>' + esc(AgentOS.time(s.updated_at)) + '</dd>' +
        '</dl>' +
        (isActive(s.status) ? '<p class="hint">每 3 秒自动刷新一次状态。</p>' : '') +
        '<div><button class="btn small" type="button" id="result-detail">查看详情和处理过程</button></div>' +
      '</div>';
    $('result-close').addEventListener('click', function () { resultBox.hidden = true; stopPolling(); });
    $('result-detail').addEventListener('click', function () { openDetail(s.task_id); });
  }

  function stopPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    pollId = null;
  }
  function startPolling(taskId) {
    stopPolling();
    pollId = taskId;
    schedule();
  }
  function schedule() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (!pollId || document.hidden) return;
    pollTimer = setTimeout(pollOnce, POLL_MS);
  }
  async function pollOnce() {
    pollTimer = null;
    var id = pollId;
    if (!id) return;
    try {
      var detail = await AgentOS.api('GET', '/tasks/' + encodeURIComponent(id));
      if (pollId !== id) return;
      var s = detail.summary;
      var before = resultBox.dataset.status;
      if (before !== s.status) {
        showResult(s);
        AgentOS.toast('报销 ' + s.task_id + ' 状态：' + AgentOS.statusLabel(s.status), s.status === 'denied' ? 'error' : 'info');
        loadClaims();
        if (s.status === 'completed') loadBudgetIfVisible();
      }
      if (openDetailId === id) renderDetail(detail);
      if (isActive(s.status)) schedule();
      else stopPolling();
    } catch (err) {
      if (pollId !== id) return;
      // 网络抖动时继续轮询，但让员工知道
      AgentOS.toast(friendly(err, '刷新状态'), 'error');
      if (err.status === 403 || err.status === 404) stopPolling(); else schedule();
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
    } else if (pollId) {
      pollOnce();
    }
  });

  // ---------- 我的报销 ----------
  var claimsBox = $('claims');
  var claimsLoaded = false;
  async function loadClaims() {
    if (!claimsLoaded) claimsBox.innerHTML = '<p class="empty">正在加载…</p>';
    try {
      var rows = await AgentOS.api('GET', '/tasks') || [];
      claimsLoaded = true;
      if (!rows.length) {
        claimsBox.innerHTML = '<p class="empty">你还没有提交过报销。填好上面的表单后点“提交报销”。</p>';
        return;
      }
      var html = '<div class="table-wrap"><table class="table"><thead><tr>' +
        '<th scope="col">任务编号</th><th scope="col">发票</th><th scope="col" class="num">金额</th>' +
        '<th scope="col">状态</th><th scope="col">更新时间</th></tr></thead><tbody>';
      rows.forEach(function (r) {
        html += '<tr class="clickable' + (r.task_id === openDetailId ? ' selected' : '') + '" tabindex="0" data-id="' + esc(r.task_id) + '"' +
          ' aria-label="查看报销 ' + esc(r.task_id) + ' 的详情">' +
          '<td class="mono">' + esc(r.task_id) + '</td>' +
          '<td>' + esc(r.invoice_id) + '</td>' +
          '<td class="num">' + esc(AgentOS.money(r.amount)) + '</td>' +
          '<td>' + AgentOS.statusBadge(r.status) + '</td>' +
          '<td>' + esc(AgentOS.time(r.updated_at)) + '</td></tr>';
      });
      claimsBox.innerHTML = html + '</tbody></table></div><p class="hint" style="margin-top:8px">点击任意一行查看详情。</p>';
    } catch (err) {
      claimsBox.innerHTML = errorBox(friendly(err, '读取我的报销'));
    }
  }
  claimsBox.addEventListener('click', function (event) {
    var tr = event.target.closest('tr[data-id]');
    if (tr) openDetail(tr.dataset.id);
  });
  claimsBox.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    var tr = event.target.closest('tr[data-id]');
    if (tr) { event.preventDefault(); openDetail(tr.dataset.id); }
  });
  $('claims-refresh').addEventListener('click', loadClaims);

  // ---------- 详情 ----------
  var detailBox = $('detail');
  var openDetailId = null;
  async function openDetail(taskId) {
    openDetailId = taskId;
    claimsBox.querySelectorAll('tr[data-id]').forEach(function (tr) {
      tr.classList.toggle('selected', tr.dataset.id === taskId);
    });
    detailBox.hidden = false;
    detailBox.innerHTML = '<p class="empty">正在加载详情…</p>';
    detailBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    try {
      var detail = await AgentOS.api('GET', '/tasks/' + encodeURIComponent(taskId));
      if (openDetailId !== taskId) return;
      renderDetail(detail);
      var title = $('detail-title');
      if (title) title.focus({ preventScroll: true });
    } catch (err) {
      if (openDetailId !== taskId) return;
      detailBox.innerHTML = '<div class="card-head"><h2 id="detail-title" tabindex="-1">报销详情</h2><span class="spacer"></span>' +
        '<button class="btn small ghost" type="button" id="detail-close">关闭</button></div>' + errorBox(friendly(err, '读取详情'));
      $('detail-close').addEventListener('click', closeDetail);
    }
  }
  function closeDetail() {
    openDetailId = null;
    detailBox.hidden = true;
    detailBox.innerHTML = '';
    claimsBox.querySelectorAll('tr.selected').forEach(function (tr) { tr.classList.remove('selected'); });
  }
  function renderDetail(detail) {
    var s = detail.summary || {};
    var task = detail.task || {};
    var e = explain(s);
    var evidence = (task.patch && task.patch.evidence_refs) || [];
    var audit = task.audit || [];

    var html = '<div class="card-head"><h2 id="detail-title" tabindex="-1">报销详情 <span class="mono">' + esc(s.task_id) + '</span></h2>' +
      AgentOS.statusBadge(s.status) + '<span class="spacer"></span>' +
      '<button class="btn small ghost" type="button" id="detail-close">关闭</button></div>';
    html += '<div class="stack">';
    html += '<p class="notice' + (e.kind === 'danger' ? ' error' : e.kind === 'warn' ? ' warn' : '') + '"><strong>' + esc(e.title) + '。</strong>' +
      esc(e.body) + (e.next ? ' ' + esc(e.next) : '') + '</p>';
    html += '<dl class="kv">' +
      '<dt>发票 / 金额</dt><dd>' + esc(s.invoice_id) + ' · ' + esc(AgentOS.money(s.amount)) + '</dd>' +
      '<dt>规则判断</dt><dd>' + esc(map(DECISION, s.policy_decision)) +
        (s.policy_reason ? '<div class="hint">' + esc(reasonText(s.policy_reason)) + '</div>' : '') + '</dd>' +
      '<dt>审批</dt><dd>' + (s.approval_status ? esc(map(APPROVAL, s.approval_status)) : '无需审批') +
        (s.approver ? '（审批人 ' + esc(s.approver) + '）' : '') + '</dd>' +
      (s.stop_reason ? '<dt>停止原因</dt><dd>' + esc(reasonText(s.stop_reason)) + '</dd>' : '') +
      (s.record_id ? '<dt>财务记录</dt><dd class="mono">' + esc(s.record_id) + '</dd>' : '') +
      '<dt>提交时间</dt><dd>' + esc(AgentOS.time(s.created_at)) + '</dd>' +
      '<dt>更新时间</dt><dd>' + esc(AgentOS.time(s.updated_at)) + '</dd>' +
      '</dl>';

    html += '<div><h3 style="margin-bottom:6px">依据的证据</h3>';
    if (!evidence.length) {
      html += '<p class="muted">没有收集到证据（流程在收集证据前就已停止）。</p>';
    } else {
      html += '<ul class="evidence-list">';
      evidence.forEach(function (ref) {
        html += '<li><strong>' + esc(sourceLabel(ref.source)) + '</strong>：' + esc(ref.summary) +
          '<div class="meta">' + (ref.version ? '版本 ' + esc(ref.version) + ' · ' : '') + '<span class="mono">' + esc(ref.uri) + '</span></div></li>';
      });
      html += '</ul>';
    }
    html += '</div>';

    html += '<div><h3 style="margin-bottom:8px">处理过程</h3>';
    if (!audit.length) {
      html += '<p class="muted">暂无记录。</p>';
    } else {
      html += '<ol class="timeline">';
      audit.forEach(function (a) {
        // 中间步骤记录的是当时的任务状态；仍为 created 表示这一步顺利通过
        var outcome = a.decision === 'created' && a.action !== 'create_task' ? '通过' : map(AUDIT_DECISION, a.decision);
        html += '<li><div>' + esc(map(ACTION, a.action)) + ' · <strong>' + esc(outcome) + '</strong></div>' +
          '<div class="step-meta">' + esc(AgentOS.time(a.timestamp)) + ' · 执行者 ' + esc(a.actor) + '</div></li>';
      });
      html += '</ol>';
    }
    html += '</div></div>';
    detailBox.innerHTML = html;
    $('detail-close').addEventListener('click', closeDetail);
  }

  // ---------- 标签页 ----------
  var tabs = [$('tab-policy'), $('tab-budget')];
  var budgetLoaded = false;
  function selectTab(tab, focus) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    });
    if (focus) tab.focus();
    if (tab.id === 'tab-budget' && !budgetLoaded) loadBudget();
  }
  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () { selectTab(t, false); });
    t.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        var next = tabs[(i + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        selectTab(next, true);
      }
    });
  });

  // ---------- 制度检索 ----------
  var policyOut = $('policy-out');
  var policyBtn = $('policy-btn');
  async function searchPolicy(query) {
    query = (query || '').trim();
    if (!query) { policyOut.innerHTML = '<p class="error-text">请输入要搜索的关键词。</p>'; return; }
    policyBtn.disabled = true;
    policyOut.innerHTML = '<p class="empty">正在搜索…</p>';
    try {
      var res = await AgentOS.api('GET', '/documents?query=' + encodeURIComponent(query));
      var refs = [];
      (res.artifacts || []).forEach(function (a) { refs = refs.concat(a.evidence_refs || []); });
      if (res.status === 'review_required' || !refs.length) {
        policyOut.innerHTML = '<p class="notice warn">没有找到与“' + esc(query) + '”相关的已批准制度文件。' +
          '演示制度库是英文的，可以换个英文关键词再试。</p>' +
          (query.toLowerCase() !== 'expense reimbursement'
            ? '<p style="margin-top:8px"><button class="btn small" type="button" id="policy-fallback">改用 expense reimbursement 搜索</button></p>' : '');
        var fb = $('policy-fallback');
        if (fb) fb.addEventListener('click', function () {
          $('policy-input').value = 'expense reimbursement';
          searchPolicy('expense reimbursement');
        });
        return;
      }
      var html = '<p class="hint" style="margin-bottom:8px">找到 ' + refs.length + ' 条已批准的制度条文：</p>';
      refs.forEach(function (ref) {
        html += '<blockquote class="citation" style="margin:0"><p>' + esc(ref.summary) + '</p>' +
          '<p class="meta">' + esc(sourceLabel(ref.source)) + (ref.version ? ' · 版本 ' + esc(ref.version) : '') +
          ' · <span class="mono">' + esc(ref.uri) + '</span></p></blockquote>';
      });
      policyOut.innerHTML = html;
    } catch (err) {
      policyOut.innerHTML = errorBox(friendly(err, '查询制度'));
    } finally {
      policyBtn.disabled = false;
    }
  }
  $('policy-form').addEventListener('submit', function (event) {
    event.preventDefault();
    searchPolicy($('policy-input').value);
  });
  // 主题按钮：员工不用知道制度库是英文的，点一下就按对应关键词搜索
  $('policy-topics').addEventListener('click', function (event) {
    var button = event.target.closest('button[data-query]');
    if (!button) return;
    $('policy-input').value = button.dataset.query;
    searchPolicy(button.dataset.query);
  });

  // ---------- 预算 ----------
  var budgetOut = $('budget-out');
  async function loadBudget() {
    budgetLoaded = true;
    budgetOut.innerHTML = '<p class="empty">正在加载…</p>';
    try {
      var res = await AgentOS.api('GET', '/analytics/budget');
      var art = (res.artifacts || [])[0];
      if (!art || !art.data) { budgetOut.innerHTML = '<p class="empty">暂时没有预算数据。</p>'; return; }
      var d = art.data;
      var fig = function (label, value) {
        return '<div class="figure"><div class="label">' + esc(label) + '</div><div class="value">' + esc(value) + '</div></div>';
      };
      var html = '<div class="figures">' +
        fig('预算总额', AgentOS.money(d.budget)) +
        fig('已使用', AgentOS.money(d.spent)) +
        fig('剩余', AgentOS.money(d.remaining)) +
        fig('已写入报销笔数', d.count === undefined || d.count === null ? '—' : d.count + ' 笔') +
        '</div>';
      var refs = art.evidence_refs || [];
      if (refs.length) {
        html += '<p class="hint" style="margin-top:10px">数据来源：' + refs.map(function (r) {
          return esc(sourceLabel(r.source)) + '（' + esc(r.summary) + '，<span class="mono">' + esc(r.uri) + '</span>）';
        }).join('；') + '</p>';
      }
      html += '<p class="hint">只统计已写入财务系统的报销；待审批和排队中的不计入。</p>';
      budgetOut.innerHTML = html;
    } catch (err) {
      budgetOut.innerHTML = errorBox(friendly(err, '查看预算'));
    }
  }
  function loadBudgetIfVisible() { if (budgetLoaded) loadBudget(); }
  $('budget-refresh').addEventListener('click', loadBudget);

  // ---------- 助手 ----------
  var assistInput = $('assist-input');
  var assistSend = $('assist-send');
  var assistOut = $('assist-out');
  var MODE = { rule: '规则识别', llm: '大模型识别' };

  function replyHtml(message, mode, extra) {
    return '<div class="assist-reply stack" style="gap:4px">' +
      '<p>' + esc(message || '') + '</p>' + (extra || '') +
      (mode ? '<span class="mode-label">识别方式：' + esc(map(MODE, mode)) + '</span>' : '') +
      '</div>';
  }

  async function ask(text) {
    text = (text || '').trim();
    if (!text) { assistOut.innerHTML = '<p class="error-text">请先输入一句话。</p>'; assistInput.focus(); return; }
    assistSend.disabled = true;
    assistOut.innerHTML = '<p class="muted">助手正在理解你的意思…</p>';
    try {
      var r = await AgentOS.api('POST', '/intent', { text: text });
      var params = r.params || {};
      var missing = r.missing || [];
      if (r.intent === 'expense') {
        clearMarks();
        if (params.invoice_id !== undefined && params.invoice_id !== null) {
          setInvoice(String(params.invoice_id));
          mark('invoice', 'filled');
        }
        if (params.amount !== undefined && params.amount !== null) {
          amountInput.value = String(params.amount);
          suggestedAmount = null; // 助手给的金额不被发票建议覆盖
          clearAmountError();
          mark('amount', 'filled');
        } else if (missing.indexOf('amount') !== -1) {
          suggestAmount(); // 发票已知时先给出建议，仍标为需确认
        }
        if (missing.indexOf('invoice_id') !== -1) mark('invoice', 'missing');
        if (missing.indexOf('amount') !== -1) mark('amount', 'missing');
        var names = { invoice_id: '发票', amount: '金额' };
        var extra = missing.length
          ? '<p class="hint">还需要你补充：' + missing.map(function (m) { return esc(map(names, m)); }).join('、') + '。</p>'
          : '<p class="hint">请核对表单内容，确认无误后点“提交报销”。助手不会替你提交。</p>';
        assistOut.innerHTML = replyHtml(r.message, r.mode, extra);
        var form = $('form-title');
        form.scrollIntoView({ block: 'start', behavior: 'smooth' });
        var focusTarget = missing.indexOf('invoice_id') !== -1 ? invoiceSelect
          : missing.indexOf('amount') !== -1 ? amountInput : submitBtn;
        focusTarget.focus({ preventScroll: true });
      } else if (r.intent === 'document') {
        assistOut.innerHTML = replyHtml(r.message, r.mode, '<p class="hint">结果显示在右侧“查报销制度”里。</p>');
        selectTab($('tab-policy'), false);
        var q = r.query || text;
        $('policy-input').value = q;
        searchPolicy(q);
      } else if (r.intent === 'analytics') {
        assistOut.innerHTML = replyHtml(r.message, r.mode, '<p class="hint">结果显示在右侧“看部门预算”里。</p>');
        selectTab($('tab-budget'), false);
        loadBudget();
      } else {
        assistOut.innerHTML = replyHtml(r.message || '没听懂你的意思。可以试试上面的示例。', r.mode);
      }
    } catch (err) {
      assistOut.innerHTML = errorBox(friendly(err, '助手识别'));
    } finally {
      assistSend.disabled = false;
    }
  }
  $('assist-form').addEventListener('submit', function (event) {
    event.preventDefault();
    ask(assistInput.value);
  });
  document.querySelectorAll('[data-example]').forEach(function (b) {
    b.addEventListener('click', function () {
      assistInput.value = b.dataset.example;
      ask(b.dataset.example);
    });
  });

  // ---------- 启动 ----------
  loadInvoices();
  loadClaims();
})();
