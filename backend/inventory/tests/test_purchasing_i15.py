"""I-15 (0005 §٣٠٤): «مستند شراء مباشر» بلا أمر ولا استلام (د-٧ — المالك يعمل وحده ويشتري من بائع
جملة)، والسطر اليدوي في PUR-03. الاعتماد يُدخل المخزون ويرفع ذمّة المورد معاً كالمستند بلا استلام
(د-١)، ومانع «استلام قائم» يحرس الشحنة نفسها من الدخول مرتين."""

from __future__ import annotations

from typing import Any

import pytest
from django.test import Client

from catalog import services as catalog_services
from core.tenancy import tenant_context
from inventory.tests.test_inventory import _api, _cashier, _receipt_op, ctx  # noqa: F401
from inventory.tests.test_purchasing_i16 import _member
from parties import services as party_services
from sales.tests.test_sale import do_push

pytestmark = pytest.mark.django_db(transaction=True)

DOCS = "/api/inventory/purchasing/documents"


def _post(c: Client, h: dict[str, str], path: str, body: dict[str, Any]) -> Any:
    return c.post(path, body, content_type="application/json", **h)  # type: ignore[arg-type]


def _supplier(c: dict[str, Any], name: str = "جملة السوق المركزي") -> Any:
    with tenant_context(c["tenant"].id):
        p = party_services.create_party(
            party_id=None, name=name, phone="0944", created_by=c["owner"], distinct_from=None
        )
        p.is_supplier = True
        p.save(update_fields=["is_supplier"])
    return p


def _owed(c: dict[str, Any], party: Any) -> int:
    with tenant_context(c["tenant"].id):
        return party_services.supplier_owed_minor(party)


def _balance(c: dict[str, Any], item: Any) -> str:
    with tenant_context(c["tenant"].id):
        return str(catalog_services.branch_balances(c["branch"].id).get(str(item.id), "0"))


def test_direct_document_moves_stock_and_supplier_balance(ctx: dict[str, Any]) -> None:  # noqa: F811
    c, h = _api(ctx)
    supplier = _supplier(ctx)
    sugar, tea = str(ctx["sugar"].id), str(ctx["tea"].id)
    before_sugar, before_tea = _balance(ctx, ctx["sugar"]), _balance(ctx, ctx["tea"])
    # المستند يبدأ مسوّدة بلا أمر ولا سطور؛ لا يُعتمد فارغاً
    r = _post(c, h, DOCS, {"supplier_id": str(supplier.id)})
    assert r.status_code == 201, r.content
    d = r.json()["document"]
    assert d["order_id"] == "" and d["lines"] == [] and d["status"] == "draft"
    assert d["can_edit_lines"] is True
    assert {b["code"] for b in d["blockers"]} == {"invoice_number_required", "lines_required"}
    url = f"{DOCS}/{d['id']}"
    r = _post(c, h, f"{url}/approve", {"supplier_invoice_number": "W-77"})
    assert r.status_code == 400 and r.json()["detail"] == "blocked"
    assert [b["code"] for b in r.json()["extra"]["blockers"]] == ["lines_required"]
    # سطران يدويان: 10 كراتين سكر بـ900.00 و5 كغ شاي بـ50.00
    r = _post(
        c,
        h,
        f"{url}/add_line",
        {
            "item_id": sugar,
            "unit_code": "carton",
            "qty_milli": "10000",
            "unit_price_minor": "90000",
        },
    )
    assert r.status_code == 200, r.content
    r = _post(
        c,
        h,
        f"{url}/add_line",
        {"item_id": tea, "unit_code": "kg", "qty_milli": "5000", "unit_price_minor": "5000"},
    )
    d = r.json()["document"]
    assert d["total_minor"] == "925000"
    assert [ln["removable"] for ln in d["lines"]] == [True, True]
    assert all(ln["diff"] == "" for ln in d["lines"])  # لا أمر يُقارن به
    # قبل الاعتماد لا شيء تحرّك
    assert _balance(ctx, ctx["sugar"]) == before_sugar and _owed(ctx, supplier) == 0
    r = _post(c, h, f"{url}/approve", {"supplier_invoice_number": "W-77"})
    assert r.status_code == 200, r.content
    d = r.json()["document"]
    assert d["status"] == "approved" and d["receipt_number"] == f"PD-{d['number']}"
    assert d["can_edit_lines"] is False
    assert [s["item_name"] for s in d["effects"]["stock"]] == ["سكر", "شاي أسود 250غ"]
    # المخزون بالوحدة الأساسية: الكرتونة 12 كغ → +120 كغ سكر، و+5 كغ شاي؛ والذمّة 9,250.00
    assert int(_balance(ctx, ctx["sugar"])) == int(before_sugar) + 120000
    assert int(_balance(ctx, ctx["tea"])) == int(before_tea) + 5000
    assert _owed(ctx, supplier) == 925000
    # المعتمد لا يقبل سطراً
    r = _post(
        c,
        h,
        f"{url}/add_line",
        {"item_id": sugar, "unit_code": "kg", "qty_milli": "1000", "unit_price_minor": "100"},
    )
    assert r.json()["detail"] == "document_locked"
    # المرتجع على المستند المباشر كغيره: كرتونتان تخرجان، والذمّة تنخفض 1,800.00
    lid = d["lines"][0]["id"]
    r = _post(
        c,
        h,
        f"{url}/return",
        {"lines": [{"document_line_id": lid, "qty_milli": "2000", "reason": "تالف"}]},
    )
    assert r.status_code == 201, r.content
    assert int(_balance(ctx, ctx["sugar"])) == int(before_sugar) + 120000 - 24000
    assert _owed(ctx, supplier) == 925000 - 180000


