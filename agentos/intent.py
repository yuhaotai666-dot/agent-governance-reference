"""意图路由：把员工说的一句话，翻译成"该打开哪个表单、预先填什么"。

用大白话讲这个模块在做什么
--------------------------
员工在网页上输入一句话，例如"帮我报销 INV-001 800元"。本模块只负责回答两个问题：

1. 他想干什么？（intent）
   - expense   ：提交报销
   - document  ：查询报销制度、规定、流程
   - analytics ：查询预算花了多少、还剩多少
   - unknown   ：没听懂
2. 如果是报销，句子里有没有发票编号和金额？（params）找到就预填，找不到就列进 missing。

它**只做解析，从不执行**：不创建任务、不审批、不写回。网页拿到结果后，仍然要员工自己确认再提交。

身份（员工编号、租户）**永远不从句子里取**。就算句子写了"帮 EMP-002 报销"，
结果里也只有发票和金额；真正的身份只来自登录令牌（见 docs/WEB_CONTRACT.md 第 0 节）。

如果是制度查询，query 不是原句，而是知识库能搜到的英文检索词（见下方 DOCUMENT_TOPICS 对照表），
例如"差旅报销要什么材料？"会变成 "travel reimbursement"。

两种模式
--------
- rule（默认）：只用正则表达式和关键词，不需要任何外部依赖，同一句话永远得到同一结果。
- llm（需要显式开启）：把句子交给大模型理解，再用和 rule 模式相同的 Pydantic 模型校验。
  失败时直接抛 IntentError，**不会偷偷退回 rule 模式**（项目统一规则：失败要显式报错）。

"提问"和"请求"怎么区分（rule 模式）
-----------------------------------
"怎么报销？" 和 "帮我报销800元" 都含"报销"，判断规则按顺序是：

1. 句子里有发票编号（如 INV-001）→ 报销。具体的发票号说明他手上有一张要处理的票。
2. 句子里有金额，并且（不是提问句，或者带有"帮我/我要/请帮"这类请求词）→ 报销。
3. 句子不是提问句，也没有"制度/流程/标准"等制度词（例如"我要报销"）→ 报销，发票和金额都列为缺少。
4. 否则，有预算类词语 → 预算查询；有制度类词语，或者是关于报销的提问 → 制度查询。
5. 都不是 → 没听懂。

"提问句"指含有：？ 吗 呢 怎么 如何 什么 哪些 是否 能否 请问 how what ... 等提问标记。
所以"800元以上的报销需要审批吗？"是制度查询（提问 + 没有请求词 + 没有发票号），
而"请帮我报销800元可以吗？"是报销（有请求词"帮我"和金额）。
"""
from __future__ import annotations

import json
import os
import re
import unicodedata
from typing import Literal

from pydantic import Field, ValidationError, model_serializer, model_validator

from .domain import Model


MAX_TEXT_LENGTH = 500
DEFAULT_MODE = 'rule'
ALLOWED_MODES = ('rule', 'llm')

# 报销表单里可以预填的字段，只有这两个
ALLOWED_PARAM_KEYS = ('invoice_id', 'amount')

# 给员工看的字段中文名
FIELD_NAMES_ZH = {'invoice_id': '发票编号', 'amount': '金额'}


# ---------------------------------------------------------------------------
# 1. 数据模型（和 docs/WEB_CONTRACT.md 4.4 节的 JSON 一一对应）
# ---------------------------------------------------------------------------

class IntentParams(Model):
    """报销表单预填值。只允许 invoice_id 和 amount 两个键，其他键（如 employee_id）会被拒绝。"""

    invoice_id: str | None = Field(default=None, pattern=r'^INV-\d+$')
    amount: int | None = Field(default=None, strict=True, gt=0)  # 整数人民币元

    @model_serializer(mode='wrap')
    def _drop_empty_keys(self, handler):
        # 输出 JSON 时，没识别到的键直接不出现，而不是写成 null
        data = handler(self)
        return {key: value for key, value in data.items() if value is not None}


