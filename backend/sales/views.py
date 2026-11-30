"""نقاط نهاية البيع: قائمة الفواتير وتفاصيلها (POS-09) ومراجعة التكرار التجاري (POS-12)."""

from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta
from typing import Any

from django.utils import timezone
from django.utils.dateparse import parse_date
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers, status
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from core import home
from core.auth.tokens import AuthContext
from core.models import Branch
from core.tenancy import tenant_context
from sales import duplicates
from sales.models import Sale


def _tenant(auth: Any) -> uuid.UUID | None:
    return auth.tenant_id if isinstance(auth, AuthContext) else None


def _viewer(request: Request) -> home.Viewer:
    auth = request.auth
    assert isinstance(auth, AuthContext)
    return home.viewer_for(auth.user, auth.device)


#: القرار «هذا تكرار» يُنشئ مستنداً عكسياً بأثر مالي — لمدير الفرع أو المالك (POS-12)
def _can_decide(v: home.Viewer) -> bool:
    return v.is_owner or v.role_code == "manager"


def _scope(v: home.Viewer, *, all_branches: bool) -> duplicates.ListScope:
    """المالك: فرعه أو كل الفروع بطلبه؛ المدير: فرعه؛ الكاشير: جهازه («الكاشير يرى نطاقه»)."""
    if v.is_owner:
        if all_branches:
            return duplicates.ListScope(branch_ids=None, device_id=None)
        return duplicates.ListScope(branch_ids=[v.branch.id] if v.branch else None, device_id=None)
    branch_ids = [v.branch.id] if v.branch else []
    if v.role_code == "manager":
        return duplicates.ListScope(branch_ids=branch_ids, device_id=None)
    return duplicates.ListScope(branch_ids=branch_ids, device_id=v.device.id if v.device else None)


#: أطول مدى مخصّص في قائمة الفواتير — للأطول «تقرير المبيعات»
CUSTOM_RANGE_MAX_DAYS = 366


def _day_start(d: date) -> datetime:
    return timezone.make_aware(datetime(d.year, d.month, d.day))


def _custom_range(raw_from: str, raw_to: str) -> tuple[date, date] | list[dict[str, str]]:
    """«مدى مخصّص» (S-15): من وإلى شاملين بيوم المنشأة، النهاية بعد البداية وبحدّ سنة."""
    start, end = parse_date(raw_from or ""), parse_date(raw_to or "")
    errors: list[dict[str, str]] = []
    if start is None:
        errors.append({"field": "from", "code": "invalid"})
    if end is None:
        errors.append({"field": "to", "code": "invalid"})
    if start is None or end is None:
        return errors
    if end < start:
        return [{"field": "to", "code": "before_start"}]
    if (end - start).days >= CUSTOM_RANGE_MAX_DAYS:
        return [{"field": "to", "code": "too_long"}]
    return start, end