def test_manual_line_rules(ctx: dict[str, Any]) -> None:  # noqa: F811
    c, h = _api(ctx)
    supplier = _supplier(ctx)
    sugar = str(ctx["sugar"].id)
    d = _post(c, h, DOCS, {"supplier_id": str(supplier.id)}).json()["document"]
    url = f"{DOCS}/{d['id']}"
    line = {"item_id": sugar, "unit_code": "carton", "qty_milli": "1000", "unit_price_minor": "0"}
    assert _post(c, h, f"{url}/add_line", line).status_code == 200
    # الصنف مرة واحدة؛ الوحدة المجهولة والكمية الصفر والسعر السالب تُرفض
    r = _post(c, h, f"{url}/add_line", line)
    assert r.status_code == 400 and r.json()["detail"] == "line_exists"
    tea = str(ctx["tea"].id)
    bad = [
        ({"item_id": tea, "unit_code": "box", "qty_milli": "1000"}, "unit_unknown"),
        ({"item_id": tea, "unit_code": "kg", "qty_milli": "0"}, "qty_required"),
        ({"item_id": tea, "unit_code": "", "qty_milli": "1000"}, "unit_required"),
        (
            {"item_id": tea, "unit_code": "kg", "qty_milli": "1000", "unit_price_minor": "-5"},
            "line_invalid",
        ),
    ]
    for body, code in bad:
        r = _post(c, h, f"{url}/add_line", body)
        assert r.status_code == 400 and r.json()["detail"] == code, (body, r.content)
    # السعر صفر يمرّ بمانع «سعر الوحدة» كبقية السطور
    doc = c.get(url, **h).json()["document"]  # type: ignore[arg-type]
    assert "price_required" in {b["code"] for b in doc["blockers"]}
    # إزالة السطر اليدوي تعيد الإجمالي، وسطر مجهول لا يُزال
    r = _post(c, h, f"{url}/remove_line", {"line_id": doc["lines"][0]["id"]})
    assert r.status_code == 200 and r.json()["document"]["lines"] == []
    assert _post(c, h, f"{url}/remove_line", {"line_id": ""}).json()["detail"] == (
        "line_not_removable"
    )
    # المورد يجب أن يكون مورداً؛ أمين المخزن والكاشير لا ينشئان ولا يضيفان
    r = _post(c, h, DOCS, {"supplier_id": str(ctx["owner"].id)})
    assert r.status_code == 400 and r.json()["detail"] == "supplier_required"
    kh = _member(ctx, "storekeeper", "ندى")
    assert _post(c, kh, DOCS, {"supplier_id": str(supplier.id)}).status_code == 403
    assert _post(c, kh, f"{url}/add_line", line).status_code == 403
    cc, ch = _cashier(ctx, ctx["branch"])
    assert _post(cc, ch, DOCS, {"supplier_id": str(supplier.id)}).status_code == 403


