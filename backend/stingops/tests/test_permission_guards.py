"""مراجعة صلاحيات المشغّلين 2026-12-27: كل مسار منصة وراء الحراسة الموحّدة، وكلمة مرور المدير لا
تتغيّر بلا الحالية، وتغييرها يُسقط الجلسات الأخرى، ومن لا ملف له «دعم»، والموافق الثاني مدير فعّال،
ومراجع الاعتراض يُقارن بالحساب، وأفعال «الدعم» في سجل التدقيق."""

from __future__ import annotations

import re
import uuid
from typing import Any

import pytest
from django.core.cache import cache
from django.test import Client
from django.urls import URLPattern, URLResolver, get_resolver
from django.utils import timezone

from core.auth.accounts import create_account
from core.auth.tokens import issue_session_tokens
from core.models import User
from core.tenancy import platform_context, tenant_context
from core.tests.test_org import _h, _post, ctx  # noqa: F401
from stingops import roles
from stingops.models import OperatorAccessLog, OperatorProfile
from stingops.services import ensure_operator

pytestmark = pytest.mark.django_db(transaction=True)

PASSWORD = "pass-long-2026"  # noqa: S105
#: بلا جلسة أصلاً: الدخول والاستئناف والخروج
SESSION_ROUTES = {"api/platform/login", "api/platform/resume", "api/platform/logout"}


def _operator(
    name: str, role: str | None, *, display: str = "", must: bool = False, active: bool = True
) -> tuple[User, dict[str, str]]:
    with platform_context():
        account = create_account(f"{name}@ops.example", PASSWORD, name)
        user = User.unscoped.create(
            tenant=None,
            username=name,
            display_name=display or name,
            is_platform_staff=True,
            account=account,
            is_active=active,
        )
        if role is not None:
            ensure_operator(user, role)
            OperatorProfile.objects.filter(user=user).update(must_change_password=must)
        _s, refresh = issue_session_tokens(user)
    return user, {"Authorization": f"Bearer {refresh.access_token}"}


def _platform_routes() -> list[tuple[str, Any]]:
    out: list[tuple[str, Any]] = []

    def walk(patterns: list[Any], prefix: str) -> None:
        for p in patterns:
            route = prefix + str(p.pattern)
            if isinstance(p, URLResolver):
                walk(p.url_patterns, route)
            elif isinstance(p, URLPattern) and route.startswith("api/platform/"):
                out.append((route, getattr(p.callback, "cls", None)))

    walk(get_resolver().url_patterns, "")
    return [r for r in out if r[0] not in SESSION_ROUTES]


def _fill(route: str) -> str:
    route = re.sub(r"<uuid:[^>]+>", str(uuid.uuid4()), route)
    return "/" + re.sub(r"<[^>]+>", "zzz", route)


def test_every_platform_route_is_guarded(ctx: dict[str, Any]) -> None:  # noqa: F811
    """مسار منصة جديد لا يمرّ بـ`roles.check_request` يسقط هنا: كذلك بقي مساران قديمان خارجها."""
    c = Client()
    _, temp = _operator("temp", "admin", must=True)
    _, support = _operator("sup", "support")
    owner = _h(ctx["tokens"]["owner"])
    routes = _platform_routes()
    assert len(routes) > 30
    for route, cls in routes:
        url = _fill(route)
        for method in ("get", "post", "put", "patch", "delete"):
            if not hasattr(cls, method):
                continue

            def call(headers: dict[str, str], url: str = url, method: str = method) -> Any:
                if method == "get":
                    return c.get(url, headers=headers)
                return getattr(c, method)(url, {}, content_type="application/json", headers=headers)

            where = f"{method} {route}"
            assert call({}).status_code == 401, where
            assert call(owner).status_code == 403, where
            if url == roles.PASSWORD_CHANGE_PATH:
                continue
            r = call(temp)
            assert (r.status_code, r.json()["detail"]) == (403, "password_change_required"), where
            if method != "get" and not url.startswith(roles.SUPPORT_WRITE_PREFIXES):
                r = call(support)
                assert (r.status_code, r.json()["detail"]) == (403, "admin_required"), where


