"""PLT-01/PLT-02 — واجهات المشغّل: دخول منفصل بتحقّق ثنائي، وقائمة المستأجرين بحدود وصول."""

from __future__ import annotations

import logging
import uuid
from typing import Any

from django.utils import timezone
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import status
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from core import home, ratelimit
from core.auth.tokens import OPERATOR_SESSION_HOURS as _OPERATOR_SESSION_HOURS
from core.auth.tokens import AuthContext
from core.models import Tenant, User
from core.public_views import client_ip
from core.tenancy import platform_context, tenant_context
from stingops import roles, services
from stingops.followup import annotate_followup
from stingops.models import OperatorAccessLog
from stingops.paging import PAGE_PARAMS, paginate


def _operator(request: Request) -> AuthContext | None:
    auth = request.auth
    if not isinstance(auth, AuthContext) or not auth.user.is_platform_staff:
        return None
    # 0005 §١١٨ — «الدعم» يقرأ ولا يغيّر (403 admin_required)
    roles.check_request(request, auth.user)
    return auth


log = logging.getLogger(__name__)

# محاولات فاشلة من عنوان واحد قبل الإيقاف المؤقت — أوسع من قفل الحساب (5) لأن العنوان قد يجمع مشغّلين
LOGIN_IP_FAILURES = 20
LOGIN_IP_WINDOW_SECONDS = 15 * 60


def _login_wait(seconds: int) -> Response:
    return Response(
        {"detail": "retry_after", "retry_after_seconds": seconds},
        status=status.HTTP_429_TOO_MANY_REQUESTS,
        headers={"Retry-After": str(seconds)},
    )


def _log(operator: User, action: str, *, tenant_id: Any = None, detail: str = "") -> None:
    """أثر فعل مشغّل في السجل الذي تعرضه PLT-19 — لما لا يسجّله منطقه بنفسه."""
    with platform_context():
        OperatorAccessLog.objects.create(
            operator=operator, tenant_id=tenant_id, action=action, detail=detail[:300]
        )