class SalesListView(APIView):
    """POS-09: الفواتير في مدى (اليوم/الأسبوع/مخصّص) بنطاق المشاهد؛ المجاميع لمن يرى المال (REP-01
    بصلاحيته) — والقائمة قائمة مراجعة لحظية لا تقرير أداء. البحث `q` برقم الفاتورة أو اسم العميل
    في كل التواريخ، أو في المدى المخصّص إن اختير (S-15؛ 0005 §٢٩٦)."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(
        parameters=[
            OpenApiParameter("range", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("branch", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("from", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("to", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("q", str, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: None, 400: None, 403: None},
    )
    def get(self, request: Request) -> Response:
        tid = _tenant(request.auth)
        if tid is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        rng = str(request.query_params.get("range", "today"))
        if rng not in ("today", "week", "custom"):
            rng = "today"
        want_all = str(request.query_params.get("branch", "mine")) == "all"
        q = str(request.query_params.get("q", "") or "").strip()[:100]
        span: tuple[date, date] | None = None
        if rng == "custom":
            parsed = _custom_range(
                str(request.query_params.get("from", "")), str(request.query_params.get("to", ""))
            )
            if isinstance(parsed, list):
                return Response(
                    {"detail": "validation_error", "errors": parsed},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            span = parsed
        with tenant_context(tid):
            v = _viewer(request)
            if want_all and not v.is_owner:
                return Response({"detail": "owner_required"}, status=status.HTTP_403_FORBIDDEN)
            scope = _scope(v, all_branches=want_all)
            now = timezone.now()
            today = timezone.localdate()
            start_day = _day_start(today)
            since: datetime | None
            until: datetime | None = None
            if span is not None:
                since, until = _day_start(span[0]), _day_start(span[1]) + timedelta(days=1)
            elif q:
                since = None
            else:
                since = start_day - timedelta(days=6) if rng == "week" else start_day
            rows = duplicates.list_sales(scope, since=since, until=until, q=q)
            live = [r for r in rows if r["sync_state"] != "reversed"]
            last = duplicates.last_sale_at(scope)
            return Response(
                {
                    "scope": "all"
                    if scope.branch_ids is None
                    else ("device" if scope.device_id else "branch"),
                    "can_all_branches": v.is_owner,
                    "can_totals": v.can_see_finance,
                    "can_decide": _can_decide(v),
                    "role_name": v.role_name,
                    "branch_name": v.branch.name if v.branch else "",
                    "branches": [
                        {"id": str(b.id), "name": b.name} for b in Branch.objects.order_by("name")
                    ],
                    "as_of": now.isoformat(),
                    "range": rng,
                    "from": span[0].isoformat() if span else "",
                    "to": span[1].isoformat() if span else "",
                    "q": q,
                    "rows": rows,
                    "totals": (
                        {
                            "count": len(live),
                            "total_minor": str(sum(int(r["total_minor"]) for r in live)),
                        }
                        if v.can_see_finance
                        else None
                    ),
                    "last_sale_at": last.isoformat() if last else "",
                }
            )


class SaleDetailView(APIView):
    """تفاصيل فاتورة بسطورها ودفعاتها ووضعها — في نطاق المشاهد."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None, 404: None})
    def get(self, request: Request, sale_id: uuid.UUID) -> Response:
        tid = _tenant(request.auth)
        if tid is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        with tenant_context(tid):
            v = _viewer(request)
            sale = Sale.objects.filter(id=sale_id).first()
            if sale is None:
                return Response({"detail": "not_found"}, status=status.HTTP_404_NOT_FOUND)
            scope = _scope(v, all_branches=True)
            if scope.branch_ids is not None and sale.branch_id not in scope.branch_ids:
                return Response({"detail": "out_of_scope"}, status=status.HTTP_403_FORBIDDEN)
            if scope.device_id is not None and sale.device_id != scope.device_id:
                return Response({"detail": "out_of_scope"}, status=status.HTTP_403_FORBIDDEN)
            return Response(duplicates.sale_detail(sale))


class DuplicatesView(APIView):
    """POS-12: الأزواج المشتبه بها في نطاق المشاهد. الكاشير يرى الشاشة ويبلّغ فقط."""

    permission_classes = (IsAuthenticated,)

    @extend_schema(responses={200: None, 403: None})
    def get(self, request: Request) -> Response:
        tid = _tenant(request.auth)
        if tid is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        with tenant_context(tid):
            v = _viewer(request)
            scope = _scope(v, all_branches=v.is_owner)
            return Response(
                {
                    "can_decide": _can_decide(v),
                    "role_name": v.role_name,
                    "user_name": v.user.display_name,
                    "window_days": duplicates.REVIEW_WINDOW.days,
                    "pairs": duplicates.suspected_pairs(scope.branch_ids),
                }
            )


