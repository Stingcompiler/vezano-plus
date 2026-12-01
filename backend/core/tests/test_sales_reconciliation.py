"""مراجعة التقارير 2026-11-22، المرحلة ٣ «تقرير مبيعات يُجمع أمامك» (0005 §٢٩٨).

متطابقات تُفحص على فرعين بخصم ودفع مختلط وتحويل وآجل ومرتجع بالتحويل وفاتورة ألغاها مستند عكسي ويومٍ
فيه مرتجع بلا مبيعات:

- لكل صفّ يوم ولكل فرع وللمجموع: الإجمالي − الخصم = الإيراد = نقد + تحويل + آجل (R-05)،
  والإيراد − المرتجعات = الصافي (R-06).
- مجموع الصفوف = مجموع التقرير، ومجموع الفروع = مجموع التقرير (R-15: يوم المرتجع وحده صفّ).
- فواتير المدى كلها − الملغاة بمستند عكسي = الإيراد؛ وأعمدة الوسائل = سطور الدفع (`Payment`) نفسها،
  والمرتجعات = مستندات المرتجع — الأرقام تطابق الحركات لا رأس الفاتورة وحده.
- مرشّح الوسيلة بالمبلغ (R-07؛ د-٤): إيراد كل وسيلة = عمودها في «كل الوسائل»، ومجموع صوافي الوسائل =
  الصافي، ومرتجع التحويل لا يُطرح من النقد.
- الرئيسية = التقرير لكل فرع وللكل.
- الملف بالجنيه (د-٦) بنطاقه وسطر «المجموع»، والجدول المصدَّر بعمود «تحويل».
- R-11 (د-٧): مديرة الفرعين تختار بينهما ولا ترى «كل الفروع»؛ ومدير الفرع الواحد على فرعه.
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from django.db.models import Sum
from django.test import Client
from django.utils import timezone

from core import home
from core.auth.devices import register_device
from core.models import Role, User, UserBranchAccess
from core.tenancy import platform_context, tenant_context
from core.tests.test_home_scope import _reverse, two  # noqa: F401
from parties import services as party_services
from sales.models import Payment, Sale, SaleReturn
from sales.reports import METHODS, export_csv, parse_range, pounds, sales_report
from sales.tests.test_sale import ctx, do_push, sale_op  # noqa: F401

pytestmark = pytest.mark.django_db(transaction=True)


def _push(c: dict[str, Any], *, invoice: str, day: date, **kw: Any) -> Sale:
    op = sale_op(c, invoice=invoice, **kw)
    head = op["members"][0]["payload"]
    head["business_date"] = day.isoformat()
    head["occurred_at"] = f"{day.isoformat()}T08:34:00Z"
    assert do_push(c, op) == ["accepted"]
    with tenant_context(c["tenant"].id):
        sale: Sale = Sale.objects.get(invoice_number=invoice)
    return sale


def _return(
    c: dict[str, Any], sale: Sale, *, number: str, day: date, cash: int = 0, bank: int = 0
) -> None:
    with tenant_context(c["tenant"].id):
        SaleReturn.objects.create(
            tenant_id=c["tenant"].id,
            sale=sale,
            return_number=number,
            branch_id=sale.branch_id,
            device_id=sale.device_id,
            user_id=c["owner"].id,
            condition="good",
            destination="bank" if bank and not cash else "cash",
            total_minor=cash + bank,
            cash_minor=cash,
            bank_minor=bank,
            business_date=day,
        )


@pytest.fixture
def shop(two: dict[str, Any]) -> dict[str, Any]:  # noqa: F811
    """الرئيسي اليوم: نقد 100؛ 200 بخصم 20 = نقد 80 + تحويل 100؛ آجل 150؛ مكرّرة 50 أُلغيت؛
    مرتجع 30 رُدّ تحويلاً. بحري اليوم: تحويل 250. الرئيسي قبل يومين: نقد 70، ومرتجعه 20 نقداً أمس
    (يومٌ بمرتجع بلا مبيعات)."""
    c1, c2 = two["c1"], two["c2"]
    today = timezone.localdate()
    with tenant_context(c1["tenant"].id):
        party = party_services.create_party(
            party_id=None, name="أحمد الطيب", phone="", created_by=c1["owner"], distinct_from=None
        )
    _push(c1, invoice="INV-KRT-1", day=today)
    mixed = _push(
        c1,
        invoice="INV-KRT-2",
        day=today,
        price="20000",
        discount=("amount", "2000", "2000"),
        payments=[("cash", "8000"), ("bank", "10000")],
    )
    _push(
        c1,
        invoice="INV-KRT-3",
        day=today,
        price="15000",
        party_id=str(party.id),
        payments=[("credit", "15000")],
    )
    _reverse(c1, _push(c1, invoice="INV-KRT-4", day=today, price="5000"))
    _return(c1, mixed, number="RET-KRT-1", day=today, bank=3000)
    _push(c2, invoice="INV-BHR-1", day=today, price="25000", payments=[("bank", "25000")])
    old = _push(c1, invoice="INV-KRT-0", day=today - timedelta(days=2), price="7000")
    _return(c1, old, number="RET-KRT-0", day=today - timedelta(days=1), cash=2000)
    with tenant_context(c1["tenant"].id):
        owner = home.viewer_for(c1["owner"], None)
    return {**two, "today": today, "owner": owner}


def _report(c: dict[str, Any], viewer: home.Viewer, key: str, **kw: Any) -> dict[str, Any]:
    with tenant_context(c["tenant"].id):
        return sales_report(viewer=viewer, rng=parse_range(key, start=None, end=None), **kw)


def _i(v: Any) -> int:
    return int(v)


def _assert_row_adds_up(r: dict[str, Any]) -> None:
    methods = sum(_i(r[f"{m}_minor"]) for m in METHODS)
    assert _i(r["gross_minor"]) - _i(r["discount_minor"]) == _i(r["revenue_minor"]) == methods, r
    assert _i(r["revenue_minor"]) - _i(r["returns_minor"]) == _i(r["net_minor"]), r


def _assert_reconciles(p: dict[str, Any]) -> None:
    t = p["totals"]
    _assert_row_adds_up(t)
    for d in p["by_day"]:
        _assert_row_adds_up(d)
    for k in (
        "gross_minor",
        "discount_minor",
        "cash_minor",
        "bank_minor",
        "credit_minor",
        "revenue_minor",
        "returns_minor",
        "net_minor",
    ):
        assert sum(_i(d[k]) for d in p["by_day"]) == _i(t[k]), k
    assert sum(d["invoices"] for d in p["by_day"]) == t["invoices"]
    assert sum(d["returns_count"] for d in p["by_day"]) == t["returns_count"]
    for k in ("revenue_minor", "returns_minor", "net_minor"):
        assert sum(_i(b[k]) for b in p["by_branch"]) == _i(t[k]), k
    for b in p["by_branch"]:
        assert _i(b["revenue_minor"]) - _i(b["returns_minor"]) == _i(b["net_minor"])


def test_sales_report_rows_reconcile_and_match_movements(shop: dict[str, Any]) -> None:
    c1, owner, today = shop["c1"], shop["owner"], shop["today"]
    p = _report(c1, owner, "today")
    t = p["totals"]
    # 100 + (200 − 20) + 150 + 250 = 680؛ المرتجع 30 ← الصافي 650
    assert t["gross_minor"] == "70000" and t["discount_minor"] == "2000"
    assert t["revenue_minor"] == "68000" and t["returns_minor"] == "3000"
    assert t["net_minor"] == "65000" and t["invoices"] == 4
    assert (t["cash_minor"], t["bank_minor"], t["credit_minor"]) == ("18000", "35000", "15000")
    assert t["reversed_count"] == 1 and t["reversed_minor"] == "5000"
    _assert_reconciles(p)
    [row] = p["by_day"]
    # الصفّ يُجمع أمامك: نقد + تحويل + آجل − مرتجعات = الصافي (كان التحويل غائباً — R-05)
    assert _i(row["cash_minor"]) + _i(row["bank_minor"]) + _i(row["credit_minor"]) - _i(
        row["returns_minor"]
    ) == _i(row["net_minor"])

    # الحركات: فواتير المدى كلها − الملغاة = الإيراد، والوسائل = سطور الدفع، والمرتجعات = مستنداتها
    with tenant_context(c1["tenant"].id):
        in_range = Sale.objects.filter(business_date=today)
        assert _i(in_range.aggregate(v=Sum("total_minor"))["v"]) - _i(t["reversed_minor"]) == _i(
            t["revenue_minor"]
        )
        paid = {
            r["method"]: int(r["v"])
            for r in Payment.objects.filter(sale__business_date=today, sale__reversals__isnull=True)
            .values("method")
            .annotate(v=Sum("amount_minor"))
        }
        assert {m: _i(t[f"{m}_minor"]) for m in METHODS} == {m: paid.get(m, 0) for m in METHODS}
        returned = SaleReturn.objects.filter(business_date=today).aggregate(v=Sum("total_minor"))
        assert _i(returned["v"]) == _i(t["returns_minor"])

    # الرئيسية = التقرير للكل ولكل فرع
    with tenant_context(c1["tenant"].id):
        assert home.home_summary(c1["tenant"].id, owner)["sales"]["net_minor"] == t["net_minor"]
        for b in (c1["branch"], shop["bahri"]):
            out = home.home_summary(c1["tenant"].id, owner, branch_id=str(b.id))
            row_b = next(x for x in p["by_branch"] if x["id"] == str(b.id))
            assert out["sales"]["net_minor"] == row_b["net_minor"]
            assert (
                out["sales"]["net_minor"]
                == _report(c1, owner, "today", branch_id=b.id)["totals"]["net_minor"]
            )


def test_week_has_return_only_day_and_reconciles(shop: dict[str, Any]) -> None:
    c1, owner, today = shop["c1"], shop["owner"], shop["today"]
    p = _report(c1, owner, "7d")
    _assert_reconciles(p)
    days = {d["date"]: d for d in p["by_day"]}
    # R-15: أمس مرتجع بلا مبيعات — صفّه موجود، صافيه سالب
    y = days[(today - timedelta(days=1)).isoformat()]
    assert y["invoices"] == 0 and y["returns_minor"] == "2000" and y["net_minor"] == "-2000"
    assert y["returns_count"] == 1
    assert [d["date"] for d in p["by_day"]] == sorted(days, reverse=True)
    assert p["totals"]["net_minor"] == str(65000 + 7000 - 2000)


def test_method_filter_is_by_amount(shop: dict[str, Any]) -> None:
    c1, owner = shop["c1"], shop["owner"]
    whole = _report(c1, owner, "7d")["totals"]
    nets = 0
    for m in METHODS:
        p = _report(c1, owner, "7d", method=m)
        t = p["totals"]
        assert p["method"] == m
        _assert_reconciles(p)
        # الإيراد بالوسيلة = عمودها في «كل الوسائل»، ولا وسيلة غيرها
        assert t["revenue_minor"] == whole[f"{m}_minor"]
        assert all(t[f"{o}_minor"] == "0" for o in METHODS if o != m)
        nets += _i(t["net_minor"])
    assert nets == _i(whole["net_minor"])
    cash = _report(c1, owner, "today", method="cash")["totals"]
    # الفاتورة المختلطة تُسهم بنقدها 80 لا بقيمتها 180، ومرتجع التحويل 30 لا يُطرح من النقد
    assert cash["revenue_minor"] == "18000" and cash["returns_minor"] == "0"
    assert cash["invoices"] == 2 and cash["net_minor"] == "18000"
    bank = _report(c1, owner, "today", method="bank")["totals"]
    assert bank["revenue_minor"] == "35000" and bank["returns_minor"] == "3000"
    assert bank["net_minor"] == "32000"
    # الملغاة بمرشّح الوسيلة: نقدها
    assert cash["reversed_minor"] == "5000" and bank["reversed_count"] == 0
    # وسيلة غير معروفة = كل الوسائل
    assert _report(c1, owner, "today", method="gold")["method"] == "all"


def test_not_arrived_transfer_counts_as_credit_and_its_return_too(shop: dict[str, Any]) -> None:
    """تحويل بحري 250 قرّر المالك أنه «لم يصل» (0005 §٢٩٦) يُنقل من «تحويل» إلى «آجل» (0005 §٣٠٠):
    الإيراد كما هو، والتقرير يقول كم في «آجل» منه. ومرتجعه 50 خُصم مما لم يُحصَّل (0005 §٢٩٩) فيُطرح
    من «آجل» — عمودا الوسيلتين تحت المرشّح يتطابقان مع «كل الوسائل»."""
    c1, c2, owner, today = shop["c1"], shop["c2"], shop["owner"], shop["today"]
    with tenant_context(c2["tenant"].id):
        sale = Sale.objects.get(invoice_number="INV-BHR-1")
        Payment.objects.filter(sale=sale, method="bank").update(
            not_arrived_at=timezone.now(), not_arrived_reason="لم يصل"
        )
        SaleReturn.objects.create(
            tenant_id=c2["tenant"].id,
            sale=sale,
            return_number="RET-BHR-1",
            branch_id=sale.branch_id,
            device_id=sale.device_id,
            user_id=c2["owner"].id,
            condition="good",
            destination="cash",
            total_minor=5000,
            credit_minor=5000,
            business_date=today,
        )
    whole = _report(c1, owner, "today")
    t = whole["totals"]
    _assert_reconciles(whole)
    assert t["revenue_minor"] == "68000" and t["returns_minor"] == "8000"
    assert (t["cash_minor"], t["bank_minor"], t["credit_minor"]) == ("18000", "10000", "40000")
    assert t["not_arrived_minor"] == "25000"
    credit = _report(c1, owner, "today", method="credit")
    _assert_reconciles(credit)
    ct = credit["totals"]
    assert ct["revenue_minor"] == "40000" and ct["returns_minor"] == "5000"
    assert ct["invoices"] == 2 and ct["not_arrived_minor"] == "25000"
    bank = _report(c1, owner, "today", method="bank")["totals"]
    assert bank["revenue_minor"] == "10000" and bank["invoices"] == 1
    assert bank["not_arrived_minor"] == "0"
    nets = sum(_i(_report(c1, owner, "today", method=m)["totals"]["net_minor"]) for m in METHODS)
    assert nets == _i(t["net_minor"]) == 60000
    # فرع بحري وحده: التحويل الذي لم يصل في «آجل»
    bahri = _report(c1, owner, "today", branch_id=shop["bahri"].id)["totals"]
    assert (bahri["bank_minor"], bahri["credit_minor"]) == ("0", "25000")


def test_csv_in_pounds_with_scope_and_total(shop: dict[str, Any]) -> None:
    c1, owner = shop["c1"], shop["owner"]
    assert pounds("16535000") == "165350.00" and pounds("-2000") == "-20.00" and pounds(5) == "0.05"
    p = _report(c1, owner, "7d")
    lines = export_csv(p).splitlines()
    assert lines[0].startswith("# تقرير المبيعات · آخر 7 أيام")
    assert lines[1] == "# الفرع: كل الفروع · الوسيلة: كل الوسائل · بتوقيت الخرطوم"
    assert lines[2] == "date,invoices,gross,discount,cash,bank,credit,returns,net"
    body = [ln.split(",") for ln in lines[3:]]
    assert len(body) == len(p["by_day"]) + 1
    for cells in body:
        _, _, gross, disc, cash, bank, credit, ret, net = (
            cells[0],
            cells[1],
            *(round(float(x) * 100) for x in cells[2:]),
        )
        assert gross - disc == cash + bank + credit and cash + bank + credit - ret == net
    total = body[-1]
    assert (
        total[0] == "المجموع"
        and total[-1] == "700.00"
        and total[4] == "250.00"
        and total[5] == "350.00"
    )
    # فرع بحري بالتحويل: الترويسة تقول نطاقه
    bahri = export_csv(_report(c1, owner, "today", branch_id=shop["bahri"].id, method="bank"))
    assert "# الفرع: بحري · الوسيلة: تحويل · بتوقيت الخرطوم" in bahri.splitlines()
    # عبر الواجهة
    with tenant_context(c1["tenant"].id):
        reg = register_device(user=c1["owner"], branch=c1["branch"], name="جهاز التقارير")
    r = Client().get(
        "/api/reports/sales?range=7d&export=csv",
        headers={"Authorization": f"Bearer {reg.access}"},
    )
    assert r.status_code == 200 and "المجموع,5," in r.content.decode()


def test_export_document_has_transfer_column_and_total(shop: dict[str, Any]) -> None:
    from core import report_export

    c1, owner = shop["c1"], shop["owner"]
    rng = parse_range("7d", start=None, end=None)
    with tenant_context(c1["tenant"].id):
        head, rows, note = report_export._table(
            "sales", report_export._payload("sales", owner, rng, None)
        )
        assert head == ["اليوم", "فواتير", "نقد", "تحويل", "آجل", "مرتجعات", "الصافي"]
        assert rows[-1][0] == "المجموع" and rows[-1][-1] == "700.00"
        assert "الوسيلة: كل الوسائل" in note
        head, rows, _ = report_export._table(
            "sales", report_export._payload("sales", owner, rng, None), monthly=True, csv=True
        )
        assert head[3] == "تحويل" and rows[-1][0] == "المجموع" and rows[-1][-1] == "700.00"
        pv = report_export.preview(
            viewer=owner, report="sales", rng=rng, fmt="html", branch_id=None
        )
        assert pv["row_count"] == 3 and "<th>تحويل</th>" in pv["first_page_html"]


def _manager(shop: dict[str, Any], *, both: bool) -> User:
    c1 = shop["c1"]
    with platform_context():
        role = Role.unscoped.get(tenant=c1["tenant"], code="manager")
        user = User.objects.create_user(
            tenant=c1["tenant"], username=f"m-{uuid.uuid4().hex[:6]}", display_name="هدى"
        )
        UserBranchAccess.unscoped.create(
            tenant=c1["tenant"], user=user, branch=c1["branch"], role=role
        )
        if both:
            UserBranchAccess.unscoped.create(
                tenant=c1["tenant"], user=user, branch=shop["bahri"], role=role
            )
    return user


def test_multi_branch_manager_switches_between_her_branches(shop: dict[str, Any]) -> None:
    from inventory.reports import stock_report
    from shifts.reports import cash_report

    c1, bahri = shop["c1"], shop["bahri"]
    with tenant_context(c1["tenant"].id):
        mgr = home.viewer_for(_manager(shop, both=True), None)
    p = _report(c1, mgr, "today")
    assert p["can_all_branches"] is False and p["scope"] == "branch"
    assert p["branch_id"] == str(c1["branch"].id) and p["branch_name"] == "الرئيسي"
    assert {b["name"] for b in p["branches"]} == {"الرئيسي", "بحري"}
    assert p["totals"]["net_minor"] == "40000"
    p = _report(c1, mgr, "today", branch_id=str(bahri.id))
    assert p["branch_id"] == str(bahri.id) and p["branch_name"] == "بحري"
    assert p["totals"]["net_minor"] == "25000" and [b["name"] for b in p["by_branch"]] == ["بحري"]
    _assert_reconciles(p)
    # «كل الفروع» وفرعٌ ليس من فروعها: فرعها الافتراضي — الطلب لا يوسّع النطاق
    for bid in ("all", str(uuid.uuid4())):
        assert _report(c1, mgr, "today", branch_id=bid)["branch_id"] == str(c1["branch"].id)
    with tenant_context(c1["tenant"].id):
        rng = parse_range("7d", start=None, end=None)
        cash = cash_report(viewer=mgr, rng=rng, branch_id=str(bahri.id))
        assert cash["branch_id"] == str(bahri.id) and cash["branch_name"] == "بحري"
        assert len(cash["branches"]) == 2
        assert cash_report(viewer=mgr, rng=rng)["branch_id"] == str(c1["branch"].id)
        stock = stock_report(viewer=mgr, rng=rng, branch_id=str(bahri.id))
        assert stock["branch"]["name"] == "بحري" and len(stock["branches"]) == 2


def test_single_branch_manager_stays_on_her_branch(shop: dict[str, Any]) -> None:
    c1, bahri = shop["c1"], shop["bahri"]
    with tenant_context(c1["tenant"].id):
        mgr = home.viewer_for(_manager(shop, both=False), None)
    p = _report(c1, mgr, "today", branch_id=str(bahri.id))
    assert p["branch_id"] == str(c1["branch"].id) and p["branches"] == []
    assert p["totals"]["net_minor"] == "40000"
    # المالك: شرائحه كل الفروع ولو اختار فرعاً (كانت تنكمش إلى المختار)
    p = _report(c1, shop["owner"], "today", branch_id=str(bahri.id))
    assert {b["name"] for b in p["branches"]} == {"الرئيسي", "بحري"}
    assert p["branch_name"] == "بحري" and p["can_all_branches"] is True
