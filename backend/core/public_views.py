"""PUB-01…04 — الصفحات العامة (12-D7، 21-D16، 09-D5، 37-D29؛ §١٢.٤، §١١.٩؛ ACC-114، ACC-60).

بلا جلسة ولا مستأجر: لا بيانات مستأجر في كاش عام. الباقات من `core.subscription.PLANS` (السعر
معلن قبل التسجيل)، البنية القانونية بحالة كل بند (محسوم منتجياً / بانتظار النص — G-11)، وحالة الخدمة
بمكوّناتها ووقت فحصها وإعلان الصيانة وسجلّ الأحداث — صفحة الحالة نفسها تعيش خارج هذا الخادم
وتقرأه؛ سقوطه يجعلها تقول ذلك لا «كل شيء سليم».
"""

from __future__ import annotations

import json
import logging
import os
import re
import uuid
from typing import Any

from django.db import connection
from django.utils import timezone
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers
from rest_framework.permissions import AllowAny
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from core import ratelimit
from core.scenario import faults
from core.subscription import CONTINUES, CYCLES, FEATURES, PLAN_ORDER, PLANS, STOPS

client_log = logging.getLogger("vezano.client")

#: أسماء الخصائص للمشتري في صفحة المقارنة (المفاتيح التقنية في `core.subscription.FEATURES`)
FEATURE_LABELS: dict[str, str] = {
    "pos_core": "نقاط البيع والطباعة والجرد",
    "multi_branch": "تعدّد الفروع",
    "advanced_reports": "التقارير الكاملة",
    "branch_compare": "مقارنة الفروع",
    "market_publish": "نشر العروض واستقبال الطلبات في السوق",
    "market_private_prices": "قوائم أسعار خاصة في السوق",
    "campaigns": "الحملات ورسائل الزبائن",
    "bulk_pricing": "التسعير الجماعي",
    "cost_margin": "التكلفة والهامش",
    "supplier_analytics": "تحليلات المورد المتقدّمة",
}
FEATURE_NOTES: dict[str, str] = {
    "pos_core": "لا تتوقف في أي حال — حتى بعد انتهاء الاشتراك",
    "market_publish": "تحتاج تحقّق دور بائع — قيد تحقّق لا قيد باقة",
    "supplier_analytics": "غير مشمولة في الباقات الحالية",
    "cost_margin": "متاحة في كل الباقات — تظهر لمن يملك صلاحية التكلفة والهامش",
}
#: خصائص لا يحجبها اشتراك: الشاشة تتبع صلاحية الدور وحدها (`inventory/cost_margin.py` لا يستدعي
#: `has_feature`)، فالمقارنة تقول «نعم» للجميع بدل «غير مشمولة» (مراجعة الهاتف 2026-10-16).
PLAN_INDEPENDENT: frozenset[str] = frozenset({"cost_margin"})


def _comparison() -> dict[str, Any]:
    """صفحة الباقات والمقارنة: الحدود رقماً لكل باقة، والخصائص نعم/لا من `PLANS` — لا ميزة مخفية."""
    plans = [PLANS[c] for c in PLAN_ORDER]
    limits = [
        {
            "label": "الفروع",
            "values": {p.code: str(p.max_branches) for p in plans},
        },
        {
            "label": "الأجهزة",
            "values": {p.code: str(p.max_devices) for p in plans},
        },
        {
            "label": "رسائل الحملات شهرياً",
            "values": {p.code: (str(p.campaign_quota) if p.campaign_quota else "") for p in plans},
        },
        {
            "label": "المدة",
            "values": {
                p.code: (f"{p.trial_days} يوماً" if p.trial else "شهري — يتجدد") for p in plans
            },
        },
    ]
    features = [
        {
            "code": code,
            "label": FEATURE_LABELS[code],
            "note": FEATURE_NOTES.get(code, ""),
            "values": {p.code: code in PLAN_INDEPENDENT or code in p.features for p in plans},
        }
        for code in FEATURES
    ]
    return {
        "limits": limits,
        "features": features,
        "continues": list(CONTINUES),
        "stops": list(STOPS),
        "cycles": [{"cycle": c, "label": v[1], "days": v[0]} for c, v in CYCLES.items()],
    }


def _iso(dt: Any) -> str:
    return dt.isoformat().replace("+00:00", "Z") if dt else ""


