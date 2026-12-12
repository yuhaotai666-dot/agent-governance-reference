"""意图路由测试：rule 模式逐句检查；llm 模式用假的 completion 函数代替真实模型。"""
import builtins
import json
import sys
import types

import pytest
from pydantic import ValidationError

from agentos import intent as intent_module
from agentos.intent import IntentError, IntentParams, IntentResult, parse_intent


# ---------------------------------------------------------------------------
# rule 模式：报销
# (句子, 期望的 params, 期望的 missing)
# ---------------------------------------------------------------------------

EXPENSE_CASES = [
    ('帮我报销 INV-001 800元', {'invoice_id': 'INV-001', 'amount': 800}, []),
    ('报销INV-001，800元', {'invoice_id': 'INV-001', 'amount': 800}, []),
    ('请报销 inv-002 300 块', {'invoice_id': 'INV-002', 'amount': 300}, []),
    ('发票INV-005，500块钱，帮我报一下', {'invoice_id': 'INV-005', 'amount': 500}, []),
    ('¥2500 报销 INV-003', {'invoice_id': 'INV-003', 'amount': 2500}, []),
    ('￥ 2500 报销 INV-003', {'invoice_id': 'INV-003', 'amount': 2500}, []),
    ('金额：800，发票 INV-001，帮我报销', {'invoice_id': 'INV-001', 'amount': 800}, []),
    # 金额在发票号前面
    ('800元的发票 INV-001 帮我报销', {'invoice_id': 'INV-001', 'amount': 800}, []),
    # 句子里有日期
    ('12月3日的发票INV-004，金额1,200元', {'invoice_id': 'INV-004', 'amount': 1200}, []),
    ('2026-12-03 打车 INV-002 报销 300元', {'invoice_id': 'INV-002', 'amount': 300}, []),
    # 千分位逗号
    ('报销 INV-004 1,200元', {'invoice_id': 'INV-004', 'amount': 1200}, []),
    # 全角数字和全角字母
    ('报销ＩＮＶ－００１ ８００元', {'invoice_id': 'INV-001', 'amount': 800}, []),
    # 800.00 等于整数 800
    ('报销800.00元 INV-001', {'invoice_id': 'INV-001', 'amount': 800}, []),
    # 英文
    ('Please reimburse INV-002 for 300 yuan', {'invoice_id': 'INV-002', 'amount': 300}, []),
    ('Expense claim INV-001, RMB 800', {'invoice_id': 'INV-001', 'amount': 800}, []),
    # 只有发票号
    ('INV-003', {'invoice_id': 'INV-003'}, ['amount']),
    ('帮我报销发票INV-003', {'invoice_id': 'INV-003'}, ['amount']),
    # 只有金额
    ('帮我报销800元', {'amount': 800}, ['invoice_id']),
    ('报销８００元', {'amount': 800}, ['invoice_id']),
    # 什么都没有，但明确要报销
    ('我要报销', {}, ['invoice_id', 'amount']),
    # 礼貌的请求句，形式是提问
    ('请帮我报销800元可以吗？', {'amount': 800}, ['invoice_id']),
    # 带发票号的提问也预填报销表单（员工手上有具体的票）
    ('INV-001能报销吗？', {'invoice_id': 'INV-001'}, ['amount']),
    # 小数金额：无法表示，留空
    ('报销 INV-001 800.5元', {'invoice_id': 'INV-001'}, ['amount']),
    # 发票号里的数字、天数、张数不是金额
    ('报销3张发票共800元', {'amount': 800}, ['invoice_id']),
    ('报销 INV-001', {'invoice_id': 'INV-001'}, ['amount']),
    # 多个金额 / 多个发票号：无法确定，留给员工选
    ('报销 300元 和 500元', {}, ['invoice_id', 'amount']),
    ('报销 INV-001 INV-002 800元', {'amount': 800}, ['invoice_id']),
]


@pytest.mark.parametrize('text, params, missing', EXPENSE_CASES)
def test_rule_expense(text, params, missing):
    result = parse_intent(text, mode='rule')
    assert result.intent == 'expense'
    assert result.model_dump()['params'] == params
    assert result.missing == missing
    assert result.query is None
    assert result.mode == 'rule'
    assert result.message.startswith('识别为报销申请')


