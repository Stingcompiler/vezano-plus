"""الخادم يحكم العمليات المرفوعة (مراجعة المنشأة 2026-11-22 O-03؛ القرار د-٢؛ 0005 §٢٩٧).

قبله كان PUSH يكتفي بفرع الجهاز وبمستخدم من المنشأة: أمين المخزن يفتح وردية ويبيع، والكاشير يردّ
فوق سقفه بطلب مُعدّ أو بنسخة قديمة أو بعد تعديل المصفوفة وهو منقطع — بلا أثر ولا مراجعة.

الآن كل عملية جديدة تُقاس عند الرفع بصلاحية **دور منفّذها في فرع الجهاز لحظة تنفيذها**، بالمدخل
الواحد نفسه (`core.permissions.can_in_branch`):

- **التجاوز لا يُرفض** (الجهاز يعمل بلا اتصال، والبيع تمّ فعلاً): تُقبل العملية وتُطبَّق كاملة،
  ويُكتب وسم `OperationFlag` بالخلية والحدّ والمبلغ والدور كما قيست، فيظهر للمالك في «قرارات
  تنتظرك» (ORG-12). المالك يطّلع عليه، واطّلاعه يُدقَّق، ولا يُمحى شيء.
- **الحجر وحده لعمل المستخدم المعطَّل بعد تاريخ تعطيله** (§٩.٢): `user_deactivated` إلى «مراجعة
  التعارضات» (SYS-03)، ويقبله المالك هناك بسبب مسجَّل بنمط `approval_invalid` (§٢٩٣). وتبقى
  أسباب الحجر القائمة حيث القبول يُفسد الحالة (المرتجع فوق أصله، والاعتماد برمز لا يصحّ، …).
- **الدور وقت التنفيذ** يُحفظ على العملية (`Operation.executor_*`) لكل عملية، موسومة أو لا،
  فتُراجَع بأثر رجعي ولو تغيّر الدور أو سُحب الفرع بعدها.

ربط نوع العملية بمفتاح المصفوفة (`RULES`) والأنواع التي لا مفتاح لها (`UNMEASURED`) موثّقة في
0005 §٢٩٧. الخصم داخل البيع يبقى موسوماً `exceeds_discount_cap` كما كان (§٢٩٢)، ولا يُوسم مرتين.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any

from django.utils import timezone
from django.utils.dateparse import parse_datetime

from core import org, permissions

if TYPE_CHECKING:
    from core.models import User
    from sync.push import ParsedOperation

Payload = Mapping[str, Any]

#: رمز الحجر لعمل مستخدم معطَّل بعد تعطيله
USER_DEACTIVATED = "user_deactivated"


@dataclass(frozen=True)
class Executor:
    """من نفّذ العملية على الجهاز: عضو الرأس وحقل المستخدم فيه، وحقل وقت التنفيذ."""

    entity: str
    user_field: str
    at_field: str


#: منفّذ كل نوع. الحقل الغائب (نسخة قديمة أو نوع بلا مستخدم في حمولته) = صاحب الجلسة الناقلة
EXECUTORS: dict[str, Executor] = {
    "shift_open": Executor("shifts.ShiftOpened", "user_id", "occurred_at"),
    "cash_movement": Executor("shifts.CashMovement", "actor_user_id", "occurred_at"),
    "shift_close": Executor("shifts.ShiftClosed", "actor_user_id", "occurred_at"),
    "cash_adjustment": Executor("shifts.CashAdjustment", "approved_by_user_id", "occurred_at"),
    "party_create": Executor("parties.PartyCreated", "", "occurred_at"),
    "discount_override": Executor("sales.DiscountOverride", "", "occurred_at"),
    "sale": Executor("sales.Sale", "user_id", "occurred_at"),
    "sale_return": Executor("sales.SaleReturn", "user_id", "occurred_at"),
    "stock_receipt": Executor("inventory.GoodsReceipt", "user_id", "occurred_at"),
    "count_session": Executor("inventory.CountSession", "user_id", "closed_at"),
    "stock_transfer": Executor("inventory.StockTransfer", "user_id", "sent_at"),
    "transfer_receipt": Executor("inventory.TransferReceipt", "user_id", "received_at"),
    "payment_receipt": Executor("parties.PaymentReceipt", "user_id", "occurred_at"),
    "credit_override": Executor("sales.CreditOverride", "", "occurred_at"),
}


def _int(v: Any) -> int | None:
    try:
        return int(str(v))
    except (TypeError, ValueError):
        return None


@dataclass(frozen=True)
class Rule:
    """قياس نوع عملية بمفتاح من المصفوفة."""

    key: str
    #: المبلغ الذي يُقاس بالحدّ (None = لا حدّ يُقاس، الخلية وحدها)
    amount: Callable[[Payload], int | None] = lambda head: None
    #: وسيلة الدفع لخلية «نقداً فقط»
    method: Callable[[Payload], str | None] = lambda head: None
    #: إخراج مال (ردّ مبلغ أو سند صرف): يحتاج «نعم» — «نقداً فقط» يقبض ولا يردّ (§٢٩٢)
    outflow: Callable[[Payload], bool] = lambda head: False
    #: «اقتراح فقط» يكفي (جلسة الجرد عدٌّ يُقترح، والتسوية في INV-06 على الخادم)
    propose_ok: bool = False


def _shortage(head: Payload) -> int | None:
    signed = _int(head.get("signed_amount_minor")) or 0
    return -signed if signed < 0 else None


#: نوع العملية ← مفتاح المصفوفة (0005 §٢٩٧). ما ليس هنا لا يُقاس (`UNMEASURED`).
RULES: dict[str, Rule] = {
    # فتح الوردية مقدّمة البيع: من لا يبيع لا يفتح درجاً (أمين المخزن — O-03)
    "shift_open": Rule("sell"),
    "sale": Rule("sell"),
    # حركة الدرج وإقفاله عمل البائع؛ السحب يعتمده المالك بنفسه (§٢٩٣، `approval_invalid`)
    "cash_movement": Rule("sell"),
    "shift_close": Rule("sell"),
    "sale_return": Rule("refund", amount=lambda h: _int(h.get("total_minor"))),
    "payment_receipt": Rule(
        "record_payment",
        method=lambda h: str(h.get("method") or "") or None,
        outflow=lambda h: h.get("kind") in ("refund", "payment"),
    ),
    # تسوية فارق الوردية: العجز (لا الزيادة) يُقاس بحدّ المعتمد
    "cash_adjustment": Rule("close_short", amount=_shortage),
    "count_session": Rule("stock_adjust", propose_ok=True),
}

#: أنواع بلا مفتاح في المصفوفة اليوم — تُقبل كما كانت، ويُحفظ دور منفّذها (0005 §٢٩٧)
UNMEASURED: dict[str, str] = {
    "party_create": "لا صف لإنشاء طرف؛ يُنشأ من البيع والسداد والاستلام",
    "discount_override": "طلب لا تنفيذ؛ الاعتماد برمز يُفحص عند الرفع (§٢٩٣)",
    "credit_override": "طلب لا تنفيذ؛ الاعتماد برمز يُفحص عند الرفع (§٢٩٣)",
    "stock_receipt": "لا صف لاستلام البضاعة",
    "stock_transfer": "لا صف للتحويل بين الفروع",
    "transfer_receipt": "لا صف لاستلام التحويل",
    "probe": "نوع اختباري",
}

#: كلمات النوع في الرئيسية والتدقيق
KIND_WORDS: dict[str, str] = {
    "shift_open": "فتح وردية",
    "sale": "بيع",
    "cash_movement": "حركة صندوق",
    "shift_close": "إقفال وردية",
    "sale_return": "مرتجع",
    "payment_receipt": "سند",
    "cash_adjustment": "تسوية فارق وردية",
    "count_session": "جلسة جرد",
}


def _money_of(kind: str, head: Payload) -> int | None:
    """مال العملية للعرض: البيع والمرتجع والسداد والحركة والعجز."""
    if kind == "sale" or kind == "sale_return":
        return _int(head.get("total_minor"))
    if kind == "payment_receipt":
        return _int(head.get("amount_minor"))
    if kind == "cash_movement":
        v = _int(head.get("signed_amount_minor"))
        return abs(v) if v is not None else None
    if kind == "cash_adjustment":
        return _shortage(head)
    return None


# ---------------------------------------------------------------- قبول المالك في SYS-03

_accepting: ContextVar[bool] = ContextVar("accepting_deactivated_work", default=False)


@contextmanager
def accepting_deactivated_work() -> Iterator[None]:
    """قرار المالك في SYS-03 بقبول عمل معطَّل محجوز — داخله يُطبَّق كما أعلنه الجهاز (ويُوسم)."""
    token = _accepting.set(True)
    try:
        yield
    finally:
        _accepting.reset(token)


# ---------------------------------------------------------------- القياس


@dataclass
class FlagDraft:
    key: str
    reason: str
    cell_value: str
    limit_minor: int | None
    amount_minor: int | None


@dataclass(frozen=True)
class FlaggedAs:
    """على من يُكتب الوسم حين لا يكون منفّذ الحمولة نفسه (صاحب الجلسة الناقلة)."""

    user_id: uuid.UUID
    name: str
    role_code: str
    role_name: str


@dataclass
class Governance:
    """نتيجة قياس عملية: منفّذها ودوره لحظة التنفيذ، وما تجاوزه من المصفوفة."""

    executor_id: uuid.UUID
    executor_name: str
    role_code: str
    role_name: str
    branch_id: uuid.UUID | None
    occurred_at: datetime | None
    flags: list[FlagDraft] = field(default_factory=list)
    flagged_as: FlaggedAs | None = None


def _head(op: ParsedOperation, entity: str) -> Payload:
    for m in op.members:
        if m.entity == entity:
            return m.payload
    return {}


def _parse_at(raw: Any) -> datetime | None:
    if raw in (None, ""):
        return None
    at = parse_datetime(str(raw))
    if at is None:
        return None
    return at if timezone.is_aware(at) else timezone.make_aware(at)


def _uuid(raw: Any) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(raw))
    except (TypeError, ValueError):
        return None


def _executor_of(
    op: ParsedOperation, session_actor: uuid.UUID
) -> tuple[uuid.UUID, Payload, datetime | None]:
    spec = EXECUTORS.get(op.kind)
    if spec is None:
        return session_actor, {}, None
    head = _head(op, spec.entity)
    raw = head.get(spec.user_field) if spec.user_field else None
    if op.kind == "shift_close" and not raw:
        # الإقفال بالعدّ: من عدّ الدرج هو المنفّذ إن لم يحمل الإقفال مُدخِله
        raw = _head(op, "shifts.CashCounted").get("actor_user_id")
    who = _uuid(raw) if raw else None
    return who or session_actor, head, _parse_at(head.get(spec.at_field))


def deactivated_after(user: User, at: datetime | None) -> bool:
    """عمل المستخدم المعطَّل بعد تعطيله (§٩.٢). بلا وقت تنفيذ = لا يُثبت أنه قبله."""
    if user.is_owner or user.is_active:
        return False
    if user.deactivated_at is None or at is None:
        return True
    return at > user.deactivated_at


def role_at(user: User, branch_id: uuid.UUID | None, at: datetime | None) -> tuple[str, str]:
    """(رمز الدور، اسمه) لمنفّذ العملية في فرعها لحظة تنفيذها؛ ("", "") = بلا دور في الفرع."""
    from core.models import Role

    if user.is_owner:
        owner = Role.objects.filter(code="owner").only("name").first()
        return "owner", owner.name if owner else "مالك"
    if branch_id is None:
        return "", ""
    access = permissions.access_in_branch(user, branch_id, at)
    if access is None:
        return "", ""
    return access.role.code, access.role.name


def _measure(
    rule: Rule, user: User, branch: uuid.UUID, head: Payload, at: datetime | None
) -> permissions.Decision:
    """قرار المصفوفة لمستخدم في عملية بعينها."""
    d = permissions.can_in_branch(
        user, branch, rule.key, rule.amount(head), method=rule.method(head), at=at
    )
    if rule.propose_ok and not d.allowed and d.reason == "propose_only":
        d = permissions.Decision(d.key, True, value=d.value)
    if d.allowed and rule.outflow(head) and not d.unrestricted:
        # إخراج المال يحتاج «نعم»: «نقداً فقط» يقبض ولا يردّ، و«حد مالي» لا يكفي للردّ
        d = permissions.Decision(
            d.key,
            False,
            "cash_only" if d.value == "cash_only" else "role_forbidden",
            value=d.value,
            limit_minor=d.limit_minor,
            period=d.period,
        )
    return d


def _takes_money_out(kind: str, rule: Rule, head: Payload) -> bool:
    if kind == "cash_adjustment":
        return _shortage(head) is not None
    return kind == "sale_return" or rule.outflow(head)


def _measure_carrier(
    gov: Governance,
    op: ParsedOperation,
    rule: Rule,
    tenant_id: uuid.UUID,
    session_actor: uuid.UUID,
    branch: uuid.UUID,
    head: Payload,
    at: datetime | None,
) -> None:
    """المنفّذ في الحمولة يعلنه الجهاز ولا يثبته: مرتجع كبير «باسم المالك» من جلسة كاشير كان يُقبل
    بلا أثر (مراجعة 2026-12-23 م٣). ما يُخرج مالاً ويحمله من لا يملكه يُوسم على **صاحب الجلسة**
    فيراه المالك. البيع وما يُدخل مالاً لا يُوسم: الجهاز المشترك يرفع عمل زميله كل يوم."""
    from core.models import User

    carrier = User.unscoped.filter(tenant_id=tenant_id, id=session_actor).first()
    if carrier is None:
        return
    d = _measure(rule, carrier, branch, head, at)
    if d.allowed:
        return
    code, name = role_at(carrier, branch, at)
    gov.flags.append(_flag(op, rule, d, code, head))
    gov.flagged_as = FlaggedAs(carrier.id, carrier.display_name, code, name)


def _flag(
    op: ParsedOperation, rule: Rule, d: permissions.Decision, role_code: str, head: Payload
) -> FlagDraft:
    limit = d.limit_minor
    if limit is None and d.value == "limit":
        limit = org.cell_for(role_code, rule.key).limit_minor
    return FlagDraft(
        key=rule.key,
        reason=d.reason or "role_forbidden",
        cell_value=d.value if role_code else "",
        limit_minor=limit,
        amount_minor=_money_of(op.kind, head),
    )


def _reported_empty_since(tenant_id: uuid.UUID, device_id: uuid.UUID, since: datetime) -> bool:
    """هل أبلغ الجهاز بعد `since` أن طابوره فارغ؟ عندها لا يبقى عليه عمل أقدم منه لم يُرفع."""
    from core.models import Session

    return bool(
        Session.unscoped.filter(
            tenant_id=tenant_id,
            device_id=device_id,
            reported_pending=0,
            reported_pending_at__gt=since,
        ).exists()
    )


def govern(
    tenant_id: uuid.UUID,
    branch_id: str,
    session_actor: uuid.UUID,
    op: ParsedOperation,
    device_id: uuid.UUID | None = None,
) -> Governance:
    """يقيس عملية جديدة قبل إدراجها (داخل معاملة القبول). عمل المعطَّل بعد تعطيله يرفع
    `BusinessConflict(user_deactivated)` فتُحجر العملية كلها — إلا بقبول المالك في SYS-03."""
    from core.models import User
    from sync.appliers import BusinessConflict

    executor_id, head, at = _executor_of(op, session_actor)
    user = User.unscoped.filter(tenant_id=tenant_id, id=executor_id).first()
    if user is None:
        # `_identity_problem` رفض المستخدم الغريب قبل هذا؛ صاحب الجلسة دائماً من المنشأة
        user = User.unscoped.filter(tenant_id=tenant_id, id=session_actor).first()
        executor_id = session_actor
    branch = _uuid(branch_id) or _uuid(head.get("branch_id"))
    gov = Governance(
        executor_id=executor_id,
        executor_name=user.display_name if user else "",
        role_code="",
        role_name="",
        branch_id=branch,
        occurred_at=at,
    )
    if user is None:
        return gov
    late = deactivated_after(user, at)
    if not late and not user.is_active and not user.is_owner and device_id is not None:
        # الوقت من ساعة الجهاز: من يُرجعها ينسب عمله إلى ما قبل تعطيله (م٣). جهاز أفرغ طابوره بعد
        # التعطيل لا يبقى عليه عمل أقدم منه — فما يصل بعدها بوقت أقدم يراجعه المالك
        assert user.deactivated_at is not None
        late = _reported_empty_since(tenant_id, device_id, user.deactivated_at)
    if late and not _accepting.get():
        when = user.deactivated_at.isoformat() if user.deactivated_at else ""
        raise BusinessConflict(USER_DEACTIVATED, f"{op.kind}:{executor_id}:{when}")
    gov.role_code, gov.role_name = role_at(user, branch, at)
    rule = RULES.get(op.kind)
    if rule is None or branch is None:
        return gov
    d = _measure(rule, user, branch, head, at)
    if d.allowed and executor_id != session_actor and _takes_money_out(op.kind, rule, head):
        _measure_carrier(gov, op, rule, tenant_id, session_actor, branch, head, at)
    if not d.allowed:
        gov.flags.append(_flag(op, rule, d, gov.role_code, head))
    return gov


def record_flags(
    tenant_id: uuid.UUID, device_id: uuid.UUID, operation: Any, op: ParsedOperation, gov: Governance
) -> None:
    """يكتب وسوم العملية المقبولة داخل معاملة قبولها — فلا عملية فوق الصلاحية بلا وسمها."""
    if not gov.flags:
        return
    from core.models import Branch
    from sync.models import OperationFlag

    branch = (
        Branch.unscoped.filter(tenant_id=tenant_id, id=gov.branch_id).only("name").first()
        if gov.branch_id
        else None
    )
    who = gov.flagged_as or FlaggedAs(
        gov.executor_id, gov.executor_name, gov.role_code, gov.role_name
    )
    for f in gov.flags:
        OperationFlag.unscoped.create(
            tenant_id=tenant_id,
            operation=operation,
            kind=op.kind,
            permission=f.key,
            reason=f.reason,
            cell_value=f.cell_value,
            limit_minor=f.limit_minor,
            amount_minor=f.amount_minor,
            executor_user=who.user_id,
            executor_name=who.name,
            role_code=who.role_code,
            role_name=who.role_name,
            branch=gov.branch_id,
            branch_name=branch.name if branch else "",
            device=device_id,
            occurred_at=gov.occurred_at,
        )
