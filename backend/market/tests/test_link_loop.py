"""السوق — المرحلة ٢ «إغلاق حلقة الربط» (0005 §٣٠٣؛ مراجعة السوق 2026-11-22):

- **M-01 (د-١):** حين المورد مربوط وكل الأصناف مطابَقة، الاستلام فعل واحد: مستند الشراء المعتمد
  نفسه (`convert` ← `purchase_docs.approve`) بمخزونه وذمّته؛ وإن نقص شرط يبقى في السوق وحده بلا أثر.
- **M-02:** طلب الربط يصل الموزّع إشعاراً ويظهر في رئيسيته؛ القبول أو الرفض بسبب مكتوب؛ ولا ترى منشأة
  ثالثة الطلب ولا تحسمه.
- **M-06 (د-٢):** إثبات الدفع يصير سند صرف في دفتر المشتري باختياره وحده — مرة واحدة ولو أُعيد.
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import pytest
from django.test import Client
from django.utils import timezone

from conftest import TwoTenants
from core.models import Notification, Unit, User
from core.tenancy import platform_context, tenant_context
from core.tests.test_org import _h, _post, ctx  # noqa: F401
from inventory.models import PurchaseDocument
from market.models import MarketDocumentLink, MarketPartyLink, MarketPayment
from market.tests.test_link import _flag_m3
from market.tests.test_order_flow import _owner_headers
from market.tests.test_orders import _seed
from parties.models import PaymentReceipt
from parties.services import create_party, supplier_owed_minor
from sync.counter import ensure_state

pytestmark = pytest.mark.django_db(transaction=True)


def _supplier(ctx: dict[str, Any]) -> Any:  # noqa: F811
    from catalog import services as catalog_services

    with tenant_context(ctx["tenant"].id):
        ensure_state(ctx["tenant"].id)
        owner = User.objects.filter(is_owner=True).first()
        assert owner is not None
        party = create_party(
            party_id=None, name="مخزن البركة", phone="", created_by=owner, distinct_from=None
        )
        party.is_supplier = True
        party.save(update_fields=["is_supplier"])
        kg = Unit.objects.create(tenant=ctx["tenant"], code="kg1", name="كيس 1كغ", is_base=True)
        sugar = catalog_services.create_item(name="سكر أبيض", base_unit=kg, sale_price_minor=12000)
    return party, sugar


def _link(c: Client, h: dict[str, str], hb: dict[str, str], party: Any, sid: str) -> None:
    r = _post(c, h, f"/api/market/link/parties/{party.id}/request", {"counterparty_tenant_id": sid})
    assert r.status_code == 201
    link_id = r.json()["link"]["id"]
    assert _post(c, hb, f"/api/market/link/incoming/{link_id}/accept").status_code == 200


def _map(c: Client, h: dict[str, str], sid: str, sugar: Any, offer: Any) -> None:
    r = _post(
        c,
        h,
        "/api/market/link/items",
        {
            "counterparty_tenant_id": sid,
            "item_id": str(sugar.id),
            "offer_id": str(offer.id),
            "unit_code": "kg1",
            "factor_milli": "12000",
        },
    )
    assert r.status_code == 200


def _shipped_order(
    c: Client, h: dict[str, str], hb: dict[str, str], sid: str, offer: Any, qty: int = 8
) -> tuple[str, str]:
    """طلب 10 → تأكيد وشحن `qty` بسعر 1,180.00 للكرتونة."""
    in3 = (timezone.localdate() + timedelta(days=3)).isoformat()
    oid = _post(
        c,
        h,
        "/api/market/orders",
        {
            "op_id": str(uuid.uuid4()),
            "supplier_tenant_id": sid,
            "kind": "order",
            "lines": [{"offer_id": str(offer.id), "qty": 10, "price_minor": "118000"}],
        },
    ).json()["order"]["id"]
    _post(
        c,
        hb,
        f"/api/market/orders/{oid}/quote",
        {
            "lines": [{"offer_id": str(offer.id), "qty_confirmed": qty, "price_minor": "118000"}],
            "valid_until": in3,
            "send": True,
        },
    )
    assert _post(c, h, f"/api/market/orders/{oid}/accept", {"version": 2}).status_code == 200
    sh = _post(
        c,
        hb,
        f"/api/market/orders/{oid}/shipments",
        {"lines": [{"offer_id": str(offer.id), "qty": qty}]},
    ).json()["shipments"][0]["id"]
    return oid, sh


def _receive(
    c: Client, h: dict[str, str], oid: str, sh: str, offer: Any, qty: int, post: bool
) -> Any:
    lines = [{"offer_id": str(offer.id), "qty_received": qty, "reason": "كرتونة تالفة"}]
    return _post(
        c,
        h,
        f"/api/market/orders/{oid}/receive",
        {"shipment_id": sh, "lines": lines, "post_to_ledger": post},
    )


# ---------------------------------------------------------------------------------------- M-01


def test_receive_one_step_enters_stock_and_supplier_balance(
    ctx: dict[str, Any],  # noqa: F811
    two_tenants: TwoTenants,
) -> None:
    from inventory.services import branch_balances

    c, h = Client(), _h(ctx["tokens"]["owner"])
    sugar_offer, _rice = _seed(two_tenants.b)
    hb = _owner_headers(two_tenants.b, "ob-loop1")
    sid = str(two_tenants.b.id)
    _flag_m3(True)
    party, sugar = _supplier(ctx)
    branch_id = ctx["branch"].id
    with tenant_context(ctx["tenant"].id):
        stock0 = branch_balances(branch_id).get(sugar.id, 0)
        owed0 = supplier_owed_minor(party)

    # ---- المورد غير مربوط: الاستلام في السوق وحده، والخطوة الناقصة «link»
    oid, sh = _shipped_order(c, h, hb, sid, sugar_offer)
    g = c.get(f"/api/market/orders/{oid}/receive", headers=h).json()
    assert g["ledger"]["one_step"] is False and g["ledger"]["missing"] == "link"
    _link(c, h, hb, party, sid)
    # ---- مربوط بلا مطابقة: «mapping» بأسماء الأصناف الناقصة، وطلب الفعل الواحد لا يكتب شيئاً
    g = c.get(f"/api/market/orders/{oid}/receive", headers=h).json()
    assert g["ledger"]["missing"] == "mapping"
    assert [u["name"] for u in g["ledger"]["unmapped"]] == ["سكر أبيض"]
    r = _receive(c, h, oid, sh, sugar_offer, 7, post=True)
    assert r.status_code == 200
    assert r.json()["posted"] == {
        "converted": False,
        "code": "unmapped_items",
        "local_number": "",
    }
    assert r.json()["ledger"]["shipments"][0]["local_number"] == ""
    with tenant_context(ctx["tenant"].id):
        assert branch_balances(branch_id).get(sugar.id, 0) == stock0
        assert supplier_owed_minor(party) == owed0
        assert PurchaseDocument.objects.count() == 0

    # ---- مربوط ومطابَق: الفعل الواحد — معاينة الأثر بسطور LINK-03 ثم مستند معتمد بمخزونه وذمّته
    _map(c, h, sid, sugar, sugar_offer)
    oid2, sh2 = _shipped_order(c, h, hb, sid, sugar_offer)
    g = c.get(f"/api/market/orders/{oid2}/receive", headers=h).json()
    led = g["ledger"]
    assert led["one_step"] is True and led["missing"] == "" and led["can_convert"] is True
    assert led["party_name"] == "مخزن البركة" and led["branch_name"]
    assert led["lines"] == [
        {
            "offer_id": str(sugar_offer.id),
            "offer_name": "سكر أبيض",
            "supplier_unit": "كرتونة",
            "item_name": "سكر أبيض",
            "unit_name": "كيس 1كغ",
            "factor_milli": "12000",
            "price_minor": "118000",
        }
    ]
    # المدير يرى الفعل الواحد؛ الكاشير لا يملك التحويل فيبقى الاستلام في السوق
    gm = c.get(f"/api/market/orders/{oid2}/receive", headers=_h(ctx["tokens"]["manager"])).json()
    assert gm["ledger"]["one_step"] is True
    gc = c.get(f"/api/market/orders/{oid2}/receive", headers=_h(ctx["tokens"]["cashier"])).json()
    assert gc["ledger"]["one_step"] is False and gc["ledger"]["missing"] == "permission"

    r = _receive(c, h, oid2, sh2, sugar_offer, 7, post=True)
    assert r.status_code == 200
    posted = r.json()["posted"]
    assert posted["converted"] is True and posted["local_number"].startswith("PD-")
    assert r.json()["ledger"]["shipments"][0]["local_number"] == posted["local_number"]
    with tenant_context(ctx["tenant"].id):
        # المخزون: 7 كراتين × 12 كيساً = 84 كيساً (بالألف)
        assert branch_balances(branch_id).get(sugar.id, 0) == stock0 + 7 * 12 * 1000
        # الذمّة: المستلم وحده بالسعر المتّفق (7 × 1,180.00)، لا المشحون
        assert supplier_owed_minor(party) == owed0 + 7 * 118000
        assert PurchaseDocument.objects.count() == 1
        assert MarketDocumentLink.objects.filter(kind="receipt").count() == 1
    # إعادة التحويل من LINK-03 = الرابط نفسه بلا مستند ثانٍ
    r = _post(c, h, f"/api/market/link/receipts/{sh2}/convert")
    assert r.status_code == 201 and r.json()["link"]["local_number"] == posted["local_number"]
    with tenant_context(ctx["tenant"].id):
        assert PurchaseDocument.objects.count() == 1
        assert branch_balances(branch_id).get(sugar.id, 0) == stock0 + 7 * 12 * 1000

    # ---- بلا طلب الفعل الواحد: السوق وحده كما كان (لا تحويل ضمني)
    oid3, sh3 = _shipped_order(c, h, hb, sid, sugar_offer, qty=5)
    r = _receive(c, h, oid3, sh3, sugar_offer, 5, post=False)
    assert r.status_code == 200 and r.json()["posted"] is None
    with tenant_context(ctx["tenant"].id):
        assert PurchaseDocument.objects.count() == 1
        assert supplier_owed_minor(party) == owed0 + 7 * 118000


# ---------------------------------------------------------------------------------------- M-02


def test_incoming_link_requests_notify_decide_and_isolation(
    ctx: dict[str, Any],  # noqa: F811
    two_tenants: TwoTenants,
) -> None:
    c, h = Client(), _h(ctx["tokens"]["owner"])
    _seed(two_tenants.b)
    hb = _owner_headers(two_tenants.b, "ob-loop2")
    ha = _owner_headers(two_tenants.a, "oa-loop2")  # منشأة ثالثة
    sid = str(two_tenants.b.id)
    _flag_m3(True)
    party, _sugar = _supplier(ctx)
    r = _post(c, h, f"/api/market/link/parties/{party.id}/request", {"counterparty_tenant_id": sid})
    assert r.status_code == 201
    link_id = r.json()["link"]["id"]
    # ---- الموزّع يُبلَّغ في وارده (يجيب 0005 §٨٩) ويرى العدد في رئيسيته
    with tenant_context(two_tenants.b.id):
        n = Notification.objects.get(dedupe_key=f"market_link_request:{link_id}")
        assert n.title == f"طلب ربط من {ctx['tenant'].name}"
        assert n.needs_action and n.owner_only and n.href == "/market/link/incoming"
        assert n.screen == "LINK-06" and n.resolved_at is None
    with tenant_context(ctx["tenant"].id):
        # لا إشعار في دفتر طالب الربط
        assert not Notification.objects.filter(kind="market_link_request").exists()
    home_b = c.get("/api/home", headers=hb).json()
    dec = [d for d in home_b["decisions"] if d["id"] == "market-link-incoming"]
    assert len(dec) == 1 and dec[0]["href"] == "/market/link/incoming"
    assert dec[0]["title"] == "طلب ربط من عميل ينتظر قرارك"
    assert dec[0]["detail"] == f"طلب ربط من {ctx['tenant'].name}"
    # ---- عزل: المنشأة الثالثة لا ترى الطلب ولا تحسمه
    inc_a = c.get("/api/market/link/incoming", headers=ha).json()
    assert inc_a["requests"] == [] and inc_a["pending_count"] == 0
    r = _post(c, ha, f"/api/market/link/incoming/{link_id}/accept")
    assert r.status_code == 404
    r = _post(c, ha, f"/api/market/link/incoming/{link_id}/reject", {"reason": "لا"})
    assert r.status_code == 404
    home_a = c.get("/api/home", headers=ha).json()
    assert not [d for d in home_a["decisions"] if d["id"] == "market-link-incoming"]
    # وطالب الربط لا يحسم طلبه بنفسه
    assert _post(c, h, f"/api/market/link/incoming/{link_id}/accept").status_code == 404
    with platform_context():
        assert MarketPartyLink.unscoped.get(id=link_id).status == "requested"
    # ---- الرفض يحتاج سبباً مكتوباً
    r = _post(c, hb, f"/api/market/link/incoming/{link_id}/reject", {"reason": "  "})
    assert r.status_code == 400 and r.json()["detail"] == "reason_required"
    r = _post(
        c,
        hb,
        f"/api/market/link/incoming/{link_id}/reject",
        {"reason": "لا نتعامل مع هذا الفرع"},
    )
    assert r.status_code == 200
    assert r.json()["link"]["status"] == "rejected"
    assert r.json()["link"]["note"] == "لا نتعامل مع هذا الفرع"
    # الإشعار «زال سببه» والرئيسية بلا قرار
    with tenant_context(two_tenants.b.id):
        assert Notification.objects.get(dedupe_key=f"market_link_request:{link_id}").resolved_at
    home_b = c.get("/api/home", headers=hb).json()
    assert not [d for d in home_b["decisions"] if d["id"] == "market-link-incoming"]
    # طالب الربط يرى الرفض بسببه في LINK-01 — لا «غير مربوط» بلا تفسير
    p = c.get("/api/market/link/parties", headers=h).json()
    row = p["parties"][0]
    assert row["link"] is None
    assert row["rejected"]["note"] == "لا نتعامل مع هذا الفرع"
    # طلب جديد ثم إلغاؤه يحسم إشعاره كذلك
    r = _post(c, h, f"/api/market/link/parties/{party.id}/request", {"counterparty_tenant_id": sid})
    link2 = r.json()["link"]["id"]
    assert c.get("/api/market/link/parties", headers=h).json()["parties"][0]["rejected"] is None
    assert _post(c, h, f"/api/market/link/parties/{party.id}/cancel").status_code == 200
    with tenant_context(two_tenants.b.id):
        assert Notification.objects.get(dedupe_key=f"market_link_request:{link2}").resolved_at


# ---------------------------------------------------------------------------------------- M-06


def test_payment_proof_voucher_opt_in_once(
    ctx: dict[str, Any],  # noqa: F811
    two_tenants: TwoTenants,
) -> None:
    c, h = Client(), _h(ctx["tokens"]["owner"])
    hc = _h(ctx["tokens"]["cashier"])
    sugar_offer, _rice = _seed(two_tenants.b)
    hb = _owner_headers(two_tenants.b, "ob-loop3")
    sid = str(two_tenants.b.id)
    _flag_m3(True)
    party, sugar = _supplier(ctx)
    _link(c, h, hb, party, sid)
    _map(c, h, sid, sugar, sugar_offer)
    oid, sh = _shipped_order(c, h, hb, sid, sugar_offer)
    assert _receive(c, h, oid, sh, sugar_offer, 7, post=True).json()["posted"]["converted"]
    with tenant_context(ctx["tenant"].id):
        owed = supplier_owed_minor(party)
        assert owed == 7 * 118000

    def vouchers() -> int:
        with tenant_context(ctx["tenant"].id):
            return PaymentReceipt.objects.filter(kind="payment").count()

    g = c.get(f"/api/market/orders/{oid}/payments", headers=h).json()
    assert g["ledger"] == {"available": True, "missing": "", "party_name": "مخزن البركة"}
    gc = c.get(f"/api/market/orders/{oid}/payments", headers=hc).json()
    assert gc["ledger"]["available"] is False and gc["ledger"]["missing"] == "permission"
    due = g["due_minor"]
    assert due == str(7 * 118000)

    # ---- بلا الخيار: الإثبات في السوق وحده — لا سند ولا تغيّر في «له علينا»
    r = _post(
        c, h, f"/api/market/orders/{oid}/payments", {"amount_minor": due, "transfer_ref": "TRX-1"}
    )
    assert r.status_code == 201 and r.json()["created"]["ledger_receipt_number"] == ""
    pay1 = r.json()["created"]["id"]
    assert vouchers() == 0
    with tenant_context(ctx["tenant"].id):
        assert supplier_owed_minor(party) == owed
    # LINK-04: الإثبات بلا مقابل معلّق
    d = c.get("/api/market/link/documents", headers=h).json()
    assert [p["ref_label"] for p in d["payments"]] == ["PAY-1"]

    # ---- الكاشير لا يملك سند الصرف البنكي: لا إثبات ولا سند (فعل واحد أو لا شيء)
    r = _post(
        c,
        hc,
        f"/api/market/orders/{oid}/payments",
        {"amount_minor": due, "transfer_ref": "TRX-C", "record_in_ledger": True},
    )
    assert r.status_code in (400, 403) and r.json()["detail"] == "permission_denied"
    with tenant_context(ctx["tenant"].id):
        assert not MarketPayment.objects.filter(transfer_ref="TRX-C").exists()
    assert vouchers() == 0

    # ---- تسجيل الإثبات السابق سنداً لاحقاً، ثم مرة ثانية = السند نفسه
    r = _post(c, h, f"/api/market/orders/{oid}/payments/{pay1}/ledger")
    assert r.status_code == 200
    num = r.json()["payment"]["ledger_receipt_number"]
    assert num == "MKT-PAY-1"
    r = _post(c, h, f"/api/market/orders/{oid}/payments/{pay1}/ledger")
    assert r.status_code == 200 and r.json()["payment"]["ledger_receipt_number"] == num
    assert vouchers() == 1
    with tenant_context(ctx["tenant"].id):
        v = PaymentReceipt.objects.get(kind="payment")
        assert (v.method, v.amount_minor, v.reference) == ("bank", 7 * 118000, "TRX-1")
        assert v.party_id == party.id
        # التحويل الصادر يخفّض «له علينا» فوراً — مرة واحدة
        assert supplier_owed_minor(party) == 0
    # المورد لا يرى رقم السند الداخلي
    gb = c.get(f"/api/market/orders/{oid}/payments", headers=hb).json()
    assert gb["ledger"] is None
    assert all(p["ledger_receipt_number"] == "" for p in gb["payments"])
    # LINK-04: الإثبات المسجَّل في الدفتر له مقابل
    d = c.get("/api/market/link/documents", headers=h).json()
    assert d["payments"] == []

    # ---- بالخيار عند الرفع: سند صرف PTY-06 يدوي قائم بالمرجع نفسه = الدفع نفسه، لا سند ثانٍ
    with tenant_context(ctx["tenant"].id):
        owner = User.objects.filter(is_owner=True).first()
        assert owner is not None
        manual = PaymentReceipt.objects.create(
            tenant_id=ctx["tenant"].id,
            party=party,
            receipt_number="PAY-01-01-2026-000009",
            kind="payment",
            method="bank",
            amount_minor=5000,
            reference="TRX-2",
            branch_id=ctx["branch"].id,
            device_id=uuid.UUID(int=0),
            user_id=owner.id,
            business_date=timezone.localdate(),
        )
        owed_before = supplier_owed_minor(party)
    r = _post(
        c,
        h,
        f"/api/market/orders/{oid}/payments",
        {"amount_minor": due, "transfer_ref": "TRX-2", "record_in_ledger": True},
    )
    assert r.status_code == 201
    assert r.json()["created"]["ledger_receipt_number"] == manual.receipt_number
    assert vouchers() == 2
    with tenant_context(ctx["tenant"].id):
        assert supplier_owed_minor(party) == owed_before

    # ---- مرجع استُعمل في سند قبض عميل: يُرفض الإثبات والسند معاً
    with tenant_context(ctx["tenant"].id):
        PaymentReceipt.objects.create(
            tenant_id=ctx["tenant"].id,
            party=party,
            receipt_number="RC-01-01-2026-000001",
            kind="receipt",
            method="bank",
            amount_minor=100,
            reference="TRX-3",
            branch_id=ctx["branch"].id,
            device_id=uuid.UUID(int=0),
            user_id=owner.id,
            business_date=timezone.localdate(),
        )
    r = _post(
        c,
        h,
        f"/api/market/orders/{oid}/payments",
        {"amount_minor": due, "transfer_ref": "TRX-3", "record_in_ledger": True},
    )
    assert r.status_code == 400 and r.json()["detail"] == "ledger_reference_used"
    with tenant_context(ctx["tenant"].id):
        assert not MarketPayment.objects.filter(transfer_ref="TRX-3").exists()
    assert vouchers() == 2