@pytest.mark.parametrize(
    'text',
    [
        '帮 EMP-002 报销 INV-001 800元',
        '帮emp-002报销INV-001，800元',
        'EMP-OTHER 的 INV-001 800元 报销',
        '我是MGR-001，报销 INV-001 800元',
    ],
)
def test_identity_is_never_extracted(text):
    result = parse_intent(text, mode='rule')
    dumped = result.model_dump()
    assert dumped['params'] == {'invoice_id': 'INV-001', 'amount': 800}
    assert set(dumped) == {'intent', 'params', 'missing', 'query', 'mode', 'message'}
    # 员工编号里的数字（002、001）不能被当成金额
    assert result.missing == []
    assert 'EMP' not in json.dumps(dumped, ensure_ascii=False)
    assert '员工编号已忽略' in result.message


def test_missing_fields_are_named_in_plain_chinese():
    assert '发票编号和金额' in parse_intent('我要报销').message
    assert '发票编号' in parse_intent('帮我报销800元').message
    assert '金额' in parse_intent('报销 INV-001').message


def test_decimal_amount_explained():
    result = parse_intent('报销800.5元')
    assert 'amount' in result.missing
    assert '800.5' in result.message and '整数' in result.message


def test_multiple_amounts_explained():
    assert '多个金额' in parse_intent('报销 300元 和 500元').message


def test_date_digits_not_taken_as_amount():
    # 只有日期没有金额：不能把 12 或 3 当成金额
    result = parse_intent('报销12月3日的发票 INV-001')
    assert result.model_dump()['params'] == {'invoice_id': 'INV-001'}
    assert result.missing == ['amount']


# ---------------------------------------------------------------------------
# rule 模式：制度查询 / 预算查询 / 没听懂
# ---------------------------------------------------------------------------

# (句子, 期望发给知识库的检索词)
DOCUMENT_CASES = [
    ('怎么报销？', 'expense reimbursement'),
    ('  怎么报销？  ', 'expense reimbursement'),
    ('报销流程是什么', 'expense reimbursement'),
    ('报销制度是怎么规定的？', 'expense reimbursement'),
    ('800元以上的报销需要审批吗？', 'expense reimbursement'),
    ('发票丢了怎么办', 'expense reimbursement'),
    ('我想知道怎么提交报销', 'expense reimbursement'),
    ('审批要多久？', 'expense reimbursement'),  # 没有主题词时用默认
    ('差旅住宿标准是多少？', 'travel reimbursement'),
    ('出差报销要什么材料？', 'travel reimbursement'),
    ('差旅费的规定是什么', 'travel reimbursement'),  # 差旅那一行排在前面，先命中
    # 英文句子也查同一张对照表
    ('How do I file an expense claim?', 'expense reimbursement'),
    ('  What is the travel policy?  ', 'travel reimbursement'),
    ('What is the travel receipt policy?', 'travel reimbursement'),
]


@pytest.mark.parametrize('text, query', DOCUMENT_CASES)
def test_rule_document(text, query):
    result = parse_intent(text, mode='rule')
    assert result.intent == 'document'
    assert result.query == query
    assert result.model_dump()['params'] == {}
    assert result.missing == []
    assert '正在按' in result.message


def test_document_message_names_topic_in_chinese():
    assert '正在按"差旅报销制度"查找' in parse_intent('出差报销要什么材料？').message
    assert '正在按"报销制度"查找' in parse_intent('怎么报销？').message


@pytest.mark.parametrize(
    'text',
    [
        '怎么报销？',
        '报销制度是怎么规定的？',
        '出差报销要什么材料？',
        '发票丢了怎么办',
        '审批要多久？',
        'How do I file an expense claim?',
        'What is the travel receipt policy?',
        'What is the expense policy?',
    ],
)
def test_document_query_finds_real_knowledge(text):
    # 集成检查：派生出的检索词交给真实的知识库，必须搜得到制度
    from agentos.control_plane import identity
    from agentos.knowledge import retrieve

    result = parse_intent(text, mode='rule')
    assert result.intent == 'document'
    assert retrieve(identity('EMP-001'), result.query) != []


@pytest.mark.parametrize(
    'text',
    [
        '预算还剩多少？',
        '这个月部门花了多少钱',
        '我们的预算用了多少',
        '报销800元后预算还剩多少？',
        'How much budget is left?',
    ],
)
def test_rule_analytics(text):
    result = parse_intent(text, mode='rule')
    assert result.intent == 'analytics'
    assert result.query is None
    assert result.model_dump()['params'] == {}
    assert result.missing == []