def client_ip(request: Request) -> str:
    """عنوان الزائر خلف الوكلاء (0005 §١٤٠). بلا `STING_PROXY_HOPS` يبقى `REMOTE_ADDR` (التطوير).
    على الخادم الخاص: Caddy يضع الزائر في `X-Forwarded-For` ثم يضيف Next عنوان Caddy، فالزائر هو
    الثاني من اليمين (`STING_PROXY_HOPS=2`) — ما يكتبه الزائر نفسه في الترويسة يبقى على اليسار فلا
    يُزوِّر به الحدّ."""
    try:
        hops = int(os.environ.get("STING_PROXY_HOPS", "0") or "0")
    except ValueError:
        hops = 0
    xff = str(request.META.get("HTTP_X_FORWARDED_FOR", ""))
    parts = [p.strip() for p in xff.split(",") if p.strip()]
    if hops > 0 and parts:
        return parts[-hops] if len(parts) >= hops else parts[0]
    return str(request.META.get("REMOTE_ADDR", ""))


class PublicPlansView(APIView):
    """PUB-01: الباقات بأسعارها وحدودها وما يُحجب عند الانتهاء وما لا يُحجب أبداً."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(responses={200: None})
    def get(self, _request: Request) -> Response:
        return Response(
            {
                "plans": [
                    {
                        "code": p.code,
                        "name": p.name,
                        "price_minor": str(p.price_minor),
                        "price_quarterly_minor": str(p.price_quarterly_minor),
                        "price_yearly_minor": str(p.price_yearly_minor),
                        # 0005 §١١٦ — أسعار الإضافات الشهرية (0 = غير معروضة)
                        "addons": {
                            "devices": str(p.addon_device_minor),
                            "users": str(p.addon_user_minor),
                            "branches": str(p.addon_branch_minor),
                        },
                        "trial_days": p.trial_days if p.trial else None,
                        "next_price_minor": (
                            str(p.next_price_minor) if p.next_price_minor is not None else None
                        ),
                        "next_price_effective_at": _iso(p.next_price_effective_at),
                        "period": "monthly",
                        "max_branches": p.max_branches,
                        "max_devices": p.max_devices,
                        "campaign_quota": p.campaign_quota,
                        "blurb": p.blurb,
                        "trial": p.trial,
                        # 0005 §١٧٠ — الباقة التي تقوم عليها التجريبية (تحدّدها إدارة المنصّة)
                        "trial_base_name": p.trial_base_name,
                    }
                    for p in (PLANS[c] for c in PLAN_ORDER)
                ],
                # مصدر واحد مع صفحة المقارنة وشاشة الانتهاء (G-08): البيع كاملاً نقدياً وآجلاً ومختلطاً
                # يستمر بعد الانتهاء — لا يُعلن العكس
                "on_expiry": {
                    "hidden": list(STOPS),
                    "never_hidden": list(CONTINUES),
                    "grace_days": 14,
                },
                "comparison": _comparison(),
            }
        )


LEGAL_SECTIONS: list[dict[str, Any]] = [
    {
        "id": "data",
        "title": "ملكية البيانات والتصدير",
        "status": "decided",
        "summary": "بياناتك تبقى لك: تصدير كامل في أي وقت، وانتهاء الاشتراك لا يحجبها.",
    },
    {
        "id": "offline",
        "title": "العمل بلا اتصال",
        "status": "decided",
        "summary": (
            "يعمل بلا إنترنت ويحفظ بيعك على الجهاز — مع شرح الفرق بين «محفوظ عندك» "
            "و«مؤكَّد عند الخادم»."
        ),
    },
    {
        "id": "market",
        "title": "حدود مسؤولية المنصة في السوق",
        "status": "pending",
        "summary": "",
    },
    {
        "id": "support",
        "title": "وصول الدعم إلى بيانات المستأجر",
        "status": "pending",
        "summary": "",
    },
    {
        "id": "retention",
        "title": "الاحتفاظ بالبيانات بعد الإلغاء",
        "status": "pending",
        "summary": "",
    },
    {
        "id": "consent",
        "title": "قناة التنبيهات وموافقة الزبون",
        "status": "pending",
        "summary": "",
    },
]


def _legal_sections() -> list[dict[str, Any]]:
    """البنود بحالتها + مسودة نصّ السودان (core.legal_text) — الاعتماد موقوف على G-11."""
    from core.legal_text import LEGAL_BODIES

    return [{**s, "body": LEGAL_BODIES.get(s["id"], [])} for s in LEGAL_SECTIONS]


class PublicLegalView(APIView):
    """PUB-02: الفهرس قبل النصّ؛ كل بند بحالته ومسودة نصّه — الاعتماد موقوف على G-11."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(responses={200: None})
    def get(self, _request: Request) -> Response:
        from core.legal_text import LEGAL_UPDATED, legal_preamble
        from market.link import m3_env_enabled

        # شروط السوق: قفل مرحلة حتى تُفتح M3 في البيئة؛ بعدها بند «بانتظار النص» كسائر البنود (G-11)
        try:
            market_open = m3_env_enabled()
        except Exception:  # noqa: BLE001 — بلا قاعدة (صفحة عامة) = مقفلة
            market_open = False
        return Response(
            {
                "sections": _legal_sections(),
                "preamble": legal_preamble(),
                "updated": LEGAL_UPDATED,
                "blocked_on": "G-11",
                "market_open": market_open,
            }
        )