def test_own_password_needs_the_current_one(ctx: dict[str, Any]) -> None:  # noqa: F811
    cache.clear()
    c = Client()
    user, h = _operator("pw", "admin")
    with platform_context():
        _s, other = issue_session_tokens(user)
    other_h = {"Authorization": f"Bearer {other.access_token}"}
    # لا التفاف بـ«إعادة التعيين» على حسابه هو
    r = _post(
        c, h, f"/api/platform/operators/{user.id}/reset_password", {"password": "stolen-pass-26"}
    )
    assert r.status_code == 409 and r.json()["detail"] == "self_password"
    # التغيير يُبقي هذه الجلسة ويُسقط الأخرى
    url = "/api/platform/me/password"
    assert _post(c, h, url, {"current": PASSWORD, "new": "own-pass-2026-b"}).status_code == 200
    assert c.get("/api/platform/overview", headers=h).status_code == 200
    assert c.get("/api/platform/overview", headers=other_h).status_code == 401
    # تخمين الحالية: خمس محاولات ثم انتظار، ولو كانت السادسة صحيحة
    for i in range(5):
        r = _post(c, h, url, {"current": f"guess-{i}", "new": "own-pass-2026-c"})
        assert r.status_code == 400 and r.json()["detail"] == "invalid_current_password"
    r = _post(c, h, url, {"current": "own-pass-2026-b", "new": "own-pass-2026-c"})
    assert r.status_code == 429 and r.json()["detail"] == "retry_after"
    assert int(r.headers["Retry-After"]) == r.json()["retry_after_seconds"] > 0
    cache.clear()


def test_operator_without_profile_stays_support_after_login() -> None:
    c = Client()
    _user, h = _operator("bare", None)
    r = _post(c, h, "/api/platform/flags", {})
    assert r.status_code == 403 and r.json()["detail"] == "admin_required"
    r = _post(c, {}, "/api/platform/login", {"email": "bare@ops.example", "password": PASSWORD})
    assert r.status_code == 200 and r.json()["role"] == "support"


def test_second_approver_is_an_active_admin() -> None:
    from stingops.health import record_backup

    c = Client()
    _, h = _operator("boss", "admin")
    _operator("gone", "admin", active=False)
    _operator("helper", "support")
    _operator("peer", "admin")
    b = record_backup(kind="nightly", taken_at=timezone.now(), size_bytes=1, status="ok")
    for name, refused in (("gone", True), ("helper", True), ("boss", True), ("peer", False)):
        r = _post(c, h, f"/api/platform/backups/{b.id}/live", {"second_approver": name})
        assert ("موافقة مشغّل ثانٍ" in r.json()["extra"]["missing"]) is refused, name


def test_appeal_reviewer_is_compared_by_account(ctx: dict[str, Any]) -> None:  # noqa: F811
    from market.models import MarketOffer

    first, h1 = _operator("rev1", "admin", display="محمد أحمد")
    _, h2 = _operator("rev2", "admin", display="محمد أحمد")
    c, tenant = Client(), ctx["tenant"]

    def suspended(by: uuid.UUID | None) -> str:
        with tenant_context(tenant.id):
            offer = MarketOffer.objects.create(
                tenant=tenant,
                public_name="سكر",
                suspended_at=timezone.now(),
                suspended_by_name="محمد أحمد",
                suspended_by_operator=by,
                appeal_status="open",
            )
        return f"/api/platform/appeals/{tenant.id}/{offer.id}/decide"

    url = suspended(first.id)
    r = _post(c, h1, url, {"decision": "uphold"})
    assert r.status_code == 409 and r.json()["detail"] == "same_reviewer"
    assert _post(c, h2, url, {"decision": "uphold"}).status_code == 200
    # تعليق سبق الحقل: الاسم هو ما نملك، فيبقى الأشدّ
    assert _post(c, h2, suspended(None), {"decision": "uphold"}).status_code == 409


def test_support_actions_reach_the_audit_log(ctx: dict[str, Any]) -> None:  # noqa: F811
    from sync.models import Feedback, SupportReport

    c, tenant, owner = Client(), ctx["tenant"], ctx["users"]["owner"]
    user, h = _operator("sup", "support")
    with tenant_context(tenant.id):
        f = Feedback.objects.create(
            tenant=tenant,
            reference="FB-1",
            client_id=uuid.uuid4(),
            kind="suggestion",
            text="نص",
            user=owner.id,
            attachment="data:image/png;base64,AAAA",
            attachment_name="s.png",
        )
        rep = SupportReport.objects.create(
            tenant=tenant,
            reference="SR-1",
            device=uuid.uuid4(),
            user=owner.id,
            payload={"app_version": "1", "errors": []},
        )
    base = f"/api/platform/feedback/{tenant.id}/{f.id}"
    assert c.get(f"{base}/attachment", headers=h).status_code == 200
    assert _post(c, h, base, {"status": "studying", "reply": "شكراً"}).status_code == 200
    r = _post(c, h, f"/api/platform/messages/{rep.id}/handle", {"note": "تم"})
    assert r.status_code == 200
    with platform_context():
        rows = OperatorAccessLog.objects.filter(operator=user).order_by("at")
        assert [(x.action, x.tenant_id) for x in rows] == [
            ("feedback_attachment_viewed", tenant.id),
            ("feedback_updated", tenant.id),
            ("message_handled", tenant.id),
        ]
    entries = c.get("/api/platform/audit?category=ops", headers=h).json()["entries"]
    assert len(entries) == 3 and all(e["action_label"] != e["action"] for e in entries)