class OperatorLoginView(APIView):
    """PLT-01: بريد المشغّل وكلمة المرور والرمز الثنائي — لا دخول بنصف تحقّق."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 429: None})
    def post(self, request: Request) -> Response:
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        # تخمين من عنوان واحد على حسابات كثيرة: قفل الحساب لا يراه، فحدّ لكل عنوان (ج٤)
        ip = client_ip(request)
        if ratelimit.count("operator_login_ip", ip) >= LOGIN_IP_FAILURES:
            return _login_wait(LOGIN_IP_WINDOW_SECONDS)
        try:
            out = services.login(
                email=str(body.get("email") or ""),
                password=str(body.get("password") or ""),
                otp=str(body.get("otp") or ""),
                user_agent=str(request.headers.get("User-Agent", ""))[:300],
            )
        except services.OperatorLoginRejected as e:
            # «حساب متجر» بيانات صحيحة لا تخمين — لا يُحسب على العنوان
            if e.code != "tenant_account":
                ratelimit.hit("operator_login_ip", ip, LOGIN_IP_WINDOW_SECONDS)
            log.warning("operator login rejected: %s", e.code)
            if e.retry_after_seconds:
                return _login_wait(e.retry_after_seconds)
            return Response({"detail": e.code}, status=e.status)
        response = Response(_operator_payload(out))
        _set_operator_cookie(response, out.refresh)
        return response


# ------------------------------------------------------------------ 0005 §١٦٨ بقاء جلسة المشغّل
#
# كانت جلسة المشغّل في الذاكرة وحدها (PLT-01) فكان كل رابط مباشر أو تحديث يعيد إلى الدخول (فحص
# 2026-10-17 VP01). بقرار المالك: Cookie `HttpOnly` بمسار `/api/platform/` مثل تطبيق المتاجر (§١٢١)،
# بسقف ثماني ساعات من الدخول لا يُمدَّد بالاستئناف، وكل استئناف وخروج يُدقَّق.

OPERATOR_COOKIE = "sting_op_rt"
OPERATOR_COOKIE_PATH = "/api/platform/"
OPERATOR_SESSION_HOURS = _OPERATOR_SESSION_HOURS


def _operator_payload(out: services.OperatorLogin) -> dict[str, Any]:
    return {
        "access": out.access,
        "refresh": out.refresh,
        "session_id": out.session_id,
        "display_name": out.display_name,
        "role": out.role,
        "must_change_password": out.must_change_password,
    }


def _set_operator_cookie(response: Response, raw_refresh: str, max_age: int | None = None) -> None:
    from django.conf import settings

    response.set_cookie(
        OPERATOR_COOKIE,
        raw_refresh,
        max_age=max_age if max_age is not None else OPERATOR_SESSION_HOURS * 3600,
        path=OPERATOR_COOKIE_PATH,
        secure=not settings.DEBUG,
        httponly=True,
        samesite="Strict",
    )


def _clear_operator_cookie(response: Response) -> None:
    response.delete_cookie(OPERATOR_COOKIE, path=OPERATOR_COOKIE_PATH, samesite="Strict")


class OperatorResumeView(APIView):
    """يستأنف جلسة المشغّل من الـCookie: تجديد مدوّر، وسقف ثماني ساعات من الدخول الأصلي."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(request=None, responses={200: None, 401: None})
    def post(self, request: Request) -> Response:
        from rest_framework.exceptions import AuthenticationFailed
        from rest_framework_simplejwt.exceptions import TokenError

        from core.auth.tokens import rotate_refresh
        from core.models import Session, User

        raw = request.COOKIES.get(OPERATOR_COOKIE, "")
        if not raw:
            return Response({"detail": "not_remembered"}, status=status.HTTP_401_UNAUTHORIZED)

        def reject(code: str) -> Response:
            response = Response({"detail": code}, status=status.HTTP_401_UNAUTHORIZED)
            _clear_operator_cookie(response)
            return response

        try:
            new = rotate_refresh(raw)
        except AuthenticationFailed as e:
            expired = str(e.detail) == "session_expired"
            return reject("session_expired" if expired else "token_invalid")
        except TokenError:
            return reject("token_invalid")
        with platform_context():
            session = Session.unscoped.filter(id=str(new["sid"])).first()
            user = User.unscoped.filter(id=new["user_id"]).first()
            if (
                session is None
                or user is None
                or not user.is_platform_staff
                or user.tenant_id is not None
            ):
                return reject("operator_required")
            age = timezone.now() - session.created_at
            remaining = OPERATOR_SESSION_HOURS * 3600 - int(age.total_seconds())
            if remaining <= 0:
                session.revoked_at = timezone.now()
                session.save(update_fields=["revoked_at"])
                return reject("session_expired")
            prof = services.ensure_operator(user)
            OperatorAccessLog.objects.create(operator=user, action="resume")
            out = services.OperatorLogin(
                access=str(new.access_token),
                refresh=str(new),
                session_id=str(session.id),
                display_name=user.display_name,
                role=roles.role_of(user),
                must_change_password=prof.must_change_password,
            )
        response = Response(_operator_payload(out))
        _set_operator_cookie(response, out.refresh, max_age=remaining)
        return response


class OperatorLogoutView(APIView):
    """خروج المشغّل: يُلغى الجلسة في الخادم (كان المسح في الذاكرة وحدها) ويُمسح الـCookie."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(request=None, responses={204: None})
    def post(self, request: Request) -> Response:
        from rest_framework_simplejwt.exceptions import TokenError
        from rest_framework_simplejwt.tokens import RefreshToken

        from core.models import Session, User

        raw = request.COOKIES.get(OPERATOR_COOKIE, "")
        if raw:
            try:
                token = RefreshToken(raw)  # type: ignore[arg-type]
                with platform_context():
                    session = Session.unscoped.filter(id=str(token.get("sid", ""))).first()
                    user = User.unscoped.filter(id=token.get("user_id")).first()
                    if session is not None and session.revoked_at is None:
                        session.revoked_at = timezone.now()
                        session.save(update_fields=["revoked_at"])
                    if user is not None and user.is_platform_staff:
                        OperatorAccessLog.objects.create(operator=user, action="logout")
                    token.blacklist()
            except TokenError:
                pass
        response = Response(status=status.HTTP_204_NO_CONTENT)
        _clear_operator_cookie(response)
        return response


class OperatorPasswordView(APIView):
    """تغيير المشغّل كلمة مروره — الشاشة الوحيدة المتاحة قبل تغيير كلمة مؤقتة (0005 §١٣٨)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 429: None})
    def post(self, request: Request) -> Response:
        from stingops import operators

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            operators.change_own_password(
                user=auth.user,
                session=auth.session,
                current=str(body.get("current") or ""),
                new=str(body.get("new") or ""),
            )
        except operators.OperatorOpRejected as e:
            if e.status == status.HTTP_429_TOO_MANY_REQUESTS:
                return _login_wait(operators.PASSWORD_WINDOW_SECONDS)
            return Response({"detail": e.code}, status=e.status)
        return Response({"ok": True})