def _count_visit() -> None:
    """PLT-11: زيارة مجهولة تُعدّ يومياً — لا هوية ولا كوكي."""
    try:
        from stingops.growth import bump

        bump("market_visit")
    except Exception:  # noqa: BLE001 — العدّاد لا يُسقط صفحة عامة
        return


def _db_ok() -> bool:
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            return bool(cursor.fetchone() == (1,))
    except Exception:  # noqa: BLE001 — صفحة الحالة تقول «متعطل» لا تسقط
        return False


class PublicStatusView(APIView):
    """PUB-03: مكوّنات الخدمة بحالة كلٍّ، وقت الفحص، إعلان الصيانة (`STING_MAINTENANCE_*`)،
    وسجلّ الأحداث (`STING_STATUS_EVENTS` JSON) — لا أخضر دائماً."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(responses={200: None})
    def get(self, _request: Request) -> Response:
        active = faults.active()
        db = _db_ok()
        # PLT-09: حالة المزامنة من القياس الحيّ نفسه (أجهزة متأخرة → affected، عقدة متعثّرة → down)
        from stingops.health import sync_component_state

        measured = sync_component_state() if db else "down"
        # M3 مفتوحة بعلم PLT-12 في هذه البيئة؟ (0005 §٩٥) — بلا قاعدة = مقفلة
        from market.link import m3_env_enabled

        market_open = db and m3_env_enabled()
        sync_state = (
            "down"
            if not db or measured == "down"
            else "affected"
            if ("freeze_reconciliation" in active or measured == "affected")
            else "ok"
        )
        sms_state = "affected" if "sms_provider_silent" in active else "ok"
        maintenance = os.environ.get("STING_MAINTENANCE_NOTICE", "").strip() or (
            "صيانة مجدولة — محاكاة" if "maintenance" in active else ""
        )
        # PLT-04: نافذة الصيانة المجدولة من سجلّ المنصة تسبق متغيّر البيئة
        from stingops.review import public_maintenance_notice

        scheduled = public_maintenance_notice()
        if scheduled is not None:
            maintenance = f"{scheduled['title']} — {scheduled['body']}"
        events: list[dict[str, Any]] = []
        raw = os.environ.get("STING_STATUS_EVENTS", "").strip()
        if raw:
            try:
                events = [e for e in json.loads(raw) if isinstance(e, dict)]
            except ValueError:
                events = []
        now = timezone.now()
        if sync_state != "ok":
            events.insert(
                0,
                {
                    "at": _iso(now),
                    "text": "تأكيد التعطل في المزامنة. البيع المحلي غير متأثر."
                    if sync_state == "affected"
                    else "تأكيد التعطل في المزامنة والسوق. البيع المحلي غير متأثر.",
                },
            )
        resp = Response(
            {
                "checked_at": _iso(now),
                "interval_seconds": 60,
                "components": [
                    {
                        "id": "pos",
                        "name": "البيع على الأجهزة المثبَّتة",
                        "state": "ok",
                        "detail": "محلي — لا يعتمد على الخادم",
                    },
                    {
                        "id": "sync",
                        "name": "المزامنة",
                        "state": sync_state,
                        "detail": {
                            "ok": "الرفع والمطابقة يعملان",
                            "affected": "تأخير في الرفع",
                            "down": "الرفع متوقف · المعلّق محفوظ عندك",
                        }[sync_state],
                    },
                    {
                        "id": "market",
                        "name": "السوق والطلبات",
                        "state": (
                            ("down" if sync_state == "down" else "ok")
                            if market_open
                            else "not_launched"
                        ),
                        "detail": (
                            (
                                "الطلبات متوقفة مع المزامنة"
                                if sync_state == "down"
                                else "الاكتشاف والطلبات والربط تعمل"
                            )
                            if market_open
                            else "لم يُفتح بعد — المرحلة M3"
                        ),
                    },
                    {
                        "id": "sms",
                        "name": "بوابة الزبون والحملات",
                        "state": sms_state,
                        "detail": "الإرسال يعمل"
                        if sms_state == "ok"
                        else "الطابور متوقف · لا رسائل ضائعة",
                    },
                ],
                "maintenance": {
                    "notice": maintenance,
                    "from": os.environ.get("STING_MAINTENANCE_FROM", ""),
                    "until": os.environ.get("STING_MAINTENANCE_UNTIL", ""),
                },
                "events": events[:20],
                "overall": "down"
                if sync_state == "down"
                else "affected"
                if sync_state != "ok" or sms_state != "ok"
                else "ok",
            }
        )
        # صفحة الحالة المستقلة (status.vezano.app على GitHub Pages — 0005 §١٥٧) تقرأ هذا من المتصفح
        # مباشرةً: GET بسيط بلا ترويسات خاصة فلا طلب تمهيدي؛ الأصل محدَّد لا «*».
        origin = os.environ.get("STING_STATUS_PAGE_ORIGIN", "https://status.vezano.app").strip()
        if origin:
            resp["Access-Control-Allow-Origin"] = origin
            resp["Vary"] = "Origin"
        return resp


class PublicMarketHomeView(APIView):
    """MP-01: رئيسية السوق بلا حساب — `?area=&q=`."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(
        parameters=[
            OpenApiParameter("area", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("q", str, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: None},
    )
    def get(self, request: Request) -> Response:
        _count_visit()
        from market import public as market_public

        return Response(
            market_public.home(
                area=str(request.query_params.get("area", "")),
                q=str(request.query_params.get("q", "")),
            )
        )


class PublicMarketDirectoryView(APIView):
    """MP-02: دليل المخازن والمتاجر — `?area=&category=`."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(
        parameters=[
            OpenApiParameter("area", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("category", str, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: None},
    )
    def get(self, request: Request) -> Response:
        from market import public as market_public

        return Response(
            market_public.directory(
                area=str(request.query_params.get("area", "")),
                category=str(request.query_params.get("category", "")),
            )
        )


class PublicSupplierView(APIView):
    """MP-03: ملف منشأة منشور — بلا حساب؛ غير المنشور 404."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(responses={200: None, 404: None})
    def get(self, _request: Request, tenant_id: uuid.UUID) -> Response:
        from market import public as market_public

        p = market_public.supplier_profile(tenant_id)
        if p is None:
            return Response({"detail": "not_found"}, status=404)
        return Response({"supplier": p})


class PublicMarketSearchView(APIView):
    """MP-04: البحث والمقارنة — `?q=&area=`."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(
        parameters=[
            OpenApiParameter("q", str, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("area", str, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: None},
    )
    def get(self, request: Request) -> Response:
        _count_visit()
        from market import public as market_public

        return Response(
            market_public.search(
                q=str(request.query_params.get("q", "")),
                area=str(request.query_params.get("area", "")),
            )
        )


class PublicContactSerializer(serializers.Serializer[dict[str, Any]]):
    name = serializers.CharField(max_length=200)
    whatsapp = serializers.CharField(max_length=40)
    email = serializers.CharField(max_length=254)
    channel = serializers.ChoiceField(choices=["whatsapp", "call", "email"])
    message = serializers.CharField(max_length=2000, allow_blank=True, required=False, default="")
    code = serializers.CharField(max_length=12, allow_blank=True, required=False, default="")


def _demo_reject(e: Exception) -> Response:
    from stingops.demo_public import DemoPublicRejected

    assert isinstance(e, DemoPublicRejected)
    return Response({"detail": e.code, **e.extra}, status=e.status)


class PublicContactStartView(APIView):
    """طلب الجولة — الخطوة الأولى (0005 §١٤٧): فحص الحقول والتكرار، ثم رمز تحقق إلى البريد.
    لا يُحفظ شيء هنا. `409 duplicate` حين يوجد طلب بالبريد أو الهاتف أو الاسم نفسه."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(
        request=PublicContactSerializer, responses={200: None, 400: None, 409: None, 429: None}
    )
    def post(self, request: Request) -> Response:
        from stingops import demo_public

        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(demo_public.start_submission(body, ip=client_ip(request)))
        except demo_public.DemoPublicRejected as e:
            return _demo_reject(e)