class IntentResult(Model):
    intent: Literal['expense', 'document', 'analytics', 'unknown']
    params: IntentParams = Field(default_factory=IntentParams)
    missing: list[Literal['invoice_id', 'amount']] = Field(default_factory=list)
    query: str | None = None
    mode: Literal['rule', 'llm']
    message: str = Field(min_length=1)

    @model_validator(mode='after')
    def _fields_match_intent(self):
        # 只有报销才可能有预填值和缺失字段；只有制度查询才有 query
        if self.intent != 'expense':
            if self.params.invoice_id is not None or self.params.amount is not None:
                raise ValueError('params only allowed for expense intent')
            if self.missing:
                raise ValueError('missing only allowed for expense intent')
        if (self.intent == 'document') != (self.query is not None):
            raise ValueError('query must be set exactly when intent is document')
        return self


class IntentError(RuntimeError):
    """LLM 模式失败（没装 litellm、没配模型、网络错误、模型输出无法解析）时抛出。"""


# ---------------------------------------------------------------------------
# 2. 正则表达式（每个都写明它匹配什么）
# ---------------------------------------------------------------------------

# 发票编号。匹配 "INV-001"、"inv-12"、"INV001"（不区分大小写），数字部分被单独取出。
# 前面不能紧挨字母或数字，避免把 "XINV-001" 当成发票号。
INVOICE_RE = re.compile(r'(?<![A-Za-z0-9])INV-?(\d+)(?!\d)', re.IGNORECASE)

# 员工编号等身份代码。匹配 "EMP-002"、"emp-002"、"MGR-001"、"EMP-OTHER"（字母部分全大写）。
# 不匹配英文连字符单词如 "re-submit"。
# 这些只用来"挖掉"，防止里面的数字被当成金额；结果里永远不会出现它们。
IDENTITY_CODE_RE = re.compile(r'(?<![A-Za-z0-9])(?:[A-Za-z]{2,5}-\d+|[A-Z]{2,5}-[A-Z]+)(?![A-Za-z0-9])')

# 日期和时间。匹配 "2026年"、"12月"、"3日"、"5号"、"2026-12-03"、"12/3"、"9:30"、"9点"。
# 同样只用来挖掉，防止 "12月3日" 里的 12 和 3 被当成金额。
DATE_RE = re.compile(
    r'\d{4}[-/.]\d{1,2}[-/.]\d{1,2}'   # 2026-12-03、2026/12/3
    r'|\d{1,2}/\d{1,2}'                # 12/3
    r'|\d{1,2}:\d{2}'                  # 9:30
    r'|\d+\s*(?:年|月|日|号|点|周|天)'   # 2026年、12月、3日、5号、9点、3天
)

# 一个数字：普通整数 "800"，或带千分位逗号的 "1,200"，后面可以跟小数 ".5"。
# 前面不能是字母、数字、小数点、连字符或"数字+逗号"，避免截取 "A800"、"1.800"、"12,3456" 的一部分；
# 但 "INV-001,800元" 里逗号前是被挖掉的发票号，800 仍然可以识别。
_NUMBER = r'(?<![A-Za-z0-9.\-])(?<!\d,)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?!\d)(?!,\d)'

# 金额写法一：数字在前，单位在后。匹配 "800元"、"800 块"、"800块钱"、"1,200元"、"800 yuan"、"800 RMB"。
AMOUNT_WITH_UNIT_RE = re.compile(
    _NUMBER + r'\s*(?:元|块钱|块|圆|yuan\b|rmb\b|cny\b)',
    re.IGNORECASE,
)