class OperatorTenantsView(APIView):
    """PLT-02: المستأجرون — الاستحقاق والحالة التقنية ووصول الدعم؛ لا عمود للمبيعات ولن يوجد."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("q", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("filter", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        payload = services.tenants_payload(
            q=str(request.query_params.get("q", "")),
            filter_code=str(request.query_params.get("filter", "all")),
        )
        page = paginate(payload, "tenants", request)
        with platform_context():
            annotate_followup(page["tenants"], timezone.now())
        return Response(page)


class OperatorTenantDirectoryView(APIView):
    """PLT-20: جدول المستأجرين — الدولة التي يعمل منها كل حساب وأجهزته وفروعه ومستخدموه (0005 §٢٢٩).
    حقول تشغيل لا دفاتر: لا مبيعات ولا عملاء ولا أصناف."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("q", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("country", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("sort", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("dir", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        qp = request.query_params

        def _int(key: str, default: int) -> int:
            try:
                return int(str(qp.get(key) or default))
            except ValueError:
                return default

        return Response(
            services.directory_payload(
                q=str(qp.get("q", "")),
                country=str(qp.get("country", "")),
                sort=str(qp.get("sort", "created")),
                desc=str(qp.get("dir", "desc")) != "asc",
                page=_int("page", 1),
                page_size=_int("page_size", 25),
            )
        )


class OperatorTenantDetailView(APIView):
    """PLT-02/detail: تفاصيل الاستحقاق — كل فتح يُدقَّق."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None, 404: None})
    def get(self, request: Request, tenant_id: uuid.UUID) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        d = services.tenant_detail(operator=auth.user, tenant_id=tenant_id)
        if d is None:
            return Response({"detail": "not_found"}, status=404)
        return Response({"tenant": d})


class OperatorSubscriptionView(APIView):
    """PLT-13: تصرّف المشغّل في اشتراك مستأجر — تمديد/تغيير باقة/إيقاف/استئناف/ملاحظة بسبب مسجَّل."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, tenant_id: uuid.UUID) -> Response:
        from stingops import subscriptions as sub_ops

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        with platform_context():
            tenant = Tenant.unscoped.filter(id=tenant_id).first()
        if tenant is None:
            return Response({"detail": "not_found"}, status=404)
        action = str(body.get("action") or "")
        try:
            result = sub_ops.apply(tenant, action=action, body=body, by_name=auth.user.display_name)
        except sub_ops.SubscriptionOpRejected as e:
            return Response({"detail": e.code}, status=e.status)
        with platform_context():
            OperatorAccessLog.objects.create(
                operator=auth.user,
                tenant=tenant,
                action=f"subscription.{action}",
                detail=str(body.get("reason") or "")[:200],
            )
        d = services.tenant_detail(operator=auth.user, tenant_id=tenant_id)
        return Response({"result": result, "tenant": d})


