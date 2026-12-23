"""`balance_seq` مع كل رصيد: العدّاد الذي يصدق عنده الرصيد بعينه، من لقطة واحدة — به يعرف الجهاز أن
بيعه داخل الرصيد بلا مقارنة ساعته بساعة الخادم (docs/device-data-sync.md §٢.٤)."""

from __future__ import annotations

import threading
import uuid
from collections.abc import Callable
from typing import Any

import pytest
from django.db import connection, connections
from django.test import Client

from conftest import TwoTenants
from core.auth.devices import register_device
from core.models import Role, User, UserBranchAccess
from core.tenancy import platform_context, tenant_context
from parties import services
from parties.models import Party
from sales.tests.test_sale import do_push, sale_op
from sync.bootstrap import create_image
from sync.counter import ensure_state
from sync.models import Member, SyncState
from sync.models_log import BootstrapPage

pytestmark = [pytest.mark.django_db(transaction=True), pytest.mark.usefixtures("pinned_clock")]


@pytest.fixture
def ctx(two_tenants: TwoTenants) -> dict[str, Any]:
    with platform_context():
        owner = User.objects.create_user(
            tenant=two_tenants.a, username="owner", display_name="المالك", is_owner=True
        )
        role = Role.unscoped.create(tenant=two_tenants.a, code="owner", name="مالك")
        UserBranchAccess.unscoped.create(
            tenant=two_tenants.a, user=owner, branch=two_tenants.a_branches[0], role=role
        )
    with tenant_context(two_tenants.a.id):
        reg = register_device(user=owner, branch=two_tenants.a_branches[0], name="كاشير 2")
        epoch = ensure_state(two_tenants.a.id).sync_epoch
        party = services.create_party(
            party_id=None, name="أحمد", phone="", created_by=owner, distinct_from=None
        )
    return {
        "tenant": two_tenants.a,
        "branch": two_tenants.a_branches[0],
        "user": owner,
        "owner": owner,
        "device": reg.device,
        "access": reg.access,
        "epoch": epoch,
        "party": party,
    }


def sell(ctx: dict[str, Any], invoice: str) -> None:
    op = sale_op(
        ctx, invoice=invoice, party_id=str(ctx["party"].id), payments=[("credit", "10000")]
    )
    assert do_push(ctx, op) == ["accepted"]


def sell_elsewhere(ctx: dict[str, Any], invoice: str) -> None:
    """بيع يلتزم من اتصال آخر."""
    errors: list[BaseException] = []

    def run() -> None:
        try:
            sell(ctx, invoice)
        except BaseException as e:
            errors.append(e)
        finally:
            connections.close_all()

    t = threading.Thread(target=run)
    t.start()
    t.join(20)
    assert not t.is_alive() and not errors, errors


def counter(ctx: dict[str, Any]) -> str:
    with tenant_context(ctx["tenant"].id):
        return str(SyncState.unscoped.get(tenant_id=ctx["tenant"].id).sync_counter)


def mark(row: dict[str, Any]) -> tuple[str, str, str]:
    return row["balance_minor"], row["balance_seq"], row["balance_epoch"]


def get(ctx: dict[str, Any], path: str) -> dict[str, Any]:
    r = Client().get(path, headers={"Authorization": f"Bearer {ctx['access']}"})
    assert r.status_code == 200, r.content
    body: dict[str, Any] = r.json()
    return body


def from_list(ctx: dict[str, Any]) -> dict[str, Any]:
    row: dict[str, Any] = get(ctx, "/api/parties/list?kind=customers")["rows"][0]
    return row


def from_card(ctx: dict[str, Any]) -> dict[str, Any]:
    return get(ctx, f"/api/parties/{ctx['party'].id}")


@pytest.fixture
def interrupted(ctx: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """بيع ثانٍ يلتزم بين قراءة العدّاد وحساب الأرصدة؛ يعيد عزل المعاملة القارئة."""
    seen: list[str] = []
    original = services._party_figures

    def slow(parties: list[Party]) -> Any:
        if not seen:
            with connection.cursor() as cur:
                cur.execute("SHOW transaction_isolation")
                seen.append(cur.fetchone()[0])
            sell_elsewhere(ctx, "INV-2")
        return original(parties)

    monkeypatch.setattr(services, "_party_figures", slow)
    return seen


@pytest.mark.parametrize("read", [from_list, from_card])
def test_seq_covers_the_sale_in_the_balance(
    ctx: dict[str, Any], read: Callable[[dict[str, Any]], dict[str, Any]]
) -> None:
    assert mark(read(ctx)) == ("0", counter(ctx), ctx["epoch"])
    sell(ctx, "INV-1")
    row = read(ctx)
    assert mark(row) == ("10000", counter(ctx), ctx["epoch"])
    with tenant_context(ctx["tenant"].id):
        seqs = Member.unscoped.filter(tenant_id=ctx["tenant"].id).values_list(
            "server_seq", flat=True
        )
        assert max(seqs) <= int(row["balance_seq"])


@pytest.mark.parametrize("read", [from_list, from_card])
def test_seq_and_balance_come_from_one_snapshot(
    ctx: dict[str, Any],
    interrupted: list[str],
    read: Callable[[dict[str, Any]], dict[str, Any]],
) -> None:
    sell(ctx, "INV-1")
    first = counter(ctx)
    assert mark(read(ctx)) == ("10000", first, ctx["epoch"])
    assert interrupted == ["repeatable read"]
    # البيع الثاني التزم فعلاً أثناء القراءة: القراءة التالية تراه برقمه
    assert int(counter(ctx)) > int(first)
    assert mark(read(ctx)) == ("20000", counter(ctx), ctx["epoch"])


def test_without_a_snapshot_a_moved_counter_sends_no_seq(
    ctx: dict[str, Any], interrupted: list[str]
) -> None:
    """خارج اللقطة يرى الرصيد بيعاً بعد العدّاد المقروء: لا رقم أصدق من رقم خطأ."""
    sell(ctx, "INV-1")
    with tenant_context(ctx["tenant"].id):
        assert mark(services.list_payload(ctx["party"], with_balances=True)) == ("20000", "", "")
    assert interrupted == ["read committed"]


def test_bootstrap_and_edit_carry_the_seq(ctx: dict[str, Any]) -> None:
    sell(ctx, "INV-1")
    with tenant_context(ctx["tenant"].id):
        image = create_image(ctx["device"])
        page = BootstrapPage.unscoped.get(image=image, group="parties")
        assert mark(page.entities[0]["payload"]) == (
            "10000",
            str(image.cutoff_server_seq),
            ctx["epoch"],
        )
    r = Client().patch(
        f"/api/parties/{ctx['party'].id}",
        {"name": "أحمد الطيب"},
        content_type="application/json",
        headers={"Authorization": f"Bearer {ctx['access']}"},
    )
    assert r.status_code == 200, r.content
    assert mark(r.json()) == ("10000", counter(ctx), ctx["epoch"])


def test_hidden_balance_hides_its_seq(ctx: dict[str, Any]) -> None:
    with tenant_context(ctx["tenant"].id):
        row = services.list_payload(ctx["party"], with_balances=False)
    assert mark(row) == ("", "", "") and row["balance_as_of"] == ""


def test_tenant_that_never_synced_has_no_seq(two_tenants: TwoTenants) -> None:
    with tenant_context(two_tenants.b.id):
        party = Party.objects.create(tenant=two_tenants.b, id=uuid.uuid4(), name="س")
        assert mark(services.party_payload(party)) == ("0", "", "")