class PublicContactView(APIView):
    """طلب الجولة — الخطوة الثانية (0005 §١٤٧): الحقول نفسها مع رمز البريد. يُحفظ الطلب ببريد مؤكَّد
    بعد إعادة فحص التكرار، ويُعاد رقمه القصير. بلا وعد بموعد ولا إرسال آلي للطالب (G-02)."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(
        request=PublicContactSerializer, responses={201: None, 400: None, 409: None, 429: None}
    )
    def post(self, request: Request) -> Response:
        from stingops import demo_public

        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            out = demo_public.complete_submission(
                body, str(body.get("code") or ""), ip=client_ip(request)
            )
        except demo_public.DemoPublicRejected as e:
            return _demo_reject(e)
        return Response(out, status=201)


#: حدّ طلبات رمز المتابعة من العنوان نفسه في الساعة — يمنع إغراق بريد غيرك بالرموز
TRACK_STARTS_PER_HOUR = 30


class PublicDemoTrackStartView(APIView):
    """متابعة طلب الجولة (0005 §١٤٧): بحث بالبريد أو الهاتف أو الاسم، ثم رمز إلى **بريد الطلب**
    أياً كان مفتاح البحث. يُعاد البريد مقنَّعاً ليعرف صاحبه أين وصل الرمز."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(request=None, responses={200: None, 404: None, 409: None, 429: None})
    def post(self, request: Request) -> Response:
        from django.core.cache import cache

        from stingops import demo_public

        key = f"demo-track:{client_ip(request)}"
        n = cache.get_or_set(key, 0, timeout=3600) or 0
        if int(n) >= TRACK_STARTS_PER_HOUR:
            return Response({"detail": "too_many"}, status=429)
        cache.incr(key)
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(demo_public.track_start(str(body.get("query") or "")))
        except demo_public.DemoPublicRejected as e:
            return _demo_reject(e)