def test_manual_line_on_order_document(ctx: dict[str, Any]) -> None:  # noqa: F811
    """صنف وصل في الفاتورة ولم يكن في الأمر: يُضاف سطراً يدوياً، ويُعتمد معه، ولا يمسّ سطور الأمر."""
    c, h = _api(ctx)
    supplier = _supplier(ctx)
    sugar, tea = str(ctx["sugar"].id), str(ctx["tea"].id)
    o = _post(
        c,
        h,
        "/api/inventory/purchasing/orders",
        {
            "supplier_id": str(supplier.id),
            "lines": [{"item_id": sugar, "unit_code": "carton", "qty_milli": "2000"}],
        },
    ).json()["order"]
    d = _post(c, h, f"/api/inventory/purchasing/orders/{o['id']}/document", {}).json()["document"]
    url = f"{DOCS}/{d['id']}"
    order_line = d["lines"][0]
    assert order_line["removable"] is False
    assert _post(c, h, f"{url}/remove_line", {"line_id": order_line["id"]}).json()["detail"] == (
        "line_not_removable"
    )
    r = _post(
        c,
        h,
        f"{url}/add_line",
        {"item_id": tea, "unit_code": "kg", "qty_milli": "3000", "unit_price_minor": "4000"},
    )
    assert r.status_code == 200, r.content
    before_tea = _balance(ctx, ctx["tea"])
    r = _post(
        c,
        h,
        f"{url}/approve",
        {
            "supplier_invoice_number": "F-9",
            "lines": [{"id": order_line["id"], "unit_price_minor": "90000"}],
        },
    )
    assert r.status_code == 200, r.content
    assert int(_balance(ctx, ctx["tea"])) == int(before_tea) + 3000
    assert _owed(ctx, supplier) == 2 * 90000 + 3 * 4000
    got = c.get(f"/api/inventory/purchasing/orders/{o['id']}", **h).json()["order"]  # type: ignore[arg-type]
    assert got["status"] == "received" and len(got["lines"]) == 1


def test_direct_document_guards_the_same_shipment(ctx: dict[str, Any]) -> None:  # noqa: F811
    """استلام INV-04 قائم من المورد نفسه بالصنف نفسه: المستند المباشر لا يُعتمد قبل القرار (د-١)،
    والمربوط لا يقبل سطراً يدوياً — كمياته ما استُلم."""
    from django.utils import timezone

    c, h = _api(ctx)
    supplier = _supplier(ctx)
    sugar = str(ctx["sugar"].id)
    op = _receipt_op(
        ctx,
        sugar,
        qty="5000",
        factor="12000",
        when=timezone.now().isoformat().replace("+00:00", "Z"),
    )
    op["members"][0]["payload"]["party_id"] = str(supplier.id)
    assert do_push(ctx, op) == ["accepted"]
    d = _post(c, h, DOCS, {"supplier_id": str(supplier.id)}).json()["document"]
    url = f"{DOCS}/{d['id']}"
    line = {
        "item_id": sugar,
        "unit_code": "carton",
        "qty_milli": "5000",
        "unit_price_minor": "90000",
    }
    d = _post(c, h, f"{url}/add_line", line).json()["document"]
    assert [b["code"] for b in d["blockers"]] == [
        "invoice_number_required",
        "receipt_link_required",
    ]
    rid = d["receipt_candidates"][0]["receipt_id"]
    before = _balance(ctx, ctx["sugar"])
    d = _post(c, h, f"{url}/receipts", {"link": [rid]}).json()["document"]
    assert d["can_edit_lines"] is False
    tea = {"item_id": str(ctx["tea"].id), "unit_code": "kg", "qty_milli": "1000"}
    assert _post(c, h, f"{url}/add_line", tea).json()["detail"] == "document_linked"
    r = _post(c, h, f"{url}/approve", {"supplier_invoice_number": "W-1"})
    assert r.status_code == 200, r.content
    # الشحنة دخلت من الاستلام — الاعتماد يرفع الذمّة وحدها
    assert _balance(ctx, ctx["sugar"]) == before
    assert _owed(ctx, supplier) == 5 * 90000