class SupportGrantView(APIView):
    """المالك يمنح وصول دعم مقيّداً بتذكرة ونطاق زمني وسبب (ACC-60)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={201: None, 400: None, 403: None})
    def post(self, request: Request) -> Response:
        auth = request.auth
        if not isinstance(auth, AuthContext) or auth.tenant_id is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        with tenant_context(auth.tenant_id):
            v = home.viewer_for(auth.user, auth.device)
            if not v.is_owner:
                return Response({"detail": "owner_required"}, status=status.HTTP_403_FORBIDDEN)
        ticket = str(body.get("ticket_ref") or "").strip()
        reason = str(body.get("reason") or "").strip()
        if not ticket or not reason:
            return Response({"detail": "ticket_and_reason_required"}, status=400)
        with platform_context():
            tenant = Tenant.unscoped.get(id=auth.tenant_id)
            g = services.grant_support(
                tenant=tenant,
                ticket_ref=ticket,
                reason=reason,
                hours=int(body.get("hours") or 48),
                by_name=auth.user.display_name,
            )
        from core import audit

        with tenant_context(auth.tenant_id):
            audit.record(
                kind="support.access_granted",
                title=f"وصول دعم مقيّد — تذكرة {g.ticket_ref}",
                actor=auth.user,
                detail=f"{g.hours} ساعة · {g.reason}",
            )
        return Response(
            {
                "grant": {
                    "ticket_ref": g.ticket_ref,
                    "hours": g.hours,
                    "expires_at": g.expires_at.isoformat().replace("+00:00", "Z"),
                }
            },
            status=201,
        )


# ------------------------------------------------------------------ PLT-03 / PLT-04

from stingops import review as review_svc  # noqa: E402


def _reject(e: review_svc.ReviewRejected) -> Response:
    return Response({"detail": e.code, "extra": e.extra}, status=e.status)


class OperatorProofsView(APIView):
    """PLT-03: إيصالات بانتظار المراجعة عبر المستأجرين (`?status=`)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("status", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(
            paginate(
                review_svc.proofs_payload(
                    viewer=auth.user, status=str(request.query_params.get("status", "pending"))
                ),
                "proofs",
                request,
            )
        )


class OperatorProofActionView(APIView):
    """PLT-03: `open` (يحجز 15 دقيقة) / `image` / `handover` / `approve` / `reject {reason}`."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(
        self, request: Request, tenant_id: uuid.UUID, proof_id: uuid.UUID, action: str
    ) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            if action == "open":
                out = review_svc.open_proof(
                    viewer=auth.user, tenant_id=tenant_id, proof_id=proof_id
                )
            elif action == "image":
                out = review_svc.proof_image(
                    viewer=auth.user, tenant_id=tenant_id, proof_id=proof_id
                )
            elif action == "handover":
                out = review_svc.request_handover(
                    viewer=auth.user, tenant_id=tenant_id, proof_id=proof_id
                )
            elif action in {"approve", "reject"}:
                out = review_svc.review(
                    viewer=auth.user,
                    tenant_id=tenant_id,
                    proof_id=proof_id,
                    approve=action == "approve",
                    reason=str(body.get("reason") or ""),
                )
            else:
                return Response({"detail": "not_found"}, status=404)
        except review_svc.ReviewRejected as e:
            return _reject(e)
        return Response({"proof": out} if action != "image" else out)


class OperatorAnnouncementsView(APIView):
    """PLT-04: الإعلانات؛ `POST` يحفظ مسودة (لا يجدول)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(review_svc.announcements_payload())

    @extend_schema(request=None, responses={200: None, 400: None, 403: None})
    def post(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            a = review_svc.save_announcement(viewer=auth.user, body=body)
        except review_svc.ReviewRejected as e:
            return _reject(e)
        return Response({"announcement": review_svc.announcement_payload(a)})


class OperatorAudiencePreviewView(APIView):
    """PLT-04: الجمهور المتأثّر قبل الجدولة — `{audience, body, kind}`."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 403: None})
    def post(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        return Response(
            review_svc.audience_preview(
                audience=str(body.get("audience") or "market"),
                body=str(body.get("body") or ""),
                kind=str(body.get("kind") or "maintenance"),
                audience_value=str(body.get("audience_value") or ""),
            )
        )


class OperatorAnnouncementActionView(APIView):
    """PLT-04: `schedule` / `cancel`."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, announcement_id: uuid.UUID, action: str) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        try:
            if action == "schedule":
                a = review_svc.schedule_announcement(
                    viewer=auth.user, announcement_id=announcement_id
                )
            elif action == "cancel":
                a = review_svc.cancel_announcement(
                    viewer=auth.user, announcement_id=announcement_id
                )
            else:
                return Response({"detail": "not_found"}, status=404)
        except review_svc.ReviewRejected as e:
            return _reject(e)
        return Response({"announcement": review_svc.announcement_payload(a)})


# ------------------------------------------------------------------ PLT-05/PLT-06 (T3.20)
from stingops import ops as ops_svc  # noqa: E402


class OperatorOutboundView(APIView):
    """PLT-05: لوحة الإرسال — قنوات وحصص وطابور دون كشف مفاتيح أو أسرار مزوّدين."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(ops_svc.outbound_payload())


class OperatorChannelStateView(APIView):
    """PLT-05: إعلان تعطّل/عودة قناة (`{state: up|down, note}`) — يُسجَّل باسم من نفّذه."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None})
    def post(self, request: Request, key: str) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(
                ops_svc.set_channel_state(
                    viewer=auth.user,
                    key=key,
                    state=str(body.get("state") or ""),
                    note=str(body.get("note") or ""),
                )
            )
        except review_svc.ReviewRejected as e:
            return _reject(e)


class OperatorVerificationsView(APIView):
    """PLT-06: طلبات تحقق منشآت السوق — الأقدم أولاً ومتوسط المراجعة كمقياس."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(parameters=PAGE_PARAMS, responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(paginate(ops_svc.verifications_payload(), "requests", request))


class OperatorVerificationActionView(APIView):
    """PLT-06: `document` (مشاهدة مسجَّلة) / `decide` (`{decision, reasons?}`)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None})
    def post(self, request: Request, tenant_id: uuid.UUID, action: str) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        raw = body.get("reasons")
        reasons = {str(k): str(v) for k, v in raw.items()} if isinstance(raw, dict) else None
        try:
            if action == "document":
                return Response(
                    ops_svc.verification_document(viewer=auth.user, tenant_id=tenant_id)
                )
            if action == "decide":
                return Response(
                    ops_svc.decide_verification(
                        viewer=auth.user,
                        tenant_id=tenant_id,
                        decision=str(body.get("decision") or ""),
                        reasons=reasons,
                    )
                )
            return Response({"detail": "not_found"}, status=404)
        except review_svc.ReviewRejected as e:
            return _reject(e)


