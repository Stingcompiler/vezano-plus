"""مراجعة البيع 2026-11-22 — المرحلة ٣ «التحويل البنكي والفواتير» (0005 §٢٩٦).

- S-07: مرجع التحويل يُفحص في الخادم؛ تحويلات البيع في «تحويلات تنتظر المطابقة» مع السندات؛
  «مطابق» تأكيد بلا أثر، و«لم يصل» دينٌ على عميل الفاتورة المسمّى أو غير محصَّل بلا عميل؛ المرجع
  المكرّر بين البيع والسند يُعلَن ولا يُردّ البيع.
- S-15: البحث برقم الفاتورة واسم العميل، والمدى المخصّص، وحقول الخصم والتحويل في التفاصيل.
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import pytest
from django.test import Client
from django.utils import timezone

from core.models import AuditEvent
from core.tenancy import tenant_context
from parties import services as party_services
from sales.models import Payment, Sale, SaleReversal
from sales.tests.test_duplicates import ctx as ctx_fixture
from sales.tests.test_duplicates import push_as, stamped
from sales.tests.test_sale import do_push, sale_op
from sync.models import QuarantinedOperation

pytestmark = pytest.mark.django_db(transaction=True)
ctx = ctx_fixture


def _owner(c: dict[str, Any]) -> tuple[Client, dict[str, str]]:
    return Client(), {"HTTP_AUTHORIZATION": f"Bearer {c['access']}"}


def _cashier(c: dict[str, Any]) -> tuple[Client, dict[str, str]]:
    return Client(), {"HTTP_AUTHORIZATION": f"Bearer {c['access2']}"}


def _bank_sale(
    c: dict[str, Any], invoice: str, *, ref: str, party_id: str | None = None, price: str = "10000"
) -> dict[str, Any]:
    op = sale_op(c, invoice=invoice, price=price, payments=[("bank", price)], party_id=party_id)
    for m in op["members"]:
        if m["entity"] == "sales.Payment":
            m["payload"]["reference"] = ref
    return op


def _party(c: dict[str, Any], name: str) -> Any:
    with tenant_context(c["tenant"].id):
        return party_services.create_party(
            party_id=None, name=name, phone="", created_by=None, distinct_from=None
        )


def _bank_payment(c: dict[str, Any], invoice: str) -> Payment:
    with tenant_context(c["tenant"].id):
        p: Payment = Payment.objects.get(sale__invoice_number=invoice, method="bank")
    return p


def test_server_requires_bank_reference(ctx: dict[str, Any]) -> None:
    """مرجع فارغ أو أطول من الحقل يُردّ في الخادم — لا يكفي فحص الجهاز (S-07)."""
    for ref in ("", "   ", "R" * 121):
        assert do_push(ctx, _bank_sale(ctx, f"INV-R{len(ref)}", ref=ref)) == ["rejected"]
    with tenant_context(ctx["tenant"].id):
        codes = set(QuarantinedOperation.objects.values_list("detail", flat=True))
        assert any("requires reference" in d for d in codes)
        assert any("too long" in d for d in codes)
    # المرجع يُحفظ مشذَّباً
    assert do_push(ctx, _bank_sale(ctx, "INV-T", ref="  BNK123  ")) == ["accepted"]
    assert _bank_payment(ctx, "INV-T").reference == "BNK123"


def test_sale_transfers_join_matching_list_with_duplicates_flagged(ctx: dict[str, Any]) -> None:
    """تحويل البيع في PTY-10 مع السندات مرتّبة بالوقت؛ الملغاة بمستند عكسي خارجها؛ المرجع المستعمل
    في بيع آخر أو سند يُعلَن في الصفين ولا يُردّ البيع."""
    from parties.tests.test_parties import _receipt_op

    ahmed = _party(ctx, "أحمد الطيب")
    now = timezone.now()
    a = stamped(_bank_sale(ctx, "INV-A", ref="BNK-1", party_id=str(ahmed.id)), now)
    b = stamped(_bank_sale(ctx, "INV-B", ref="BNK-1", price="5000"), now + timedelta(minutes=1))
    gone = stamped(_bank_sale(ctx, "INV-X", ref="BNK-9"), now + timedelta(minutes=2))
    cash = stamped(sale_op(ctx, invoice="INV-C"), now + timedelta(minutes=3))
    for op in (a, b, gone, cash):
        assert do_push(ctx, op) == ["accepted"]
    rc = dict(ctx, user=ctx["owner"])
    rec = _receipt_op(rc, str(ahmed.id), amount="2000", method="bank", reference="BNK-9")
    rec["members"][0]["payload"]["occurred_at"] = (now + timedelta(minutes=4)).isoformat()
    assert do_push(ctx, rec) == ["accepted"]
    with tenant_context(ctx["tenant"].id):
        x = Sale.objects.get(invoice_number="INV-X")
        SaleReversal.objects.create(
            tenant_id=ctx["tenant"].id,
            sale=x,
            branch_id=x.branch_id,
            reason="تكرار",
            decided_by_user_id=ctx["owner"].id,
        )

    co, ho = _owner(ctx)
    body = co.get("/api/parties/receipts/unmatched", **ho).json()  # type: ignore[arg-type]
    rows = body["rows"]
    assert [(r["source"], r["receipt_number"]) for r in rows] == [
        ("sale", "INV-A"),
        ("sale", "INV-B"),
        ("receipt", rec["members"][0]["payload"]["receipt_number"]),
    ]
    assert rows[0]["party_name"] == "أحمد الطيب" and rows[1]["party_name"] == ""
    assert rows[0]["kind"] == "sale" and rows[0]["amount_minor"] == "10000"
    # BNK-1 في فاتورتين: كلٌّ يسمّي الأخرى. BNK-9 في فاتورة ملغاة لا يُعدّ تكراراً للسند
    assert rows[0]["reference_also_in"] == ["INV-B"]
    assert rows[1]["reference_also_in"] == ["INV-A"]
    assert rows[2]["reference_also_in"] == []
    assert body["totals"] == {"count": 3, "receipts_minor": "2000", "sales_minor": "15000"}
    home_ = co.get("/api/home", **ho).json()  # type: ignore[arg-type]
    d = [x for x in home_["decisions"] if x["id"] == "parties-unmatched"]
    assert d and d[0]["title"] == "3 تحويلات تنتظر المطابقة"


def test_match_and_not_arrived_for_sale_transfers(ctx: dict[str, Any]) -> None:
    """«مطابق» لا يغيّر رقماً؛ «لم يصل» بسبب يصير ديناً على العميل المسمّى بسطر في كشفه، وبلا عميل
    يبقى غير محصَّل في الفاتورة. القراران للمالك ونهائيان ويُدقَّقان."""
    ahmed = _party(ctx, "أحمد الطيب")
    assert do_push(ctx, _bank_sale(ctx, "INV-P", ref="B-1", party_id=str(ahmed.id))) == ["accepted"]
    assert do_push(ctx, _bank_sale(ctx, "INV-N", ref="B-2", price="4000")) == ["accepted"]
    assert do_push(ctx, _bank_sale(ctx, "INV-M", ref="B-3", price="3000")) == ["accepted"]
    p_party, p_anon, p_match = (_bank_payment(ctx, n) for n in ("INV-P", "INV-N", "INV-M"))

    cc, hc = _cashier(ctx)
    r = cc.post(f"/api/sales/payments/{p_match.id}/match", **hc)  # type: ignore[arg-type]
    assert r.status_code == 403 and r.json()["detail"] == "owner_required"

    co, ho = _owner(ctx)
    r = co.post(f"/api/sales/payments/{p_match.id}/match", **ho)  # type: ignore[arg-type]
    assert r.status_code == 200
    body = r.json()
    assert body["payment"]["bank_state"] == "matched" and body["party"] is None
    assert body["invoice_number"] == "INV-M"
    r = co.post(f"/api/sales/payments/{p_match.id}/match", **ho)  # type: ignore[arg-type]
    assert r.status_code == 400
    r = co.post(
        f"/api/sales/payments/{p_match.id}/not-arrived",
        data={"reason": "x"},
        content_type="application/json",
        **ho,  # type: ignore[arg-type]
    )
    assert r.status_code == 400

    # بلا سبب: يُطلب سبب
    r = co.post(
        f"/api/sales/payments/{p_party.id}/not-arrived",
        data={"reason": "  "},
        content_type="application/json",
        **ho,  # type: ignore[arg-type]
    )
    assert r.status_code == 400
    with tenant_context(ctx["tenant"].id):
        assert party_services.balance_minor(ahmed) == 0
    r = co.post(
        f"/api/sales/payments/{p_party.id}/not-arrived",
        data={"reason": "لم يصل التحويل إلى الحساب"},
        content_type="application/json",
        **ho,  # type: ignore[arg-type]
    )
    assert r.status_code == 200
    body = r.json()
    assert body["payment"]["bank_state"] == "not_arrived"
    assert body["party"]["balance_minor"] == "10000"
    with tenant_context(ctx["tenant"].id):
        assert party_services.balance_minor(ahmed) == 10000
        assert party_services.party_figures([ahmed])[ahmed.id].balance_minor == 10000
    st = co.get(f"/api/parties/{ahmed.id}/statement?range=all", **ho).json()  # type: ignore[arg-type]
    lost = [x for x in st["rows"] if x["label"] == "تحويل لم يصل"]
    assert lost and lost[0]["debit_minor"] == "10000" and lost[0]["doc"] == "INV-P"

    r = co.post(
        f"/api/sales/payments/{p_anon.id}/not-arrived",
        data={"reason": "لم يصل"},
        content_type="application/json",
        **ho,  # type: ignore[arg-type]
    )
    assert r.status_code == 200 and r.json()["party"] is None
    with tenant_context(ctx["tenant"].id):
        sale = Sale.objects.get(invoice_number="INV-N")
    detail = co.get(f"/api/sales/{sale.id}", **ho).json()  # type: ignore[arg-type]
    assert detail["bank_state"] == "not_arrived" and detail["bank_reference"] == "B-2"
    assert detail["payments"][0]["not_arrived_reason"] == "لم يصل"

    body = co.get("/api/parties/receipts/unmatched", **ho).json()  # type: ignore[arg-type]
    assert body["rows"] == []
    with tenant_context(ctx["tenant"].id):
        kinds = set(AuditEvent.objects.values_list("kind", flat=True))
        assert {"sale.transfer_matched", "sale.transfer_not_arrived"} <= kinds
    r = co.post(f"/api/sales/payments/{uuid.uuid4()}/match", **ho)  # type: ignore[arg-type]
    assert r.status_code == 404


def test_reversed_sale_transfer_is_not_decidable_and_not_debt(ctx: dict[str, Any]) -> None:
    ahmed = _party(ctx, "أحمد")
    assert do_push(ctx, _bank_sale(ctx, "INV-R", ref="B-7", party_id=str(ahmed.id))) == ["accepted"]
    pay = _bank_payment(ctx, "INV-R")
    with tenant_context(ctx["tenant"].id):
        s = Sale.objects.get(invoice_number="INV-R")
        SaleReversal.objects.create(
            tenant_id=ctx["tenant"].id,
            sale=s,
            branch_id=s.branch_id,
            reason="تكرار",
            decided_by_user_id=ctx["owner"].id,
        )
    co, ho = _owner(ctx)
    r = co.post(
        f"/api/sales/payments/{pay.id}/not-arrived",
        data={"reason": "لم يصل"},
        content_type="application/json",
        **ho,  # type: ignore[arg-type]
    )
    assert r.status_code == 400
    with tenant_context(ctx["tenant"].id):
        assert party_services.balance_minor(ahmed) == 0


def test_invoice_search_custom_range_and_detail_fields(ctx: dict[str, Any]) -> None:
    """S-15: البحث برقم الفاتورة أو اسم العميل في كل التواريخ (أو في المدى المخصّص)، والمدى المخصّص
    بحدّه، والتفاصيل بسطر الخصم وسببه وحقل التحويل."""
    salma = _party(ctx, "سلمى عثمان")
    now = timezone.now()
    old = stamped(
        sale_op(ctx, invoice="INV-OLD-77", party_id=str(salma.id), payments=[("credit", "10000")]),
        now - timedelta(days=10),
    )
    disc = stamped(
        sale_op(ctx, invoice="INV-D", discount=("amount", "200", "200")), now - timedelta(days=1)
    )
    bank = stamped(_bank_sale(ctx, "INV-BK", ref="BNK-55"), now)
    for op in (old, disc, bank):
        assert push_as(ctx, ctx["device"], ctx["owner"], op) == ["accepted"]

    co, ho = _owner(ctx)
    rows = co.get("/api/sales", **ho).json()["rows"]  # type: ignore[arg-type]
    assert [r["invoice_number"] for r in rows] == ["INV-BK"]
    assert rows[0]["bank_minor"] == "10000" and rows[0]["cash_minor"] == "0"
    # البحث في كل التواريخ: الرقم جزئياً، واسم العميل
    body = co.get("/api/sales?q=OLD-77", **ho).json()  # type: ignore[arg-type]
    assert [r["invoice_number"] for r in body["rows"]] == ["INV-OLD-77"] and body["q"] == "OLD-77"
    body = co.get("/api/sales?q=سلمى", **ho).json()  # type: ignore[arg-type]
    assert [r["invoice_number"] for r in body["rows"]] == ["INV-OLD-77"]
    assert body["rows"][0]["party_name"] == "سلمى عثمان"
    # المدى المخصّص شامل الطرفين، والبحث داخله
    frm = (timezone.localdate() - timedelta(days=11)).isoformat()
    to = (timezone.localdate() - timedelta(days=1)).isoformat()
    body = co.get(f"/api/sales?range=custom&from={frm}&to={to}", **ho).json()  # type: ignore[arg-type]
    assert [r["invoice_number"] for r in body["rows"]] == ["INV-D", "INV-OLD-77"]
    assert (body["range"], body["from"], body["to"]) == ("custom", frm, to)
    body = co.get(f"/api/sales?range=custom&from={to}&to={to}&q=OLD", **ho).json()  # type: ignore[arg-type]
    assert body["rows"] == []
    for bad, field, code in (
        (f"from={to}&to={frm}", "to", "before_start"),
        ("from=2024-01-01&to=2025-06-01", "to", "too_long"),
        ("from=x&to=", "from", "invalid"),
    ):
        r = co.get(f"/api/sales?range=custom&{bad}", **ho)  # type: ignore[arg-type]
        assert r.status_code == 400
        assert {"field": field, "code": code} in r.json()["errors"]

    with tenant_context(ctx["tenant"].id):
        d_id = Sale.objects.get(invoice_number="INV-D").id
        b_id = Sale.objects.get(invoice_number="INV-BK").id
    d = co.get(f"/api/sales/{d_id}", **ho).json()  # type: ignore[arg-type]
    assert (d["discount_minor"], d["discount_mode"], d["discount_reason"]) == (
        "200",
        "amount",
        "عميل دائم",
    )
    assert d["bank_reference"] == "" and d["bank_state"] == ""
    b = co.get(f"/api/sales/{b_id}", **ho).json()  # type: ignore[arg-type]
    assert (b["bank_reference"], b["bank_state"]) == ("BNK-55", "pending")
    assert b["branch_name"] and b["payments"][0]["bank_state"] == "pending"