class PublicDemoTrackVerifyView(APIView):
    """تأكيد رمز المتابعة: يعيد حالة الطلب وتعليقات الفريق، ورمز متابعة موقَّعاً (30 دقيقة)."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(request=None, responses={200: None, 400: None, 404: None})
    def post(self, request: Request) -> Response:
        from stingops import demo_public

        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(
                demo_public.track_verify(str(body.get("query") or ""), str(body.get("code") or ""))
            )
        except demo_public.DemoPublicRejected as e:
            return _demo_reject(e)


class PublicDemoTrackView(APIView):
    """تحديث صفحة المتابعة برمز المتابعة الموقَّع بلا رمز جديد."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(
        parameters=[OpenApiParameter("token", str, OpenApiParameter.QUERY)],
        responses={200: None, 401: None, 404: None},
    )
    def get(self, request: Request) -> Response:
        from stingops import demo_public

        try:
            return Response(demo_public.track_by_token(str(request.query_params.get("token", ""))))
        except demo_public.DemoPublicRejected as e:
            return _demo_reject(e)


class PublicFeedbackView(APIView):
    """ملاحظة زائر (0005 §٢٦٦): من الموقع العام أو صفحة محل، بلا حساب — تصل فريق فيزانو وحده."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    @extend_schema(request=None, responses={201: None, 400: None, 429: None})
    def post(self, request: Request) -> Response:
        from stingops import public_feedback

        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        try:
            out = public_feedback.submit(body, ip=client_ip(request))
        except public_feedback.PublicFeedbackRejected as e:
            return Response({"detail": e.code}, status=e.status)
        return Response({"reference": out["reference"]}, status=201)


class ClientErrorView(APIView):
    """بلاغ شاشة سقطت عند المستخدم (مراجعة 2026-12-23 م٢٢) — سطر واحد في سجلّ الخادم.

    بلا جلسة لأن السقوط قد يسبقها، فالمحتوى غير موثوق: أطوال محدودة، وبلا أسطر جديدة تزوّر سطراً في
    السجلّ، وحدّ لكل عنوان. الردّ 204 دائماً: العميل لا ينتظره."""

    permission_classes = (AllowAny,)
    authentication_classes = ()

    LIMITS = {"app": 10, "version": 40, "path": 200, "message": 300, "stack": 2000}
    PER_HOUR = 30

    @extend_schema(request=None, responses={204: None})
    def post(self, request: Request) -> Response:
        body: dict[str, Any] = request.data if isinstance(request.data, dict) else {}
        if ratelimit.hit("client-error", client_ip(request), 3600) <= self.PER_HOUR:
            line = {
                k: re.sub(r"[\x00-\x1f\x7f\u2028\u2029]+", " | ", str(body.get(k, ""))[:n])
                for k, n in self.LIMITS.items()
            }
            client_log.error("client-error %s", json.dumps(line, ensure_ascii=False))
        return Response(status=204)