# ------------------------------------------------------------------ PLT-07/PLT-08 (T3.21)
from stingops import moderation as mod_svc  # noqa: E402


class OperatorReportsView(APIView):
    """PLT-07: البلاغات (`?status=under_review|all`) والاعتراضات المفتوحة وقائمة الأسباب."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("status", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(
            paginate(
                mod_svc.reports_payload(
                    status=str(request.query_params.get("status") or "under_review")
                ),
                "reports",
                request,
            )
        )


class OperatorReportActionView(APIView):
    """PLT-07: `decide` (`{decision: suspend|close|ledger, reason_code, reason_text}`)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, tenant_id: uuid.UUID, report_id: uuid.UUID) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(
                {
                    "report": mod_svc.decide_report(
                        viewer=auth.user,
                        tenant_id=tenant_id,
                        report_id=report_id,
                        decision=str(body.get("decision") or ""),
                        reason_code=str(body.get("reason_code") or ""),
                        reason_text=str(body.get("reason_text") or ""),
                    )
                }
            )
        except review_svc.ReviewRejected as e:
            return _reject(e)


class OperatorAppealActionView(APIView):
    """PLT-07: حسم الاعتراض (`{decision: uphold|reverse, note}`) — بمراجِع غير من علّق."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, tenant_id: uuid.UUID, offer_id: uuid.UUID) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(
                {
                    "appeal": mod_svc.decide_appeal(
                        viewer=auth.user,
                        tenant_id=tenant_id,
                        offer_id=offer_id,
                        decision=str(body.get("decision") or ""),
                        note=str(body.get("note") or ""),
                    )
                }
            )
        except review_svc.ReviewRejected as e:
            return _reject(e)


class OperatorDisputesView(APIView):
    """PLT-08: الخلافات المفتوحة بزمن الاستجابة المتبقّي وحدّ التدخّل."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(parameters=PAGE_PARAMS, responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(paginate(mod_svc.disputes_payload(), "disputes", request))


class OperatorDisputeActionView(APIView):
    """PLT-08: `suggest` (`{note}`) / `refer` — لا تحريك رصيد."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(
        self, request: Request, tenant_id: uuid.UUID, dispute_id: uuid.UUID, action: str
    ) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            if action == "suggest":
                row = mod_svc.suggest_path(
                    viewer=auth.user,
                    tenant_id=tenant_id,
                    dispute_id=dispute_id,
                    note=str(body.get("note") or ""),
                )
            elif action == "refer":
                row = mod_svc.refer_external(
                    viewer=auth.user, tenant_id=tenant_id, dispute_id=dispute_id
                )
            else:
                return Response({"detail": "not_found"}, status=404)
        except review_svc.ReviewRejected as e:
            return _reject(e)
        return Response({"dispute": row})


# ------------------------------------------------------------------ PLT-09/PLT-10 (T3.22)
from stingops import audit as audit_svc  # noqa: E402
from stingops import health as health_svc  # noqa: E402


class OperatorHealthView(APIView):
    """PLT-09: مؤشرات حيّة لا مخزّنة — عدّادات وأطوار وأزمنة، لا محتوى معاملة."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(health_svc.health_payload())


class OperatorAuditView(APIView):
    """فحص 2026-10-17 VP13: سجل تدقيق المشغّلين — `?operator=&category=&tenant=&before=`."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        q = request.query_params
        return Response(
            audit_svc.audit_payload(
                {k: str(q.get(k, "")) for k in ("operator", "category", "tenant", "before")}
            )
        )


class OperatorBackupsView(APIView):
    """PLT-10: النسخ الخادمية وتجارب الاستعادة — RPO/RTO المحقَّقان من آخر تجربة."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(health_svc.backups_payload())


