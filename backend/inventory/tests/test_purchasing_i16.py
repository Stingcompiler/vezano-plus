"""I-16 (0005 §٣٠٢): أمر الشراء — «محفوظ — لم يُرسل» حتى يُطبع أو يُشارَك فعلاً (د-٦)، والإلغاء
بسبب إلزامي لمن يلتزم، وتفاصيل الأمر لأمين المخزن بكمياتها بلا الأسعار — الخادم لا يرسل المال لمن
لا يراه."""

from __future__ import annotations

from typing import Any

import pytest
from django.test import Client

from core.models import Role, User, UserBranchAccess
from core.tenancy import platform_context, tenant_context
from inventory.tests.test_inventory import _api, _cashier, _receipt_op, ctx  # noqa: F401
from parties import services as party_services
from sales.tests.test_sale import do_push

pytestmark = pytest.mark.django_db(transaction=True)


def _post(c: Client, h: dict[str, str], path: str, body: dict[str, Any]) -> Any:
    return c.post(path, body, content_type="application/json", **h)  # type: ignore[arg-type]


def _member(c: dict[str, Any], code: str, name: str) -> dict[str, str]:
    from core.auth.devices import register_device

    with platform_context():
        role = Role.unscoped.filter(tenant=c["tenant"], code=code).first() or Role.unscoped.create(
            tenant=c["tenant"], code=code, name=name
        )
        u = User.objects.create_user(
            tenant=c["tenant"], username=f"{code}-i16", display_name=name, is_owner=False
        )
        UserBranchAccess.unscoped.create(tenant=c["tenant"], user=u, branch=c["branch"], role=role)
    with tenant_context(c["tenant"].id):
        reg = register_device(user=u, branch=c["branch"], name=f"جهاز {name}")
    return {"HTTP_AUTHORIZATION": f"Bearer {reg.access}"}


def _order(ctx: dict[str, Any], c: Client, h: dict[str, str]) -> dict[str, Any]:  # noqa: F811
    sugar = str(ctx["sugar"].id)
    with tenant_context(ctx["tenant"].id):
        supplier = party_services.create_party(
            party_id=None,
            name="مطاحن سيقا",
            phone="0933",
            created_by=ctx["owner"],
            distinct_from=None,
        )
        supplier.is_supplier = True
        supplier.save(update_fields=["is_supplier"])
    # استلام سابق بسعر معروف: 900.00 للكرتونة → السعر التقديري في الأمر
    op = _receipt_op(ctx, sugar, qty="4000", factor="12000", cost="90000")
    op["members"][0]["payload"]["party_id"] = str(supplier.id)
    assert do_push(ctx, op) == ["accepted"]
    r = _post(
        c,
        h,
        "/api/inventory/purchasing/orders",
        {
            "supplier_id": str(supplier.id),
            "note": "التوريد صباحاً",
            "lines": [{"item_id": sugar, "unit_code": "carton", "qty_milli": "10000"}],
        },
    )
    assert r.status_code == 201, r.content
    body: dict[str, Any] = r.json()
    return body


def test_saved_order_is_not_sent_until_printed_or_shared(ctx: dict[str, Any]) -> None:  # noqa: F811
    c, h = _api(ctx)
    created = _order(ctx, c, h)
    o = created["order"]
    # الحفظ وحده: «محفوظ — لم يُرسل» واسم المنشأة لرأس المطبوع
    assert o["status"] == "open" and o["status_label"] == "محفوظ — لم يُرسل" and o["sent_at"] == ""
    assert created["shop_name"]
    path = f"/api/inventory/purchasing/orders/{o['id']}/send"
    # الإرسال بلا قناة أو بقناة غير معروفة لا يغيّر شيئاً
    for body in ({}, {"channel": "sms"}):
        r = _post(c, h, path, body)
        assert r.status_code == 400 and r.json()["detail"] == "channel_required"
    d = c.get(f"/api/inventory/purchasing/orders/{o['id']}", **h).json()  # type: ignore[arg-type]
    assert d["order"]["status"] == "open"
    # بعد الطباعة يُعلَّم «مُرسل» بوقته، والقناة في السجل
    r = _post(c, h, path, {"channel": "print"})
    assert r.status_code == 200, r.content
    assert r.json()["order"]["status"] == "sent" and r.json()["order"]["sent_at"]
    with tenant_context(ctx["tenant"].id):
        from core.models import AuditEvent

        ev = AuditEvent.objects.filter(kind="purchase_order.sent").latest("at")
        assert ev.detail == "عبر طباعة"
    # المُرسل لا يُعلَّم ثانية — يُعاد طبعه على الجهاز بلا نداء
    assert _post(c, h, path, {"channel": "whatsapp"}).json()["detail"] == "order_locked"


