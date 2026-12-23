"""حدود المحاولات: دخول الاسم وكلمة السر (م١٧)، ورسائل التحقق (م٩)، والذاكرة المشتركة (م٢١)."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from django.core.cache import cache
from django.db import connection
from django.test import Client, override_settings

from conftest import TwoTenants
from core import ratelimit
from core.auth import verify
from core.auth.views import LOGIN_FAILURES
from core.models import User, VerificationCode
from core.tenancy import platform_context

pytestmark = pytest.mark.django_db(transaction=True)

SHARED = {
    "default": {
        "BACKEND": "django.core.cache.backends.db.DatabaseCache",
        "LOCATION": "sting_cache",
    }
}


@pytest.fixture(autouse=True)
def _clean() -> Iterator[None]:
    cache.clear()
    yield
    cache.clear()


def _post(path: str, body: dict[str, Any]) -> Any:
    return Client().post(path, body, content_type="application/json")


def test_login_stops_guessing_even_with_the_right_password(two_tenants: TwoTenants) -> None:
    with platform_context():
        User.objects.create_user(
            tenant=two_tenants.a,
            username="u1",
            display_name="u1",
            password="right-pass-1",  # noqa: S106
        )
    body = {"tenant_id": str(two_tenants.a.id), "username": "u1", "password": "wrong"}
    for _ in range(LOGIN_FAILURES):
        assert _post("/api/auth/login", body).status_code == 401
    r = _post("/api/auth/login", {**body, "password": "right-pass-1"})
    assert r.status_code == 429 and int(r["Retry-After"]) > 0
    # حساب آخر لا يتأثر
    assert _post("/api/auth/login", {**body, "username": "u2"}).status_code == 401


@override_settings(STING_CODES_PER_ADDRESS_PER_HOUR=2)
def test_code_requests_are_capped_per_address() -> None:
    codes = [
        _post(
            "/api/auth/verify/request",
            {"identifier": f"{uuid.uuid4().hex[:8]}@x.example", "purpose": "recover"},
        ).status_code
        for _ in range(3)
    ]
    assert codes == [202, 202, 429]


@override_settings(STING_PHONE_CODES_PER_DAY=2)
def test_phone_codes_have_a_daily_ceiling_and_email_does_not() -> None:
    for n in (1, 2):
        verify.request_code(f"+24991234560{n}", "recover")
    with pytest.raises(verify.ResendLimit):
        verify.request_code("+249912345603", "recover")
    verify.request_code("a@x.example", "recover")


def test_provider_is_called_outside_the_transaction(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[bool] = []

    class Slow:
        def send(self, identifier: str, code: str) -> None:
            seen.append(connection.in_atomic_block)
            raise verify.SendFailed

    monkeypatch.setattr(verify, "sender", lambda: Slow())
    for failures in (1, 2):
        with pytest.raises(verify.SendUnavailable) as e:
            verify.request_code("b@x.example", "recover")
        assert e.value.failures == failures
    assert seen == [False, False]
    with platform_context():
        # الفشل لا يترك رمزاً صالحاً ولا سجلاً مكرراً
        (row,) = VerificationCode.unscoped.filter(identifier="b@x.example")
        assert (row.sends, row.send_failures) == (0, 2)


@override_settings(CACHES=SHARED)
def test_shared_cache_table_works_for_the_app_role() -> None:
    with connection.cursor() as cur:
        cur.execute("SET ROLE sting_app")
    try:
        assert [ratelimit.hit("t", "x", 60) for _ in range(3)] == [1, 2, 3]
        assert ratelimit.count("t", "x") == 3
        ratelimit.clear("t", "x")
        assert ratelimit.count("t", "x") == 0
    finally:
        with connection.cursor() as cur:
            cur.execute("RESET ROLE")


def test_client_error_is_one_bounded_log_line(caplog: pytest.LogCaptureFixture) -> None:
    body = {"app": "web", "path": "/pos", "message": "x\nERROR fake line", "stack": "s" * 9999}
    codes = {_post("/api/public/client-error", body).status_code for _ in range(32)}
    assert codes == {204}
    lines = [r.getMessage() for r in caplog.records if r.name == "vezano.client"]
    assert len(lines) == 30  # الحدّ لكل عنوان في الساعة
    assert "\n" not in lines[0] and "fake line" in lines[0] and len(lines[0]) < 2700