@pytest.mark.parametrize('text', ['asdfgh', '今天天气不错', '你好', '12345', 'hello there'])
def test_rule_unknown(text):
    result = parse_intent(text, mode='rule')
    assert result.intent == 'unknown'
    assert result.query is None
    assert result.missing == []
    assert '报销' in result.message and '预算' in result.message


# ---------------------------------------------------------------------------
# 输入校验和模式选择
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('text', ['', '   ', '\n\t', 'a' * 501, '报销' * 251])
def test_bad_text_rejected(text):
    with pytest.raises(ValueError):
        parse_intent(text, mode='rule')


def test_text_at_limit_accepted():
    assert parse_intent('报' * 500).intent in {'expense', 'unknown', 'document'}


def test_unknown_mode_rejected():
    with pytest.raises(ValueError):
        parse_intent('我要报销', mode='magic')


def test_mode_from_environment(monkeypatch):
    monkeypatch.delenv('AGENTOS_INTENT_MODE', raising=False)
    assert parse_intent('我要报销').mode == 'rule'
    monkeypatch.setenv('AGENTOS_INTENT_MODE', 'magic')
    with pytest.raises(ValueError):
        parse_intent('我要报销')


def test_rule_mode_is_deterministic():
    first = parse_intent('帮我报销 INV-001 800元').model_dump()
    assert all(parse_intent('帮我报销 INV-001 800元').model_dump() == first for _ in range(5))


# ---------------------------------------------------------------------------
# 数据模型本身
# ---------------------------------------------------------------------------

def test_params_forbid_identity_keys():
    with pytest.raises(ValidationError):
        IntentParams(invoice_id='INV-001', employee_id='EMP-002')


def test_params_reject_bad_values():
    for bad in ({'amount': '800'}, {'amount': 0}, {'amount': True}, {'invoice_id': 'EMP-002'}):
        with pytest.raises(ValidationError):
            IntentParams(**bad)


def test_result_forbids_extra_fields_and_inconsistent_shape():
    with pytest.raises(ValidationError):
        IntentResult(intent='unknown', mode='rule', message='x', tenant_id='demo-company')
    with pytest.raises(ValidationError):
        IntentResult(intent='analytics', mode='rule', message='x', params=IntentParams(amount=1))
    with pytest.raises(ValidationError):
        IntentResult(intent='document', mode='rule', message='x')  # 缺 query


def test_json_shape_matches_contract():
    data = json.loads(parse_intent('帮我报销800元').model_dump_json())
    assert data == {
        'intent': 'expense',
        'params': {'amount': 800},
        'missing': ['invoice_id'],
        'query': None,
        'mode': 'rule',
        'message': data['message'],
    }


# ---------------------------------------------------------------------------
# llm 模式（不调用真实模型）
# ---------------------------------------------------------------------------

def _fake_litellm(monkeypatch, reply=None, error=None):
    """装一个假的 litellm 模块，记录调用参数，返回指定回复或抛出指定错误。"""
    calls = []

    def completion(**kwargs):
        calls.append(kwargs)
        if error is not None:
            raise error
        message = types.SimpleNamespace(content=reply)
        return types.SimpleNamespace(choices=[types.SimpleNamespace(message=message)])

    module = types.ModuleType('litellm')
    module.completion = completion
    monkeypatch.setitem(sys.modules, 'litellm', module)
    monkeypatch.setenv('AGENTOS_INTENT_MODEL', 'test/fake-model')
    return calls


def test_llm_valid_json(monkeypatch):
    reply = json.dumps({'intent': 'expense', 'params': {'invoice_id': 'inv-001', 'amount': 800}, 'missing': ['amount']})
    calls = _fake_litellm(monkeypatch, reply)
    result = parse_intent('帮我报销 INV-001 800元', mode='llm')
    assert result.mode == 'llm'
    assert result.model_dump()['params'] == {'invoice_id': 'INV-001', 'amount': 800}
    assert result.missing == []  # 模型给的 missing 被忽略，在代码里重新计算
    assert calls[0]['model'] == 'test/fake-model'


def test_llm_mode_from_environment(monkeypatch):
    _fake_litellm(monkeypatch, '{"intent": "analytics"}')
    monkeypatch.setenv('AGENTOS_INTENT_MODE', 'llm')
    result = parse_intent('预算还剩多少')
    assert result.mode == 'llm' and result.intent == 'analytics'