def test_order_detail_for_storekeeper_has_quantities_without_prices(
    ctx: dict[str, Any],  # noqa: F811
) -> None:
    c, h = _api(ctx)
    o = _order(ctx, c, h)["order"]
    url = f"/api/inventory/purchasing/orders/{o['id']}"
    # المالك: الأسعار التقديرية ويدير الأمر
    d = c.get(url, **h).json()  # type: ignore[arg-type]
    assert d["can_manage"] is True and d["order"]["value_hidden"] is False
    ln = d["order"]["lines"][0]
    assert ln["qty_milli"] == "10000" and ln["unit_name"] == "كرتونة"
    assert ln["est_unit_price_minor"] == "90000" and ln["est_total_minor"] == "900000"
    assert d["order"]["estimated_total_minor"] == "900000" and d["shop_name"]
    # أمين المخزن: يفتح الأمر ويرى الأصناف والكميات — لا سعر في الردّ أصلاً
    kh = _member(ctx, "storekeeper", "ندى")
    r = c.get(url, **kh)  # type: ignore[arg-type]
    assert r.status_code == 200, r.content
    k = r.json()
    assert k["can_manage"] is False and k["order"]["value_hidden"] is True
    assert k["order"]["estimated_total_minor"] == ""
    kl = k["order"]["lines"][0]
    assert kl["qty_milli"] == "10000" and kl["item_name"] == "سكر"
    assert not any(key.startswith("est_") for key in kl)
    assert "90000" not in r.content.decode() and "900000" not in r.content.decode()
    # ولا يرسل ولا يلغي — التزام مالي
    for action, body in (("send", {"channel": "print"}), ("cancel", {"reason": "خطأ"})):
        assert _post(c, kh, f"{url}/{action}", body).status_code == 403
    # الكاشير لا شأن له بالأوامر
    cc, ch = _cashier(ctx, ctx["branch"])
    assert cc.get(url, **ch).status_code == 403  # type: ignore[arg-type]


def test_cancel_needs_reason_and_keeps_the_order(ctx: dict[str, Any]) -> None:  # noqa: F811
    c, h = _api(ctx)
    o = _order(ctx, c, h)["order"]
    url = f"/api/inventory/purchasing/orders/{o['id']}"
    r = _post(c, h, f"{url}/cancel", {"reason": "  "})
    assert r.status_code == 400 and r.json()["detail"] == "reason_required"
    # المدير يلغي (المالك والمدير يلتزمان)
    mh = _member(ctx, "manager", "سالم")
    r = _post(c, mh, f"{url}/cancel", {"reason": "المورد أوقف الصنف"})
    assert r.status_code == 200, r.content
    got = r.json()["order"]
    assert got["status"] == "cancelled" and got["cancelled_reason"] == "المورد أوقف الصنف"
    # الملغى يبقى في السجل ولا يُلغى ثانية ولا يُرسل ولا يولّد مستنداً
    assert _post(c, h, f"{url}/cancel", {"reason": "مرة ثانية"}).json()["detail"] == "order_locked"
    assert _post(c, h, f"{url}/send", {"channel": "print"}).json()["detail"] == "order_locked"
    assert _post(c, h, f"{url}/document", {}).json()["detail"] == "order_cancelled"
    d = c.get(url, **h).json()  # type: ignore[arg-type]
    assert d["order"]["status_label"] == "ملغى"