class OperatorBackupActionView(APIView):
    """PLT-10: `drill` (تجربة معزولة) / `live` (`{environment, second_approver}`) — يُسجَّل لا يُنفَّذ."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None})
    def post(self, request: Request, backup_id: uuid.UUID, action: str) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            if action == "drill":
                return Response(
                    health_svc.run_isolated_drill(viewer=auth.user, backup_id=backup_id)
                )
            if action == "live":
                return Response(
                    health_svc.request_live_restore(
                        viewer=auth.user,
                        backup_id=backup_id,
                        environment=str(body.get("environment") or ""),
                        second_approver=str(body.get("second_approver") or ""),
                    ),
                    status=202,
                )
            return Response({"detail": "not_found"}, status=404)
        except review_svc.ReviewRejected as e:
            return _reject(e)


# ------------------------------------------------------------------ PLT-11/PLT-12 (T3.23)
from stingops import growth as growth_svc  # noqa: E402


class OperatorM0View(APIView):
    """PLT-11: التجميع الشهري بختمه الزمني (`?month=YYYY-MM`)؛ `POST` يحسبه الآن."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[OpenApiParameter("month", str, OpenApiParameter.QUERY, required=False)],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        month = str(request.query_params.get("month") or timezone.localdate().strftime("%Y-%m"))
        return Response(growth_svc.m0_payload(month=month))

    @extend_schema(request=None, responses={200: None, 403: None})
    def post(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        month = str(body.get("month") or timezone.localdate().strftime("%Y-%m"))
        growth_svc.compute_m0(month=month, viewer=auth.user)
        return Response(growth_svc.m0_payload(month=month))


class OperatorEntitlementsView(APIView):
    """PLT-12: استحقاقات الباقات وأعلام التشغيل؛ `POST` يغيّر استحقاقاً على مستوى الباقة."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(growth_svc.entitlements_payload())

    @extend_schema(request=None, responses={200: None, 400: None, 403: None})
    def post(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(growth_svc.set_entitlement(viewer=auth.user, body=body))
        except review_svc.ReviewRejected as e:
            return _reject(e)


class OperatorFlagsView(APIView):
    """PLT-12: علم تشغيل بنطاق صريح — `{key, scope_kind: plan|env, scope, enabled, note}`."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None})
    def post(self, request: Request) -> Response:
        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(growth_svc.set_flag(viewer=auth.user, body=body))
        except review_svc.ReviewRejected as e:
            return _reject(e)


# ------------------------------------------------------------------ PLT-14 طلبات الجولة


class OperatorDemoRequestsView(APIView):
    """PLT-14: طلبات الجولة من الهبوط بحالتها — لا إرسال آلي (G-02)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("status", str, OpenApiParameter.QUERY),
            OpenApiParameter("tenants", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        from stingops import demo

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        if "tenants" in request.query_params:
            # 0005 §١٣٨ — منتقي المنشأة لربط طلب «تحوّل»
            return Response(
                {"tenants": demo.tenant_choices(str(request.query_params.get("tenants") or ""))}
            )
        return Response(
            paginate(
                demo.payload(status_filter=str(request.query_params.get("status") or "open")),
                "requests",
                request,
            )
        )


class OperatorDemoRequestActionView(APIView):
    """PLT-14: تغيير حالة طلب جولة و/أو ملاحظة — باسم المشغّل ووقته."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, request_id: uuid.UUID) -> Response:
        from stingops import demo

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            row = demo.update(
                request_id,
                status=str(body.get("status") or ""),
                note=str(body.get("note") or ""),
                by_name=auth.user.display_name,
                tenant_id=str(body.get("tenant_id") or ""),
                comment=str(body.get("comment") or ""),
            )
        except demo.DemoRejected as e:
            return Response({"detail": e.code}, status=e.status)
        with platform_context():
            OperatorAccessLog.objects.create(
                operator=auth.user, tenant=None, action="demo.update", detail=f"{row['status']}"
            )
        return Response({"request": row})


# ------------------------------------------------------------------ PLT-00 النظرة العامة


class OperatorOverviewView(APIView):
    """PLT-00: لوحة النظرة العامة — عدّادات ما ينتظر بروابط شاشاتها."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        from stingops import overview

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(overview.overview_payload())


# ------------------------------------------------------------------ PLT-15 المشغّلون


class OperatorOperatorsView(APIView):
    """PLT-15: قائمة المشغّلين وإنشاء مشغّل."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        from stingops import operators

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(operators.list_payload(me=auth.user.id))

    @extend_schema(request=None, responses={201: None, 400: None, 403: None, 409: None})
    def post(self, request: Request) -> Response:
        from stingops import operators

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            row = operators.create(
                email=str(body.get("email") or ""),
                password=str(body.get("password") or ""),
                name=str(body.get("name") or ""),
                actor=auth.user,
                role=str(body.get("role") or "support"),
            )
        except operators.OperatorOpRejected as e:
            return Response({"detail": e.code}, status=e.status)
        return Response({"operator": row}, status=201)


class OperatorOperatorActionView(APIView):
    """PLT-15: تعطيل/تفعيل/إعادة تعيين كلمة المرور لمشغّل — باسم من قام به."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, operator_id: uuid.UUID, action: str) -> Response:
        from stingops import operators

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        try:
            if action == "disable":
                row = operators.set_active(operator_id, active=False, actor=auth.user)
            elif action == "enable":
                row = operators.set_active(operator_id, active=True, actor=auth.user)
            elif action == "set_role":
                rb: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
                row = operators.set_role(
                    operator_id, role=str(rb.get("role") or ""), actor=auth.user
                )
            elif action == "reset_password":
                body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
                row = operators.reset_password(
                    operator_id, password=str(body.get("password") or ""), actor=auth.user
                )
            else:
                return Response({"detail": "unknown_action"}, status=400)
        except operators.OperatorOpRejected as e:
            return Response({"detail": e.code}, status=e.status)
        return Response({"operator": row})


# ------------------------------------------------------------------ PLT-16 الباقات والتسعير


class OperatorPlansView(APIView):
    """PLT-16: كتالوج الباقات — قراءة وإنشاء."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        from stingops import plans

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(plans.payload())

    @extend_schema(request=None, responses={201: None, 400: None, 403: None, 409: None})
    def post(self, request: Request) -> Response:
        from stingops import plans

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            out = plans.create(
                body, by_name=auth.user.display_name, reason=str(body.get("reason") or "")
            )
        except plans.PlanOpRejected as e:
            return Response({"detail": e.code}, status=e.status)
        with platform_context():
            OperatorAccessLog.objects.create(
                operator=auth.user, tenant=None, action="plan.create", detail=str(body.get("code"))
            )
        return Response(out, status=201)


class OperatorPlanActionView(APIView):
    """PLT-16: تعديل باقة (`update`) أو جدولة سعر مقبل (`price`)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None})
    def post(self, request: Request, code: str, action: str) -> Response:
        from stingops import plans

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        reason = str(body.get("reason") or "")
        try:
            if action == "update":
                out = plans.update(code, body, by_name=auth.user.display_name, reason=reason)
            elif action == "price":
                out = plans.schedule_price(
                    code, body, by_name=auth.user.display_name, reason=reason
                )
            else:
                return Response({"detail": "unknown_action"}, status=400)
        except plans.PlanOpRejected as e:
            return Response({"detail": e.code}, status=e.status)
        with platform_context():
            OperatorAccessLog.objects.create(
                operator=auth.user, tenant=None, action=f"plan.{action}", detail=code
            )
        return Response(out)


# ------------------------------------------------------------------ 0005 §١٩٠ الوارد والإشعارات


class OperatorNoticesView(APIView):
    """إشعارات فريق المنصة: القائمة وعدد غير المقروء (للقراءة لكل مشغّل)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("unread", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("limit", int, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        from stingops import inbox

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        try:
            limit = int(request.query_params.get("limit") or 50)
        except ValueError:
            limit = 50
        return Response(
            inbox.notices_payload(
                unread_only=request.query_params.get("unread") == "1", limit=limit
            )
        )


class OperatorNoticesReadView(APIView):
    """يعلّم إشعارات (`ids`) أو كلها مقروءة باسم المشغّل."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None})
    def post(self, request: Request) -> Response:
        from stingops import inbox

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        raw = body.get("ids")
        ids = [str(i) for i in raw] if isinstance(raw, list) else None
        try:
            return Response(inbox.mark_read(ids=ids, by_name=auth.user.display_name))
        except inbox.InboxRejected as e:
            return Response({"detail": e.code}, status=e.status)


class OperatorMessagesView(APIView):
    """رسائل الدعم الواردة من المنشآت (SYS-11) — جديدة/معالَجة/الكل."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("status", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        from stingops import inbox

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(
            paginate(
                inbox.messages_payload(
                    status_filter=str(request.query_params.get("status") or "new")
                ),
                "messages",
                request,
            )
        )


class OperatorMessageDetailView(APIView):
    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None, 404: None})
    def get(self, request: Request, report_id: uuid.UUID) -> Response:
        from stingops import inbox

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        try:
            return Response(inbox.message_detail(report_id))
        except inbox.InboxRejected as e:
            return Response({"detail": e.code}, status=e.status)


class OperatorMessageHandleView(APIView):
    """«تمّت المعالجة» بملاحظة — باسم المشغّل ووقته."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, report_id: uuid.UUID) -> Response:
        from stingops import inbox

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            out = inbox.handle_message(
                report_id, note=str(body.get("note") or ""), by_name=auth.user.display_name
            )
        except inbox.InboxRejected as e:
            return Response({"detail": e.code}, status=e.status)
        _log(
            auth.user,
            "message_handled",
            tenant_id=inbox.message_tenant(report_id),
            detail=str(out["reference"]),
        )
        return Response(out)


class OperatorFeedbackView(APIView):
    """«الملاحظات» (0005 §٢٦٤): ملاحظات التجار عبر كل المنشآت — مفتوحة/حسب الحالة/الكل،
    وتصفية بالنوع."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("status", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("kind", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("source", str, OpenApiParameter.QUERY, required=False),
            *PAGE_PARAMS,
        ],
        responses={200: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        from stingops import feedback_ops

        if _operator(request) is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        return Response(
            paginate(
                feedback_ops.list_payload(
                    status_filter=str(request.query_params.get("status") or "open"),
                    kind=str(request.query_params.get("kind") or ""),
                    source=str(request.query_params.get("source") or "merchant"),
                ),
                "items",
                request,
            )
        )


class OperatorFeedbackUpdateView(APIView):
    """تغيير الحالة وكتابة الردّ — باسم المشغّل ووقته؛ يصل المرسلَ في «ملاحظاتي»."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, tenant_id: uuid.UUID, feedback_id: uuid.UUID) -> Response:
        from stingops import feedback_ops

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            out = feedback_ops.update(
                tenant_id,
                feedback_id,
                status=str(body.get("status") or ""),
                reply=str(body.get("reply") or ""),
                by_name=auth.user.display_name,
            )
        except feedback_ops.FeedbackOpsRejected as e:
            return Response({"detail": e.code}, status=e.status)
        _log(
            auth.user,
            "feedback_updated",
            tenant_id=tenant_id,
            detail=f"{out['reference']} · {out['status']}",
        )
        return Response(out)


class OperatorFeedbackAttachmentView(APIView):
    """لقطة شاشة ملاحظة تاجر (§٢٦٧) — للفريق وحده."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None, 404: None})
    def get(self, request: Request, tenant_id: uuid.UUID, feedback_id: uuid.UUID) -> Response:
        from stingops import feedback_ops

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        try:
            out = feedback_ops.attachment(tenant_id, feedback_id)
        except feedback_ops.FeedbackOpsRejected as e:
            return Response({"detail": e.code}, status=e.status)
        # لقطة شاشة تاجر قد تحمل أرقامه: كل مشاهدة تُسجَّل كصورة إثبات الدفع
        _log(auth.user, "feedback_attachment_viewed", tenant_id=tenant_id, detail=str(feedback_id))
        return Response(out)


class OperatorPublicFeedbackUpdateView(APIView):
    """حالة ملاحظة زائر وملاحظة الفريق عليها (§٢٦٦) — باسم المشغّل."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None, 409: None})
    def post(self, request: Request, feedback_id: uuid.UUID) -> Response:
        from stingops import feedback_ops

        auth = _operator(request)
        if auth is None:
            return Response({"detail": "operator_required"}, status=status.HTTP_403_FORBIDDEN)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            out = feedback_ops.update_public(
                feedback_id,
                status=str(body.get("status") or ""),
                reply=str(body.get("reply") or ""),
                by_name=auth.user.display_name,
                email_reply=body.get("email_reply") is True,
            )
        except feedback_ops.FeedbackOpsRejected as e:
            return Response({"detail": e.code}, status=e.status)
        _log(
            auth.user,
            "feedback_emailed" if out["email"] == "sent" else "feedback_updated",
            detail=f"{out['reference']} · {out['status']}",
        )
        return Response(out)


class TenantAnnouncementsView(APIView):
    """HOME · شريط إعلانات المنصة (0005 §٢٣١): ما وصل إلى هذا المتجر ولم تنتهِ نافذته ولم يُلغَ."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        from stingops import announce

        auth = request.auth
        if not isinstance(auth, AuthContext) or auth.tenant_id is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        with tenant_context(auth.tenant_id):
            return Response({"announcements": announce.active_for_tenant()})
