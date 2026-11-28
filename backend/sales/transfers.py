"""تحويلات البيع في «تحويلات تنتظر المطابقة» (PTY-10) مع سندات القبض (S-07؛ 0005 §٢٩٦).

البيع بتحويل («بنكك») وقع والبضاعة خرجت، فالسؤال الوحيد: هل وصل المال؟
- **«مطابق»**: يؤكّد الوصول من كشف البنك. لا يغيّر رقماً — التحويل لم يُنشئ ديناً أصلاً.
- **«لم يصل»** بسبب: للبيع بعميل مسمّى يصير المبلغ ديناً عليه (سطر «تحويل لم يصل» في كشفه)؛ وبلا
  عميل يبقى «غير محصَّل» معلَناً في الفاتورة — لا ذمّة لأحد ولا عكس للبيع.
- القراران للمالك، متنافيان ونهائيان، ويُدقَّقان. الفاتورة الملغاة بمستند عكسي خارج القائمة.
- ردّ المرتجع بتحويل خارجها: نحن من يرسله فأثره فوري، كسند الصرف للمورد (§٢٨٤).
"""

from __future__ import annotations

from typing import Any

from django.db import transaction
from django.utils import timezone

from core import audit
from core.models import Branch, User
from parties import services as party_services
from parties.models import Party
from sales.models import Payment, SaleReversal


class TransferRejected(Exception):
    def __init__(self, code: str, field: str = "payment") -> None:
        super().__init__(code)
        self.code = code
        self.field = field


def _iso(dt: Any) -> str:
    return dt.isoformat().replace("+00:00", "Z") if dt else ""


def bank_state(p: Payment) -> str:
    """«pending» ينتظر المطابقة · «matched» مطابق · «not_arrived» لم يصل — لغير التحويل «»."""
    if p.method != "bank":
        return ""
    if p.matched_at is not None:
        return "matched"
    if p.not_arrived_at is not None:
        return "not_arrived"
    return "pending"


def payment_payload(p: Payment) -> dict[str, Any]:
    return {
        "id": str(p.id),
        "method": p.method,
        "amount_minor": str(p.amount_minor),
        "reference": p.reference,
        "received_minor": str(p.received_minor) if p.received_minor is not None else "",
        "change_minor": str(p.change_minor) if p.change_minor is not None else "",
        "bank_state": bank_state(p),
        "matched_at": _iso(p.matched_at),
        "matched_by_name": p.matched_by_name,
        "not_arrived_at": _iso(p.not_arrived_at),
        "not_arrived_by_name": p.not_arrived_by_name,
        "not_arrived_reason": p.not_arrived_reason,
    }


def unmatched_sale_transfers() -> list[dict[str, Any]]:
    """تحويلات البيع التي لم يُقرَّر فيها، بشكل صف السند نفسه و`source: "sale"`."""
    reversed_ids = set(SaleReversal.objects.values_list("sale_id", flat=True))
    payments = list(
        Payment.objects.filter(method="bank", matched_at__isnull=True, not_arrived_at__isnull=True)
        .exclude(sale_id__in=reversed_ids)
        .select_related("sale")
        .order_by("sale__occurred_at", "sale__invoice_number")
    )
    party_ids = {p.sale.party_id for p in payments if p.sale.party_id}
    names = {x.id: x.name for x in Party.objects.filter(id__in=party_ids)}
    branches = {b.id: b.name for b in Branch.objects.all()}
    return [
        {
            "id": str(p.id),
            "source": "sale",
            "sale_id": str(p.sale_id),
            "receipt_number": p.sale.invoice_number,
            "kind": "sale",
            "party_id": str(p.sale.party_id) if p.sale.party_id else "",
            "party_name": names.get(p.sale.party_id, "") if p.sale.party_id else "",
            "amount_minor": str(p.amount_minor),
            "reference": p.reference,
            "business_date": p.sale.business_date.isoformat(),
            "occurred_at": _iso(p.sale.occurred_at),
            "user_name": p.sale.user_name,
            "branch_name": branches.get(p.sale.branch_id, ""),
        }
        for p in payments
    ]


def sale_references(refs: set[str]) -> list[tuple[str, str, str]]:
    """مراجع تحويلات البيع (الملغاة بمستند عكسي خارجها) — لكشف المكرّر مع السندات."""
    reversed_ids = set(SaleReversal.objects.values_list("sale_id", flat=True))
    return [
        (p.reference, p.sale.invoice_number, str(p.id))
        for p in Payment.objects.filter(method="bank", reference__in=refs)
        .exclude(sale_id__in=reversed_ids)
        .select_related("sale")
    ]


party_services.UNMATCHED_TRANSFER_PROVIDERS.append(unmatched_sale_transfers)
party_services.BANK_REFERENCE_PROVIDERS.append(sale_references)


def _decidable(payment: Payment) -> None:
    if payment.method != "bank":
        raise TransferRejected("invalid", "method")
    if SaleReversal.objects.filter(sale_id=payment.sale_id).exists():
        raise TransferRejected("already_reversed")
    if payment.matched_at is not None:
        raise TransferRejected("already_matched")
    if payment.not_arrived_at is not None:
        raise TransferRejected("already_decided")


def match_payment(payment: Payment, *, actor: User) -> Payment:
    """«مطابق»: وصل المال إلى الحساب. لا أثر على ذمّة ولا درج — التأكيد وحده."""
    with transaction.atomic():
        payment = Payment.objects.select_for_update().get(id=payment.id)
        _decidable(payment)
        payment.matched_at = timezone.now()
        payment.matched_by_name = actor.display_name
        payment.save(update_fields=["matched_at", "matched_by_name"])
        sale = payment.sale
        audit.record(
            kind="sale.transfer_matched",
            title=f"مطابقة تحويل الفاتورة {sale.invoice_number}",
            actor=actor,
            branch=Branch.objects.filter(id=sale.branch_id).first(),
            detail=f"{payment.reference} · {payment.amount_minor}",
            ref_entity="sales.Payment",
            ref_id=payment.id,
        )
    return payment


def mark_not_arrived(payment: Payment, *, reason: str, actor: User) -> Payment:
    """«لم يصل» بسبب: المبلغ دينٌ على عميل الفاتورة إن كان مسمّى (`_party_credit`)، وإلا يبقى غير
    محصَّل معلَناً. البيع نفسه لا يُعكس — البضاعة خرجت."""
    if not reason.strip():
        raise TransferRejected("required", "reason")
    with transaction.atomic():
        payment = Payment.objects.select_for_update().get(id=payment.id)
        _decidable(payment)
        payment.not_arrived_at = timezone.now()
        payment.not_arrived_by_name = actor.display_name
        payment.not_arrived_reason = reason.strip()[:300]
        payment.save(update_fields=["not_arrived_at", "not_arrived_by_name", "not_arrived_reason"])
        sale = payment.sale
        audit.record(
            kind="sale.transfer_not_arrived",
            title=f"تحويل لم يصل للفاتورة {sale.invoice_number}",
            actor=actor,
            branch=Branch.objects.filter(id=sale.branch_id).first(),
            detail=f"{payment.reference} · {payment.amount_minor}",
            reason=reason.strip(),
            ref_entity="sales.Payment",
            ref_id=payment.id,
        )
    return payment