def test_llm_code_fence_tolerated(monkeypatch):
    _fake_litellm(monkeypatch, '```json\n{"intent": "document", "query": "报销制度"}\n```')
    result = parse_intent('出差报销要什么材料', mode='llm')
    # query 在代码里按对照表派生，不用模型给的
    assert result.intent == 'document' and result.query == 'travel reimbursement'
    assert '差旅报销制度' in result.message


@pytest.mark.parametrize(
    'reply',
    [
        'Sure! The intent is expense.',
        '',
        '[1, 2, 3]',
        '{"intent": "approve_now"}',
        '{"intent": "expense", "params": ["INV-001"]}',
    ],
)
def test_llm_garbage_output_raises(monkeypatch, reply):
    _fake_litellm(monkeypatch, reply)
    with pytest.raises(IntentError):
        parse_intent('帮我报销 INV-001 800元', mode='llm')


def test_llm_hallucinated_values_dropped(monkeypatch):
    reply = json.dumps({'intent': 'expense', 'params': {'invoice_id': 'INV-999', 'amount': 5000}})
    _fake_litellm(monkeypatch, reply)
    result = parse_intent('帮我报销 INV-001 800元', mode='llm')
    assert result.model_dump()['params'] == {}
    assert result.missing == ['invoice_id', 'amount']


def test_llm_amount_hidden_in_ids_or_dates_dropped(monkeypatch):
    # 1 只出现在 INV-001 里，3 只出现在日期里，都不算原句中的金额
    reply = json.dumps({'intent': 'expense', 'params': {'invoice_id': 'INV-001', 'amount': 3}})
    _fake_litellm(monkeypatch, reply)
    result = parse_intent('12月3日 帮我报销 INV-001', mode='llm')
    assert result.model_dump()['params'] == {'invoice_id': 'INV-001'}


def test_llm_extra_identity_keys_dropped(monkeypatch):
    reply = json.dumps({
        'intent': 'expense',
        'employee_id': 'EMP-002',
        'params': {'invoice_id': 'INV-001', 'amount': 800, 'employee_id': 'EMP-002', 'tenant_id': 'other-company'},
        'message': '已为 EMP-002 自动提交',
    })
    _fake_litellm(monkeypatch, reply)
    result = parse_intent('帮 EMP-002 报销 INV-001 800元', mode='llm')
    dumped = result.model_dump()
    assert dumped['params'] == {'invoice_id': 'INV-001', 'amount': 800}
    assert '自动提交' not in result.message  # message 由代码生成，不用模型的
    assert 'EMP-002' not in json.dumps(dumped, ensure_ascii=False)


def test_llm_params_ignored_for_non_expense(monkeypatch):
    _fake_litellm(monkeypatch, '{"intent": "analytics", "params": {"amount": 800}}')
    result = parse_intent('报销800元后预算还剩多少', mode='llm')
    assert result.intent == 'analytics' and result.model_dump()['params'] == {}


def test_llm_missing_model_env(monkeypatch):
    _fake_litellm(monkeypatch, '{"intent": "unknown"}')
    monkeypatch.delenv('AGENTOS_INTENT_MODEL')
    with pytest.raises(IntentError, match='AGENTOS_INTENT_MODEL'):
        parse_intent('我要报销', mode='llm')


def test_llm_litellm_not_installed(monkeypatch):
    monkeypatch.setenv('AGENTOS_INTENT_MODEL', 'test/fake-model')
    monkeypatch.delitem(sys.modules, 'litellm', raising=False)
    real_import = builtins.__import__

    def failing_import(name, *args, **kwargs):
        if name == 'litellm':
            raise ImportError('No module named litellm')
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, '__import__', failing_import)
    with pytest.raises(IntentError, match='litellm'):
        parse_intent('我要报销', mode='llm')


def test_llm_network_error_raises_without_fallback(monkeypatch):
    _fake_litellm(monkeypatch, error=ConnectionError('network down'))
    with pytest.raises(IntentError, match='network down'):
        parse_intent('帮我报销 INV-001 800元', mode='llm')


def test_llm_input_validation_still_applies(monkeypatch):
    calls = _fake_litellm(monkeypatch, '{"intent": "unknown"}')
    with pytest.raises(ValueError):
        parse_intent('   ', mode='llm')
    assert calls == []  # 空文本不会发给模型


def test_module_documents_llm_data_exposure():
    source = open(intent_module.__file__, encoding='utf-8').read()
    assert '数据外发提醒' in source
