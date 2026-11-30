"""سجل أنواع العمليات (§٧.٣، §٨.٣): لكل `kind` أعضاؤه المطلوبة والاختيارية وحقوله القانونية وقواعد
اشتقاقه. «يتبع التحقق kind وop_version، ولا يفترض وجود قيد ذمة في كل بيع».

المرحلة ٠ تعرّف الأنواع اللازمة لبوابة الخروج؛ الأنواع المالية الكاملة تُضاف مع وحداتها (sales…)
بالمخطط نفسه. الاشتقاق الخادمي (§٧.٣: «لا يثق بإجمالي يرسله العميل») يأتي من core.effects.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from core.money import (
    DomainError,
    invoice_total_minor,
    line_total_minor,
    parse_integer_string,
    parse_unsigned_string,
    round_half_away_div,
)
from core.quantities import parse_unit_factor, to_base_qty_milli

Payload = Mapping[str, Any]


class KindError(ValueError):
    """رفض دائم للتحقق (يدخل الحجر فوراً — §٨.٣)."""


@dataclass(frozen=True)
class EntitySpec:
    entity: str
    schema_version: int
    fields: tuple[str, ...]
    required: tuple[str, ...]
    validate: Callable[[Payload], None] = lambda payload: None
    #: حقل الحمولة الذي يحمل هوية العضو نفسه؛ يجب أن يساويها، فلا يُعلَّق عضو جديد على أثر معتمد
    #: بحمل هويته القديمة في الحمولة (مراجعة 2026-11-05 بند ٢)
    id_field: str | None = None


@dataclass(frozen=True)
class KindSpec:
    kind: str
    op_version: int
    #: entity → (min, max) عدد الأعضاء المسموح من هذا النوع
    members: Mapping[str, tuple[int, int | None]]
    entities: Mapping[str, EntitySpec]
    #: يفحص اتساق الأعضاء معاً (مثل مجموع التسوية = الإجمالي)
    validate_operation: Callable[[Mapping[str, list[Payload]]], None] = lambda members: None
    #: أنواع الكيانات التي يجوز أن تشير إليها التبعيات
    dependency_entities: tuple[str, ...] = field(default_factory=tuple)


_REGISTRY: dict[tuple[str, int], KindSpec] = {}


def register(spec: KindSpec) -> KindSpec:
    _REGISTRY[(spec.kind, spec.op_version)] = spec
    return spec


def member_id_field(entity: str) -> str | None:
    """حقل هوية العضو في حمولته لكيان مسجَّل (أو None إن لم يُشترط)."""
    for spec in _REGISTRY.values():
        espec = spec.entities.get(entity)
        if espec is not None:
            return espec.id_field
    return None


def get_kind(kind: str, op_version: int) -> KindSpec:
    try:
        return _REGISTRY[(kind, op_version)]
    except KeyError as e:
        raise KindError(f"unknown kind {kind}@{op_version}") from e


def _require(payload: Payload, *names: str) -> None:
    missing = [n for n in names if payload.get(n) in (None, "")]
    if missing:
        raise KindError(f"missing fields: {missing}")


def _money(payload: Payload, *names: str, unsigned: bool = False) -> None:
    for n in names:
        try:
            (parse_unsigned_string if unsigned else parse_integer_string)(payload[n])
        except DomainError as e:
            raise KindError(f"{n}: {e.code}") from e


#: اعتماد مدير حاضر برمزه عند الصندوق (0005 §٢٩٣) — حقول اختيارية على الطلب نفسه؛ الخادم يعيد
#: فحصها عند الرفع (`core.approvals.pin_problem`) ويحجر ما لا يصحّ
APPROVAL_FIELDS = ("approved_by_user_id", "approval_method", "verifier_version")


def _validate_approval(p: Payload, approver: str = "approved_by_user_id") -> None:
    method = p.get("approval_method")
    if method in (None, ""):
        if approver == "approved_by_user_id" and p.get(approver):
            raise KindError("approved_by_user_id requires approval_method")
        return
    if method != "pin":
        raise KindError("approval_method must be pin")
    _require(p, approver, "verifier_version")
    if not str(p["verifier_version"]).isdigit():
        raise KindError("verifier_version must be a positive integer")


# ---------------------------------------------------------------- shift_open (§١٠.٣)
def _validate_shift_opened(p: Payload) -> None:
    _require(
        p, "shift_id", "branch_id", "device_id", "user_id", "opening_float_minor", "business_date"
    )
    _money(p, "opening_float_minor", unsigned=True)


SHIFT_OPENED = EntitySpec(
    entity="shifts.ShiftOpened",
    schema_version=1,
    fields=(
        "shift_id",
        "branch_id",
        "device_id",
        "user_id",
        "opening_float_minor",
        "business_date",
        "occurred_at",
    ),
    required=(
        "shift_id",
        "branch_id",
        "device_id",
        "user_id",
        "opening_float_minor",
        "business_date",
    ),
    validate=_validate_shift_opened,
)

register(
    KindSpec(
        kind="shift_open",
        op_version=1,
        members={"shifts.ShiftOpened": (1, 1)},
        entities={SHIFT_OPENED.entity: SHIFT_OPENED},
    )
)


# ---------------------------------------------------------------- cash_movement (§١٠.٣؛ SHIFT-03)
CASH_MOVEMENT_KINDS = ("deposit", "withdrawal", "expense")


def _validate_cash_movement(p: Payload) -> None:
    _require(
        p, "movement_id", "shift_id", "kind", "signed_amount_minor", "actor_user_id", "occurred_at"
    )
    _money(p, "signed_amount_minor")
    if p["kind"] not in CASH_MOVEMENT_KINDS:
        raise KindError("kind must be deposit|withdrawal|expense")
    amount = int(p["signed_amount_minor"])
    if amount == 0:
        raise KindError("signed_amount_minor must be non-zero")
    # الإيداع موجب؛ السحب والمصروف سالبان — والعكس (reverses_movement_id) بالإشارة المضادّة
    if not p.get("reverses_movement_id"):
        if p["kind"] == "deposit" and amount < 0:
            raise KindError("deposit must be positive")
        if p["kind"] in ("withdrawal", "expense") and amount > 0:
            raise KindError("withdrawal/expense must be negative")
    # كل حركة خارج البيع لها سبب مكتوب (SHIFT-03) — الإيداع الافتتاحي في ShiftOpened لا هنا
    if not str(p.get("reason", "")).strip():
        raise KindError("cash movement requires reason")
    _validate_approval(p, "authorized_by_user_id")


CASH_MOVEMENT = EntitySpec(
    entity="shifts.CashMovement",
    schema_version=1,
    fields=(
        "movement_id",
        "shift_id",
        "kind",
        "signed_amount_minor",
        "reason",
        "actor_user_id",
        "authorized_by_user_id",
        "reverses_movement_id",
        "number",
        "occurred_at",
        "approval_method",
        "verifier_version",
        "approval_request_id",
    ),
    required=(
        "movement_id",
        "shift_id",
        "kind",
        "signed_amount_minor",
        "reason",
        "actor_user_id",
        "occurred_at",
    ),
    validate=_validate_cash_movement,
)

register(
    KindSpec(
        kind="cash_movement",
        op_version=1,
        members={CASH_MOVEMENT.entity: (1, 1)},
        entities={CASH_MOVEMENT.entity: CASH_MOVEMENT},
        dependency_entities=("shifts.ShiftOpened", "shifts.CashMovement"),
    )
)


# ---------------------------------------------------------------- shift_close (§١٠.٣؛ SHIFT-04)
def _validate_cash_counted(p: Payload) -> None:
    _require(p, "count_id", "shift_id", "counted_cash_minor", "actor_user_id", "occurred_at")
    _money(p, "counted_cash_minor", unsigned=True)
    denoms = p.get("denominations", [])
    if not isinstance(denoms, list):
        raise KindError("denominations must be a list")
    for d in denoms:
        if not isinstance(d, dict) or "face_minor" not in d or "count" not in d:
            raise KindError("denomination needs face_minor and count")
        try:
            parse_unsigned_string(str(d["face_minor"]))
            if int(d["count"]) < 0:
                raise KindError("count must be >= 0")
        except (DomainError, ValueError) as e:
            raise KindError(f"denomination: {e}") from e


CASH_COUNTED = EntitySpec(
    entity="shifts.CashCounted",
    schema_version=1,
    fields=(
        "count_id",
        "shift_id",
        "counted_cash_minor",
        "denominations",
        "actor_user_id",
        "witness_user_id",
        "occurred_at",
    ),
    required=("count_id", "shift_id", "counted_cash_minor", "actor_user_id", "occurred_at"),
    validate=_validate_cash_counted,
)


def _validate_shift_closed(p: Payload) -> None:
    _require(p, "shift_id", "expected_cash_at_close_minor", "count_status", "occurred_at")
    _money(p, "expected_cash_at_close_minor")
    if p["count_status"] not in ("counted", "not_counted"):
        raise KindError("count_status must be counted|not_counted")
    if p.get("expected_source", "device") not in ("device", "server"):
        raise KindError("expected_source must be device|server")


SHIFT_CLOSED = EntitySpec(
    entity="shifts.ShiftClosed",
    schema_version=1,
    fields=(
        "shift_id",
        "expected_cash_at_close_minor",
        "count_status",
        "expected_source",
        "actor_user_id",
        "occurred_at",
    ),
    required=("shift_id", "expected_cash_at_close_minor", "count_status", "occurred_at"),
    validate=_validate_shift_closed,
)


def _validate_shift_close_operation(members: Mapping[str, list[Payload]]) -> None:
    closed = members["shifts.ShiftClosed"][0]
    counted = members.get("shifts.CashCounted", [])
    if closed["count_status"] == "counted" and not counted:
        raise KindError("counted close requires CashCounted member")
    if counted and counted[0]["shift_id"] != closed["shift_id"]:
        raise KindError("CashCounted.shift_id must match ShiftClosed.shift_id")


register(
    KindSpec(
        kind="shift_close",
        op_version=1,
        members={SHIFT_CLOSED.entity: (1, 1), CASH_COUNTED.entity: (0, 1)},
        entities={SHIFT_CLOSED.entity: SHIFT_CLOSED, CASH_COUNTED.entity: CASH_COUNTED},
        validate_operation=_validate_shift_close_operation,
        dependency_entities=("shifts.ShiftOpened",),
    )
)


# ---------------------------------------------------------------- cash_adjustment (§١٠.٣؛ SHIFT-05)
def _validate_cash_adjustment(p: Payload) -> None:
    """التسوية إقرار مالي بقبول الفارق: باسم من اعتمده، وبسبب مكتوب حين يكون ثمّة فارق. الصفر
    يجوز (إقرار مراجعة حركة متأخرة بلا فارق)."""
    _require(p, "adjustment_id", "shift_id", "signed_amount_minor", "approved_by_user_id")
    _require(p, "occurred_at")
    _money(p, "signed_amount_minor")
    if int(p["signed_amount_minor"]) != 0 and not str(p.get("reason", "")).strip():
        raise KindError("cash adjustment with a variance requires reason")
    late = p.get("late_item_ids", [])
    if not isinstance(late, list) or any(not isinstance(x, str) for x in late):
        raise KindError("late_item_ids must be a list of ids")


CASH_ADJUSTMENT = EntitySpec(
    entity="shifts.CashAdjustment",
    schema_version=1,
    fields=(
        "adjustment_id",
        "shift_id",
        "signed_amount_minor",
        "approved_by_user_id",
        "reason",
        "late_item_ids",
        "occurred_at",
    ),
    required=(
        "adjustment_id",
        "shift_id",
        "signed_amount_minor",
        "approved_by_user_id",
        "occurred_at",
    ),
    validate=_validate_cash_adjustment,
)

register(
    KindSpec(
        kind="cash_adjustment",
        op_version=1,
        members={CASH_ADJUSTMENT.entity: (1, 1)},
        entities={CASH_ADJUSTMENT.entity: CASH_ADJUSTMENT},
        dependency_entities=("shifts.ShiftOpened", "shifts.ShiftClosed"),
    )
)


# ---------------------------------------------------------------- party_create (§٧.٥؛ POS-04)
def _validate_party_created(p: Payload) -> None:
    """الإنشاء السريع بالاسم فقط؛ الهاتف اختياري؛ «إنشاء منفصل مع تمييز» يحمل قرار الهوية."""
    _require(p, "party_id", "name", "occurred_at")
    if not str(p["name"]).strip():
        raise KindError("party name must not be blank")
    # «مورد جديد» (مراجعة الأطراف 2026-11-20، المرحلة ٢): الصفة عند الإنشاء؛ غيابها = عميل كما كان
    if p.get("role", "customer") not in ("customer", "supplier"):
        raise KindError("role must be customer|supplier")


PARTY_CREATED = EntitySpec(
    entity="parties.PartyCreated",
    schema_version=1,
    fields=("party_id", "name", "phone", "distinct_from_party_id", "role", "occurred_at"),
    required=("party_id", "name", "occurred_at"),
    validate=_validate_party_created,
)

register(
    KindSpec(
        kind="party_create",
        op_version=1,
        members={PARTY_CREATED.entity: (1, 1)},
        entities={PARTY_CREATED.entity: PARTY_CREATED},
    )
)


# ---------------------------------------------------------------- discount_override (§٧.٤؛ POS-03)
def _validate_discount_override(p: Payload) -> None:
    """طلب اعتماد خصم فوق سقف الدور: النوع والقيمة والسبب إلزامية؛ يُنسب للكاشير ويُراجع عند
    الاتصال."""
    _require(p, "request_id", "branch_id", "mode", "value", "reason", "occurred_at")
    if p["mode"] not in ("amount", "percent"):
        raise KindError("mode must be amount|percent")
    try:
        parse_unsigned_string(str(p["value"]))
    except DomainError as e:
        raise KindError(f"value: {e.code}") from e
    if int(p["value"]) == 0:
        raise KindError("value must be positive")
    if not str(p["reason"]).strip():
        raise KindError("discount override requires reason")
    if "cart_total_minor" in p:
        _money(p, "cart_total_minor", unsigned=True)
    if p.get("discount_minor") not in (None, ""):
        _money(p, "discount_minor", unsigned=True)
    _validate_approval(p)


DISCOUNT_OVERRIDE = EntitySpec(
    entity="sales.DiscountOverride",
    schema_version=1,
    fields=(
        "request_id",
        "branch_id",
        "mode",
        "value",
        "cap",
        "reason",
        "cart_total_minor",
        "occurred_at",
        "discount_minor",
        *APPROVAL_FIELDS,
    ),
    required=("request_id", "branch_id", "mode", "value", "reason", "occurred_at"),
    validate=_validate_discount_override,
    id_field="request_id",
)

register(
    KindSpec(
        kind="discount_override",
        op_version=1,
        members={DISCOUNT_OVERRIDE.entity: (1, 1)},
        entities={DISCOUNT_OVERRIDE.entity: DISCOUNT_OVERRIDE},
    )
)


# ---------------------------------------------------------------- sale (§٣.٢، §٧.٢–٧.٤؛ POS-05)
SALE_DISCOUNT_MODES = ("", "amount", "percent")
PAYMENT_METHODS = ("cash", "bank", "credit")


def _validate_sale(p: Payload) -> None:
    _require(
        p,
        "sale_id",
        "invoice_number",
        "branch_id",
        "device_id",
        "user_id",
        "subtotal_minor",
        "total_minor",
        "business_date",
        "occurred_at",
    )
    _money(p, "subtotal_minor", "total_minor", unsigned=True)
    if p.get("discount_mode", "") not in SALE_DISCOUNT_MODES:
        raise KindError("discount_mode must be amount|percent")
    if p.get("discount_mode"):
        _require(p, "discount_value", "discount_minor", "discount_reason")
        parse_unsigned_string(str(p["discount_value"]))
        _money(p, "discount_minor", unsigned=True)


SALE = EntitySpec(
    entity="sales.Sale",
    schema_version=1,
    fields=(
        "sale_id",
        "invoice_number",
        "branch_id",
        "device_id",
        "shift_id",
        "user_id",
        "party_id",
        "subtotal_minor",
        "discount_mode",
        "discount_value",
        "discount_minor",
        "discount_reason",
        "total_minor",
        "business_date",
        "occurred_at",
    ),
    required=(
        "sale_id",
        "invoice_number",
        "branch_id",
        "device_id",
        "user_id",
        "subtotal_minor",
        "total_minor",
        "business_date",
        "occurred_at",
    ),
    validate=_validate_sale,
    id_field="sale_id",
)


def _validate_sale_line(p: Payload) -> None:
    _require(p, "line_id", "sale_id", "item_id", "unit_id", "factor_milli", "qty_milli")
    _require(p, "unit_price_minor", "line_total_minor")
    _money(p, "unit_price_minor", "line_total_minor", unsigned=True)
    try:
        qty = parse_unsigned_string(p["qty_milli"])
        factor = parse_unsigned_string(p["factor_milli"])
    except DomainError as e:
        raise KindError(f"qty/factor: {e.code}") from e
    if qty == 0 or factor == 0:
        raise KindError("qty_milli and factor_milli must be positive")
    # §٧.٣: لا يثق الخادم بإجمالي يرسله العميل دون اشتقاق
    if line_total_minor(qty, int(p["unit_price_minor"])) != int(p["line_total_minor"]):
        raise KindError("line_total_minor does not match qty × price")


SALE_LINE = EntitySpec(
    entity="sales.SaleLine",
    schema_version=1,
    fields=(
        "line_id",
        "sale_id",
        "item_id",
        "item_name",
        "unit_id",
        "unit_code",
        "factor_milli",
        "qty_milli",
        "unit_price_minor",
        "line_total_minor",
        "manual_price",
        "sort_order",
    ),
    required=(
        "line_id",
        "sale_id",
        "item_id",
        "unit_id",
        "factor_milli",
        "qty_milli",
        "unit_price_minor",
        "line_total_minor",
    ),
    validate=_validate_sale_line,
    id_field="line_id",
)


def _validate_payment(p: Payload) -> None:
    _require(p, "payment_id", "sale_id", "method", "amount_minor")
    if p["method"] not in PAYMENT_METHODS:
        raise KindError("method must be cash|bank|credit")
    _money(p, "amount_minor", unsigned=True)
    for n in ("received_minor", "change_minor"):
        if p.get(n) not in (None, ""):
            _money(p, n, unsigned=True)
    # مرجع التحويل يُفحص في الخادم لا على الجهاز وحده (S-07؛ 0005 §٢٩٦): لازم وبطول الحقل. كل نسخة
    # من الجهاز كانت تشترطه على الشاشة، فلا يُردّ بيع قديم بهذا الفحص. تكراره لا يردّ البيع — يُعلَن
    # في «تحويلات تنتظر المطابقة» لأن البيع وقع والبضاعة خرجت.
    if p["method"] == "bank":
        ref = str(p.get("reference", "") or "").strip()
        if not ref:
            raise KindError("bank transfer requires reference")
        if len(ref) > BANK_REFERENCE_MAX:
            raise KindError("bank reference is too long")


#: طول حقل المرجع في `sales.Payment` و`parties.PaymentReceipt`
BANK_REFERENCE_MAX = 120


PAYMENT = EntitySpec(
    entity="sales.Payment",
    schema_version=1,
    fields=(
        "payment_id",
        "sale_id",
        "method",
        "amount_minor",
        "received_minor",
        "change_minor",
        "reference",
    ),
    required=("payment_id", "sale_id", "method", "amount_minor"),
    validate=_validate_payment,
    id_field="payment_id",
)


def _validate_stock_movement(p: Payload) -> None:
    _require(p, "movement_id", "branch_id", "item_id", "delta_base_qty_milli", "reason")
    _money(p, "delta_base_qty_milli")
    if int(p["delta_base_qty_milli"]) == 0:
        raise KindError("delta_base_qty_milli must be non-zero")


STOCK_MOVEMENT = EntitySpec(
    entity="inventory.StockMovement",
    schema_version=1,
    fields=(
        "movement_id",
        "branch_id",
        "item_id",
        "delta_base_qty_milli",
        "reason",
        "source_entity",
        "source_id",
        "occurred_at",
    ),
    required=("movement_id", "branch_id", "item_id", "delta_base_qty_milli", "reason"),
    validate=_validate_stock_movement,
    id_field="movement_id",
)


def _validate_sale_operation(members: Mapping[str, list[Payload]]) -> None:
    """يتحقق الخادم من الإجمالي والعلاقات ومعاملات الوحدة وأثر الدفع والمخزون (§٧.٣)."""
    sale = members["sales.Sale"][0]
    lines = members.get("sales.SaleLine", [])
    payments = members.get("sales.Payment", [])
    moves = members.get("inventory.StockMovement", [])
    sid = sale["sale_id"]
    if any(ln["sale_id"] != sid for ln in lines) or any(pm["sale_id"] != sid for pm in payments):
        raise KindError("members must reference the same sale_id")
    subtotal = invoice_total_minor(int(ln["line_total_minor"]) for ln in lines)
    if subtotal != int(sale["subtotal_minor"]):
        raise KindError("subtotal_minor does not match lines")
    discount = 0
    if sale.get("discount_mode") == "amount":
        discount = min(int(sale["discount_value"]), subtotal)
    elif sale.get("discount_mode") == "percent":
        discount = round_half_away_div(subtotal * int(sale["discount_value"]), 100)
    if discount != int(sale.get("discount_minor", 0) or 0):
        raise KindError("discount_minor does not match discount_value")
    if subtotal - discount != int(sale["total_minor"]):
        raise KindError("total_minor must equal subtotal − discount")
    if sum(int(pm["amount_minor"]) for pm in payments) != int(sale["total_minor"]):
        raise KindError("payments must sum to total_minor")
    if any(pm["method"] == "credit" for pm in payments) and not sale.get("party_id"):
        raise KindError("credit payment requires party_id")
    # حركة المخزون لكل سطر بالوحدة الأساسية = −(الكمية × المعامل) — مشتقة لا مرسلة
    expected: dict[str, int] = {}
    for ln in lines:
        try:
            base = to_base_qty_milli(
                int(ln["qty_milli"]), parse_unit_factor(str(ln["factor_milli"]), "1000")
            )
        except DomainError as e:
            raise KindError(f"line quantity: {e.code}") from e
        expected[str(ln["item_id"])] = expected.get(str(ln["item_id"]), 0) - base
    got: dict[str, int] = {}
    for mv in moves:
        if mv.get("source_id") not in (None, "", sid):
            raise KindError("stock movement must reference the sale")
        got[str(mv["item_id"])] = got.get(str(mv["item_id"]), 0) + int(mv["delta_base_qty_milli"])
    if got != expected:
        raise KindError("stock movements do not match sale lines")


register(
    KindSpec(
        kind="sale",
        op_version=1,
        members={
            SALE.entity: (1, 1),
            SALE_LINE.entity: (1, None),
            PAYMENT.entity: (1, None),
            STOCK_MOVEMENT.entity: (1, None),
        },
        entities={
            SALE.entity: SALE,
            SALE_LINE.entity: SALE_LINE,
            PAYMENT.entity: PAYMENT,
            STOCK_MOVEMENT.entity: STOCK_MOVEMENT,
        },
        validate_operation=_validate_sale_operation,
        dependency_entities=("shifts.ShiftOpened", "parties.PartyCreated"),
    )
)


# ---------------------------------------------------------------- sale_return (§٧.٢–٧.٣؛ POS-10)
#: أجزاء الردّ بوجهاتها (0005 §٢٩٠) — غيابها كلها = جهاز قديم يعلن وجهة واحدة بالقيمة كاملة
REFUND_PARTS = ("credit_minor", "bank_minor", "cash_minor")


def refund_parts(p: Payload) -> tuple[int, int, int]:
    """(آجل، تحويل، نقد) كما أعلنها الجهاز؛ الجهاز القديم بلا أجزاء → وجهته الواحدة بالقيمة كلها."""
    if any(p.get(n) not in (None, "") for n in REFUND_PARTS):
        return int(p["credit_minor"]), int(p["bank_minor"]), int(p["cash_minor"])
    total = int(p["total_minor"])
    dest = p["destination"]
    return (
        total if dest == "credit" else 0,
        total if dest == "bank" else 0,
        total if dest == "cash" else 0,
    )


def refund_destination(credit: int, bank: int, cash: int) -> str:
    used = [d for d, v in (("credit", credit), ("bank", bank), ("cash", cash)) if v > 0]
    return used[0] if len(used) == 1 else "mixed"


def _validate_sale_return(p: Payload) -> None:
    """المرتجع مستند مستقل يشير إلى أصله: حالة البضاعة معلنة، والمجموع مشتق، ووجهة الردّ أجزاءٌ
    (آجل/تحويل/نقد) مجموعها القيمة — صحّتها مقابل الدفع الأصلي يفحصها المُطبِّق (0005 §٢٩٠)."""
    _require(p, "return_id", "return_number", "sale_id", "branch_id", "device_id", "user_id")
    _require(p, "condition", "destination", "total_minor", "business_date", "occurred_at")
    _money(p, "total_minor", unsigned=True)
    if p["condition"] not in ("good", "damaged"):
        raise KindError("condition must be good or damaged")
    if p["destination"] not in ("cash", "credit", "bank", "mixed"):
        raise KindError("destination must be cash, credit, bank or mixed")
    if int(p["total_minor"]) <= 0:
        raise KindError("total_minor must be positive")
    if any(p.get(n) not in (None, "") for n in REFUND_PARTS):
        _require(p, *REFUND_PARTS)
        _money(p, *REFUND_PARTS, unsigned=True)
    elif p["destination"] not in ("cash", "credit"):
        raise KindError("bank or mixed refund requires credit_minor, bank_minor and cash_minor")
    credit, bank, cash = refund_parts(p)
    if credit + bank + cash != int(p["total_minor"]):
        raise KindError("refund parts must sum to total_minor")
    if p["destination"] != refund_destination(credit, bank, cash):
        raise KindError("destination does not match refund parts")
    # جزء آجل بلا عميل جائز لتحويل «لم يصل» على فاتورة بلا عميل (يُخصم مما لم يُحصَّل — 0005 §٢٩٩)؛
    # صحّته مقابل الفاتورة يفحصها المُطبِّق (`return_refund_mismatch`) لا الحمولة وحدها


SALE_RETURN = EntitySpec(
    entity="sales.SaleReturn",
    schema_version=1,
    fields=(
        "return_id",
        "return_number",
        "sale_id",
        "branch_id",
        "device_id",
        "shift_id",
        "user_id",
        "party_id",
        "condition",
        "destination",
        "total_minor",
        "credit_minor",
        "bank_minor",
        "cash_minor",
        "business_date",
        "occurred_at",
    ),
    required=(
        "return_id",
        "return_number",
        "sale_id",
        "branch_id",
        "device_id",
        "user_id",
        "condition",
        "destination",
        "total_minor",
        "business_date",
        "occurred_at",
    ),
    validate=_validate_sale_return,
    id_field="return_id",
)


def _validate_sale_return_line(p: Payload) -> None:
    _require(p, "line_id", "return_id", "sale_line_id", "item_id", "factor_milli", "qty_milli")
    _require(p, "unit_price_minor", "line_total_minor")
    _money(p, "unit_price_minor", "line_total_minor", unsigned=True)
    try:
        qty = parse_unsigned_string(p["qty_milli"])
        factor = parse_unsigned_string(p["factor_milli"])
    except DomainError as e:
        raise KindError(f"qty/factor: {e.code}") from e
    if qty == 0 or factor == 0:
        raise KindError("qty_milli and factor_milli must be positive")
    # قيمة السطر = نصيبه من صافي الفاتورة بعد توزيع خصمها (0005 §٢٩٠)، لا الكمية × السعر: حقّها
    # التراكمي مقابل الأصل يفحصه المُطبِّق (`apply_sale_return_line`) ويحجر ما يزيد


SALE_RETURN_LINE = EntitySpec(
    entity="sales.SaleReturnLine",
    schema_version=1,
    fields=(
        "line_id",
        "return_id",
        "sale_line_id",
        "item_id",
        "factor_milli",
        "qty_milli",
        "unit_price_minor",
        "line_total_minor",
    ),
    required=(
        "line_id",
        "return_id",
        "sale_line_id",
        "item_id",
        "factor_milli",
        "qty_milli",
        "unit_price_minor",
        "line_total_minor",
    ),
    validate=_validate_sale_return_line,
    id_field="line_id",
)


def _validate_quarantine_movement(p: Payload) -> None:
    _require(p, "movement_id", "branch_id", "item_id", "base_qty_milli", "reason")
    _money(p, "base_qty_milli", unsigned=True)
    if int(p["base_qty_milli"]) == 0:
        raise KindError("base_qty_milli must be positive")


QUARANTINE_MOVEMENT = EntitySpec(
    entity="inventory.QuarantineMovement",
    schema_version=1,
    fields=(
        "movement_id",
        "branch_id",
        "item_id",
        "base_qty_milli",
        "reason",
        "source_entity",
        "source_id",
        "occurred_at",
    ),
    required=("movement_id", "branch_id", "item_id", "base_qty_milli", "reason"),
    validate=_validate_quarantine_movement,
    id_field="movement_id",
)


def _validate_sale_return_operation(members: Mapping[str, list[Payload]]) -> None:
    """§٧.٢: صالحة → المخزون +الكمية بالوحدة الأساسية؛ تالفة → الحجر لا المخزون؛ أجزاء الردّ
    مجموعها قيمة المرتجع — كلها مشتقة من السطور لا مرسلة."""
    head = members["sales.SaleReturn"][0]
    lines = members.get("sales.SaleReturnLine", [])
    stock = members.get("inventory.StockMovement", [])
    quarantine = members.get("inventory.QuarantineMovement", [])
    rid = head["return_id"]
    if any(ln["return_id"] != rid for ln in lines):
        raise KindError("lines must reference the same return_id")
    total = invoice_total_minor(int(ln["line_total_minor"]) for ln in lines)
    if total != int(head["total_minor"]):
        raise KindError("total_minor does not match lines")
    expected: dict[str, int] = {}
    for ln in lines:
        try:
            base = to_base_qty_milli(
                int(ln["qty_milli"]), parse_unit_factor(str(ln["factor_milli"]), "1000")
            )
        except DomainError as e:
            raise KindError(f"line quantity: {e.code}") from e
        expected[str(ln["item_id"])] = expected.get(str(ln["item_id"]), 0) + base
    if head["condition"] == "good":
        if quarantine:
            raise KindError("good return must not move to quarantine")
        got: dict[str, int] = {}
        for mv in stock:
            if mv.get("source_id") not in (None, "", rid) or mv.get("reason") != "return":
                raise KindError("stock movement must reference the return with reason=return")
            got[str(mv["item_id"])] = got.get(str(mv["item_id"]), 0) + int(
                mv["delta_base_qty_milli"]
            )
        if got != expected:
            raise KindError("stock movements do not match return lines")
    else:
        if stock:
            raise KindError("damaged return must not enter sellable stock")
        got_q: dict[str, int] = {}
        for mv in quarantine:
            if mv.get("source_id") not in (None, "", rid):
                raise KindError("quarantine movement must reference the return")
            got_q[str(mv["item_id"])] = got_q.get(str(mv["item_id"]), 0) + int(mv["base_qty_milli"])
        if got_q != expected:
            raise KindError("quarantine movements do not match return lines")


register(
    KindSpec(
        kind="sale_return",
        op_version=1,
        members={
            SALE_RETURN.entity: (1, 1),
            SALE_RETURN_LINE.entity: (1, None),
            STOCK_MOVEMENT.entity: (0, None),
            QUARANTINE_MOVEMENT.entity: (0, None),
        },
        entities={
            SALE_RETURN.entity: SALE_RETURN,
            SALE_RETURN_LINE.entity: SALE_RETURN_LINE,
            STOCK_MOVEMENT.entity: STOCK_MOVEMENT,
            QUARANTINE_MOVEMENT.entity: QUARANTINE_MOVEMENT,
        },
        validate_operation=_validate_sale_return_operation,
        dependency_entities=("sales.Sale", "shifts.ShiftOpened"),
    )
)


# ---------------------------------------------------------------- stock_receipt (§٣.٣؛ INV-04)
def _validate_goods_receipt(p: Payload) -> None:
    """استلام بضاعة: المورد والمرجع مطلوبان؛ التكلفة اختيارية — لا نفرض وحدة تكلفة."""
    _require(p, "receipt_id", "receipt_number", "branch_id", "device_id", "user_id")
    _require(p, "supplier_name", "reference", "business_date", "occurred_at")


GOODS_RECEIPT = EntitySpec(
    entity="inventory.GoodsReceipt",
    schema_version=1,
    fields=(
        "receipt_id",
        "receipt_number",
        "branch_id",
        "device_id",
        "user_id",
        "party_id",
        "supplier_name",
        "reference",
        "note",
        "business_date",
        "occurred_at",
    ),
    required=(
        "receipt_id",
        "receipt_number",
        "branch_id",
        "device_id",
        "user_id",
        "supplier_name",
        "reference",
        "business_date",
        "occurred_at",
    ),
    validate=_validate_goods_receipt,
)


def _validate_goods_receipt_line(p: Payload) -> None:
    """الكمية بوحدة معرَّفة بمعامل موجب — لا تخمين؛ التحويل إلى الوحدة الأساسية صريح."""
    _require(p, "line_id", "receipt_id", "item_id", "factor_milli", "qty_milli", "base_qty_milli")
    try:
        qty = parse_unsigned_string(p["qty_milli"])
        factor = parse_unsigned_string(p["factor_milli"])
    except DomainError as e:
        raise KindError(f"qty/factor: {e.code}") from e
    if qty == 0:
        raise KindError("qty_milli must be positive")
    if factor == 0:
        raise KindError("unit factor undefined")
    try:
        base = to_base_qty_milli(qty, parse_unit_factor(str(p["factor_milli"]), "1000"))
    except DomainError as e:
        raise KindError(f"line quantity: {e.code}") from e
    if base != int(p["base_qty_milli"]):
        raise KindError("base_qty_milli does not match qty × factor")
    if p.get("unit_cost_minor") not in (None, ""):
        _money(p, "unit_cost_minor", unsigned=True)


GOODS_RECEIPT_LINE = EntitySpec(
    entity="inventory.GoodsReceiptLine",
    schema_version=1,
    fields=(
        "line_id",
        "receipt_id",
        "item_id",
        "item_name",
        "unit_code",
        "factor_milli",
        "qty_milli",
        "base_qty_milli",
        "unit_cost_minor",
    ),
    required=("line_id", "receipt_id", "item_id", "factor_milli", "qty_milli", "base_qty_milli"),
    validate=_validate_goods_receipt_line,
)


def _validate_stock_receipt_operation(members: Mapping[str, list[Payload]]) -> None:
    """حركات المخزون مشتقة من السطور: لكل صنف +مجموع الكميات بالوحدة الأساسية بسبب `receive`."""
    head = members["inventory.GoodsReceipt"][0]
    lines = members.get("inventory.GoodsReceiptLine", [])
    stock = members.get("inventory.StockMovement", [])
    rid = head["receipt_id"]
    if any(ln["receipt_id"] != rid for ln in lines):
        raise KindError("lines must reference the same receipt_id")
    expected: dict[str, int] = {}
    for ln in lines:
        expected[str(ln["item_id"])] = expected.get(str(ln["item_id"]), 0) + int(
            ln["base_qty_milli"]
        )
    got: dict[str, int] = {}
    for mv in stock:
        if mv.get("source_id") not in (None, "", rid) or mv.get("reason") != "receive":
            raise KindError("stock movement must reference the receipt with reason=receive")
        if str(mv.get("branch_id")) != str(head["branch_id"]):
            raise KindError("stock movement branch must match the receipt")
        got[str(mv["item_id"])] = got.get(str(mv["item_id"]), 0) + int(mv["delta_base_qty_milli"])
    if got != expected:
        raise KindError("stock movements do not match receipt lines")


register(
    KindSpec(
        kind="stock_receipt",
        op_version=1,
        members={
            GOODS_RECEIPT.entity: (1, 1),
            GOODS_RECEIPT_LINE.entity: (1, None),
            STOCK_MOVEMENT.entity: (1, None),
        },
        entities={
            GOODS_RECEIPT.entity: GOODS_RECEIPT,
            GOODS_RECEIPT_LINE.entity: GOODS_RECEIPT_LINE,
            STOCK_MOVEMENT.entity: STOCK_MOVEMENT,
        },
        validate_operation=_validate_stock_receipt_operation,
        dependency_entities=("parties.PartyCreated",),
    )
)

#: الإصدار ٢ (I-02، 0005 §٢٩٥): الاستلام يحمل أمر الشراء المفتوح الذي استُلم عليه (اختياري)، فيُربط
#: مستند الشراء به وحده. الإصدار ١ باقٍ للأجهزة التي لم تُحدَّث بعد — حقوله وتجزئته كما كانت.
GOODS_RECEIPT_V2 = EntitySpec(
    entity="inventory.GoodsReceipt",
    schema_version=2,
    fields=(*GOODS_RECEIPT.fields, "purchase_order_id"),
    required=GOODS_RECEIPT.required,
    validate=_validate_goods_receipt,
)

register(
    KindSpec(
        kind="stock_receipt",
        op_version=2,
        members={
            GOODS_RECEIPT_V2.entity: (1, 1),
            GOODS_RECEIPT_LINE.entity: (1, None),
            STOCK_MOVEMENT.entity: (1, None),
        },
        entities={
            GOODS_RECEIPT_V2.entity: GOODS_RECEIPT_V2,
            GOODS_RECEIPT_LINE.entity: GOODS_RECEIPT_LINE,
            STOCK_MOVEMENT.entity: STOCK_MOVEMENT,
        },
        validate_operation=_validate_stock_receipt_operation,
        dependency_entities=("parties.PartyCreated",),
    )
)


# ---------------------------------------------------------------- count_session (§٣.٣؛ INV-05)
def _validate_count_session(p: Payload) -> None:
    """جلسة جرد مغلقة: توثّق ما عُدّ ولا تُسوّي — لا حركات مخزون في العملية."""
    _require(p, "session_id", "session_number", "branch_id", "device_id", "user_id")
    _require(p, "started_at", "closed_at")
    if p.get("total_items") not in (None, ""):
        _money(p, "total_items", unsigned=True)


COUNT_SESSION = EntitySpec(
    entity="inventory.CountSession",
    schema_version=1,
    fields=(
        "session_id",
        "session_number",
        "branch_id",
        "device_id",
        "user_id",
        "total_items",
        "started_at",
        "closed_at",
    ),
    required=(
        "session_id",
        "session_number",
        "branch_id",
        "device_id",
        "user_id",
        "started_at",
        "closed_at",
    ),
    validate=_validate_count_session,
)


def _validate_count_line(p: Payload) -> None:
    _require(p, "line_id", "session_id", "item_id", "counted_qty_milli", "counted_at")
    _money(p, "counted_qty_milli", unsigned=True)
    if p.get("system_qty_milli") not in (None, ""):
        _money(p, "system_qty_milli")


COUNT_LINE = EntitySpec(
    entity="inventory.CountLine",
    schema_version=1,
    fields=(
        "line_id",
        "session_id",
        "item_id",
        "item_name",
        "unit_name",
        "counted_qty_milli",
        "system_qty_milli",
        "counted_at",
    ),
    required=("line_id", "session_id", "item_id", "counted_qty_milli", "counted_at"),
    validate=_validate_count_line,
)


def _validate_count_session_operation(members: Mapping[str, list[Payload]]) -> None:
    head = members["inventory.CountSession"][0]
    lines = members.get("inventory.CountLine", [])
    sid = head["session_id"]
    if any(ln["session_id"] != sid for ln in lines):
        raise KindError("lines must reference the same session_id")
    seen: set[str] = set()
    for ln in lines:
        if str(ln["item_id"]) in seen:
            raise KindError("duplicate item in count session")
        seen.add(str(ln["item_id"]))


register(
    KindSpec(
        kind="count_session",
        op_version=1,
        members={COUNT_SESSION.entity: (1, 1), COUNT_LINE.entity: (1, None)},
        entities={COUNT_SESSION.entity: COUNT_SESSION, COUNT_LINE.entity: COUNT_LINE},
        validate_operation=_validate_count_session_operation,
    )
)


# ---------------------------------------------------------------- stock_transfer (§١٠.٢؛ INV-09)
def _validate_stock_transfer(p: Payload) -> None:
    """مستند خروج بين فرعين مختلفين — يخصم من المُرسل ولا يضيف للمستقبِل."""
    _require(p, "transfer_id", "transfer_number", "branch_from_id", "branch_to_id")
    _require(p, "device_id", "user_id", "sent_at")
    if str(p["branch_from_id"]) == str(p["branch_to_id"]):
        raise KindError("transfer needs two different branches")


STOCK_TRANSFER = EntitySpec(
    entity="inventory.StockTransfer",
    schema_version=1,
    fields=(
        "transfer_id",
        "transfer_number",
        "branch_from_id",
        "branch_to_id",
        "device_id",
        "user_id",
        "note",
        "sent_at",
    ),
    required=(
        "transfer_id",
        "transfer_number",
        "branch_from_id",
        "branch_to_id",
        "device_id",
        "user_id",
        "sent_at",
    ),
    validate=_validate_stock_transfer,
)


def _validate_stock_transfer_line(p: Payload) -> None:
    _require(p, "line_id", "transfer_id", "item_id", "factor_milli", "qty_milli", "base_qty_milli")
    try:
        qty = parse_unsigned_string(p["qty_milli"])
        factor = parse_unsigned_string(p["factor_milli"])
    except DomainError as e:
        raise KindError(f"qty/factor: {e.code}") from e
    if qty == 0 or factor == 0:
        raise KindError("qty_milli and factor_milli must be positive")
    try:
        base = to_base_qty_milli(qty, parse_unit_factor(str(p["factor_milli"]), "1000"))
    except DomainError as e:
        raise KindError(f"line quantity: {e.code}") from e
    if base != int(p["base_qty_milli"]):
        raise KindError("base_qty_milli does not match qty × factor")


STOCK_TRANSFER_LINE = EntitySpec(
    entity="inventory.StockTransferLine",
    schema_version=1,
    fields=(
        "line_id",
        "transfer_id",
        "item_id",
        "item_name",
        "unit_code",
        "unit_name",
        "factor_milli",
        "qty_milli",
        "base_qty_milli",
    ),
    required=("line_id", "transfer_id", "item_id", "factor_milli", "qty_milli", "base_qty_milli"),
    validate=_validate_stock_transfer_line,
)


def _validate_stock_transfer_operation(members: Mapping[str, list[Payload]]) -> None:
    """حركات الخروج مشتقة من السطور: لكل صنف −المجموع بالوحدة الأساسية من فرع المصدر."""
    head = members["inventory.StockTransfer"][0]
    lines = members.get("inventory.StockTransferLine", [])
    stock = members.get("inventory.StockMovement", [])
    tid = head["transfer_id"]
    if any(ln["transfer_id"] != tid for ln in lines):
        raise KindError("lines must reference the same transfer_id")
    expected: dict[str, int] = {}
    for ln in lines:
        expected[str(ln["item_id"])] = expected.get(str(ln["item_id"]), 0) - int(
            ln["base_qty_milli"]
        )
    got: dict[str, int] = {}
    for mv in stock:
        if mv.get("source_id") not in (None, "", tid) or mv.get("reason") != "transfer_out":
            raise KindError("stock movement must reference the transfer with reason=transfer_out")
        if str(mv.get("branch_id")) != str(head["branch_from_id"]):
            raise KindError("transfer_out must leave the source branch")
        got[str(mv["item_id"])] = got.get(str(mv["item_id"]), 0) + int(mv["delta_base_qty_milli"])
    if got != expected:
        raise KindError("stock movements do not match transfer lines")


register(
    KindSpec(
        kind="stock_transfer",
        op_version=1,
        members={
            STOCK_TRANSFER.entity: (1, 1),
            STOCK_TRANSFER_LINE.entity: (1, None),
            STOCK_MOVEMENT.entity: (1, None),
        },
        entities={
            STOCK_TRANSFER.entity: STOCK_TRANSFER,
            STOCK_TRANSFER_LINE.entity: STOCK_TRANSFER_LINE,
            STOCK_MOVEMENT.entity: STOCK_MOVEMENT,
        },
        validate_operation=_validate_stock_transfer_operation,
    )
)


# ---------------------------------------------------------------- transfer_receipt (§١٠.٢؛ INV-10)
def _validate_transfer_receipt(p: Payload) -> None:
    """ساق الاستلام: الوجهة تُقرّ بما وصلها مقابل ما ادّعى المصدر أنه أرسله."""
    _require(p, "receipt_id", "receipt_number", "transfer_id", "branch_id", "device_id", "user_id")
    _require(p, "received_at")


TRANSFER_RECEIPT = EntitySpec(
    entity="inventory.TransferReceipt",
    schema_version=1,
    fields=(
        "receipt_id",
        "receipt_number",
        "transfer_id",
        "branch_id",
        "device_id",
        "user_id",
        "reason",
        "received_at",
    ),
    required=(
        "receipt_id",
        "receipt_number",
        "transfer_id",
        "branch_id",
        "device_id",
        "user_id",
        "received_at",
    ),
    validate=_validate_transfer_receipt,
)


def _validate_transfer_receipt_line(p: Payload) -> None:
    _require(p, "line_id", "receipt_id", "transfer_line_id", "item_id", "sent_base_milli")
    if p.get("received_base_milli") in (None, ""):
        raise KindError("missing fields: ['received_base_milli']")
    _money(p, "sent_base_milli", "received_base_milli", unsigned=True)


TRANSFER_RECEIPT_LINE = EntitySpec(
    entity="inventory.TransferReceiptLine",
    schema_version=1,
    fields=(
        "line_id",
        "receipt_id",
        "transfer_line_id",
        "item_id",
        "sent_base_milli",
        "received_base_milli",
    ),
    required=(
        "line_id",
        "receipt_id",
        "transfer_line_id",
        "item_id",
        "sent_base_milli",
        "received_base_milli",
    ),
    validate=_validate_transfer_receipt_line,
)


def _validate_transfer_receipt_operation(members: Mapping[str, list[Payload]]) -> None:
    """الفرق (ناقص أو زائد) يحتاج سبباً مكتوباً — لا يُقبل بالسكوت (ACC-128)؛ حركات الدخول =
    المستلم فعلاً لكل صنف في فرع الوجهة بسبب `transfer_in`."""
    head = members["inventory.TransferReceipt"][0]
    lines = members.get("inventory.TransferReceiptLine", [])
    stock = members.get("inventory.StockMovement", [])
    rid = head["receipt_id"]
    if any(ln["receipt_id"] != rid for ln in lines):
        raise KindError("lines must reference the same receipt_id")
    variance = any(int(ln["received_base_milli"]) != int(ln["sent_base_milli"]) for ln in lines)
    if variance and not str(head.get("reason", "")).strip():
        raise KindError("variance requires a written reason")
    expected: dict[str, int] = {}
    for ln in lines:
        got_qty = int(ln["received_base_milli"])
        if got_qty:
            expected[str(ln["item_id"])] = expected.get(str(ln["item_id"]), 0) + got_qty
    got: dict[str, int] = {}
    for mv in stock:
        if mv.get("source_id") not in (None, "", rid) or mv.get("reason") != "transfer_in":
            raise KindError("stock movement must reference the receipt with reason=transfer_in")
        if str(mv.get("branch_id")) != str(head["branch_id"]):
            raise KindError("transfer_in must enter the receiving branch")
        got[str(mv["item_id"])] = got.get(str(mv["item_id"]), 0) + int(mv["delta_base_qty_milli"])
    if got != expected:
        raise KindError("stock movements do not match received quantities")


register(
    KindSpec(
        kind="transfer_receipt",
        op_version=1,
        members={
            TRANSFER_RECEIPT.entity: (1, 1),
            TRANSFER_RECEIPT_LINE.entity: (1, None),
            STOCK_MOVEMENT.entity: (0, None),
        },
        entities={
            TRANSFER_RECEIPT.entity: TRANSFER_RECEIPT,
            TRANSFER_RECEIPT_LINE.entity: TRANSFER_RECEIPT_LINE,
            STOCK_MOVEMENT.entity: STOCK_MOVEMENT,
        },
        validate_operation=_validate_transfer_receipt_operation,
        dependency_entities=("inventory.StockTransfer",),
    )
)


# ---------------------------------------------------------------- payment_receipt (§٧.٤؛ PTY-06)
def _validate_payment_receipt(p: Payload) -> None:
    """سند قبض أو ردّ أو دفع لمورد (سند صرف): المبلغ موجب؛ التحويل يحتاج مرجعاً؛ الردّ يحتاج سبباً
    مكتوباً دائماً."""
    _require(p, "receipt_id", "receipt_number", "party_id", "branch_id", "device_id", "user_id")
    _require(p, "kind", "method", "amount_minor", "business_date", "occurred_at")
    _money(p, "amount_minor", unsigned=True)
    if p["kind"] not in ("receipt", "refund", "payment"):
        raise KindError("kind must be receipt, refund or payment")
    if p["method"] not in ("cash", "bank"):
        raise KindError("method must be cash or bank")
    if int(p["amount_minor"]) <= 0:
        raise KindError("amount_minor must be positive")
    if p["method"] == "bank" and not str(p.get("reference", "")).strip():
        raise KindError("bank transfer requires reference")
    if p["kind"] == "refund" and not str(p.get("reason", "")).strip():
        raise KindError("refund requires reason")


PAYMENT_RECEIPT = EntitySpec(
    entity="parties.PaymentReceipt",
    schema_version=1,
    fields=(
        "receipt_id",
        "receipt_number",
        "party_id",
        "branch_id",
        "device_id",
        "shift_id",
        "user_id",
        "kind",
        "method",
        "amount_minor",
        "reference",
        "reason",
        "business_date",
        "occurred_at",
    ),
    required=(
        "receipt_id",
        "receipt_number",
        "party_id",
        "branch_id",
        "device_id",
        "user_id",
        "kind",
        "method",
        "amount_minor",
        "business_date",
        "occurred_at",
    ),
    validate=_validate_payment_receipt,
)

register(
    KindSpec(
        kind="payment_receipt",
        op_version=1,
        members={PAYMENT_RECEIPT.entity: (1, 1)},
        entities={PAYMENT_RECEIPT.entity: PAYMENT_RECEIPT},
        dependency_entities=("parties.PartyCreated", "shifts.ShiftOpened"),
    )
)


# ---------------------------------------------------------------- credit_override (§٧.٤؛ POS-06)
def _validate_credit_override(p: Payload) -> None:
    """تجاوز حدّ الائتمان بسبب: الحدّ والرصيد بعد البيع والسبب إلزامية؛ يُراجع عند الاتصال."""
    _require(p, "override_id", "sale_id", "party_id", "branch_id", "reason", "occurred_at")
    _require(p, "credit_limit_minor", "balance_after_minor")
    _money(p, "credit_limit_minor", unsigned=True)
    _money(p, "balance_after_minor")
    if not str(p["reason"]).strip():
        raise KindError("credit override requires reason")
    if int(p["balance_after_minor"]) <= int(p["credit_limit_minor"]):
        raise KindError("balance_after_minor must exceed credit_limit_minor")
    _validate_approval(p)


CREDIT_OVERRIDE = EntitySpec(
    entity="sales.CreditOverride",
    schema_version=1,
    fields=(
        "override_id",
        "sale_id",
        "party_id",
        "branch_id",
        "credit_limit_minor",
        "balance_after_minor",
        "reason",
        "occurred_at",
        *APPROVAL_FIELDS,
    ),
    required=(
        "override_id",
        "sale_id",
        "party_id",
        "branch_id",
        "credit_limit_minor",
        "balance_after_minor",
        "reason",
        "occurred_at",
    ),
    validate=_validate_credit_override,
    id_field="override_id",
)

register(
    KindSpec(
        kind="credit_override",
        op_version=1,
        members={CREDIT_OVERRIDE.entity: (1, 1)},
        entities={CREDIT_OVERRIDE.entity: CREDIT_OVERRIDE},
        dependency_entities=("sales.Sale", "parties.PartyCreated"),
    )
)


# ---------------------------------------------------------------- test-only kind
# نوع اختباري بعضوين لاختبار العضوية والتجزئة والتبعيات دون ربط بالوحدات المالية
def _validate_probe(p: Payload) -> None:
    _require(p, "value")


PROBE_HEAD = EntitySpec("probe.Head", 1, ("value", "note"), ("value",), _validate_probe)
PROBE_LINE = EntitySpec("probe.Line", 1, ("value",), ("value",), _validate_probe)
register(
    KindSpec(
        kind="probe",
        op_version=1,
        members={"probe.Head": (1, 1), "probe.Line": (0, 5)},
        entities={"probe.Head": PROBE_HEAD, "probe.Line": PROBE_LINE},
        dependency_entities=("probe.Head",),
    )
)
