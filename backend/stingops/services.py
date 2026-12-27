"""PLT-01/PLT-02 — دخول المشغّل (حساب منفصل وتحقّق ثنائي دائماً) وقائمة المستأجرين بحدود وصول
(ACC-60 · ACC-62): الاستحقاق والأجهزة وصحة المزامنة وحجم التخزين — لا مبيعات ولا زبائن ولا ذمم."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from django.contrib.auth.hashers import check_password, make_password
from django.db import transaction
from django.db.models import F, Max
from django.utils import timezone

from core.auth import totp
from core.auth.accounts import LOCK_POLICY, normalize_identifier
from core.auth.tokens import issue_session_tokens
from core.models import (
    Account,
    Branch,
    Device,
    Session,
    SubscriptionProof,
    Tenant,
    TenantSubscription,
    User,
)
from core.subscription import PLAN_ORDER, PLANS
from core.tenancy import platform_context, tenant_context
from sales.models import Sale
from stingops import subscriptions as _subscriptions
from stingops.models import OperatorAccessLog, OperatorProfile, SupportGrant

SYNC_STUCK_DAYS = 3
DUE_SOON_DAYS = 14
ACCESS_RULE = (
    "قراءة بيانات مستأجر تحتاج تذكرة دعم مفتوحة منه، ونطاقاً زمنياً، وسبباً مكتوباً، وتظهر في "
    "سجل تدقيقه هو — لا في سجلنا فقط. ما تراه في هذا الجدول حقول تشغيل وفوترة، وليس مبيعات ولا "
    "عملاء ولا أسعاراً."
)


class OperatorLoginRejected(Exception):
    def __init__(self, code: str, status: int = 400, retry_after_seconds: int = 0) -> None:
        super().__init__(code)
        self.code, self.status = code, status
        self.retry_after_seconds = retry_after_seconds


@dataclass(frozen=True)
class OperatorLogin:
    access: str
    refresh: str
    session_id: str
    display_name: str
    role: str = "support"
    must_change_password: bool = False


def _role_of(user: User) -> str:
    from stingops.roles import role_of

    return role_of(user)


def _iso(dt: Any) -> str:
    return dt.isoformat().replace("+00:00", "Z") if dt else ""


# ------------------------------------------------------------------ PLT-01 الدخول


def ensure_operator(user: User, role: str = OperatorProfile.Role.SUPPORT.value) -> OperatorProfile:
    """ملف المشغّل؛ من لا ملف له يُنشأ «دعماً» (أقل صلاحية) كما يعامله `roles.role_of`. كان الدخول
    ينشئه «مديراً» بافتراض النموذج (مراجعة 2026-12-27). `role` لا يغيّر ملفاً قائماً."""
    prof, _ = OperatorProfile.objects.get_or_create(
        user=user, defaults={"totp_secret": totp.new_secret(), "role": role}
    )
    return prof


def login(*, email: str, password: str, otp: str = "", user_agent: str = "") -> OperatorLogin:
    """بريد ومرور — التحقّق الثنائي أُلغي نهائياً بأمر المالك (2026-09-22؛ 0005 §١٠٨)؛ حساب مالك
    متجر لا يترقّى. `otp` يُقبل ويُهمل للتوافق.

    قفل الحساب نفسه الذي يحرس دخول المتاجر (`LOCK_POLICY`): كان هذا الباب بلا عدّاد، فيُخمَّن عليه
    بلا حدّ، وردّه «حساب متجر» يؤكد كلمة مرور مالك من وراء قفل دخوله (مراجعة 2026-12-24 ج٤).
    الرفض يُرفع خارج المعاملة ليبقى العدّاد محفوظاً."""
    del otp  # لا تحقّق ثنائي
    try:
        identifier, _ = normalize_identifier(email)
    except ValueError:
        raise OperatorLoginRejected("invalid_credentials") from None
    now = timezone.now()
    failure: OperatorLoginRejected | None = None
    opened: tuple[User, OperatorProfile, Any, Any] | None = None
    with platform_context(), transaction.atomic():
        account = (
            Account.unscoped.select_for_update()
            .filter(identifier=identifier, is_active=True)
            .first()
        )
        if account is None:
            check_password(password, make_password("x"))
            failure = OperatorLoginRejected("invalid_credentials")
        elif account.locked_until and account.locked_until > now:
            wait = int((account.locked_until - now).total_seconds()) + 1
            failure = OperatorLoginRejected("retry_after", 429, wait)
        elif not check_password(password, account.password):
            account.failed_logins += 1
            delay = LOCK_POLICY.delay_for(account.failed_logins)
            account.locked_until = now + timedelta(seconds=delay) if delay else None
            account.save(update_fields=["failed_logins", "locked_until"])
            failure = (
                OperatorLoginRejected("retry_after", 429, delay)
                if delay
                else OperatorLoginRejected("invalid_credentials")
            )
        else:
            if account.failed_logins or account.locked_until:
                account.failed_logins = 0
                account.locked_until = None
                account.save(update_fields=["failed_logins", "locked_until"])
            operator = User.unscoped.filter(
                account=account, is_platform_staff=True, tenant__isnull=True, is_active=True
            ).first()
            if operator is None:
                if User.unscoped.filter(
                    account=account, tenant__isnull=False, is_active=True
                ).exists():
                    # بيانات صحيحة كمالك متجر — مساحة المشغّل حساب من نوع آخر تماماً
                    failure = OperatorLoginRejected("tenant_account", 403)
                else:
                    failure = OperatorLoginRejected("invalid_credentials")
            else:
                prof = ensure_operator(operator)
                session, refresh = issue_session_tokens(operator, user_agent=user_agent)
                prof.last_login_at = now
                prof.save(update_fields=["last_login_at"])
                OperatorAccessLog.objects.create(
                    operator=operator, action="login", detail=user_agent[:300]
                )
                opened = (operator, prof, session, refresh)
    if failure is not None:
        raise failure
    assert opened is not None
    operator, prof, session, refresh = opened
    return OperatorLogin(
        access=str(refresh.access_token),
        refresh=str(refresh),
        session_id=str(session.id),
        display_name=operator.display_name,
        role=_role_of(operator),
        must_change_password=prof.must_change_password,
    )


# ------------------------------------------------------------------ PLT-02 المستأجرون


def _sub_status(sub: TenantSubscription | None, now: Any) -> tuple[str, str, str]:
    """(الرمز، التسمية، سطر الاستحقاق)."""
    if sub is None:
        return "trial", "تجريبي", "بلا اشتراك مسجَّل"
    if sub.state == TenantSubscription.State.PENDING and sub.suspended_at is None:
        return (
            "pending_approval",
            "بانتظار الاعتماد",
            f"طلب جديد منذ {sub.started_at:%d/%m} · لا تجربة ولا جهاز قبل اعتمادك",
        )
    if sub.suspended_at is not None:
        return (
            "suspended",
            "موقوف",
            f"أوقفه المشغّل {sub.suspended_at:%d/%m} · {sub.suspended_reason}",
        )
    days = (sub.expires_at - now).days
    # مراجعة 2026-11-18: تجربة انتهت ولم تُدفع تبقى «تجريبي» بسطر «انتهت قبل»، لا «متأخرو السداد»
    if sub.state == TenantSubscription.State.TRIAL:
        return (
            "trial",
            "تجريبي",
            (f"تنتهي بعد {days} يوماً" if days >= 0 else f"انتهت قبل {-days} يوماً"),
        )
    if sub.expires_at < now:
        return "expired", "منتهي الاشتراك", f"انتهى {sub.expires_at:%d/%m} · متأخر {-days} يوماً"
    return "active", "نشط", f"يُجدَّد بعد {days} يوماً · حتى {sub.expires_at:%d/%m}"


def running_trial(row: Mapping[str, Any]) -> bool:
    """تجربة جارية — بطاقة «تجريبي» ومرشّحها (مراجعة 2026-11-19). التجربة المنتهية بلا دفع تبقى
    «تجريبي» في صفّها بسطر «انتهت قبل»، لكنها لا تُعدّ ضمن التجارب الجارية."""
    return row["status"] == "trial" and (row.get("days_left") is None or row["days_left"] >= 0)


def tenant_row(t: Tenant, now: Any) -> dict[str, Any]:
    with platform_context():
        sub = TenantSubscription.unscoped.filter(tenant=t).first()
        pending_proof = SubscriptionProof.unscoped.filter(
            tenant=t, status=SubscriptionProof.Status.PENDING
        ).exists()
        devices = Device.unscoped.filter(branch__tenant=t)
        dev_count = devices.filter(status=Device.Status.ACTIVE).count()
        last_seen = Session.unscoped.filter(tenant=t, device__isnull=False).aggregate(
            m=Max("last_seen_at")
        )["m"]
        grant = (
            SupportGrant.objects.filter(tenant=t, revoked_at__isnull=True, expires_at__gt=now)
            .order_by("-granted_at")
            .first()
        )
    code, label, due_line = _sub_status(sub, now)
    plan = PLANS.get(sub.plan_code, PLANS["trial"]) if sub else PLANS["trial"]
    stale_days = (now - last_seen).days if last_seen else None
    sync_stuck = stale_days is not None and stale_days >= SYNC_STUCK_DAYS
    if pending_proof and code != "suspended":
        code, label = "payment_pending", "دفع معلّق"
    elif sync_stuck and code == "active":
        code, label = "sync_late", "تأخر ظهور الجهاز"
    tech = (
        "لا ظهور مسجّل لجلسة جهاز"
        if last_seen is None
        else (
            f"آخر ظهور لجلسة جهاز قبل {stale_days} أيام" if sync_stuck else "ظهرت جلسة جهاز حديثاً"
        )
    )
    if pending_proof and code != "suspended":
        tech = "إيصال دفع بانتظار المراجعة"
    return {
        "id": str(t.id),
        "name": t.name,
        "plan_label": plan.name,
        "plan_code": sub.plan_code if sub else "trial",
        "due_line": due_line,
        "expires_at": _iso(sub.expires_at) if sub else "",
        "days_left": (sub.expires_at - now).days if sub else None,
        "devices": dev_count,
        "last_sync_at": _iso(last_seen),
        "sync_stuck": sync_stuck,
        "technical": tech,
        "status": code,
        "status_label": label,
        "support_access": (
            f"مصرَّح {grant.hours} ساعة · تذكرة {grant.ticket_ref}" if grant else "لا وصول فعّال"
        ),
        "support_grant": (
            {
                "ticket_ref": grant.ticket_ref,
                "hours": grant.hours,
                "expires_at": _iso(grant.expires_at),
                "reason": grant.reason,
            }
            if grant
            else None
        ),
        "actions": _actions(code, sub),
    }


def _actions(code: str, sub: TenantSubscription | None) -> str:
    """«ما يمكنك فعله» — بلا «دخول كالمالك»."""
    if code == "pending_approval":
        return "اعتماد التجربة أو إيقافها بسبب · لا بيانات للمنشأة بعد"
    if code == "payment_pending":
        return "مراجعة دفع · لا حجب بيانات ولا حذف"
    if code == "expired":
        return "مراجعة دفع · لا حجب بيانات ولا حذف"
    if code == "sync_late":
        return "فتح تذكرة تشخيص · القراءة تحتاج تذكرة من المالك"
    if sub and "market" in list(sub.extra_features or []):
        return "مراجعة طلب تحقق · تعليق نشر بمسار الإشراف"
    return "مراجعة استحقاق · إعلان صيانة · لا قراءة دفاتر"


def due_soon(row: dict[str, Any], now: Any) -> bool:
    return bool(
        row["expires_at"]
        and row["status"] not in {"pending_approval", "suspended"}
        and now <= datetime.fromisoformat(row["expires_at"]) <= now + timedelta(days=DUE_SOON_DAYS)
    )


def tenants_payload(*, q: str = "", filter_code: str = "all") -> dict[str, Any]:
    now = timezone.now()
    with platform_context():
        qs = Tenant.unscoped.all().order_by("name")
        if q.strip():
            term = q.strip()
            qs = qs.filter(id=term) if _is_uuid(term) else qs.filter(name__icontains=term)
        total = Tenant.unscoped.count()
        if filter_code in {"due14_sold", "due14_no_sale"}:
            sold = Sale.unscoped.values("tenant_id")
            qs = qs.filter(pk__in=sold) if filter_code == "due14_sold" else qs.exclude(pk__in=sold)
        rows = [tenant_row(t, now) for t in qs]
    if filter_code in {"due14", "due14_sold", "due14_no_sale"}:
        rows = [r for r in rows if due_soon(r, now)]
    elif filter_code == "sync_stuck":
        rows = [r for r in rows if r["sync_stuck"]]
    elif filter_code == "late":
        rows = [r for r in rows if r["status"] in {"expired", "payment_pending"}]
    elif filter_code == "suspended":
        rows = [r for r in rows if r["status"] == "suspended"]
    elif filter_code == "pending_approval":
        rows = [r for r in rows if r["status"] == "pending_approval"]
    # فحص 2026-10-17 VP05: بطاقتا «نشط» و«تجريبي» في النظرة العامة تفتحان مرشّحهما بتعريف العدّاد نفسه
    elif filter_code == "active":
        rows = [r for r in rows if r["status"] in {"active", "sync_late"}]
    elif filter_code == "trial":
        rows = [r for r in rows if running_trial(r)]
    if filter_code in {"due14", "due14_sold", "due14_no_sale"}:
        rows.sort(key=lambda r: (r["expires_at"], r["id"]))
    active = sum(1 for r in rows if r["status"] in {"active", "sync_late"})
    return {
        "tenants": rows,
        "total": total,
        "shown": len(rows),
        "active_count": active,
        "filter": filter_code,
        "q": q,
        "access_rule": ACCESS_RULE,
        "fetched_at": _iso(now),
    }


#: فرز جدول المستأجرين (0005 §٢٢٩) — مفتاح الاستعلام ← حقل الترتيب
DIRECTORY_SORTS = {
    "name": "name",
    "country": "last_country",
    "devices": "devices_active",
    "users": "users_active",
    "branches": "branches_active",
    "created": "created_at",
    "seen": "last_seen",
}


def directory_payload(
    *,
    q: str = "",
    country: str = "",
    sort: str = "created",
    desc: bool = True,
    page: int = 1,
    page_size: int = 25,
) -> dict[str, Any]:
    """PLT-20: جدول المستأجرين — الدولة والأجهزة والفروع والمستخدمون وآخر نشاط في صفّ واحد.

    العدّ والفرز والقصّ في قاعدة البيانات، ثم صفوف الصفحة وحدها تُبنى بحالة الاشتراك
    (`tenant_row`)؛ فلا يكلّف ألف مستأجر ألف بناء في كل فتح."""
    from django.db.models import Count, IntegerField, OuterRef, Subquery
    from django.db.models.functions import Coalesce

    now = timezone.now()

    def _count(model: Any, **flt: Any) -> Any:
        sq = (
            model.unscoped.filter(tenant=OuterRef("pk"), **flt)
            .order_by()
            .values("tenant")
            .annotate(n=Count("pk"))
            .values("n")
        )
        return Coalesce(Subquery(sq, output_field=IntegerField()), 0)

    seen_sq = (
        Session.unscoped.filter(tenant=OuterRef("pk"))
        .order_by("-last_seen_at")
        .values("last_seen_at")[:1]
    )
    with platform_context():
        base = Tenant.unscoped.all()
        total = base.count()
        countries = [
            {"code": r["last_country"], "tenants": r["n"]}
            for r in base.exclude(last_country="")
            .values("last_country")
            .annotate(n=Count("id"))
            .order_by("-n", "last_country")
        ]
        unknown_country = base.filter(last_country="").count()
        devices_total = Device.unscoped.filter(status=Device.Status.ACTIVE).count()
        qs = base.annotate(
            devices_active=_count(Device, status=Device.Status.ACTIVE),
            devices_all=_count(Device),
            branches_active=_count(Branch, is_active=True),
            users_active=_count(User, is_active=True),
            last_seen=Subquery(seen_sq),
        )
        term = q.strip()
        if term:
            qs = qs.filter(id=term) if _is_uuid(term) else qs.filter(name__icontains=term)
        if country == "unknown":
            qs = qs.filter(last_country="")
        elif len(country) == 2:
            qs = qs.filter(last_country=country.upper())
        field = DIRECTORY_SORTS.get(sort, "created_at")
        key = F(field).desc(nulls_last=True) if desc else F(field).asc(nulls_last=True)
        shown = qs.count()
        size = min(max(page_size, 1), 100)
        pages = max((shown + size - 1) // size, 1)
        number = min(max(page, 1), pages)
        chunk = list(qs.order_by(key, "name")[(number - 1) * size : number * size])
        rows = []
        for t in chunk:
            r = tenant_row(t, now)
            rows.append(
                {
                    "id": r["id"],
                    "name": r["name"],
                    "country": t.last_country,
                    "country_at": _iso(t.last_country_at),
                    "plan_label": r["plan_label"],
                    "plan_code": r["plan_code"],
                    "status": r["status"],
                    "status_label": r["status_label"],
                    "devices_active": int(t.devices_active),
                    "devices_all": int(t.devices_all),
                    "branches": int(t.branches_active),
                    "users": int(t.users_active),
                    "last_seen_at": _iso(t.last_seen),
                    "created_at": _iso(t.created_at),
                }
            )
    return {
        "tenants": rows,
        "total": total,
        "shown": shown,
        "devices_total": devices_total,
        "countries": countries,
        "unknown_country": unknown_country,
        "sort": sort if sort in DIRECTORY_SORTS else "created",
        "desc": desc,
        "q": q,
        "country": country,
        "page": {"number": number, "size": size, "total": shown, "pages": pages},
        "fetched_at": _iso(now),
    }


def _is_uuid(v: str) -> bool:
    try:
        uuid.UUID(v.strip())
        return True
    except ValueError:
        return False


def _owner_contact(owner: User | None) -> dict[str, str]:
    """اسم المالك وبريده ورقم تواصله ورابط واتساب بضغطة (0005 §١٥٠). الرقم من حقل التواصل، أو
    المعرّف نفسه لحساب سُجّل بالهاتف."""
    from core.contact import whatsapp_url

    if owner is None:
        return {"name": "", "email": "", "phone": "", "whatsapp_url": ""}
    acc = owner.account
    identifier = acc.identifier if acc else ""
    email = identifier if "@" in identifier else ""
    phone = (acc.contact_phone if acc else "") or ("" if "@" in identifier else identifier)
    return {
        "name": owner.display_name,
        "email": email,
        "phone": phone,
        "whatsapp_url": whatsapp_url(phone) if phone else "",
    }


def tenant_detail(*, operator: User, tenant_id: uuid.UUID) -> dict[str, Any] | None:
    """تفاصيل الاستحقاق والحالة التقنية — كل فتح يُدقَّق؛ لا مبيعات ولا أصناف ولا عملاء."""
    now = timezone.now()
    with platform_context():
        t = Tenant.unscoped.filter(id=tenant_id).first()
        if t is None:
            return None
        row = tenant_row(t, now)
        sub = TenantSubscription.unscoped.filter(tenant=t).first()
        proofs = list(SubscriptionProof.unscoped.filter(tenant=t).order_by("-submitted_at")[:5])
        devices = list(
            Device.unscoped.filter(branch__tenant=t)
            .select_related("branch")
            .order_by("registered_at")
        )
        # مراجعة 2026-10-19 (بند 20ب): كان `hasattr(t, "branches")` يخطئ فيعيد 0 بينما الجدول 1/1
        branches = Branch.unscoped.filter(tenant=t, is_active=True).count()
        users = User.unscoped.filter(tenant=t, is_active=True).count()
        ops = 0
        try:
            from sync.models import Operation

            ops = Operation.unscoped.filter(tenant=t).count()
        except Exception:  # noqa: BLE001 — حجم التخزين تقريبي
            ops = 0
        grants = list(SupportGrant.objects.filter(tenant=t).order_by("-granted_at")[:5])
        # 0005 §١٥٠ — جهة تواصل المالك (اسم وبريد ورقم واتساب) لا بيانات دفتره
        owner = (
            User.unscoped.filter(tenant=t, is_owner=True, is_active=True)
            .select_related("account")
            .order_by("id")
            .first()
        )
        OperatorAccessLog.objects.create(
            operator=operator, tenant=t, action="tenant_detail", detail="استحقاق وحالة تقنية"
        )
    dev_rows = []
    for d in devices:
        with platform_context():
            seen = Session.unscoped.filter(device=d).aggregate(m=Max("last_seen_at"))["m"]
        dev_rows.append(
            {
                "id": str(d.id),
                "name": d.name,
                "branch": d.branch.name,
                "status": d.status,
                "last_seen_at": _iso(seen),
            }
        )
    return {
        **row,
        "entitlement": {
            "plan_code": sub.plan_code if sub else "trial",
            "plan_label": row["plan_label"],
            "state": sub.state if sub else "trial",
            "started_at": _iso(sub.started_at) if sub else "",
            "expires_at": _iso(sub.expires_at) if sub else "",
            "extra_features": list(sub.extra_features or []) if sub else [],
            "renewal_amount_minor": str(sub.renewal_amount_minor) if sub else "0",
            "suspended": bool(sub and sub.suspended_at is not None),
            "suspended_reason": sub.suspended_reason if sub else "",
        },
        # PLT-13: الباقات المتاحة للتغيير والخط الزمني
        "plans": [{"code": c, "name": PLANS[c].name, "trial": PLANS[c].trial} for c in PLAN_ORDER],
        # 0005 §١١٤ — الاستعمال مقابل الحدود الفعلية (الباقة + الزيادات)
        "usage": _usage_for(t, sub),
        "timeline": _subscriptions.timeline(t),
        "proofs": [
            {
                "id": str(p.id),
                "status": p.status,
                "amount_minor": str(p.amount_minor),
                "reference": p.reference,
                "submitted_at": _iso(p.submitted_at),
            }
            for p in proofs
        ],
        "devices_list": dev_rows,
        "owner_contact": _owner_contact(owner),
        # 0005 §٢٦١ — مالك منشأة أخرى بالاسم نفسه: قد يكون طلب تجربة مكرراً (الاسم لا يمنع التسجيل)
        "similar_owners": _similar_owners(owner),
        "branches": branches,
        "users": users,
        "storage": {"operations": ops},
        "support_grants": [
            {
                "ticket_ref": g.ticket_ref,
                "hours": g.hours,
                "reason": g.reason,
                "granted_by_name": g.granted_by_name,
                "granted_at": _iso(g.granted_at),
                "expires_at": _iso(g.expires_at),
                "active": g.revoked_at is None and g.expires_at > now,
            }
            for g in grants
        ],
        "limits": [
            "لا زر «دخول كالمالك».",
            ACCESS_RULE,
            "موظف الدعم يرى تشخيصاً بلا بيانات — ولا باباً خلفياً إلى الدفاتر.",
        ],
    }


def _owner_name(u: User) -> str:
    """اسم المالك كما سجّله في حسابه، وإلا اسمه في المنشأة."""
    return (u.account.display_name if u.account is not None else "") or u.display_name


def _similar_owners(owner: User | None) -> list[dict[str, str]]:
    """مالكو منشآت أخرى (بحساب آخر) يطابق اسمهم اسم هذا المالك بعد التطبيع — خمسة على الأكثر.

    الاسم لا يمنع التسجيل (الأسماء مشتركة)، فيُعرض التشابه للمشغّل ليقرّر عند الاعتماد.
    """
    from stingops.demo_public import name_key

    if owner is None or owner.tenant_id is None:
        return []
    key = name_key(_owner_name(owner))
    if len(key) < 3:
        return []
    out: list[dict[str, str]] = []
    with platform_context():
        others = (
            User.unscoped.filter(is_owner=True, is_active=True)
            .exclude(tenant_id=owner.tenant_id)
            .select_related("account", "tenant")
            .order_by("-id")
        )
        for u in others:
            if owner.account_id and u.account_id == owner.account_id:
                continue  # الحساب نفسه بمنشأة أخرى: تاجر بأكثر من محل، لا تكرار
            other = _owner_name(u)
            if name_key(other) != key or u.tenant is None:
                continue
            out.append(
                {"tenant_id": str(u.tenant_id), "tenant_name": u.tenant.name, "owner_name": other}
            )
            if len(out) == 5:
                break
    return out


def _usage_for(t: Tenant, sub: TenantSubscription | None) -> dict[str, Any]:
    from core.subscription import active_users_count, effective_limits, ensure_subscription

    with tenant_context(t.id):
        s = sub or ensure_subscription()
        lim = effective_limits(s)
        plan = PLANS.get(s.plan_code, PLANS["trial"])
        used = {
            "branches": Branch.objects.filter(is_active=True).count(),
            "devices": Device.objects.filter(status=Device.Status.ACTIVE).count(),
            "users": active_users_count(),
        }
        return {
            key: {
                "used": used[key],
                "max": lim[key],
                "plan": {
                    "branches": plan.max_branches,
                    "devices": plan.max_devices,
                    "users": plan.max_users,
                }[key],
                "extra": getattr(s, f"extra_{key}"),
                "addon": getattr(s, f"addon_{key}"),
            }
            for key in ("branches", "devices", "users")
        }


def grant_support(
    *, tenant: Tenant, ticket_ref: str, reason: str, hours: int, by_name: str
) -> SupportGrant:
    """المالك يمنح وصول دعم مقيّداً بتذكرة ونطاق زمني وسبب — يُسجَّل في تدقيقه."""
    now = timezone.now()
    return SupportGrant.objects.create(
        tenant=tenant,
        ticket_ref=ticket_ref[:40],
        reason=reason[:300],
        hours=max(1, min(hours, 168)),
        granted_by_name=by_name,
        expires_at=now + timedelta(hours=max(1, min(hours, 168))),
    )