class DuplicateDecideView(APIView):
    """«إلغاء المستند … بسبب» أو «الاثنان بيعان حقيقيان» — لمدير الفرع أو المالك."""

    permission_classes = (IsAuthenticated,)

    class DecideSerializer(serializers.Serializer[dict[str, Any]]):
        first_id = serializers.UUIDField()
        second_id = serializers.UUIDField()
        decision = serializers.ChoiceField(choices=("both_real", "reverse"))
        reason = serializers.CharField(allow_blank=True, required=False, default="")

    @extend_schema(
        request=DecideSerializer, responses={201: None, 400: None, 403: None, 404: None, 409: None}
    )
    def post(self, request: Request) -> Response:
        tid = _tenant(request.auth)
        if tid is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        ser = self.DecideSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        d = ser.validated_data
        with tenant_context(tid):
            v = _viewer(request)
            if not _can_decide(v):
                return Response({"detail": "manager_required"}, status=status.HTTP_403_FORBIDDEN)
            first = Sale.objects.filter(id=d["first_id"]).first()
            second = Sale.objects.filter(id=d["second_id"]).first()
            if first is None or second is None:
                return Response({"detail": "not_found"}, status=status.HTTP_404_NOT_FOUND)
            scope = _scope(v, all_branches=v.is_owner)
            if scope.branch_ids is not None and (
                first.branch_id not in scope.branch_ids or second.branch_id not in scope.branch_ids
            ):
                return Response({"detail": "out_of_scope"}, status=status.HTTP_403_FORBIDDEN)
            try:
                decision = duplicates.decide(
                    first,
                    second,
                    decision=str(d["decision"]),
                    reason=str(d.get("reason", "")),
                    actor=v.user,
                )
            except duplicates.DecisionRejected as e:
                if e.code == "has_returns":
                    # فاتورة لها مرتجع لا تُلغى بمستند عكسي: العكس يعيد ما رُدّ مرة ثانية (S-06)
                    return Response({"detail": "sale_has_returns"}, status=status.HTTP_409_CONFLICT)
                return Response(
                    {
                        "detail": "validation_error",
                        "errors": [{"field": e.code, "code": "required"}],
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
            return Response(
                {
                    "decision": decision.decision,
                    "decided_by_name": decision.decided_by_name,
                    "second": duplicates.sale_detail(second),
                },
                status=status.HTTP_201_CREATED,
            )


class DuplicateReportView(APIView):
    """«أبلغ عن اشتباه» — متاح للكاشير على فاتورة في نطاقه."""

    permission_classes = (IsAuthenticated,)

    class ReportSerializer(serializers.Serializer[dict[str, Any]]):
        note = serializers.CharField(allow_blank=True, required=False, default="", max_length=300)

    @extend_schema(request=ReportSerializer, responses={201: None, 403: None, 404: None})
    def post(self, request: Request, sale_id: uuid.UUID) -> Response:
        tid = _tenant(request.auth)
        if tid is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        ser = self.ReportSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        with tenant_context(tid):
            v = _viewer(request)
            sale = Sale.objects.filter(id=sale_id).first()
            if sale is None:
                return Response({"detail": "not_found"}, status=status.HTTP_404_NOT_FOUND)
            scope = _scope(v, all_branches=v.is_owner)
            if scope.branch_ids is not None and sale.branch_id not in scope.branch_ids:
                return Response({"detail": "out_of_scope"}, status=status.HTTP_403_FORBIDDEN)
            rep = duplicates.report_suspicion(
                sale, reporter=v.user, note=str(ser.validated_data.get("note", ""))
            )
            return Response(
                {"id": str(rep.id), "reported_by_name": rep.reported_by_name},
                status=status.HTTP_201_CREATED,
            )


# ---------------------------------------------------------------- تحويلات البيع في PTY-10 (S-07)


class _TransferDecisionView(APIView):
    """قرار المالك في تحويل بيع من «تحويلات تنتظر المطابقة» (0005 §٢٩٦)."""

    permission_classes = (IsAuthenticated,)

    def _decide(self, request: Request, payment_id: uuid.UUID, *, reason: str | None) -> Response:
        from catalog.limits import FieldError, Rejected
        from parties import services as party_services
        from parties.models import Party
        from sales import transfers
        from sales.models import Payment

        tid = _tenant(request.auth)
        if tid is None:
            return Response({"detail": "tenant_session_required"}, status=status.HTTP_403_FORBIDDEN)
        with tenant_context(tid):
            v = _viewer(request)
            if not v.is_owner:
                return Response({"detail": "owner_required"}, status=status.HTTP_403_FORBIDDEN)
            payment = Payment.objects.filter(id=payment_id).select_related("sale").first()
            if payment is None:
                return Response({"detail": "not_found"}, status=status.HTTP_404_NOT_FOUND)
            try:
                if reason is None:
                    payment = transfers.match_payment(payment, actor=v.user)
                else:
                    payment = transfers.mark_not_arrived(payment, reason=reason, actor=v.user)
            except transfers.TransferRejected as e:
                return Response(
                    Rejected([FieldError(e.field, e.code)]).as_response(),
                    status=status.HTTP_400_BAD_REQUEST,
                )
            sale = payment.sale
            party = Party.objects.filter(id=sale.party_id).first() if sale.party_id else None
            return Response(
                {
                    "payment": transfers.payment_payload(payment),
                    "sale_id": str(sale.id),
                    "invoice_number": sale.invoice_number,
                    "party": party_services.list_payload(party, with_balances=True)
                    if party
                    else None,
                }
            )


class SalePaymentMatchView(_TransferDecisionView):
    """«مطابق»: وصل تحويل البيع إلى الحساب — تأكيد بلا أثر على رقم."""

    @extend_schema(request=None, responses={200: None, 400: None, 403: None, 404: None})
    def post(self, request: Request, payment_id: uuid.UUID) -> Response:
        return self._decide(request, payment_id, reason=None)


class SalePaymentNotArrivedView(_TransferDecisionView):
    """«لم يصل» بسبب: المبلغ دينٌ على عميل الفاتورة المسمّى، وإلا غير محصَّل معلَناً."""

    class NotArrivedSerializer(serializers.Serializer[dict[str, Any]]):
        reason = serializers.CharField(allow_blank=True, required=False, default="", max_length=300)

    @extend_schema(
        request=NotArrivedSerializer, responses={200: None, 400: None, 403: None, 404: None}
    )
    def post(self, request: Request, payment_id: uuid.UUID) -> Response:
        ser = self.NotArrivedSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        return self._decide(request, payment_id, reason=str(ser.validated_data.get("reason", "")))