# 金额写法二：符号或"金额"在前，数字在后。匹配 "¥800"、"￥ 800"、"RMB 800"、"金额800"、"金额：800"、"amount 800"。
# 注意：全角的 "￥" 在 NFKC 规范化后会变成半角 "¥"。
AMOUNT_WITH_PREFIX_RE = re.compile(
    r'(?:¥|rmb|cny|金额|amount)\s*(?:是|为|:)?\s*' + _NUMBER,
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# 3. 关键词（小写；英文会先转小写再比较）
# ---------------------------------------------------------------------------

EXPENSE_WORDS = ('报销', '发票', '报账', 'reimburse', 'expense claim', 'expense', 'invoice', 'claim')

DOCUMENT_WORDS = (
    '制度', '规定', '政策', '标准', '流程', '规则', '上限', '要求', '材料', '手续', '审批',
    'policy', 'policies', 'rule', 'limit', 'process', 'procedure', 'standard',
)

ANALYTICS_WORDS = (
    '预算', '还剩', '剩多少', '剩余', '花了多少', '花费', '支出', '用了多少',
    'budget', 'remaining', 'spent', 'spend',
)

QUESTION_WORDS = (
    '?', '吗', '呢', '怎么', '怎样', '如何', '什么', '哪些', '哪个', '是否', '能否', '可否', '请问', '多少',
    'how', 'what', 'which', 'when', 'can i', 'do i', 'does', 'is there', 'are there',
)

REQUEST_WORDS = (
    '帮我', '帮忙', '我要', '我想报', '申请', '提交', '给我报', '麻烦', '请帮',
    'please', 'i want', "i'd like", 'help me', 'submit', 'file a',
)

UNKNOWN_MESSAGE = (
    '暂时没听懂，你可以试试：提交报销（如"帮我报销 INV-001 800元"）、'
    '查询报销制度（如"差旅报销标准是什么？"）、或查看预算（如"预算还剩多少？"）。'
)


# ---------------------------------------------------------------------------
# 4. 对外入口
# ---------------------------------------------------------------------------

def parse_intent(text: str, mode: str | None = None) -> IntentResult:
    """解析一句话。mode=None 时读环境变量 AGENTOS_INTENT_MODE（默认 rule）。"""
    chosen_mode = _resolve_mode(mode)
    clean_text = _validate_text(text)
    if chosen_mode == 'llm':
        return _parse_with_llm(clean_text)
    return _parse_with_rules(clean_text)


def _resolve_mode(mode: str | None) -> str:
    if mode is None:
        mode = os.environ.get('AGENTOS_INTENT_MODE') or DEFAULT_MODE
    mode = str(mode).strip().lower()
    if mode not in ALLOWED_MODES:
        raise ValueError(f'unknown intent mode: {mode!r} (use rule or llm)')
    return mode


def _validate_text(text: str) -> str:
    if not isinstance(text, str):
        raise ValueError('text must be a string')
    if len(text) > MAX_TEXT_LENGTH:
        raise ValueError(f'text too long (max {MAX_TEXT_LENGTH} characters)')
    stripped = text.strip()
    if not stripped:
        raise ValueError('text is empty')
    return stripped


# ---------------------------------------------------------------------------
# 5. rule 模式
# ---------------------------------------------------------------------------

def _parse_with_rules(text: str) -> IntentResult:
    normalized = _normalize(text)
    lowered = normalized.lower()

    invoice = _find_invoice(normalized)
    amount = _find_amount(normalized)

    intent = _classify(lowered, invoice, amount)
    if intent == 'expense':
        return _build_expense_result(normalized, invoice, amount, mode='rule')
    return _build_other_result(intent, text, mode='rule')


def _normalize(text: str) -> str:
    """NFKC 规范化：全角数字 "８００" 变成 "800"，全角 "￥" 变成 "¥"，全角 "？" 变成 "?"。"""
    return unicodedata.normalize('NFKC', text)


def _contains_any(lowered: str, words) -> bool:
    return any(word in lowered for word in words)


def _classify(lowered: str, invoice: dict, amount: dict) -> str:
    """按模块说明里的顺序判断意图。"""
    is_question = _contains_any(lowered, QUESTION_WORDS)
    is_request = _contains_any(lowered, REQUEST_WORDS)
    about_expense = _contains_any(lowered, EXPENSE_WORDS) or invoice['found']
    about_document = _contains_any(lowered, DOCUMENT_WORDS)
    about_analytics = _contains_any(lowered, ANALYTICS_WORDS)
    has_amount = amount['found']

    if about_expense:
        # 规则 1：有具体发票号
        if invoice['found']:
            return 'expense'
        # 规则 2：有金额，而且是陈述句或带请求词
        if has_amount and (is_request or not is_question):
            return 'expense'
        # 规则 3：陈述句，且不是在问制度/预算，如"我要报销"
        if not is_question and not about_document and not about_analytics:
            return 'expense'

    # 规则 4
    if about_analytics:
        return 'analytics'
    if about_document or (about_expense and is_question):
        return 'document'
    # 规则 5
    return 'unknown'


def _find_invoice(normalized: str) -> dict:
    """找发票编号。返回 {'found': 是否出现过, 'value': 唯一的编号或 None, 'candidates': 全部编号}。"""
    candidates = []
    for match in INVOICE_RE.finditer(normalized):
        invoice_id = 'INV-' + match.group(1)
        if invoice_id not in candidates:
            candidates.append(invoice_id)
    value = candidates[0] if len(candidates) == 1 else None
    return {'found': bool(candidates), 'value': value, 'candidates': candidates}


def _blank_out_protected_spans(normalized: str) -> str:
    """把发票号、员工编号、日期替换成空格，剩下的数字才有资格当金额。"""
    without_ids = INVOICE_RE.sub(' ', normalized)
    without_ids = IDENTITY_CODE_RE.sub(' ', without_ids)
    return DATE_RE.sub(' ', without_ids)


def _find_amount(normalized: str) -> dict:
    """找金额。返回 {'found', 'value', 'candidates', 'decimals'}。

    - value：只有一个整数金额时才有值
    - candidates：所有不同的整数金额（多于一个时无法确定，交给员工选）
    - decimals：带小数的金额原文，如 "800.5"（本项目只支持整数元）
    """
    searchable = _blank_out_protected_spans(normalized)
    candidates = []
    decimals = []
    matches = list(AMOUNT_WITH_UNIT_RE.finditer(searchable)) + list(AMOUNT_WITH_PREFIX_RE.finditer(searchable))
    for match in matches:
        integer_part, fraction_part = match.group(1), match.group(2)
        number = int(integer_part.replace(',', ''))
        if fraction_part and int(fraction_part[1:]) != 0:
            # 800.5 元：不是整数，不能预填
            original = integer_part + fraction_part
            if original not in decimals:
                decimals.append(original)
            continue
        # 800.00 元等于 800 元，可以接受；0 元不是有效金额
        if number > 0 and number not in candidates:
            candidates.append(number)
    value = candidates[0] if len(candidates) == 1 and not decimals else None
    found = bool(candidates or decimals)
    return {'found': found, 'value': value, 'candidates': candidates, 'decimals': decimals}


# ---------------------------------------------------------------------------
# 6. 组装结果和给员工看的提示语
# ---------------------------------------------------------------------------

def _build_expense_result(normalized: str, invoice: dict, amount: dict, mode: str) -> IntentResult:
    params = IntentParams(invoice_id=invoice['value'], amount=amount['value'])
    missing = _missing_fields(params)
    message = _expense_message(normalized, invoice, amount, missing)
    return IntentResult(intent='expense', params=params, missing=missing, query=None, mode=mode, message=message)


def _build_other_result(intent: str, original_text: str, mode: str) -> IntentResult:
    if intent == 'document':
        query, label = _document_query(original_text)
        message = f'识别为制度查询，正在按"{label}"查找相关制度。'
        return IntentResult(intent='document', query=query, mode=mode, message=message)
    messages = {
        'analytics': '识别为预算查询，将为你查看当前预算使用情况。',
        'unknown': UNKNOWN_MESSAGE,
    }
    return IntentResult(intent=intent, query=None, mode=mode, message=messages[intent])


# 制度查询的"检索词对照表"。
# 知识库（agentos/knowledge.py）里的制度原文是英文，例如
#   "travel reimbursement: retain valid receipts."
#   "expense reimbursement: valid invoice and available budget required; ..."
# 检索时要求检索词的每个英文单词都出现在原文里，所以中文原句直接拿去搜永远搜不到。
# 这里按句子里的主题词，换成知识库能匹配的英文检索词。
#
# 每一行：(句子里出现任一关键词, 发给知识库的检索词, 给员工看的中文名)
# 从上到下检查，先命中的那一行生效；想支持新主题，照样子加一行即可。
DOCUMENT_TOPICS = [
    (('差旅', '出差', '住宿', '机票', '车票', '收据', 'travel', 'trip', 'receipt'), 'travel reimbursement', '差旅报销制度'),
    (('报销', '发票', '制度', '规定', '政策', '标准', '流程', 'expense', 'invoice', 'policy'), 'expense reimbursement', '报销制度'),
]

# 一行都没命中时（例如只问了"审批要多久？"），按最通用的报销制度查
DEFAULT_DOCUMENT_TOPIC = ('expense reimbursement', '报销制度')


def _document_query(original_text: str) -> tuple[str, str]:
    """返回 (检索词, 中文名)。中文和英文句子都查同一张对照表。"""
    lowered = _normalize(original_text).strip().lower()
    for keywords, query, label in DOCUMENT_TOPICS:
        if _contains_any(lowered, keywords):
            return query, label
    return DEFAULT_DOCUMENT_TOPIC


def _missing_fields(params: IntentParams) -> list[str]:
    """缺失字段总是在代码里重新计算，不信任任何外部（包括大模型）给的 missing。"""
    return [key for key in ALLOWED_PARAM_KEYS if getattr(params, key) is None]


def _expense_message(normalized: str, invoice: dict, amount: dict, missing: list[str]) -> str:
    """拼一句给非技术员工看的中文提示。"""
    notes = []
    if len(invoice['candidates']) > 1:
        notes.append(f"句子里有多个发票编号（{'、'.join(invoice['candidates'])}），请在表单中选择一个")
    if amount['decimals']:
        notes.append(f"金额 {'、'.join(amount['decimals'])} 元带小数，本系统只支持整数元，请填写整数金额")
    elif len(amount['candidates']) > 1:
        shown = '、'.join(str(number) for number in amount['candidates'])
        notes.append(f"句子里有多个金额（{shown}），请在表单中确认正确的金额")
    if IDENTITY_CODE_RE.search(INVOICE_RE.sub(' ', normalized)):
        notes.append('句中的员工编号已忽略，报销人以当前登录账号为准')

    if missing:
        missing_zh = '和'.join(FIELD_NAMES_ZH[key] for key in missing)
        head = f'识别为报销申请，还缺少{missing_zh}，请在表单中补充后再提交'
    else:
        head = '识别为报销申请，请确认表单后提交'
    return '；'.join([head] + notes) + '。'


# ---------------------------------------------------------------------------
# 7. llm 模式（默认关闭）
# ---------------------------------------------------------------------------
#
# !!! 数据外发提醒 !!!
# LLM 模式会把员工输入的【原句】发给 AGENTOS_INTENT_MODEL 配置的模型供应商，
# 原句里可能有发票编号、金额，甚至同事的员工编号。
# 项目其他地方（model_gateway.py）只发送合成的布尔值，从不发送 ID、金额或原文；
# 这里的数据暴露面比项目其他部分允许的更大，所以默认关闭，只有显式设置
# mode='llm' 或 AGENTOS_INTENT_MODE=llm 才会启用。启用前请确认供应商已获批准。
#
# 模型输出同样只是"建议"：
# - 只读取 intent 和 params 里的 invoice_id / amount，其他键一律丢弃；
# - 发票号和金额必须在原句里真实出现过，否则丢弃（防止模型编造）；
# - missing、query、message 都在代码里重新生成，不用模型给的。

LLM_SYSTEM_PROMPT = (
    'You classify one employee sentence for an expense system. '
    'Reply with ONLY a JSON object, no prose, no code fences: '
    '{"intent": "expense"|"document"|"analytics"|"unknown", '
    '"params": {"invoice_id": "INV-001", "amount": 800}}. '
    'intent: expense = wants to submit a reimbursement; document = asks about policy/rules/process; '
    'analytics = asks about budget spent/remaining; otherwise unknown. '
    'params only for expense, only invoice_id (like INV-001) and amount (integer yuan), '
    'and only if they literally appear in the sentence. Never output employee or tenant IDs.'
)


def _parse_with_llm(text: str) -> IntentResult:
    raw_reply = _call_llm(text)
    data = _load_llm_json(raw_reply)
    intent = data.get('intent')
    if intent not in ('expense', 'document', 'analytics', 'unknown'):
        raise IntentError(f'model returned invalid intent: {intent!r}')
    if intent != 'expense':
        return _build_other_result(intent, text, mode='llm')

    normalized = _normalize(text)
    raw_params = data.get('params') or {}
    if not isinstance(raw_params, dict):
        raise IntentError('model returned params that is not a JSON object')
    invoice_id = _verified_llm_invoice(raw_params.get('invoice_id'), normalized)
    amount = _verified_llm_amount(raw_params.get('amount'), normalized)

    try:
        params = IntentParams(invoice_id=invoice_id, amount=amount)
        missing = _missing_fields(params)
        message = _expense_message(
            normalized,
            {'candidates': [invoice_id] if invoice_id else []},
            {'candidates': [amount] if amount else [], 'decimals': []},
            missing,
        )
        return IntentResult(intent='expense', params=params, missing=missing, query=None, mode='llm', message=message)
    except ValidationError as error:
        raise IntentError(f'model output failed validation: {error}') from error


def _call_llm(text: str) -> str:
    model = os.environ.get('AGENTOS_INTENT_MODEL')
    if not model:
        raise IntentError('LLM intent mode needs AGENTOS_INTENT_MODEL set to an approved provider/model ID')
    try:
        from litellm import completion
    except ImportError as error:
        raise IntentError('LLM intent mode needs litellm: pip install "litellm>=1,<2"') from error
    try:
        response = completion(
            model=model,
            messages=[
                {'role': 'system', 'content': LLM_SYSTEM_PROMPT},
                {'role': 'user', 'content': text},
            ],
            max_tokens=150,
            timeout=15,
            num_retries=0,
        )
        content = response.choices[0].message.content
    except Exception as error:  # 网络、鉴权、限流等任何错误都显式报出
        raise IntentError(f'LLM call failed: {type(error).__name__}: {error}') from error
    if not isinstance(content, str) or not content.strip():
        raise IntentError('model returned an empty reply')
    return content


def _load_llm_json(raw_reply: str) -> dict:
    """解析模型回复。只容忍外面包了一层 ```json ... ``` 代码块，其余必须是严格 JSON 对象。"""
    body = raw_reply.strip()
    fenced = re.fullmatch(r'```(?:json)?\s*(.*?)\s*```', body, re.DOTALL)
    if fenced:
        body = fenced.group(1)
    try:
        data = json.loads(body)
    except json.JSONDecodeError as error:
        raise IntentError(f'model reply is not valid JSON: {raw_reply[:200]!r}') from error
    if not isinstance(data, dict):
        raise IntentError('model reply is not a JSON object')
    return data


def _verified_llm_invoice(value, normalized: str) -> str | None:
    """模型给的发票号必须能在原句里被同一条正则找到，否则丢弃。"""
    if not isinstance(value, str):
        return None
    candidate = _normalize(value).strip().upper()
    found_in_text = _find_invoice(normalized)['candidates']
    return candidate if candidate in found_in_text else None


def _verified_llm_amount(value, normalized: str) -> int | None:
    """模型给的金额必须作为一个独立整数出现在原句里（不算发票号、员工编号、日期里的数字），否则丢弃。"""
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return None
    searchable = _blank_out_protected_spans(normalized)
    for match in re.finditer(_NUMBER, searchable):
        integer_part, fraction_part = match.group(1), match.group(2)
        if fraction_part and int(fraction_part[1:]) != 0:
            continue
        if int(integer_part.replace(',', '')) == value:
            return value
    return None
