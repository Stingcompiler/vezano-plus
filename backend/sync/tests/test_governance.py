"""الخادم يحكم العمليات المرفوعة (مراجعة المنشأة 2026-11-22 O-03؛ د-٢؛ 0005 §٢٩٧).

- كل نوع مربوط يُقاس بخلية دور منفّذه في فرع الجهاز: التجاوز يُقبل ويُطبَّق ويُوسم (لا رفض)، وما
  ضمن الصلاحية بلا وسم. لكل مفتاح مربوط: تغيير الخلية من مسار المالك يغيّر الوسم (عزل لكل مفتاح).
- أمين المخزن يفتح وردية ويبيع: يُقبلان موسومَين.
- الدور وقت التنفيذ محفوظ على العملية، والوسم يحفظ الخلية والحدّ والمبلغ كما قيست.
- عمل المعطَّل بعد تعطيله يُحجر `user_deactivated`، وقبله يُقبل؛ والمالك يقبل المحجور في SYS-03.
- ORG-12: المالك يرى ويطّلع (يُدقَّق)، والكاشير لا، والمنفّذ لا يطّلع على وسمه؛ والرئيسية تعرضه.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

import pytest
from django.test import Client
from django.utils import timezone

from conftest import TwoTenants
from core.auth.devices import register_device
from core.models import AuditEvent, Role, Session, User, UserBranchAccess
from core.tenancy import platform_context, tenant_context
from sync.counter import ensure_state
from sync.models import Operation, OperationFlag, QuarantinedOperation
from sync.push import PROTOCOL_VERSION, push

pytestmark = [pytest.mark.django_db(transaction=True), pytest.mark.usefixtures("pinned_clock")]

NOW = "2026-09-17T11:00:00Z"
CODES = ("owner", "manager", "cashier", "storekeeper")
ITEM = str(uuid.uuid4())
UNIT = str(uuid.uuid4())


@pytest.fixture
def ctx(two_tenants: TwoTenants) -> dict[str, Any]:
    t, branch = two_tenants.a, two_tenants.a_branches[0]
    with platform_context():
        roles = {
            code: Role.unscoped.create(tenant=t, code=code, name=name)
            for code, name in (
                ("owner", "مالك"),
                ("manager", "مدير فرع"),
                ("cashier", "كاشير"),
                ("storekeeper", "أمين مخزن"),
            )
        }
        names = {"owner": "ندى", "manager": "عمر", "cashier": "سالم", "storekeeper": "حسن"}
        users = {
            code: User.objects.create_user(
                tenant=t, username=f"g-{code}", display_name=names[code], is_owner=code == "owner"
            )
            for code in CODES
        }
        for code, u in users.items():
            UserBranchAccess.unscoped.create(tenant=t, user=u, branch=branch, role=roles[code])
    with tenant_context(t.id):
        regs = {
            code: register_device(user=u, branch=branch, name=f"جهاز {code}")
            for code, u in users.items()
        }
        epoch = ensure_state(t.id).sync_epoch
    return {
        "tenant": t,
        "branch": branch,
        "roles": roles,
        "users": users,
        "regs": regs,
        "epoch": epoch,
    }


def _h(c: dict[str, Any], code: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {c['regs'][code].access}"}


def _set(c: dict[str, Any], role: str, key: str, value: str, limit: int | None = None) -> None:
    """الخلية من مسار المالك نفسه (PUT /api/org/roles)."""
    change: dict[str, Any] = {"role_id": str(c["roles"][role].id), "key": key, "value": value}
    if limit is not None:
        change.update(limit_minor=str(limit), period="per_op")
    r = Client().put(
        "/api/org/roles",
        {"changes": [change]},
        content_type="application/json",
        headers=_h(c, "owner"),
    )
    assert r.status_code == 200, r.content


def do_push(c: dict[str, Any], who: str, *ops: dict[str, Any]) -> list[dict[str, Any]]:
    """يرفع من جهاز `who` بجلسته — المنفّذ من الحمولة (`user_id`) لا من الجلسة."""
    with tenant_context(c["tenant"].id):
        resp = push(
            device_id=c["regs"][who].device.id,
            actor_user_id=c["users"][who].id,
            envelope={
                "protocol_version": PROTOCOL_VERSION,
                "sync_epoch": c["epoch"],
                "request_id": str(uuid.uuid4()),
                "operations": list(ops),
            },
            branch_id=str(c["branch"].id),
        ).as_dict()
    return list(resp["results"])


def _op(kind: str, *members: tuple[str, str, dict[str, Any]]) -> dict[str, Any]:
    return {
        "operation_id": str(uuid.uuid4()),
        "kind": kind,
        "op_version": 1,
        "dependencies": [],
        "members": [
            {"entity": e, "id": mid, "schema_version": 1, "payload": p} for e, mid, p in members
        ],
    }


def _uid(c: dict[str, Any], who: str) -> str:
    return str(c["users"][who].id)


def shift_open(c: dict[str, Any], who: str, at: str = NOW) -> dict[str, Any]:
    sid = str(uuid.uuid4())
    return _op(
        "shift_open",
        (
            "shifts.ShiftOpened",
            sid,
            {
                "shift_id": sid,
                "branch_id": str(c["branch"].id),
                "device_id": str(c["regs"][who].device.id),
                "user_id": _uid(c, who),
                "opening_float_minor": "100000",
                "business_date": at[:10],
                "occurred_at": at,
            },
        ),
    )


def sale(c: dict[str, Any], who: str, price: int = 10000, at: str = NOW) -> dict[str, Any]:
    sid, lid, pid, mid = (str(uuid.uuid4()) for _ in range(4))
    return _op(
        "sale",
        (
            "sales.Sale",
            sid,
            {
                "sale_id": sid,
                "invoice_number": f"INV-KRT-G-26-{sid[:6]}",
                "branch_id": str(c["branch"].id),
                "device_id": str(c["regs"][who].device.id),
                "user_id": _uid(c, who),
                "subtotal_minor": str(price),
                "total_minor": str(price),
                "business_date": at[:10],
                "occurred_at": at,
            },
        ),
        (
            "sales.SaleLine",
            lid,
            {
                "line_id": lid,
                "sale_id": sid,
                "item_id": ITEM,
                "item_name": "سكر",
                "unit_id": UNIT,
                "unit_code": "كغ",
                "factor_milli": "1000",
                "qty_milli": "1000",
                "unit_price_minor": str(price),
                "line_total_minor": str(price),
            },
        ),
        (
            "sales.Payment",
            pid,
            {"payment_id": pid, "sale_id": sid, "method": "cash", "amount_minor": str(price)},
        ),
        (
            "inventory.StockMovement",
            mid,
            {
                "movement_id": mid,
                "branch_id": str(c["branch"].id),
                "item_id": ITEM,
                "delta_base_qty_milli": "-1000",
                "reason": "sale",
                "source_entity": "sales.Sale",
                "source_id": sid,
                "occurred_at": at,
            },
        ),
    )


def sale_return(c: dict[str, Any], who: str, sale_op: dict[str, Any]) -> dict[str, Any]:
    head = sale_op["members"][0]["payload"]
    line = sale_op["members"][1]["payload"]
    rid, lid, mid = (str(uuid.uuid4()) for _ in range(3))
    total = head["total_minor"]
    return _op(
        "sale_return",
        (
            "sales.SaleReturn",
            rid,
            {
                "return_id": rid,
                "return_number": f"RET-KRT-G-26-{rid[:6]}",
                "sale_id": head["sale_id"],
                "branch_id": str(c["branch"].id),
                "device_id": str(c["regs"][who].device.id),
                "user_id": _uid(c, who),
                "condition": "good",
                "destination": "cash",
                "total_minor": total,
                "business_date": NOW[:10],
                "occurred_at": NOW,
            },
        ),
        (
            "sales.SaleReturnLine",
            lid,
            {
                "line_id": lid,
                "return_id": rid,
                "sale_line_id": line["line_id"],
                "item_id": ITEM,
                "factor_milli": "1000",
                "qty_milli": "1000",
                "unit_price_minor": total,
                "line_total_minor": total,
            },
        ),
        (
            "inventory.StockMovement",
            mid,
            {
                "movement_id": mid,
                "branch_id": str(c["branch"].id),
                "item_id": ITEM,
                "delta_base_qty_milli": "1000",
                "reason": "return",
                "source_entity": "sales.SaleReturn",
                "source_id": rid,
                "occurred_at": NOW,
            },
        ),
    )


def receipt(
    c: dict[str, Any], who: str, party_id: str, *, kind: str = "receipt", method: str = "cash"
) -> dict[str, Any]:
    rid = str(uuid.uuid4())
    p: dict[str, Any] = {
        "receipt_id": rid,
        "receipt_number": f"RC-KRT-G-26-{rid[:6]}",
        "party_id": party_id,
        "branch_id": str(c["branch"].id),
        "device_id": str(c["regs"][who].device.id),
        "user_id": _uid(c, who),
        "kind": kind,
        "method": method,
        "amount_minor": "5000",
        "business_date": NOW[:10],
        "occurred_at": NOW,
    }
    if method == "bank":
        p["reference"] = f"TRX-{rid[:8]}"
    if kind == "refund":
        p["reason"] = "ردّ زيادة"
    return _op("payment_receipt", ("parties.PaymentReceipt", rid, p))


def party(c: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    pid = str(uuid.uuid4())
    return pid, _op(
        "party_create",
        ("parties.PartyCreated", pid, {"party_id": pid, "name": "أحمد", "occurred_at": NOW}),
    )


def cash_movement(c: dict[str, Any], who: str, shift_id: str) -> dict[str, Any]:
    mid = str(uuid.uuid4())
    return _op(
        "cash_movement",
        (
            "shifts.CashMovement",
            mid,
            {
                "movement_id": mid,
                "shift_id": shift_id,
                "kind": "deposit",
                "signed_amount_minor": "2000",
                "reason": "فكّة",
                "actor_user_id": _uid(c, who),
                "occurred_at": NOW,
            },
        ),
    )


def shift_close(c: dict[str, Any], who: str, shift_id: str) -> dict[str, Any]:
    return _op(
        "shift_close",
        (
            "shifts.ShiftClosed",
            str(uuid.uuid4()),
            {
                "shift_id": shift_id,
                "expected_cash_at_close_minor": "100000",
                "count_status": "not_counted",
                "actor_user_id": _uid(c, who),
                "occurred_at": NOW,
            },
        ),
    )


def cash_adjustment(c: dict[str, Any], who: str, signed: int) -> dict[str, Any]:
    aid = str(uuid.uuid4())
    return _op(
        "cash_adjustment",
        (
            "shifts.CashAdjustment",
            aid,
            {
                "adjustment_id": aid,
                "shift_id": str(uuid.uuid4()),
                "signed_amount_minor": str(signed),
                "approved_by_user_id": _uid(c, who),
                "reason": "عدّ الدرج",
                "occurred_at": NOW,
            },
        ),
    )


def count_session(c: dict[str, Any], who: str) -> dict[str, Any]:
    sid, lid = str(uuid.uuid4()), str(uuid.uuid4())
    return _op(
        "count_session",
        (
            "inventory.CountSession",
            sid,
            {
                "session_id": sid,
                "session_number": f"CNT-{sid[:6]}",
                "branch_id": str(c["branch"].id),
                "device_id": str(c["regs"][who].device.id),
                "user_id": _uid(c, who),
                "started_at": NOW,
                "closed_at": NOW,
            },
        ),
        (
            "inventory.CountLine",
            lid,
            {
                "line_id": lid,
                "session_id": sid,
                "item_id": ITEM,
                "counted_qty_milli": "3000",
                "counted_at": NOW,
            },
        ),
    )


def flags(c: dict[str, Any], op: dict[str, Any]) -> list[OperationFlag]:
    with tenant_context(c["tenant"].id):
        return list(OperationFlag.objects.filter(operation__operation_id=op["operation_id"]))


def operation(c: dict[str, Any], op: dict[str, Any]) -> Operation:
    with tenant_context(c["tenant"].id):
        o: Operation = Operation.objects.get(operation_id=op["operation_id"])
        return o


def accepted(results: list[dict[str, Any]]) -> None:
    assert [r["status"] for r in results] == ["accepted"] * len(results), results


# ------------------------------------------------------------------ أمين المخزن (حالة المراجعة)


def test_storekeeper_opening_a_shift_and_selling_is_accepted_and_flagged(
    ctx: dict[str, Any],
) -> None:
    """O-03: «أمين المخزن يستطيع فتح وردية والبيع» — يُقبلان (العمل بلا اتصال) ويُوسمان للمالك."""
    so, s = shift_open(ctx, "storekeeper"), sale(ctx, "storekeeper", price=25000)
    accepted(do_push(ctx, "storekeeper", so, s))
    for op_, money in ((so, None), (s, 25000)):
        (f,) = flags(ctx, op_)
        assert (f.permission, f.reason, f.cell_value) == ("sell", "role_forbidden", "no")
        assert (f.executor_name, f.role_code, f.role_name) == ("حسن", "storekeeper", "أمين مخزن")
        assert f.amount_minor == money and f.branch_name == ctx["branch"].name
    o = operation(ctx, s)
    assert (o.executor_user, o.executor_role, o.executor_role_name) == (
        ctx["users"]["storekeeper"].id,
        "storekeeper",
        "أمين مخزن",
    )


def test_cashier_shift_and_sale_have_no_flag_but_keep_the_role(ctx: dict[str, Any]) -> None:
    so, s = shift_open(ctx, "cashier"), sale(ctx, "cashier")
    accepted(do_push(ctx, "cashier", so, s))
    assert flags(ctx, so) == [] and flags(ctx, s) == []
    assert operation(ctx, s).executor_role == "cashier"


def test_owner_is_never_flagged(ctx: dict[str, Any]) -> None:
    pid, p = party(ctx)
    ops = [
        shift_open(ctx, "owner"),
        sale(ctx, "owner"),
        p,
        receipt(ctx, "owner", pid, kind="refund"),
    ]
    accepted(do_push(ctx, "owner", *ops))
    assert all(flags(ctx, o) == [] for o in ops)
    assert operation(ctx, ops[1]).executor_role == "owner"


def test_shared_device_measures_the_executor_not_the_session(ctx: dict[str, Any]) -> None:
    """جهاز الكاشير يرفع بيعاً أدخله أمين المخزن: المنفّذ من الحمولة."""
    s = sale(ctx, "storekeeper")
    accepted(do_push(ctx, "cashier", s))
    (f,) = flags(ctx, s)
    assert f.executor_user == ctx["users"]["storekeeper"].id and f.role_code == "storekeeper"


def test_duplicate_push_does_not_flag_twice(ctx: dict[str, Any]) -> None:
    s = sale(ctx, "storekeeper")
    accepted(do_push(ctx, "storekeeper", s))
    assert [r["status"] for r in do_push(ctx, "storekeeper", s)] == ["duplicate"]
    assert len(flags(ctx, s)) == 1


# ------------------------------------------------------------------ عزل كل مفتاح مربوط


def test_sell_key_follows_the_matrix(ctx: dict[str, Any]) -> None:
    s = sale(ctx, "cashier")
    accepted(do_push(ctx, "cashier", s))
    assert flags(ctx, s) == []
    _set(ctx, "cashier", "sell", "no")
    for op_ in (shift_open(ctx, "cashier"), sale(ctx, "cashier")):
        accepted(do_push(ctx, "cashier", op_))
        assert [(f.permission, f.reason) for f in flags(ctx, op_)] == [("sell", "role_forbidden")]
    _set(ctx, "storekeeper", "sell", "yes")
    s2 = sale(ctx, "storekeeper")
    accepted(do_push(ctx, "storekeeper", s2))
    assert flags(ctx, s2) == []


def test_drawer_kinds_follow_sell(ctx: dict[str, Any]) -> None:
    """حركة الصندوق وإقفال الوردية عمل البائع — بخلية «البيع»."""
    so = shift_open(ctx, "cashier")
    accepted(do_push(ctx, "cashier", so))
    sid = so["members"][0]["id"]
    mv = cash_movement(ctx, "cashier", sid)
    accepted(do_push(ctx, "cashier", mv))
    assert flags(ctx, mv) == []
    _set(ctx, "cashier", "sell", "no")
    mv2, close = cash_movement(ctx, "cashier", sid), shift_close(ctx, "cashier", sid)
    accepted(do_push(ctx, "cashier", mv2, close))
    assert [f.permission for f in flags(ctx, mv2)] == ["sell"]
    assert flags(ctx, mv2)[0].amount_minor == 2000
    assert [f.permission for f in flags(ctx, close)] == ["sell"]


def test_refund_key_limit_and_no(ctx: dict[str, Any]) -> None:
    """المرتجع بخلية «مرتجع» بقيمته: الكاشير حتى 500.00 افتراضاً."""
    small, big = sale(ctx, "owner", price=40000), sale(ctx, "owner", price=60000)
    accepted(do_push(ctx, "owner", small, big))
    r_small, r_big = sale_return(ctx, "cashier", small), sale_return(ctx, "cashier", big)
    accepted(do_push(ctx, "cashier", r_small, r_big))
    assert flags(ctx, r_small) == []
    (f,) = flags(ctx, r_big)
    assert (f.permission, f.reason, f.limit_minor, f.amount_minor) == (
        "refund",
        "over_limit",
        50000,
        60000,
    )
    # الحدّ من المصفوفة لا ثابت: رفعه يُسقط الوسم، و«لا» يوسم أي مرتجع
    _set(ctx, "cashier", "refund", "limit", 100000)
    s3 = sale(ctx, "owner", price=60000)
    accepted(do_push(ctx, "owner", s3))
    r3 = sale_return(ctx, "cashier", s3)
    accepted(do_push(ctx, "cashier", r3))
    assert flags(ctx, r3) == []
    _set(ctx, "manager", "refund", "no")
    s4 = sale(ctx, "owner", price=100)
    accepted(do_push(ctx, "owner", s4))
    r4 = sale_return(ctx, "manager", s4)
    accepted(do_push(ctx, "manager", r4))
    assert [(f.reason, f.cell_value) for f in flags(ctx, r4)] == [("role_forbidden", "no")]
    # الوسم السابق محفوظ كما قيس — تعديل المصفوفة بعده لا يمسّه
    assert flags(ctx, r_big)[0].limit_minor == 50000


def test_record_payment_key_cash_only_and_outflow(ctx: dict[str, Any]) -> None:
    pid, p = party(ctx)
    accepted(do_push(ctx, "owner", p))
    cash_in = receipt(ctx, "cashier", pid)
    bank_in = receipt(ctx, "cashier", pid, method="bank")
    cash_out = receipt(ctx, "cashier", pid, kind="refund")
    accepted(do_push(ctx, "cashier", cash_in, bank_in, cash_out))
    assert flags(ctx, cash_in) == []
    assert [(f.reason, f.cell_value) for f in flags(ctx, bank_in)] == [("cash_only", "cash_only")]
    # «نقداً فقط» يقبض ولا يردّ (§٢٩٢)
    assert [(f.reason, f.amount_minor) for f in flags(ctx, cash_out)] == [("cash_only", 5000)]
    mgr_out = receipt(ctx, "manager", pid, kind="refund")
    accepted(do_push(ctx, "manager", mgr_out))
    assert flags(ctx, mgr_out) == []
    store_in = receipt(ctx, "storekeeper", pid)
    accepted(do_push(ctx, "storekeeper", store_in))
    assert [f.reason for f in flags(ctx, store_in)] == ["role_forbidden"]
    _set(ctx, "cashier", "record_payment", "yes")
    bank_in2 = receipt(ctx, "cashier", pid, method="bank")
    accepted(do_push(ctx, "cashier", bank_in2))
    assert flags(ctx, bank_in2) == []


def test_close_short_key_measures_shortage_only(ctx: dict[str, Any]) -> None:
    """تسوية فارق الوردية: العجز بحدّ «إغلاق وردية بعجز» (الكاشير 50.00)، والزيادة بلا حدّ."""
    within, over, surplus = (
        cash_adjustment(ctx, "cashier", -4000),
        cash_adjustment(ctx, "cashier", -6000),
        cash_adjustment(ctx, "cashier", 90000),
    )
    accepted(do_push(ctx, "cashier", within, over, surplus))
    assert flags(ctx, within) == [] and flags(ctx, surplus) == []
    (f,) = flags(ctx, over)
    assert (f.permission, f.reason, f.limit_minor, f.amount_minor) == (
        "close_short",
        "over_limit",
        5000,
        6000,
    )
    _set(ctx, "cashier", "close_short", "no")
    small = cash_adjustment(ctx, "cashier", -100)
    accepted(do_push(ctx, "cashier", small))
    assert [f.reason for f in flags(ctx, small)] == ["role_forbidden"]


def test_stock_adjust_key_count_is_a_proposal(ctx: dict[str, Any]) -> None:
    """جلسة الجرد عدٌّ يُقترح: «اقتراح فقط» يكفي (أمين المخزن)، و«لا» يُوسم (الكاشير)."""
    by_store, by_cashier = count_session(ctx, "storekeeper"), count_session(ctx, "cashier")
    accepted(do_push(ctx, "storekeeper", by_store))
    accepted(do_push(ctx, "cashier", by_cashier))
    assert flags(ctx, by_store) == []
    assert [(f.permission, f.reason) for f in flags(ctx, by_cashier)] == [
        ("stock_adjust", "role_forbidden")
    ]
    _set(ctx, "storekeeper", "stock_adjust", "no")
    again = count_session(ctx, "storekeeper")
    accepted(do_push(ctx, "storekeeper", again))
    assert [f.permission for f in flags(ctx, again)] == ["stock_adjust"]


def test_unmeasured_kinds_keep_the_role_without_flag(ctx: dict[str, Any]) -> None:
    pid, p = party(ctx)
    accepted(do_push(ctx, "storekeeper", p))
    assert flags(ctx, p) == []
    o = operation(ctx, p)
    assert (o.executor_user, o.executor_role) == (ctx["users"]["storekeeper"].id, "storekeeper")


# ------------------------------------------------------------------ الدور وقت التنفيذ والتعطيل


def test_role_at_execution_time_survives_branch_revocation(ctx: dict[str, Any]) -> None:
    """بيع نُفّذ قبل سحب الفرع يُقاس بالدور الذي كان؛ ما بعد السحب بلا دور في الفرع فيُوسم."""
    with tenant_context(ctx["tenant"].id):
        UserBranchAccess.objects.filter(user=ctx["users"]["cashier"]).update(
            revoked_at=timezone.now()
        )
    before = sale(ctx, "cashier", at="2026-09-17T09:00:00Z")
    after = sale(ctx, "cashier", at="2026-09-17T13:00:00Z")
    accepted(do_push(ctx, "manager", before, after))
    assert flags(ctx, before) == []
    assert operation(ctx, before).executor_role == "cashier"
    (f,) = flags(ctx, after)
    assert (f.reason, f.role_code, f.cell_value) == ("role_forbidden", "", "")
    assert operation(ctx, after).executor_role == ""


def _deactivate(c: dict[str, Any], who: str, at: str) -> None:
    with tenant_context(c["tenant"].id):
        u = User.objects.get(id=c["users"][who].id)
        u.is_active = False
        u.deactivated_at = datetime.fromisoformat(at.replace("Z", "+00:00"))
        u.save(update_fields=["is_active", "deactivated_at"])


def test_deactivated_user_work_after_deactivation_is_quarantined(ctx: dict[str, Any]) -> None:
    """§٩.٢: ما نُفّذ قبل التعطيل يُقبل (المعلّق يُرفع)، وما بعده يُحجر `user_deactivated`."""
    _deactivate(ctx, "cashier", "2026-09-17T10:00:00Z")
    before = sale(ctx, "cashier", at="2026-09-17T09:30:00Z")
    after = sale(ctx, "cashier", at="2026-09-17T10:30:00Z")
    res = do_push(ctx, "manager", before, after)
    assert [r["status"] for r in res] == ["accepted", "conflicted"]
    assert res[1]["code"] == "user_deactivated"
    with tenant_context(ctx["tenant"].id):
        q = QuarantinedOperation.objects.get(operation_id=after["operation_id"])
        assert (q.reason, q.code) == ("conflicted", "user_deactivated")
        assert not Operation.objects.filter(operation_id=after["operation_id"]).exists()
    # المالك يقبله في SYS-03 بسبب مسجَّل — يُطبَّق كما أعلنه الجهاز
    c = Client()
    d = c.get(f"/api/sync/quarantine/{q.id}", headers=_h(ctx, "owner")).json()
    assert d["acceptable"] is True
    r = c.post(
        f"/api/sync/quarantine/{q.id}/decide",
        {"decision": "accept", "reason": "بيع حقيقي قبل تسليم الجهاز"},
        content_type="application/json",
        headers=_h(ctx, "owner"),
    )
    assert r.status_code == 200, r.content
    assert operation(ctx, after).executor_role == "cashier"


def test_backdated_work_after_an_emptied_queue_is_quarantined(ctx: dict[str, Any]) -> None:
    """م٣: ساعة الجهاز تُرجَع فيبدو العمل قبل التعطيل. جهاز أبلغ بطابور فارغ بعد التعطيل لا يبقى
    عليه عمل أقدم منه — فيُراجَع. وجهاز لم يفرغ طابوره بعدُ يُقبل عمله السابق كما كان."""
    _deactivate(ctx, "cashier", "2026-09-17T10:00:00Z")
    at = "2026-09-17T09:30:00Z"
    with tenant_context(ctx["tenant"].id):
        s = Session.unscoped.filter(device_id=ctx["regs"]["manager"].device.id)
        s.update(reported_pending=3, reported_pending_at=timezone.now())
    accepted(do_push(ctx, "manager", sale(ctx, "cashier", at=at)))
    with tenant_context(ctx["tenant"].id):
        s.update(reported_pending=0, reported_pending_at=timezone.now())
    res = do_push(ctx, "manager", sale(ctx, "cashier", at=at))
    assert [r["code"] for r in res] == ["user_deactivated"]


def test_refund_in_the_owners_name_is_flagged_on_the_session_user(ctx: dict[str, Any]) -> None:
    """م٣: كاشير ينسب مرتجعاً فوق سقفه إلى المالك — يُقبل ويُوسم على صاحب الجلسة فيراه المالك.
    ما ضمن سقف الكاشير، والبيع باسم زميل، ومرتجع الكاشير من جلسة المالك: بلا وسم."""
    small, big = sale(ctx, "owner", price=40000), sale(ctx, "owner", price=60000)
    accepted(do_push(ctx, "cashier", small, big))
    assert flags(ctx, big) == []
    r_small, r_big = sale_return(ctx, "owner", small), sale_return(ctx, "owner", big)
    accepted(do_push(ctx, "cashier", r_small, r_big))
    assert flags(ctx, r_small) == []
    (f,) = flags(ctx, r_big)
    assert (f.reason, f.limit_minor, f.amount_minor) == ("over_limit", 50000, 60000)
    assert f.executor_user == ctx["users"]["cashier"].id and f.role_code == "cashier"
    assert operation(ctx, r_big).executor_user == ctx["users"]["owner"].id
    home = Client().get("/api/home", headers=_h(ctx, "owner")).json()
    assert any(d["id"] == "operation_flags" for d in home["decisions"])


def test_deactivated_without_time_is_quarantined(ctx: dict[str, Any]) -> None:
    with tenant_context(ctx["tenant"].id):
        User.objects.filter(id=ctx["users"]["storekeeper"].id).update(is_active=False)
    s = sale(ctx, "storekeeper")
    assert [r["code"] for r in do_push(ctx, "manager", s)] == ["user_deactivated"]


# ------------------------------------------------------------------ ORG-12 والرئيسية


def test_owner_sees_and_acknowledges_flags_audited(ctx: dict[str, Any]) -> None:
    s = sale(ctx, "storekeeper", price=25000)
    accepted(do_push(ctx, "storekeeper", s))
    c = Client()
    home = c.get("/api/home", headers=_h(ctx, "owner")).json()
    dec = next(d for d in home["decisions"] if d["id"] == "operation_flags")
    assert dec["title"] == "عملية فوق صلاحية حسن — تنتظر قرارك"
    assert dec["detail"] == "بيع 250 ج.س من حسن · أمين مخزن"
    assert (dec["action"], dec["href"]) == ("راجع العمليات", "/org/flags")

    body = c.get("/api/sync/flags", headers=_h(ctx, "owner")).json()
    assert body["can_review"] is True
    (item,) = body["items"]
    assert item["operation_id"] == s["operation_id"]
    assert (item["executor_name"], item["role_name"], item["permission_label"]) == (
        "حسن",
        "أمين مخزن",
        "البيع وإصدار الفاتورة",
    )
    assert (item["reason"], item["cell_value"], item["amount_minor"], item["limit_minor"]) == (
        "role_forbidden",
        "no",
        "25000",
        None,
    )
    assert item["can_acknowledge"] is True and len(item["members"]) == 4

    r = c.post(
        f"/api/sync/flags/{item['id']}/acknowledge",
        {"note": "جرّبها في التدريب"},
        content_type="application/json",
        headers=_h(ctx, "owner"),
    )
    assert r.status_code == 200, r.content
    assert r.json()["item"]["acknowledged_by_name"] == "ندى"
    assert c.get("/api/sync/flags", headers=_h(ctx, "owner")).json()["items"] == []
    home = c.get("/api/home", headers=_h(ctx, "owner")).json()
    assert all(d["id"] != "operation_flags" for d in home["decisions"])
    with tenant_context(ctx["tenant"].id):
        ev = AuditEvent.objects.get(kind="operation_flag.acknowledged")
        assert ev.title == "اطّلاع على عملية فوق صلاحية حسن"
        assert ev.reason == "جرّبها في التدريب" and ev.sensitive
        # العملية والوسم باقيان
        assert OperationFlag.objects.filter(operation__operation_id=s["operation_id"]).exists()
    again = c.post(
        f"/api/sync/flags/{item['id']}/acknowledge",
        {},
        content_type="application/json",
        headers=_h(ctx, "owner"),
    )
    assert again.status_code == 409


def test_non_reviewers_cannot_see_or_acknowledge(ctx: dict[str, Any]) -> None:
    s = sale(ctx, "storekeeper")
    accepted(do_push(ctx, "storekeeper", s))
    c = Client()
    body = c.get("/api/sync/flags", headers=_h(ctx, "cashier")).json()
    assert (body["can_review"], body["items"]) == (False, [])
    fid = flags(ctx, s)[0].id
    r = c.post(
        f"/api/sync/flags/{fid}/acknowledge",
        {},
        content_type="application/json",
        headers=_h(ctx, "cashier"),
    )
    assert r.status_code == 403 and r.json()["detail"] == "permission_denied"
    home = c.get("/api/home", headers=_h(ctx, "manager")).json()
    assert all(d["id"] != "operation_flags" for d in home["decisions"])


def test_executor_cannot_acknowledge_own_flag(ctx: dict[str, Any]) -> None:
    """مدير مُنح «مراجعة تعارض وحجر» يرى الوسوم، ولا يطّلع على وسم عمليته."""
    _set(ctx, "manager", "conflict_review", "yes")
    _set(ctx, "manager", "refund", "no")
    s = sale(ctx, "owner", price=100)
    accepted(do_push(ctx, "owner", s))
    r_own = sale_return(ctx, "manager", s)
    other = sale(ctx, "storekeeper")
    accepted(do_push(ctx, "manager", r_own, other))
    c = Client()
    items = {
        i["operation_id"]: i
        for i in c.get("/api/sync/flags", headers=_h(ctx, "manager")).json()["items"]
    }
    assert items[r_own["operation_id"]]["can_acknowledge"] is False
    assert items[other["operation_id"]]["can_acknowledge"] is True
    r = c.post(
        f"/api/sync/flags/{items[r_own['operation_id']]['id']}/acknowledge",
        {},
        content_type="application/json",
        headers=_h(ctx, "manager"),
    )
    assert r.status_code == 403 and r.json()["detail"] == "self_acknowledge"
    # الرئيسية تعرض له وسم غيره وحده
    home = c.get("/api/home", headers=_h(ctx, "manager")).json()
    dec = next(d for d in home["decisions"] if d["id"] == "operation_flags")
    assert dec["title"] == "عملية فوق صلاحية حسن — تنتظر قرارك"


def test_home_counts_several_flags(ctx: dict[str, Any]) -> None:
    accepted(do_push(ctx, "storekeeper", sale(ctx, "storekeeper"), shift_open(ctx, "storekeeper")))
    home = Client().get("/api/home", headers=_h(ctx, "owner")).json()
    dec = next(d for d in home["decisions"] if d["id"] == "operation_flags")
    assert dec["title"] == "عمليتان فوق الصلاحية تنتظران قرارك"


def test_flags_are_tenant_isolated(ctx: dict[str, Any], two_tenants: TwoTenants) -> None:
    accepted(do_push(ctx, "storekeeper", sale(ctx, "storekeeper")))
    with tenant_context(two_tenants.b.id):
        assert OperationFlag.objects.count() == 0
    with tenant_context(ctx["tenant"].id):
        assert OperationFlag.objects.count() == 1
