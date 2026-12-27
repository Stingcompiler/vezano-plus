"""محتوى العرض (`manage.py showcase reset`): يُبذر كاملاً عبر الخدمات ونقل المزامنة، وأرقامه متسقة،
ويُمحى دون أن يمسّ غيره، ولا يُعدّ «بيانات عميل» عند حارس السيناريو."""

from __future__ import annotations

from collections.abc import Iterator

import pytest

from core.auth.accounts import create_account
from core.models import Account, Tenant, User
from core.scenario.guard import assert_non_production
from core.scenario.showcase import ACCOUNTS, FIXED, seed_showcase, wipe_showcase
from core.tenancy import platform_context, tenant_context
from stingops.services import ensure_operator

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("STING_ENV", "test")
    yield


def _operator() -> None:
    acc = create_account("ops.showcase@sting.internal", "very-secret-ops", "طيب")
    with platform_context():
        op = User.unscoped.create(
            tenant=None,
            username="ops",
            display_name="طيب — تشغيل",
            is_platform_staff=True,
            account=acc,
        )
        ensure_operator(op, "admin")


def test_showcase_seeds_consistent_content_and_wipes_cleanly() -> None:
    from inventory.services import branch_balances
    from market.models import MarketOffer, MarketOrder
    from parties.models import Party
    from parties.services import balance_minor
    from sales.models import Sale
    from shifts.models import Shift

    _operator()
    stats = seed_showcase(log=lambda _msg: None)
    assert stats["shifts"] >= 60 and stats["sales_cash"] > 500
    assert stats["market_orders"] == 6 and stats["campaigns"] == 4

    with tenant_context(FIXED["shop"]):
        # وردية اليوم مفتوحة في كل فرع، وكل ما قبلها مقفل
        assert Shift.objects.filter(state="open").count() == 2
        assert Sale.objects.count() == sum(v for k, v in stats.items() if k.startswith("sales_"))
        # كل مرتجع يجد أصله (التبعية على البيع صريحة — ترتيب الدفعة لا يُسقطه صامتاً)
        from sales.models import SaleReturn

        assert SaleReturn.objects.count() == stats["returns"]
        # لا رصيد مخزون سالب في أي فرع
        from core.models import Branch

        for b in Branch.objects.all():
            assert min(branch_balances(b.id).values()) >= 0
        # ذمم العملاء الآجلة قائمة
        balances = [balance_minor(p) for p in Party.objects.filter(is_customer=True)]
        assert any(b > 0 for b in balances)
    with tenant_context(FIXED["dist"]):
        assert MarketOffer.objects.filter(status="published").count() >= 11
    with tenant_context(FIXED["shop"]):
        assert set(MarketOrder.objects.values_list("status", flat=True)) >= {
            "received",
            "disputed",
            "rejected",
            "quoted",
            "delivered",
            "sent",
        }

    # تقرير التجربة الميدانية على العرض (0005 §١٣٩): لا بيع ضاع أو تكرّر، والانقطاعات المصطنعة تظهر
    from django.utils import timezone

    from core.field_trial import report_markdown, week_metrics, weeks_ending

    ids = [FIXED["shop"], FIXED["dist"]]
    weeks = [week_metrics(ids, w) for w in weeks_ending(timezone.localdate(), 5)]
    assert sum(w["sales"] for w in weeks) > 500
    assert all(w["lost_or_duplicated"] == 0 for w in weeks)
    assert stats["offline_windows"] == 3 and stats["offline_sales"] > 0
    assert max(w["longest_offline_seconds"] for w in weeks) >= 3 * 3600
    md = report_markdown(ids, end=timezone.localdate())
    assert "سوبرماركت الواحة" in md and md.count("\n| 20") == 4

    # منشآت العرض ليست «بيانات عميل حقيقي»
    assert_non_production()

    assert wipe_showcase() == 2
    with platform_context():
        assert not Tenant.unscoped.filter(id__in=list(FIXED.values())).exists()
        assert not Account.unscoped.filter(identifier__in=[a[0] for a in ACCOUNTS]).exists()


def test_showcase_pins_differ_within_each_tenant() -> None:
    """0005 §٢٦٥: لكل مستخدم في المنشأة رمزه — القفل يقف عند أول رمز مطابق على الجهاز."""
    from core.scenario.showcase import PIN, PINS

    keys = {
        f"{tkey}:{role}" + (f":{codes[0]}" if role == "cashier" else "")
        for _, _, tkey, role, codes in ACCOUNTS
    }
    assert keys == set(PINS)
    for tenant in ("shop", "dist"):
        pins = [p for k, p in PINS.items() if k.startswith(f"{tenant}:")]
        assert len(pins) == len(set(pins))
        assert all(len(p) == 6 and p.isdigit() for p in pins)
    assert PINS["shop:owner"] == PINS["dist:owner"] == PIN
