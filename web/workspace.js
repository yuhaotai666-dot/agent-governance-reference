/* 员工工作台：一句话说需求 → 助手填表 → 员工确认后自己提交。助手从不自动提交。 */
(function () {
  'use strict';

  var me = AgentOS.requireLogin(['employee']);
  if (!me) return;
  AgentOS.renderNav('workspace');

  var esc = AgentOS.esc;
  var t = AgentOS.t;            // t('中文', 'English', {填空})：按当前语言取文字
  var EN = AgentOS.lang() === 'en';
  var $ = function (id) { return document.getElementById(id); };
  var OTHER = '__other__';
  var POLL_MS = 3000;

  // ---------- 文案映射 ----------
  var DECISION = {
    approval_required: t('需要经理审批', 'Needs manager approval'),
    allow: t('自动放行', 'Approved automatically'),
    deny: t('拒绝', 'Denied')
  };
  var APPROVAL = {
    pending: t('等待经理审批', 'Waiting for manager approval'),
    approved: t('经理已批准', 'Approved by manager'),
    rejected: t('经理已驳回', 'Rejected by manager')
  };
  var SOURCE = {
    'invoice.read': t('发票', 'Invoice'),
    'sql.budget': t('预算', 'Budget'),
    'expense-policy': t('报销制度', 'Claims policy'),
    'travel-policy': t('差旅制度', 'Travel policy')
  };
  var REASON = {
    'invoice invalid': t('发票无效，或报销金额与发票金额不一致', 'The invoice is not valid, or the claim amount does not match the invoice amount'),
    'duplicate invoice': t('这张发票已经报销过了', 'This invoice has already been claimed'),
    'budget exceeded': t('金额超过了部门剩余预算', 'The amount is more than the department’s remaining budget'),
    'missing approved policy evidence': t('没有找到已批准的报销制度，无法自动判断', 'No approved claims policy was found, so the claim could not be checked automatically'),
    'manager approval needed': t('金额超过 500 元，需要部门经理审批', 'The amount is over ¥500, so your department manager needs to approve it'),
    'low amount': t('金额在 500 元以内，且发票、预算、制度检查都通过', 'The amount is ¥500 or less, and the invoice, budget and policy checks all passed'),
    'approval rejected': t('部门经理驳回了这笔报销', 'Your department manager rejected this claim'),
    'approval binding missing': t('缺少有效的经理审批记录', 'There is no valid manager approval on record'),
    'policy version changed': t('报销制度版本发生了变化，需要重新提交', 'The claims policy has changed, so the claim needs to be submitted again'),
    'patch integrity mismatch': t('报销内容校验不一致，已被拦截', 'The claim details failed an integrity check and were blocked'),
    'tenant mismatch': t('你所在的公司与该资源不匹配，系统拒绝访问', 'This belongs to a different company, so access was denied'),
    'role denied': t('你的角色没有这项权限', 'Your role does not have permission for this'),
    'tool not delegated': t('该助手没有被授权使用这项工具', 'The assistant is not allowed to use this tool'),
    'OPA baseline mismatch': t('外部策略引擎的结论与本地规则不一致', 'The external policy engine disagreed with the built-in rules'),
    'OPA unavailable or invalid': t('外部策略引擎不可用', 'The external policy engine is not available')
  };
  var ACTION = {
    create_task: t('创建报销任务', 'Create claim'),
    authorize_reads: t('检查读取权限', 'Check read permissions'),
    collect_evidence: t('收集发票、预算和制度证据', 'Collect invoice, budget and policy evidence'),
    analyze_evidence: t('分析证据', 'Review evidence'),
    draft_business_patch: t('起草报销单', 'Draft the claim'),
    policy_check: t('按报销规则判断', 'Check against claim rules'),
    request_approval: t('经理审批', 'Manager approval'),
    restore_and_reauthorize: t('写入前重新校验', 'Recheck before recording'),
    write_guard: t('写入前复核', 'Final check before recording'),
    write_back_finance: t('写入财务系统', 'Record in finance system'),
    idempotent_replay: t('重复请求，返回原结果', 'Repeated request, original result returned'),
    preparation_error: t('处理出错', 'Processing error')
  };
  var AUDIT_DECISION = {
    created: t('已创建', 'Created'), draft: t('已起草', 'Drafted'), denied: t('已拒绝', 'Denied'),
    queued: t('排队执行', 'Queued'), waiting_approval: t('待审批', 'Waiting for approval'),
    review_required: t('需人工复核', 'Needs review'), completed: t('已完成', 'Completed'),
    approved: t('批准', 'Approved'), rejected: t('驳回', 'Rejected'), written: t('已写入', 'Recorded'),
    allow: t('自动放行', 'Approved automatically'), deny: t('拒绝', 'Denied'),
    approval_required: t('需要经理审批', 'Needs manager approval'), blocked: t('已中止', 'Stopped'),
    'returned original': t('返回原记录', 'Original record returned')
  };
  function map(table, value) {
    if (value === null || value === undefined || value === '') return '—';
    return Object.prototype.hasOwnProperty.call(table, value) ? table[value] : String(value);
  }
  function reasonText(reason) {
    if (!reason) return '';
    if (REASON[reason]) return REASON[reason];
    if (reason.indexOf('preparation error') === 0) {
      return t('系统处理时出错（{r}）', 'The system ran into an error while processing ({r})', { r: reason });
    }
    return reason;
  }
  function sourceLabel(source) { return map(SOURCE, source); }

  // 把接口错误转成员工能看懂的话。
  // what 是"在做什么"，中文如"读取发票列表"，英文如"load your invoices"（会放进 "Could not ..." 里）
  function friendly(err, what) {
    var msg = err && err.message ? err.message : String(err);
    if (err && err.status === 403) {
      return t('没有权限{what}：{reason}。如果你使用的是其他公司的演示账号（如 EMP-OTHER），这是预期的跨公司拦截。',
        'You do not have permission to {what}. {reason}. If you are using another company’s demo account (such as EMP-OTHER), this cross-company block is expected.',
        { what: what || t('', 'do this'), reason: reasonText(msg) });
    }
    if (err && err.status === 404) return t('找不到这条记录，或你无权查看。', 'This record was not found, or you do not have access to it.');
    if (err && err.status === 0) return msg;
    if (err && err.status === 502) {
      return t('大模型识别暂时不可用：{msg}。可以直接填写下面的表单。',
        'The AI model is not available right now: {msg}. You can fill in the form below yourself.', { msg: msg });
    }
    if (!what) return reasonText(msg);
    return t('{what}失败：{reason}', 'Could not {what}: {reason}', { what: what, reason: reasonText(msg) });
  }
  function errorBox(text) {
    return '<p class="notice error" role="alert">' + esc(text) + '</p>';
  }

  // ---------- 状态说明 ----------
  function explain(s) {
    var reason = reasonText(s.stop_reason || s.policy_reason || '');
    var noReason = t('未说明', 'not given');
    switch (s.status) {
      case 'waiting_approval':
        return { kind: 'warn', title: t('超过限额，等待经理审批', 'Over the limit, waiting for manager approval'),
          body: t('这笔报销超过 500 元，已提交给部门经理审批。', 'This claim is over ¥500, so it has been sent to your department manager for approval.'),
          next: t('经理批准后，系统会自动写入财务系统；驳回则流程结束。本页会自动刷新状态。',
            'Once your manager approves it, it is recorded in the finance system automatically. If it is rejected, the claim ends there. This page updates the status automatically.') };
      case 'queued':
        if (s.approval_status === 'approved') {
          // 有审批人时，中文写成"部门经理（MGR-001）"，英文写成"Your department manager (MGR-001)"
          var who = s.approver ? t('（{a}）', ' ({a})', { a: s.approver }) : '';
          return { kind: 'info', title: t('经理已批准，等待后台写入', 'Approved by manager, waiting to be recorded'),
            body: t('部门经理{who}已批准这笔报销。', 'Your department manager{who} approved this claim.', { who: who }),
            next: t('后台正在把记录写入财务系统，通常几秒内完成。', 'The claim is being recorded in the finance system. This usually takes a few seconds.') };
        }
        return { kind: 'info', title: t('已自动放行，等待后台执行写入', 'Approved automatically, waiting to be recorded'),
          body: t('金额在 500 元以内，发票、预算和制度检查都通过，无需经理审批。',
            'The amount is ¥500 or less and the invoice, budget and policy checks all passed, so no manager approval is needed.'),
          next: t('后台正在把记录写入财务系统，通常几秒内完成。', 'The claim is being recorded in the finance system. This usually takes a few seconds.') };
      case 'denied':
        return { kind: 'danger', title: t('报销被拒绝', 'Claim denied'),
          body: t('原因：{r}。', 'Reason: {r}.', { r: reason || noReason }),
          next: t('请检查发票编号和金额后重新提交；如有疑问请联系财务。', 'Check the invoice number and amount, then submit again. If you have questions, contact Finance.') };
      case 'review_required':
        return { kind: 'warn', title: t('需要人工复核', 'Needs review'),
          body: t('系统无法自动判断：{r}。', 'The system could not decide automatically: {r}.', { r: reason || noReason }),
          next: t('这笔报销不会自动写入，请联系财务人工处理。', 'This claim will not be recorded automatically. Contact Finance to handle it.') };
      case 'completed':
        return { kind: 'ok', title: t('已完成，已写入财务系统', 'Completed and recorded in the finance system'),
          body: t('财务记录编号：{id}。', 'Finance record: {id}.', { id: s.record_id || '—' }),
          next: t('流程已结束，无需其他操作。', 'Nothing else to do.') };
      case 'created':
        return { kind: 'info', title: t('已创建，正在处理', 'Created, being processed'),
          body: t('系统正在检查这笔报销。', 'The system is checking this claim.'), next: t('请稍候。', 'Please wait.') };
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

  $('applicant').textContent = t('申请人：{id}（来自登录身份）', 'Applicant: {id} (from your sign-in)', { id: me.user_id });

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
      hint.textContent = amt !== null
        ? t('发票金额 {amt}。', 'Invoice amount: {amt}.', { amt: AgentOS.money(amt) })
        : t('这张发票不在你的发票列表里，提交后系统会核验它是否有效。',
          'This invoice is not in your list. The system will check that it is valid when you submit.');
    } else if (amt !== null) {
      hint.textContent = t('发票金额 {amt}，已建议为报销金额（可修改）。',
        'Invoice amount: {amt}. It has been filled in as the claim amount, and you can change it.', { amt: AgentOS.money(amt) });
    } else {
      hint.textContent = t('从列表选择，或选“其他”手动输入编号。', 'Choose from the list, or choose “Other” to type the number.');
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
      var html = '<option value="">' + t('请选择发票', 'Choose an invoice') + '</option>';
      invoices.forEach(function (inv) {
        html += '<option value="' + esc(inv.invoice_id) + '">' + esc(inv.invoice_id) + ' · ' + esc(AgentOS.money(inv.amount)) + '</option>';
      });
      html += '<option value="' + OTHER + '">' + t('其他（手动输入编号）', 'Other (type the number)') + '</option>';
      var keep = currentInvoice();
      invoiceSelect.innerHTML = html;
      if (keep) setInvoice(keep);
      updateInvoiceHint();
    } catch (err) {
      invoiceSelect.innerHTML = '<option value="">' + t('发票列表加载失败', 'Could not load invoices') + '</option>' +
        '<option value="' + OTHER + '">' + t('手动输入编号', 'Type the number') + '</option>';
      $('invoice-hint').textContent = friendly(err, t('读取发票列表', 'load your invoices'));
    }
  }

  function parseAmount() {
    var raw = amountInput.value.trim();
    if (raw === '') return { error: t('请填写报销金额。', 'Enter the claim amount.') };
    if (!/^\d+$/.test(raw)) {
      return { error: t('金额必须是整数元，不能有小数、负号或其他字符。', 'Enter the amount in whole yuan, without decimals, a minus sign or other characters.') };
    }
    var n = Number(raw);
    if (n <= 0) return { error: t('金额必须大于 0。', 'The amount must be more than 0.') };
    if (!Number.isSafeInteger(n)) return { error: t('金额太大了。', 'The amount is too large.') };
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
    if (state === 'filled') { box.classList.add('filled'); tag.textContent = t('· 助手已填写', '· Filled in by the assistant'); }
    if (state === 'missing') { box.classList.add('missing'); tag.textContent = t('· 助手未识别，请填写或确认', '· Not found, fill in or confirm'); }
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
      formError.textContent = t('请选择或输入发票编号。', 'Choose an invoice or type its number.'); formError.hidden = false;
      (invoiceSelect.value === OTHER ? invoiceOther : invoiceSelect).focus();
      return;
    }
    var amount = parseAmount();
    if (amount.error) { showAmountError(amount.error); amountInput.focus(); return; }

    submitBtn.disabled = true;
    submitBtn.textContent = t('正在提交…', 'Submitting…');
    try {
      var detail = await AgentOS.api('POST', '/tasks', { invoice_id: invoiceId, amount: amount.value });
      clearMarks();
      showResult(detail.summary);
      var st = detail.summary.status;
      AgentOS.toast(t('已提交：{s}', 'Submitted: {s}', { s: AgentOS.statusLabel(st) }),
        st === 'denied' ? 'error' : st === 'review_required' ? 'info' : 'ok');
      loadClaims();
      if (isActive(detail.summary.status)) startPolling(detail.summary.task_id);
      else stopPolling();
      if (detail.summary.status === 'completed' || detail.summary.status === 'queued') loadBudgetIfVisible();
    } catch (err) {
      formError.textContent = friendly(err, t('提交报销', 'submit the claim'));
      formError.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = t('提交报销', 'Submit claim');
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
        '<span class="spacer"></span><button class="btn small ghost" type="button" id="result-close">' + t('关闭', 'Close') + '</button></div>' +
      '<div class="stack" style="gap:8px">' +
        '<p>' + esc(e.body) + '</p>' +
        (e.next ? '<p class="muted">' + t('下一步：{next}', 'Next: {next}', { next: esc(e.next) }) + '</p>' : '') +
        '<dl class="kv">' +
          '<dt>' + t('任务编号', 'Task ID') + '</dt><dd class="mono">' + esc(s.task_id) + '</dd>' +
          '<dt>' + t('发票 / 金额', 'Invoice / amount') + '</dt><dd>' + esc(s.invoice_id) + ' · ' + esc(AgentOS.money(s.amount)) + '</dd>' +
          (s.record_id ? '<dt>' + t('财务记录', 'Finance record') + '</dt><dd class="mono">' + esc(s.record_id) + '</dd>' : '') +
          '<dt>' + t('更新时间', 'Updated') + '</dt><dd>' + esc(AgentOS.time(s.updated_at)) + '</dd>' +
        '</dl>' +
        (isActive(s.status) ? '<p class="hint">' + t('每 3 秒自动刷新一次状态。', 'The status updates every 3 seconds.') + '</p>' : '') +
        '<div><button class="btn small" type="button" id="result-detail">' + t('查看详情和处理过程', 'View details and steps') + '</button></div>' +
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
        AgentOS.toast(t('报销 {id} 状态：{s}', 'Claim {id}: {s}', { id: s.task_id, s: AgentOS.statusLabel(s.status) }),
          s.status === 'denied' ? 'error' : 'info');
        loadClaims();
        if (s.status === 'completed') loadBudgetIfVisible();
      }
      if (openDetailId === id) renderDetail(detail);
      if (isActive(s.status)) schedule();
      else stopPolling();
    } catch (err) {
      if (pollId !== id) return;
      // 网络抖动时继续轮询，但让员工知道
      AgentOS.toast(friendly(err, t('刷新状态', 'update the status')), 'error');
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
    if (!claimsLoaded) claimsBox.innerHTML = '<p class="empty">' + t('正在加载…', 'Loading…') + '</p>';
    try {
      var rows = await AgentOS.api('GET', '/tasks') || [];
      claimsLoaded = true;
      if (!rows.length) {
        claimsBox.innerHTML = '<p class="empty">' +
          t('你还没有提交过报销。填好上面的表单后点“提交报销”。', 'You have not submitted any claims yet. Fill in the form above, then choose “Submit claim”.') +
          '</p>';
        return;
      }
      var html = '<div class="table-wrap"><table class="table"><thead><tr>' +
        '<th scope="col">' + t('任务编号', 'Task ID') + '</th><th scope="col">' + t('发票', 'Invoice') + '</th>' +
        '<th scope="col" class="num">' + t('金额', 'Amount') + '</th>' +
        '<th scope="col">' + t('状态', 'Status') + '</th><th scope="col">' + t('更新时间', 'Updated') + '</th></tr></thead><tbody>';
      rows.forEach(function (r) {
        html += '<tr class="clickable' + (r.task_id === openDetailId ? ' selected' : '') + '" tabindex="0" data-id="' + esc(r.task_id) + '"' +
          ' aria-label="' + t('查看报销 {id} 的详情', 'View details of claim {id}', { id: esc(r.task_id) }) + '">' +
          '<td class="mono">' + esc(r.task_id) + '</td>' +
          '<td>' + esc(r.invoice_id) + '</td>' +
          '<td class="num">' + esc(AgentOS.money(r.amount)) + '</td>' +
          '<td>' + AgentOS.statusBadge(r.status) + '</td>' +
          '<td>' + esc(AgentOS.time(r.updated_at)) + '</td></tr>';
      });
      claimsBox.innerHTML = html + '</tbody></table></div><p class="hint" style="margin-top:8px">' +
        t('点击任意一行查看详情。', 'Select a row to see its details.') + '</p>';
    } catch (err) {
      claimsBox.innerHTML = errorBox(friendly(err, t('读取我的报销', 'load your claims')));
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
    detailBox.innerHTML = '<p class="empty">' + t('正在加载详情…', 'Loading details…') + '</p>';
    detailBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    try {
      var detail = await AgentOS.api('GET', '/tasks/' + encodeURIComponent(taskId));
      if (openDetailId !== taskId) return;
      renderDetail(detail);
      var title = $('detail-title');
      if (title) title.focus({ preventScroll: true });
    } catch (err) {
      if (openDetailId !== taskId) return;
      detailBox.innerHTML = '<div class="card-head"><h2 id="detail-title" tabindex="-1">' + t('报销详情', 'Claim details') + '</h2><span class="spacer"></span>' +
        '<button class="btn small ghost" type="button" id="detail-close">' + t('关闭', 'Close') + '</button></div>' +
        errorBox(friendly(err, t('读取详情', 'load the claim details')));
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

    var html = '<div class="card-head"><h2 id="detail-title" tabindex="-1">' + t('报销详情', 'Claim details') +
      ' <span class="mono">' + esc(s.task_id) + '</span></h2>' +
      AgentOS.statusBadge(s.status) + '<span class="spacer"></span>' +
      '<button class="btn small ghost" type="button" id="detail-close">' + t('关闭', 'Close') + '</button></div>';
    html += '<div class="stack">';
    // 标题和说明连成一段；中文用"。"衔接，英文用". "衔接
    html += '<p class="notice' + (e.kind === 'danger' ? ' error' : e.kind === 'warn' ? ' warn' : '') + '">' +
      t('<strong>{title}。</strong>{body}', '<strong>{title}.</strong> {body}', { title: esc(e.title), body: esc(e.body) }) +
      (e.next ? ' ' + esc(e.next) : '') + '</p>';
    // 有审批人时补一句"（审批人 MGR-001）"
    var approverText = s.approver ? t('（审批人 {a}）', ' (approver: {a})', { a: esc(s.approver) }) : '';
    html += '<dl class="kv">' +
      '<dt>' + t('发票 / 金额', 'Invoice / amount') + '</dt><dd>' + esc(s.invoice_id) + ' · ' + esc(AgentOS.money(s.amount)) + '</dd>' +
      '<dt>' + t('规则判断', 'Rule check') + '</dt><dd>' + esc(map(DECISION, s.policy_decision)) +
        (s.policy_reason ? '<div class="hint">' + esc(reasonText(s.policy_reason)) + '</div>' : '') + '</dd>' +
      '<dt>' + t('审批', 'Approval') + '</dt><dd>' +
        (s.approval_status ? esc(map(APPROVAL, s.approval_status)) : t('无需审批', 'Not needed')) + approverText + '</dd>' +
      (s.stop_reason ? '<dt>' + t('停止原因', 'Stopped because') + '</dt><dd>' + esc(reasonText(s.stop_reason)) + '</dd>' : '') +
      (s.record_id ? '<dt>' + t('财务记录', 'Finance record') + '</dt><dd class="mono">' + esc(s.record_id) + '</dd>' : '') +
      '<dt>' + t('提交时间', 'Submitted') + '</dt><dd>' + esc(AgentOS.time(s.created_at)) + '</dd>' +
      '<dt>' + t('更新时间', 'Updated') + '</dt><dd>' + esc(AgentOS.time(s.updated_at)) + '</dd>' +
      '</dl>';

    html += '<div><h3 style="margin-bottom:6px">' + t('依据的证据', 'Evidence used') + '</h3>';
    if (!evidence.length) {
      html += '<p class="muted">' +
        t('没有收集到证据（流程在收集证据前就已停止）。', 'No evidence was collected (the process stopped before that step).') + '</p>';
    } else {
      html += '<ul class="evidence-list">';
      evidence.forEach(function (ref) {
        html += '<li>' + t('<strong>{src}</strong>：{summary}', '<strong>{src}</strong>: {summary}',
            { src: esc(sourceLabel(ref.source)), summary: esc(AgentOS.evidenceSummary(ref)) }) +
          '<div class="meta">' + (ref.version ? t('版本 {v} · ', 'Version {v} · ', { v: esc(ref.version) }) : '') +
          '<span class="mono">' + esc(ref.uri) + '</span></div></li>';
      });
      html += '</ul>';
    }
    html += '</div>';

    html += '<div><h3 style="margin-bottom:8px">' + t('处理过程', 'Steps') + '</h3>';
    if (!audit.length) {
      html += '<p class="muted">' + t('暂无记录。', 'No steps recorded yet.') + '</p>';
    } else {
      html += '<ol class="timeline">';
      audit.forEach(function (a) {
        // 中间步骤记录的是当时的任务状态；仍为 created 表示这一步顺利通过
        var outcome = a.decision === 'created' && a.action !== 'create_task' ? t('通过', 'Passed') : map(AUDIT_DECISION, a.decision);
        html += '<li><div>' + esc(map(ACTION, a.action)) + ' · <strong>' + esc(outcome) + '</strong></div>' +
          '<div class="step-meta">' + esc(AgentOS.time(a.timestamp)) +
          t(' · 执行者 {actor}', ' · by {actor}', { actor: esc(a.actor) }) + '</div></li>';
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
    tabs.forEach(function (other) {
      var on = other === tab;
      other.classList.toggle('active', on);
      other.setAttribute('aria-selected', on ? 'true' : 'false');
      other.tabIndex = on ? 0 : -1;
      $(other.getAttribute('aria-controls')).hidden = !on;
    });
    if (focus) tab.focus();
    if (tab.id === 'tab-budget' && !budgetLoaded) loadBudget();
  }
  tabs.forEach(function (tab, i) {
    tab.addEventListener('click', function () { selectTab(tab, false); });
    tab.addEventListener('keydown', function (event) {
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
    if (!query) { policyOut.innerHTML = '<p class="error-text">' + t('请输入要搜索的关键词。', 'Enter a keyword to search for.') + '</p>'; return; }
    policyBtn.disabled = true;
    policyOut.innerHTML = '<p class="empty">' + t('正在搜索…', 'Searching…') + '</p>';
    try {
      var res = await AgentOS.api('GET', '/documents?query=' + encodeURIComponent(query));
      var refs = [];
      (res.artifacts || []).forEach(function (a) { refs = refs.concat(a.evidence_refs || []); });
      if (res.status === 'review_required' || !refs.length) {
        policyOut.innerHTML = '<p class="notice warn">' +
          t('没有找到与“{q}”相关的已批准制度文件。演示制度库是英文的，可以换个英文关键词再试。',
            'No approved policy matches “{q}”. Try a different keyword.', { q: esc(query) }) + '</p>' +
          (query.toLowerCase() !== 'expense reimbursement'
            ? '<p style="margin-top:8px"><button class="btn small" type="button" id="policy-fallback">' +
              t('改用 expense reimbursement 搜索', 'Search for “expense reimbursement” instead') + '</button></p>' : '');
        var fb = $('policy-fallback');
        if (fb) fb.addEventListener('click', function () {
          $('policy-input').value = 'expense reimbursement';
          searchPolicy('expense reimbursement');
        });
        return;
      }
      // 英文区分单复数
      var found = refs.length === 1
        ? t('找到 {n} 条已批准的制度条文：', 'Found 1 approved policy rule:', { n: 1 })
        : t('找到 {n} 条已批准的制度条文：', 'Found {n} approved policy rules:', { n: refs.length });
      var html = '<p class="hint" style="margin-bottom:8px">' + found + '</p>';
      refs.forEach(function (ref) {
        html += '<blockquote class="citation" style="margin:0"><p>' + esc(AgentOS.evidenceSummary(ref)) + '</p>' +
          '<p class="meta">' + esc(sourceLabel(ref.source)) +
          (ref.version ? t(' · 版本 {v}', ' · Version {v}', { v: esc(ref.version) }) : '') +
          ' · <span class="mono">' + esc(ref.uri) + '</span></p></blockquote>';
      });
      policyOut.innerHTML = html;
    } catch (err) {
      policyOut.innerHTML = errorBox(friendly(err, t('查询制度', 'search the policy')));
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
    budgetOut.innerHTML = '<p class="empty">' + t('正在加载…', 'Loading…') + '</p>';
    try {
      var res = await AgentOS.api('GET', '/analytics/budget');
      var art = (res.artifacts || [])[0];
      if (!art || !art.data) { budgetOut.innerHTML = '<p class="empty">' + t('暂时没有预算数据。', 'No budget data yet.') + '</p>'; return; }
      var d = art.data;
      var fig = function (label, value) {
        return '<div class="figure"><div class="label">' + esc(label) + '</div><div class="value">' + esc(value) + '</div></div>';
      };
      var html = '<div class="figures">' +
        fig(t('预算总额', 'Total budget'), AgentOS.money(d.budget)) +
        fig(t('已使用', 'Spent'), AgentOS.money(d.spent)) +
        fig(t('剩余', 'Remaining'), AgentOS.money(d.remaining)) +
        fig(t('已写入报销笔数', 'Claims recorded'),
          d.count === undefined || d.count === null ? '—' : t('{n} 笔', '{n}', { n: d.count })) +
        '</div>';
      var refs = art.evidence_refs || [];
      if (refs.length) {
        // 每个来源写成"预算（摘要，地址）"，多个来源之间用分号隔开
        var sources = refs.map(function (r) {
          return t('{src}（{summary}，<span class="mono">{uri}</span>）', '{src} ({summary}, <span class="mono">{uri}</span>)',
            { src: esc(sourceLabel(r.source)), summary: esc(AgentOS.evidenceSummary(r)), uri: esc(r.uri) });
        }).join(t('；', '; '));
        html += '<p class="hint" style="margin-top:10px">' + t('数据来源：{list}', 'Source: {list}', { list: sources }) + '</p>';
      }
      html += '<p class="hint">' +
        t('只统计已写入财务系统的报销；待审批和排队中的不计入。', 'Only claims recorded in the finance system count. Claims waiting for approval or queued are not included.') +
        '</p>';
      budgetOut.innerHTML = html;
    } catch (err) {
      budgetOut.innerHTML = errorBox(friendly(err, t('查看预算', 'load the budget')));
    }
  }
  function loadBudgetIfVisible() { if (budgetLoaded) loadBudget(); }
  $('budget-refresh').addEventListener('click', loadBudget);

  // ---------- 助手 ----------
  var assistInput = $('assist-input');
  var assistSend = $('assist-send');
  var assistOut = $('assist-out');
  var MODE = { rule: t('规则识别', 'rules'), llm: t('大模型识别', 'AI model') };

  function replyHtml(message, mode, extra) {
    return '<div class="assist-reply stack" style="gap:4px">' +
      '<p>' + esc(message || '') + '</p>' + (extra || '') +
      (mode ? '<span class="mode-label">' + t('识别方式：{m}', 'Understood using: {m}', { m: esc(map(MODE, mode)) }) + '</span>' : '') +
      '</div>';
  }

  // 后端的 message 只有中文。中文模式直接显示它；
  // 英文模式不显示它，改用结构化字段（intent / missing / query）在页面里拼一句英文。
  var DOC_TOPIC_EN = { 'expense reimbursement': 'claims policy', 'travel reimbursement': 'travel claims policy' };
  function replyText(r) {
    if (!EN) return r.message;
    var missing = r.missing || [];
    if (r.intent === 'expense') {
      if (!missing.length) return 'This looks like a claim. Check the form, then submit it.';
      var fields = missing.map(function (m) { return m === 'invoice_id' ? 'invoice' : m; }).join(' and ');
      return 'This looks like a claim. Add the ' + fields + ' in the form, then submit it.';
    }
    if (r.intent === 'document') {
      var topic = DOC_TOPIC_EN[r.query] || ('“' + r.query + '”');
      return 'This looks like a policy question. Looking up the ' + topic + '.';
    }
    if (r.intent === 'analytics') return 'This looks like a budget question. Here is how much of the budget has been used.';
    return 'Sorry, I did not understand that. You can submit a claim (“Claim invoice INV-001 for ¥800”), ' +
      'ask about policy (“What is the travel claims policy?”), or check the budget (“How much budget is left?”).';
  }

  async function ask(text) {
    text = (text || '').trim();
    if (!text) {
      assistOut.innerHTML = '<p class="error-text">' + t('请先输入一句话。', 'Type a sentence first.') + '</p>';
      assistInput.focus();
      return;
    }
    assistSend.disabled = true;
    assistOut.innerHTML = '<p class="muted">' + t('助手正在理解你的意思…', 'The assistant is reading your request…') + '</p>';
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
        var names = { invoice_id: t('发票', 'invoice'), amount: t('金额', 'amount') };
        var missingList = missing.map(function (m) { return esc(map(names, m)); }).join(t('、', ', '));
        var extra = missing.length
          ? '<p class="hint">' + t('还需要你补充：{list}。', 'Still needed: {list}.', { list: missingList }) + '</p>'
          : '<p class="hint">' +
            t('请核对表单内容，确认无误后点“提交报销”。助手不会替你提交。', 'Check the form. When it is right, choose “Submit claim”. The assistant will not submit it for you.') +
            '</p>';
        assistOut.innerHTML = replyHtml(replyText(r), r.mode, extra);
        var form = $('form-title');
        form.scrollIntoView({ block: 'start', behavior: 'smooth' });
        var focusTarget = missing.indexOf('invoice_id') !== -1 ? invoiceSelect
          : missing.indexOf('amount') !== -1 ? amountInput : submitBtn;
        focusTarget.focus({ preventScroll: true });
      } else if (r.intent === 'document') {
        assistOut.innerHTML = replyHtml(replyText(r), r.mode,
          '<p class="hint">' + t('结果显示在右侧“查报销制度”里。', 'The result is in the “Claims policy” tab.') + '</p>');
        selectTab($('tab-policy'), false);
        var q = r.query || text;
        $('policy-input').value = q;
        searchPolicy(q);
      } else if (r.intent === 'analytics') {
        assistOut.innerHTML = replyHtml(replyText(r), r.mode,
          '<p class="hint">' + t('结果显示在右侧“看部门预算”里。', 'The result is in the “Department budget” tab.') + '</p>');
        selectTab($('tab-budget'), false);
        loadBudget();
      } else {
        assistOut.innerHTML = replyHtml(replyText(r) || t('没听懂你的意思。可以试试上面的示例。', 'Sorry, I did not understand that. Try one of the examples above.'), r.mode);
      }
    } catch (err) {
      assistOut.innerHTML = errorBox(friendly(err, t('助手识别', 'read your request')));
    } finally {
      assistSend.disabled = false;
    }
  }
  $('assist-form').addEventListener('submit', function (event) {
    event.preventDefault();
    ask(assistInput.value);
  });
  // 示例按钮：英文模式下如果按钮带了 data-example-en（已确认后端能识别的英文句子），就发英文句子
  document.querySelectorAll('[data-example]').forEach(function (b) {
    b.addEventListener('click', function () {
      var sentence = (EN && b.dataset.exampleEn) ? b.dataset.exampleEn : b.dataset.example;
      assistInput.value = sentence;
      ask(sentence);
    });
  });

  // ---------- 启动 ----------
  loadInvoices();
  loadClaims();
})();
