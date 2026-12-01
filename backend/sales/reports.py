"""REP-01 — تقرير المبيعات: «الرقم ومعه وقته» (§٧.٦، §١٤.١؛ ACC-79). الأرقام تُحسب من الفواتير
المؤكَّدة خادمياً في المدى بنطاق المشاهد، ويُعلَن في رأس التقرير ما لم يدخل بعد: الأجهزة التي لم
تُزامن وعدد المعلّق المبلَّغ عنها — «تقرير فيه 9 عمليات لم تصل بعد ليس خاطئاً، لكنه خاطئ إن لم يقل
ذلك». لا عمود تكلفة ولا هامش (G-03 — `phase_locked` حتى تُعتمد سياسة التكلفة)."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any

from django.db.models import Count, F, OuterRef, QuerySet, Subquery, Sum, Value
from django.db.models.functions import Coalesce, Least
from django.utils import timezone

from core import home
from core.models import Branch, UserBranchAccess
from core.org_branches import _device_rows
from sales.models import Payment, Sale, SaleReturn

#: بعد ساعة بلا ظهور يُعدّ الجهاز «لم يُزامن» في سطر الاكتمال (0005 §٣٧: مطابقة متقادمة بعد ساعة)
NOT_SYNCED_AFTER = timedelta(hours=1)

RANGE_LABELS = {
    "today": "اليوم",
    "yesterday": "أمس",
    "7d": "آخر 7 أيام",
    "30d": "آخر 30 يوماً",
    "month": "هذا الشهر",
}


@dataclass(frozen=True)
class Range:
    key: str
    start: date
    end: date  # شامل

    @property
    def label(self) -> str:
        if self.key in RANGE_LABELS:
            return RANGE_LABELS[self.key]
        if self.start == self.end:
            return self.start.isoformat()
        return f"{self.start.isoformat()} – {self.end.isoformat()}"


def parse_range(key: str, *, start: str | None, end: str | None) -> Range:
    today = timezone.localdate()
    if key == "yesterday":
        d = today - timedelta(days=1)
        return Range("yesterday", d, d)
    if key == "7d":
        return Range("7d", today - timedelta(days=6), today)
    if key == "30d":
        return Range("30d", today - timedelta(days=29), today)
    if key == "month":  # فترة «هذا الشهر» في الرئيسية (0005 §٢٩١): من أوله حتى اليوم
        return Range("month", today.replace(day=1), today)
    if key == "custom" and start:
        try:
            s = date.fromisoformat(start)
            e = date.fromisoformat(end) if end else s
        except ValueError:
            return Range("today", today, today)
        if e < s:
            s, e = e, s
        return Range("custom", s, e)
    return Range("today", today, today)


def _iso(dt: datetime | None) -> str:
    return dt.isoformat().replace("+00:00", "Z") if dt else ""


#: وسائل الدفع بترتيب أعمدة جدول الأيام: نقد + تحويل + آجل − مرتجعات = الصافي (R-05 — 0005 §٢٩٨)
METHODS = ("cash", "bank", "credit")
METHOD_LABELS = {"all": "كل الوسائل", "cash": "نقد", "bank": "تحويل", "credit": "آجل"}


def report_branches(viewer: home.Viewer) -> list[Branch]:
    """الفروع التي يختار بينها المشاهد في تقارير المال (R-11؛ د-٧ — 0005 §٢٩٨): المالك كل الفروع؛
    غيره فروع عضويته النافذة بدور يرى المال (`home.FINANCE_ROLES`). المقارنة («كل الفروع») للمالك
    وحده، ومديرة الفرعين تتنقّل بينهما ولا ترى مجموعهما."""
    if viewer.is_owner:
        return list(Branch.objects.order_by("name"))
    ids = set(
        UserBranchAccess.objects.filter(
            user=viewer.user, revoked_at__isnull=True, role__code__in=home.FINANCE_ROLES
        ).values_list("branch_id", flat=True)
    )
    if viewer.branch is not None and viewer.can_see_finance:
        ids.add(viewer.branch.id)
    return list(Branch.objects.filter(id__in=ids).order_by("name"))


def scope_branch_ids(viewer: home.Viewer, branch_id: Any) -> tuple[list[uuid.UUID] | None, str]:
    """المالك: كل الفروع أو فرع بعينه؛ غيره: فرعٌ من فروعه يختاره (R-11)، وبلا اختيار أو باختيار
    خارجها فرعُه («تُعرض أرقام فرع السوق — المقارنة بين الفروع للمالك»). الطلب لا يوسّع النطاق."""
    chosen: uuid.UUID | None = None
    if branch_id:
        try:
            chosen = uuid.UUID(str(branch_id))
        except ValueError:
            chosen = None
    if viewer.is_owner:
        return ([chosen], "branch") if chosen is not None else (None, "all")
    if chosen is not None and chosen in {b.id for b in report_branches(viewer)}:
        return [chosen], "branch"
    return ([viewer.branch.id] if viewer.branch else []), "branch"


def chooser_branches(viewer: home.Viewer) -> list[dict[str, str]]:
    """شرائح الفرع في الردّ: للمالك كل الفروع؛ لغيره فروعه حين تكون أكثر من فرع (فرعٌ واحد لا
    يُختار — شاشته كما كانت)."""
    rows = report_branches(viewer)
    if not viewer.is_owner and len(rows) < 2:
        return []
    return [{"id": str(b.id), "name": b.name} for b in rows]


def scope_branch_name(viewer: home.Viewer, branch_ids: list[uuid.UUID] | None) -> str:
    """اسم الفرع المعروض فعلاً — لا فرع الجهاز حين اختار المالك أو المدير فرعاً آخر."""
    if branch_ids is not None and len(branch_ids) == 1:
        b = Branch.objects.filter(id=branch_ids[0]).first()
        if b is not None:
            return str(b.name)
    return viewer.branch.name if viewer.branch else ""


def _completeness(branch_ids: list[uuid.UUID] | None) -> dict[str, Any]:
    now = timezone.now()
    rows = _device_rows(None)
    if branch_ids is not None:
        keep = {str(b) for b in branch_ids}
        rows = [r for r in rows if r["branch_id"] in keep]
    rows = [r for r in rows if r["status"] == "active"]
    not_synced: list[dict[str, Any]] = []
    pending_ops = 0
    for r in rows:
        seen = datetime.fromisoformat(r["last_seen_at"]) if r["last_seen_at"] else None
        late = seen is None or (now - seen) > NOT_SYNCED_AFTER
        if int(r["pending"]) > 0 or late:
            pending_ops += int(r["pending"])
            not_synced.append(
                {
                    "device_name": r["name"],
                    "branch_id": r["branch_id"],
                    "branch_name": r["branch_name"],
                    "last_seen_at": r["last_seen_at"],
                    "pending": int(r["pending"]),
                }
            )
    return {
        "devices_total": len(rows),
        "devices_synced": len(rows) - len(not_synced),
        "pending_ops": pending_ops,
        "not_synced": not_synced,
        "complete": not not_synced,
    }


@dataclass(frozen=True)
class Scoped:
    branch_ids: list[uuid.UUID] | None
    scope: str
    #: الوسيلة المرشَّحة (`all` أو إحدى `METHODS`) — الأرقام بمبلغها هي (د-٤)
    method: str
    #: فواتير المدى النافذة (الملغى بمستند عكسي خارج) التي فيها مبلغٌ بالوسيلة
    sales: QuerySet[Sale, Any]
    returns: QuerySet[SaleReturn, Any]
    #: فواتير المدى التي ألغاها مستند عكسي (POS-12) — خارج الأرقام، معلنةً ليُطابَق سجلّ الفواتير
    reversed_sales: QuerySet[Sale, Any]


def _method(method: str) -> str:
    return method if method in METHODS else "all"


def _amount_field(method: str) -> str:
    """مبلغ المرتجع الذي يُجمع: قيمته كلها، أو جزؤه بالوسيلة المرشَّحة (R-07؛ د-٤ — 0005 §٢٩٨)."""
    return "total_minor" if method == "all" else f"{method}_minor"


#: جزء الفاتورة بكل وسيلة كما هو الآن: التحويل الذي قرّر المالك أنه «لم يصل» (0005 §٢٩٦) يُعدّ
#: «آجلاً» لا «تحويلاً» — صار ديناً على العميل أو غير محصَّل، ولم يدخل حساب البنك (0005 §٣٠٠)
SALE_FIELDS = {"cash": "cash_minor", "bank": "bank_now_minor", "credit": "credit_now_minor"}


def _sale_field(method: str) -> str:
    """مبلغ الفاتورة الذي يُجمع: قيمتها كلها، أو جزؤها بالوسيلة المرشَّحة بعد «لم يصل»."""
    return "total_minor" if method == "all" else SALE_FIELDS[method]


def with_not_arrived(sales: QuerySet[Sale, Any]) -> QuerySet[Sale, Any]:
    """يضيف لكل فاتورة ما لم يصل من تحويلها (بحدود تحويلها — كما `bank_not_arrived_minor`)،
    و«تحويلها» و«آجلها» بعده. القرار يُقرأ يوم التقرير لا يوم البيع: تحويل أمس الذي وُسم اليوم
    يُنقل من عمود أمس."""
    lost = (
        Payment.objects.filter(sale=OuterRef("pk"), method="bank", not_arrived_at__isnull=False)
        .values("sale")
        .annotate(s=Sum("amount_minor"))
        .values("s")
    )
    return sales.annotate(
        not_arrived_minor=Least(Coalesce(Subquery(lost), Value(0)), F("bank_minor"))
    ).annotate(
        bank_now_minor=F("bank_minor") - F("not_arrived_minor"),
        credit_now_minor=F("credit_minor") + F("not_arrived_minor"),
    )


def scoped_sales(
    *, viewer: home.Viewer, rng: Range, branch_id: Any = None, method: str = "all"
) -> Scoped:
    """فواتير المدى ومرتجعاته بنطاق المشاهد — مصدر واحد لتقرير المبيعات ورقم الرئيسية.

    مرشّح الوسيلة يُبقي ما فيه مبلغٌ بها من الفواتير والمرتجعات، ويُجمع منها **مبلغ الوسيلة** لا
    قيمتها كلها (د-٤): فاتورة نقد وآجل تُسهم في «نقد» بنقدها وحده، ومرتجعٌ رُدّ تحويلاً لا يُطرح من
    النقد."""
    branch_ids, scope = scope_branch_ids(viewer, branch_id)
    m = _method(method)
    sales = with_not_arrived(
        Sale.objects.filter(business_date__gte=rng.start, business_date__lte=rng.end)
    )
    returns = SaleReturn.objects.filter(business_date__gte=rng.start, business_date__lte=rng.end)
    if branch_ids is not None:
        sales = sales.filter(branch_id__in=branch_ids)
        returns = returns.filter(branch_id__in=branch_ids)
    if m != "all":
        sales = sales.filter(**{f"{_sale_field(m)}__gt": 0})
        returns = returns.filter(**{f"{m}_minor__gt": 0})
    # المستند العكسي لتكرار (POS-12) يُسقط الفاتورة من الإيراد
    return Scoped(
        branch_ids,
        scope,
        m,
        sales.filter(reversals__isnull=True),
        returns,
        sales.filter(reversals__isnull=False),
    )


def _sale_exprs(m: str) -> dict[str, Any]:
    ex: dict[str, Any] = {"revenue": Sum(_sale_field(m)), "n": Count("id")}
    if m == "all":
        ex["gross"] = Sum("subtotal_minor")
        ex["discount"] = Sum("discount_minor")
    for mm in METHODS:
        if m in ("all", mm):
            ex[mm] = Sum(SALE_FIELDS[mm])
    if m in ("all", "credit"):
        ex["not_arrived"] = Sum("not_arrived_minor")
    return ex


def _sale_row(row: dict[str, Any], m: str) -> dict[str, int]:
    """مجاميع مجموعة فواتير: الإجمالي (قبل الخصم) − الخصم = الإيراد = نقد + تحويل + آجل. تحت مرشّح
    وسيلة: الإيراد مبلغها، فلا خصم يُنسب إليها ولا وسيلة غيرها (الإجمالي = الإيراد)."""
    revenue = int(row.get("revenue") or 0)
    return {
        "revenue": revenue,
        "gross": int(row.get("gross") or 0) if m == "all" else revenue,
        "discount": int(row.get("discount") or 0) if m == "all" else 0,
        **{mm: int(row.get(mm) or 0) for mm in METHODS},
        "not_arrived": int(row.get("not_arrived") or 0),
        "n": int(row.get("n") or 0),
    }


def _return_exprs(m: str) -> dict[str, Any]:
    return {"total": Sum(_amount_field(m)), "n": Count("id")}


def sales_totals(s: Scoped) -> dict[str, Any]:
    """مجاميع التقرير (`totals`) — الرئيسية تقرأ صافيها من هنا فلا يختلف رقمها عن التقرير
    (مراجعة التقارير R-03 — 0005 §٢٩١). تتطابق أمامك (0005 §٢٩٨): الإجمالي − الخصم = الإيراد =
    نقد + تحويل + آجل، والإيراد − المرتجعات = الصافي، وفواتير المدى كلها − الملغاة بمستند عكسي =
    الإيراد."""
    t = _sale_row(s.sales.aggregate(**_sale_exprs(s.method)), s.method)
    ragg = s.returns.aggregate(**_return_exprs(s.method))
    rev = s.reversed_sales.aggregate(v=Sum(_sale_field(s.method)), n=Count("id"))
    revenue, n = t["revenue"], t["n"]
    ret = int(ragg["total"] or 0)
    return {
        "gross_minor": str(t["gross"]),
        "discount_minor": str(t["discount"]),
        "revenue_minor": str(revenue),
        "returns_minor": str(ret),
        "net_minor": str(revenue - ret),
        "invoices": n,
        "returns_count": int(ragg["n"] or 0),
        "cash_minor": str(t["cash"]),
        "credit_minor": str(t["credit"]),
        "bank_minor": str(t["bank"]),
        # منها في «آجل» تحويلات وُسمت «لم يصل» (0005 §٣٠٠) — صفر تحت «نقد» و«تحويل»
        "not_arrived_minor": str(t["not_arrived"]),
        # متوسط الفاتورة: أقرب هللة (نصف لأعلى) — عرض لا قيد
        "average_minor": str((revenue * 2 + n) // (2 * n)) if n else "0",
        "reversed_minor": str(int(rev["v"] or 0)),
        "reversed_count": int(rev["n"] or 0),
    }


def _empty_branch(bid: str, name: str) -> dict[str, Any]:
    return {
        "id": bid,
        "name": name,
        "revenue_minor": 0,
        "returns_minor": 0,
        "invoices": 0,
        "last_sync_at": "",
        "pending": 0,
        "complete": True,
    }


def _rows(qs: Any) -> list[dict[str, Any]]:
    return list(qs)


def _by_day(sc: Scoped) -> list[dict[str, Any]]:
    """صفّ لكل يوم فيه بيعٌ **أو مرتجع** (R-15): يومٌ بمرتجع بلا مبيعات لا يسقط من الجدول ولا
    الملخص الشهري، فمجموع الصفوف = مجموع التقرير. وكل صفّ يُجمع: نقد + تحويل + آجل − مرتجعات =
    الصافي (R-05)."""
    m = sc.method
    days: dict[date, dict[str, int]] = {}
    for row in _rows(sc.sales.values("business_date").annotate(**_sale_exprs(m))):
        days[row["business_date"]] = {**_sale_row(row, m), "ret": 0, "ret_n": 0}
    for rrow in _rows(sc.returns.values("business_date").annotate(**_return_exprs(m))):
        d = days.setdefault(rrow["business_date"], {**_sale_row({}, m), "ret": 0, "ret_n": 0})
        d["ret"] = int(rrow["total"] or 0)
        d["ret_n"] = int(rrow["n"] or 0)
    return [
        {
            "date": day.isoformat(),
            "invoices": v["n"],
            "gross_minor": str(v["gross"]),
            "discount_minor": str(v["discount"]),
            "cash_minor": str(v["cash"]),
            "bank_minor": str(v["bank"]),
            "credit_minor": str(v["credit"]),
            "revenue_minor": str(v["revenue"]),
            "returns_minor": str(v["ret"]),
            "returns_count": v["ret_n"],
            "net_minor": str(v["revenue"] - v["ret"]),
        }
        for day, v in sorted(days.items(), reverse=True)
    ]


def sales_report(
    *, viewer: home.Viewer, rng: Range, branch_id: Any = None, method: str = "all"
) -> dict[str, Any]:
    sc = scoped_sales(viewer=viewer, rng=rng, branch_id=branch_id, method=method)
    branch_ids, scope, sales, returns = sc.branch_ids, sc.scope, sc.sales, sc.returns
    totals = sales_totals(sc)

    branches = {
        str(b.id): b
        for b in (
            Branch.objects.filter(id__in=branch_ids) if branch_ids is not None else Branch.objects
        ).order_by("name")
    }
    by_branch: dict[str, dict[str, Any]] = {
        bid: _empty_branch(bid, b.name) for bid, b in branches.items()
    }
    for row in sales.values("branch_id").annotate(r=Sum(_sale_field(sc.method)), n=Count("id")):
        b = by_branch.setdefault(str(row["branch_id"]), _empty_branch(str(row["branch_id"]), ""))
        b["revenue_minor"] = int(row["r"] or 0)
        b["invoices"] = int(row["n"] or 0)
    for rrow in returns.values("branch_id").annotate(r=Sum(_amount_field(sc.method))):
        b = by_branch.setdefault(str(rrow["branch_id"]), _empty_branch(str(rrow["branch_id"]), ""))
        b["returns_minor"] = int(rrow["r"] or 0)

    completeness = _completeness(branch_ids)
    for r in _device_rows(None):
        br = by_branch.get(r["branch_id"])
        if br is None or r["status"] != "active":
            continue
        if r["last_seen_at"] and r["last_seen_at"] > br["last_sync_at"]:
            br["last_sync_at"] = r["last_seen_at"]
    for ns in completeness["not_synced"]:
        br = by_branch.get(ns["branch_id"])
        if br is not None:
            br["pending"] += int(ns["pending"])
            br["complete"] = False

    last_sale = (
        (Sale.objects.filter(branch_id__in=branch_ids) if branch_ids is not None else Sale.objects)
        .order_by("-business_date", "-occurred_at")
        .first()
    )
    return {
        "scope": scope,
        "branch_id": str(branch_ids[0]) if branch_ids and scope == "branch" else "",
        "branch_name": scope_branch_name(viewer, branch_ids),
        "can_all_branches": viewer.is_owner,
        "range": {
            "key": rng.key,
            "start": rng.start.isoformat(),
            "end": rng.end.isoformat(),
            "label": rng.label,
        },
        "method": sc.method,
        "totals": totals,
        "by_branch": [
            {
                **b,
                "revenue_minor": str(b["revenue_minor"]),
                "returns_minor": str(b["returns_minor"]),
                "net_minor": str(b["revenue_minor"] - b["returns_minor"]),
            }
            for b in by_branch.values()
        ],
        "by_day": _by_day(sc),
        "completeness": completeness,
        # شرائح الفرع: كل الفروع للمالك، وفروع المدير حين تكون أكثر من فرع (R-11) — لا الفرع
        # المختار وحده (كانت شريحة المالك تنكمش إلى فرعه المختار)
        "branches": chooser_branches(viewer),
        "computed_at": _iso(timezone.now()),
        "last_sale_date": last_sale.business_date.isoformat() if last_sale else "",
        # لا عمود تكلفة ولا هامش — قرار G-03: تظهر في REP-05 بحالة phase_locked حتى تُعتمد
        "cost_columns": "phase_locked",
    }


def pounds(minor: Any) -> str:
    """مبلغ الملف بالجنيه بمنزلتين (د-٦ — 0005 §٢٩٨): «165350.00» لا «16535000» — بلا فاصل آلاف
    فلا تنقسم الخلية في CSV."""
    n = int(minor or 0)
    whole, frac = divmod(abs(n), 100)
    return f"{'-' if n < 0 else ''}{whole}.{frac:02d}"


def zone_note() -> str:
    """«بتوقيت الخرطوم» — يوم العمل بتوقيت المنشأة (0005 §٢٩١)."""
    name = timezone.get_current_timezone_name()
    return "بتوقيت الخرطوم" if name == "Africa/Khartoum" else f"بتوقيت {name}"


def scope_line(payload: dict[str, Any]) -> str:
    """ترويسة الملف تقول نطاقه: ملف «بحري · نقد» لا يبدو ملف المحل كله (R-12)."""
    branch = (
        payload["branch_name"]
        if payload["scope"] == "branch" and payload["branch_name"]
        else "كل الفروع"
    )
    method = METHOD_LABELS.get(str(payload.get("method", "all")), METHOD_LABELS["all"])
    return f"الفرع: {branch} · الوسيلة: {method} · {zone_note()}"


#: أعمدة الملف (الاسم ← حقل الحمولة): الإجمالي − الخصم = نقد + تحويل + آجل؛ ناقص المرتجعات = الصافي
CSV_COLUMNS = (
    ("date", "date"),
    ("invoices", "invoices"),
    ("gross", "gross_minor"),
    ("discount", "discount_minor"),
    ("cash", "cash_minor"),
    ("bank", "bank_minor"),
    ("credit", "credit_minor"),
    ("returns", "returns_minor"),
    ("net", "net_minor"),
)


def export_csv(payload: dict[str, Any]) -> str:
    """الملف المصدَّر يحمل في ترويسته سطر الاكتمال نفسه — لا تفقده الورقة حين تخرج من الشاشة —
    ونطاقه (الفرع والوسيلة والتوقيت). المبالغ بالجنيه، وكل صفّ يُجمع، وآخره سطر «المجموع» =
    مجاميع التقرير."""
    c = payload["completeness"]
    head = (
        f"# تقرير المبيعات · {payload['range']['label']} · حُسب في {payload['computed_at']} · "
        + (
            "مكتمل"
            if c["complete"]
            else f"ناقص {c['pending_ops']} عمليات معلّقة من {len(c['not_synced'])} أجهزة"
        )
    )
    lines = [head, f"# {scope_line(payload)}", ",".join(k for k, _ in CSV_COLUMNS)]

    def cells(row: dict[str, Any]) -> str:
        return ",".join(
            str(row[src]) if src in ("date", "invoices") else pounds(row[src])
            for _, src in CSV_COLUMNS
        )

    lines.extend(cells(d) for d in payload["by_day"])
    lines.append(cells({**payload["totals"], "date": "المجموع"}))
    return "\n".join(lines) + "\n"
