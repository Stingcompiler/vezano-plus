"""PLT-01/PLT-02 (T3.18): حساب مشغّل منفصل بتحقّق ثنائي دائماً — لا دخول بنصف تحقّق، وحساب مالك
متجر لا يترقّى؛ قائمة المستأجرين بلا دفاتر (ACC-60 · ACC-62) وكل فتح سجل يُدقَّق؛ وصول الدعم
بتذكرة من المالك."""

from __future__ import annotations

import os
import uuid
from typing import Any

import pytest
from django.test import Client

from core.auth.accounts import create_account
from core.models import User
from core.tenancy import platform_context
from core.tests.test_org import _h, _post, ctx  # noqa: F401
from stingops.models import OperatorAccessLog
from stingops.services import ensure_operator

pytestmark = pytest.mark.django_db(transaction=True)


def test_operator_login_and_tenants(ctx: dict[str, Any]) -> None:  # noqa: F811
    c = Client()
    acc = create_account("ops.tayeb@sting.internal", "very-secret-ops", "طيب")
    with platform_context():
        op = User.unscoped.create(
            tenant=None,
            username="ops",
            display_name="طيب — تشغيل",
            is_platform_staff=True,
            account=acc,
        )
        prof = ensure_operator(op, "admin")
    login = "/api/platform/login"
    # بيانات ناقصة/خاطئة: رسالة موحّدة لا تلمّح إلى وجود الحساب
    r = _post(c, {}, login, {"email": "x@y.z", "password": "p", "otp": "123456"})
    assert r.status_code == 400 and r.json()["detail"] == "invalid_credentials"
    # بريد ومرور صحيحان — لا تحقّق ثنائي (أُلغي بأمر المالك، 0005 §١٠٨)
    assert prof.totp_secret
    r = _post(c, {}, login, {"email": "ops.tayeb@sting.internal", "password": "very-secret-ops"})
    assert r.status_code == 200 and r.json()["display_name"] == "طيب — تشغيل"
    oh = {"Authorization": f"Bearer {r.json()['access']}"}
    # حساب مالك متجر: بيانات صحيحة لكنه ليس مشغّلاً → permission_denied
    owner_account = create_account("owner@example.com", "owner-pass-1", "مالك")
    with platform_context():
        owner = User.unscoped.get(id=ctx["users"]["owner"].id)
        owner.account = owner_account
        owner.save(update_fields=["account"])
    r = _post(
        c, {}, login, {"email": "owner@example.com", "password": "owner-pass-1", "otp": "123456"}
    )
    assert r.status_code == 403 and r.json()["detail"] == "tenant_account"
    # PLT-02: المستأجرون بحقول تشغيل وفوترة فقط؛ المالك لا يفتحها
    h = _h(ctx["tokens"]["owner"])
    assert c.get("/api/platform/tenants", headers=h).status_code == 403
    lst = c.get("/api/platform/tenants", headers=oh).json()
    assert lst["total"] >= 1 and lst["access_rule"].startswith("قراءة بيانات مستأجر")
    row = next(t for t in lst["tenants"] if t["id"] == str(ctx["tenant"].id))
    assert set(row) >= {
        "plan_label",
        "due_line",
        "devices",
        "technical",
        "status_label",
        "support_access",
        "actions",
    }
    for forbidden in ("sales", "revenue", "customers", "receivable", "items"):
        assert forbidden not in row
    assert row["support_access"] == "لا وصول فعّال"
    assert "دخول كالمالك" not in row["actions"]
    # مرشّح لا يطابق: يقول ما فُحص
    empty = c.get("/api/platform/tenants?filter=sync_stuck", headers=oh).json()
    assert empty["shown"] == 0 and empty["total"] >= 1
    # التفاصيل تُدقَّق؛ وصول الدعم بتذكرة من المالك يظهر فيها
    r = _post(
        c,
        h,
        "/api/org/support-access",
        {"ticket_ref": "SUP-771", "reason": "خلل مزامنة جهاز الكاشير", "hours": 48},
    )
    assert r.status_code == 201 and r.json()["grant"]["ticket_ref"] == "SUP-771"
    assert (
        _post(
            c,
            _h(ctx["tokens"]["manager"]),
            "/api/org/support-access",
            {"ticket_ref": "x", "reason": "y"},
        ).status_code
        == 403
    )
    d = c.get(f"/api/platform/tenants/{ctx['tenant'].id}", headers=oh).json()["tenant"]
    assert d["support_access"] == "مصرَّح 48 ساعة · تذكرة SUP-771"
    assert d["support_grants"][0]["active"] is True and d["entitlement"]["plan_code"]
    assert "لا زر «دخول كالمالك»." in d["limits"]
    assert "sales" not in d and "customers" not in d
    with platform_context():
        assert (
            OperatorAccessLog.objects.filter(action="tenant_detail", tenant=ctx["tenant"]).count()
            == 1
        )
        assert OperatorAccessLog.objects.filter(action="login").count() == 1


def _operator_headers(username: str, name: str) -> dict[str, str]:
    from core.auth.tokens import issue_session_tokens

    with platform_context():
        op = User.unscoped.create(
            tenant=None, username=username, display_name=name, is_platform_staff=True
        )
        ensure_operator(op, "admin")
        _s, rt = issue_session_tokens(op)
    return {"Authorization": f"Bearer {rt.access_token}"}


def test_proof_review_claims_and_announcements(ctx: dict[str, Any]) -> None:  # noqa: F811
    """PLT-03: الحجز 15 دقيقة باسم الزميل، رقم العملية يُفحص قبل الاعتماد، الاعتماد مرة واحدة،
    الرفض بسبب؛ PLT-04: الجمهور قبل الجدولة، لا وعد بميزة خارج الباقة (ACC-104)، الجدولة تُسجَّل
    ولا تُرسل، والإلغاء باسم من نفّذه، وPUB-03 يقرأ النافذة."""
    from datetime import timedelta

    from django.utils import timezone

    c, h = Client(), _h(ctx["tokens"]["owner"])
    oh1 = _operator_headers("op1", "م. الطيب")
    oh2 = _operator_headers("op2", "سارة")
    # إيصالان للمستأجر: الأول يُعتمد؛ الثاني بنفس المرجع يُرفض قبل الاعتماد
    r = _post(c, h, "/api/org/subscription/proofs", {"reference": "TRX-55712", "plan_code": "dual"})
    assert r.status_code == 201, r.json()
    pid = r.json()["proof"]["id"]
    tid = str(ctx["tenant"].id)
    lst = c.get("/api/platform/proofs", headers=oh1).json()
    assert lst["pending_count"] == 1 and lst["claim_minutes"] == 15
    row = lst["proofs"][0]
    assert row["tenant_name"] == ctx["tenant"].name and row["reference"] == "TRX-55712"
    assert row["claim"] is None and row["reference_used"] is None
    assert c.get("/api/platform/proofs", headers=h).status_code == 403
    base = f"/api/platform/proofs/{tid}/{pid}"
    # الطيب يفتحها → محجوزة له؛ سارة ترى الاسم ولا تعتمد (تعارض) وتطلب التسليم
    r = _post(c, oh1, f"{base}/open")
    assert r.status_code == 200 and r.json()["proof"]["claim"]["mine"] is True
    r = _post(c, oh2, f"{base}/open")
    assert r.json()["proof"]["claim"]["by_name"] == "م. الطيب"
    assert r.json()["proof"]["claim"]["mine"] is False
    r = _post(c, oh2, f"{base}/approve")
    assert r.status_code == 409 and r.json()["detail"] == "claimed_by_other"
    assert r.json()["extra"]["by_name"] == "م. الطيب"
    r = _post(c, oh2, f"{base}/handover")
    assert r.status_code == 200 and r.json()["proof"]["claim"]["handover_requested"] is True
    # الرفض بلا سبب مرفوض؛ الاعتماد مرة واحدة
    assert _post(c, oh1, f"{base}/reject", {"reason": ""}).json()["detail"] == "reason_required"
    r = _post(c, oh1, f"{base}/approve")
    assert r.status_code == 200 and r.json()["proof"]["status"] == "approved"
    assert _post(c, oh1, f"{base}/approve").status_code == 409
    # إيصال ثانٍ بنفس المرجع (بعد أن صار السابق معتمداً) → reference_used قبل الاعتماد
    r = _post(c, h, "/api/org/subscription/proofs", {"reference": "TRX-55712", "plan_code": "dual"})
    assert r.status_code == 409  # المستأجر نفسه يُمنع من إعادة الرفع بالمرجع نفسه
    # مستأجر آخر يرفع المرجع نفسه: المراجع يرى أنها مستهلكة بلا اسم المستأجر الآخر
    from conftest import TwoTenants  # noqa: F401
    from core.models import Tenant, TenantSubscription
    from core.subscription import PLANS

    with platform_context():
        t2 = Tenant.unscoped.create(name="متجر ثانٍ", base_currency="SDG", base_currency_exponent=2)
        TenantSubscription.unscoped.create(
            tenant=t2,
            plan_code="single",
            state="active",
            expires_at=timezone.now() + timedelta(days=5),
            renewal_amount_minor=PLANS["single"].price_minor,
        )
        from core.models import SubscriptionProof

        p2 = SubscriptionProof.unscoped.create(
            tenant=t2,
            reference="TRX-55712",
            plan_code="single",
            amount_minor=PLANS["single"].price_minor,
            submitted_by_name="مالك ثانٍ",
        )
    row2 = next(
        p
        for p in c.get("/api/platform/proofs", headers=oh1).json()["proofs"]
        if p["id"] == str(p2.id)
    )
    assert (
        row2["reference_used"]["same_tenant"] is False
        and row2["reference_used"]["tenant_name"] == ""
    )
    r = _post(c, oh1, f"/api/platform/proofs/{t2.id}/{p2.id}/approve")
    assert r.status_code == 400 and r.json()["detail"] == "reference_used"
    r = _post(
        c,
        oh1,
        f"/api/platform/proofs/{t2.id}/{p2.id}/reject",
        {"reason": "رقم العملية مستعمل سابقاً"},
    )
    assert r.status_code == 200 and r.json()["proof"]["status"] == "rejected"
    # PLT-04: الجمهور قبل الجدولة؛ وعد بميزة سوق لكل المتاجر يُمنع؛ الجدولة تُسجَّل؛ PUB-03 يقرأ
    pv = _post(
        c,
        oh1,
        "/api/platform/announcements/preview",
        {"audience": "all", "body": "ميزة سوق مميّزة جديدة", "kind": "notice"},
    ).json()
    assert pv["promise_outside_plan"] is True and pv["targeted"] >= 2
    assert [s["label"] for s in pv["segments"]][0] == "متاجر ذات مزامنة سوق فعّالة"
    starts = (timezone.now() + timedelta(hours=6)).isoformat()
    ends = (timezone.now() + timedelta(hours=6, minutes=40)).isoformat()
    r = _post(
        c,
        oh1,
        "/api/platform/announcements",
        {
            "title": "صيانة مزامنة السوق — الجمعة 03:00–03:40",
            "body": "قد يتأخّر ظهور عروض السوق نحو 40 دقيقة.",
            "audience": "all",
            "starts_at": starts,
            "ends_at": ends,
        },
    )
    assert r.status_code == 200 and r.json()["announcement"]["status"] == "draft"
    aid = r.json()["announcement"]["id"]
    # فحص 2026-10-17 VP04: نهاية قبل البداية، ونافذة ماضية — كلتاهما تُرفضان عند الحفظ
    ann = {"title": "صيانة", "body": "نص", "audience": "all"}
    r = _post(c, oh1, "/api/platform/announcements", {**ann, "starts_at": ends, "ends_at": starts})
    assert (r.status_code, r.json()["detail"]) == (400, "window_invalid")
    past_s = (timezone.now() - timedelta(hours=3)).isoformat()
    past_e = (timezone.now() - timedelta(hours=2)).isoformat()
    r = _post(
        c, oh1, "/api/platform/announcements", {**ann, "starts_at": past_s, "ends_at": past_e}
    )
    assert (r.status_code, r.json()["detail"]) == (400, "window_in_past")
    r = _post(c, oh1, f"/api/platform/announcements/{aid}/schedule")
    assert r.status_code == 400 and r.json()["detail"] == "promise_outside_plan"
    r = _post(
        c,
        oh1,
        "/api/platform/announcements",
        {
            "id": aid,
            "title": "صيانة مزامنة السوق — الجمعة 03:00–03:40",
            "body": "قد يتأخّر ظهور عروض السوق نحو 40 دقيقة.",
            "audience": "market",
            "starts_at": starts,
            "ends_at": ends,
        },
    )
    assert r.json()["announcement"]["audience"] == "market"
    r = _post(c, oh1, f"/api/platform/announcements/{aid}/schedule")
    assert r.status_code == 200 and r.json()["announcement"]["status"] == "scheduled"
    assert r.json()["announcement"]["audience_count"] == pv["segments"][0]["count"]
    st = Client().get("/api/public/status").json()
    assert "صيانة مزامنة السوق" in st["maintenance"]["notice"]
    r = _post(c, oh2, f"/api/platform/announcements/{aid}/cancel")
    assert r.status_code == 200 and r.json()["announcement"]["cancelled_by_name"] == "سارة"
    assert Client().get("/api/public/status").json()["maintenance"]["notice"] == ""


def test_outbound_and_market_verifications(ctx: dict[str, Any]) -> None:  # noqa: F811
    """PLT-05: لوحة الإرسال بلا أسرار — الطابور الفارغ وضع سليم، نفاد الحصة يوقف الحملات أولاً
    (`partial`)، وتعذّر المزوّدين معاً يحتجز لا يُسقط (`server_error`) ويُسجَّل باسم من أعلنه؛
    PLT-06: الطابور بالأقدم أولاً، «أدلة ناقصة» تحتاج سبباً، والتوثيق يُسجَّل بمن قرّر ومتى."""
    from django.test import override_settings

    c, h = Client(), _h(ctx["tokens"]["owner"])
    oh = _operator_headers("op5", "طيب — تشغيل")
    # ---- PLT-05: لا طابور = empty (لا خطأ)، ولا سرّ في الردّ
    p = c.get("/api/platform/outbound", headers=oh).json()
    assert p["state"] == "empty" and p["queue"]["queued"] == 0
    assert [ch["key"] for ch in p["channels"]] == ["sms_primary", "sms_fallback", "push", "email"]
    forbidden = {"api_key", "secret", "token", "endpoint", "password", "dsn"}
    assert all(not (forbidden & set(ch)) for ch in p["channels"])
    assert p["channels"][1]["status"] == "ready" and p["channels"][3]["status_label"] == "سليم"
    # نفاد الحصة (حصة 0 للاختبار) → partial والاحتياطي يستقبل التحويل
    with override_settings(STING_CAMPAIGN_DAILY_QUOTA=0):
        p = c.get("/api/platform/outbound", headers=oh).json()
    assert p["state"] == "partial" and p["quota"]["remaining"] == 0
    assert p["channels"][0]["status"] == "exhausted" and p["channels"][1]["status"] == "receiving"
    # تعطّل معلَن للأساسي ثم الاحتياطي → server_error، مسجَّل باسم المشغّل
    r = _post(
        c, oh, "/api/platform/outbound/channels/sms_primary", {"state": "down", "note": "انقطاع"}
    )
    assert r.status_code == 200 and r.json()["state"] == "empty"
    assert (
        r.json()["channels"][0]["status"] == "down"
        and r.json()["channels"][1]["status"] == "receiving"
    )
    r = _post(c, oh, "/api/platform/outbound/channels/sms_fallback", {"state": "down"})
    assert r.status_code == 200 and r.json()["state"] == "server_error"
    assert _post(c, oh, "/api/platform/outbound/channels/fax", {"state": "down"}).status_code == 400
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="channel_down").count() == 2
    r = _post(c, oh, "/api/platform/outbound/channels/sms_primary", {"state": "up"})
    assert r.json()["channels"][0]["status"] == "ok"
    # المالك (حساب متجر) لا يرى اللوحة
    assert c.get("/api/platform/outbound", headers=h).status_code == 403
    # ---- PLT-06: طلب تحقق من المالك
    v = c.get("/api/platform/verifications", headers=oh).json()
    assert v["pending_count"] == 0 and v["requests"] == [] and v["avg_review_hours_week"] == 0
    assert v["reviewed_week"] == 0  # VP12: لا عيّنة — الواجهة لا تعرض متوسطاً
    assert "التوثيق لا يشمل جودة السلع" in v["badge_text"]
    c.put(
        "/api/market/account",
        {
            "business_address": "الخرطوم بحري",
            "service_area_note": "توصيل داخل المنطقة",
            "accept_terms": True,
            "registry_doc": {"name": "registry.jpg", "data_url": "data:image/jpeg;base64,AAAA"},
        },
        content_type="application/json",
        headers=h,
    )
    assert c.post("/api/market/account/verification/submit", headers=h).status_code == 200
    v = c.get("/api/platform/verifications", headers=oh).json()
    assert v["pending_count"] == 1 and v["requests"][0]["status"] == "pending"
    row = v["requests"][0]
    assert row["status_label"] == "مكتمل المستندات" and "سجل تجاري" in row["docs_line"]
    assert row["has_doc"] is True and row["waiting_hours"] == 0
    tid = row["tenant_id"]
    # المستند يُفتح عند الحاجة وتُسجَّل المشاهدة
    r = _post(c, oh, f"/api/platform/verifications/{tid}/document")
    assert r.status_code == 200 and r.json()["doc_name"] == "registry.jpg"
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="verification_doc_view").count() == 1
    # «أدلة ناقصة» بلا سبب محدّد = خطأ؛ بسبب = يعود للتاجر حقلاً حقلاً
    r = _post(c, oh, f"/api/platform/verifications/{tid}/decide", {"decision": "needs_more"})
    assert r.status_code == 400 and r.json()["detail"] == "reasons_required"
    r = _post(
        c,
        oh,
        f"/api/platform/verifications/{tid}/decide",
        {"decision": "needs_more", "reasons": {"registry_doc": "الطرف الأيسر مقطوع"}},
    )
    assert r.status_code == 200 and r.json()["request"]["status"] == "needs_more"
    assert "الطرف الأيسر مقطوع" in r.json()["request"]["note"]
    assert r.json()["request"]["status_label"] == "ناقص"
    # التاجر يعيد التقديم → يُوثَّق: بمن قرّر ومتى
    assert c.post("/api/market/account/verification/submit", headers=h).status_code == 200
    r = _post(c, oh, f"/api/platform/verifications/{tid}/decide", {"decision": "verified"})
    assert r.status_code == 200
    req = r.json()["request"]
    assert req["status"] == "verified" and req["reviewer_name"] == "طيب — تشغيل"
    assert req["reviewed_at"]
    v = c.get("/api/platform/verifications", headers=oh).json()
    assert v["pending_count"] == 0 and v["requests"][0]["status"] == "verified"
    # القرار الثاني على طلب محسوم
    r = _post(c, oh, f"/api/platform/verifications/{tid}/decide", {"decision": "rejected"})
    assert r.status_code == 400 and r.json()["detail"] == "not_pending"
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="verification_verified").count() == 1


def test_reports_suspension_appeal_and_disputes(
    ctx: dict[str, Any],  # noqa: F811
    two_tenants: Any,
) -> None:
    """PLT-07: تعليق النشر بسبب مصنَّف يراه البائع فوراً ويُخفي العرض من النتائج فقط — لا مساس
    بطلب مؤكَّد ولا بدفتر (ACC-135 · ACC-139)؛ محاولة فتح دفتر البائع تُرفض بنصّ صريح؛ الاعتراض
    مسار مسجَّل يحسمه غيرُ من علّق. PLT-08: الخلافات بزمن الاستجابة، مسار مقترَح وإحالة خارجية بلا
    تحريك رصيد (ACC-148)."""
    import uuid as _uuid
    from datetime import timedelta

    from django.utils import timezone

    from market.models import MarketOffer, MarketOrder
    from market.tests.test_order_flow import _owner_headers
    from market.tests.test_orders import _seed

    c, h = Client(), _h(ctx["tokens"]["owner"])
    op1 = _operator_headers("op7", "م. الطيب")
    op2 = _operator_headers("op8", "سارة")
    sugar, _rice = _seed(two_tenants.b)
    sid = str(two_tenants.b.id)
    hb = _owner_headers(two_tenants.b, "ob7")
    # طلب مؤكَّد على العرض قبل التعليق — يبقى قائماً
    in3 = (timezone.localdate() + timedelta(days=3)).isoformat()
    oid = _post(
        c,
        h,
        "/api/market/orders",
        {
            "op_id": str(_uuid.uuid4()),
            "supplier_tenant_id": sid,
            "kind": "order",
            "lines": [{"offer_id": str(sugar.id), "qty": 10, "price_minor": "118000"}],
        },
    ).json()["order"]["id"]
    _post(
        c,
        hb,
        f"/api/market/orders/{oid}/quote",
        {
            "lines": [{"offer_id": str(sugar.id), "qty_confirmed": 10, "price_minor": "118000"}],
            "valid_until": in3,
            "send": True,
        },
    )
    assert _post(c, h, f"/api/market/orders/{oid}/accept", {"version": 2}).status_code == 200
    # بلاغ انتحال بدليل من المشتري
    r = _post(
        c,
        h,
        "/api/market/reports",
        {
            "offer_id": str(sugar.id),
            "reason": "impersonation",
            "evidence_data_url": "data:image/png;base64,AAAA",
            "evidence_name": "مقارنة.png",
        },
    )
    assert r.status_code == 201
    rep_id = r.json()["report"]["id"]
    p = c.get("/api/platform/reports", headers=op1).json()
    assert p["open_count"] == 1 and p["reports"][0]["ref_label"] == "RP-1"
    row = p["reports"][0]
    assert row["offer"]["confirmed_orders"] == 1 and row["offer"]["suspended"] is False
    assert row["reporter_name"] and row["has_evidence"] is True
    tid = row["tenant_id"]
    url = f"/api/platform/reports/{tid}/{rep_id}/decide"
    # لا زرّ يعدّل دفتر بائع — المحاولة تُرفض بنصّ صريح وتُسجَّل
    r = _post(c, op1, url, {"decision": "ledger"})
    assert r.status_code == 403 and r.json()["detail"] == "operator_scope_publish_only"
    # تعليق بلا سبب مصنَّف = خطأ
    r = _post(c, op1, url, {"decision": "suspend", "reason_text": "x"})
    assert r.status_code == 400 and r.json()["detail"] == "reason_required"
    r = _post(c, op1, url, {"decision": "suspend", "reason_code": "impersonation"})
    assert r.status_code == 400
    r = _post(
        c,
        op1,
        url,
        {
            "decision": "suspend",
            "reason_code": "impersonation",
            "reason_text": "اسم مطابق لبائع موثَّق بلا صلة",
        },
    )
    assert r.status_code == 200 and r.json()["report"]["status"] == "actioned"
    assert r.json()["report"]["offer"]["suspended"] is True
    # يُخفى من النتائج ومن التفصيل العام، ويراه البائع فوراً بسببه، والطلب المؤكَّد لا يُمسّ
    assert all(
        o["id"] != str(sugar.id)
        for g in Client().get("/api/public/market/search?q=سكر").json().get("groups", [])
        for o in g.get("offers", [])
    )
    assert (
        Client().get(f"/api/market/offers/public/{sugar.id}").json()["offer"]["withdrawn"] is True
    )
    mine = c.get(f"/api/market/offers/{sugar.id}", headers=hb).json()["offer"]
    assert mine["suspended"] is True and "انتحال" in mine["suspended_reason"]
    assert mine["status_label"] == "نشر معلَّق"
    with platform_context():
        assert MarketOrder.unscoped.get(id=oid).status == "accepted"
        assert MarketOffer.unscoped.get(id=sugar.id).status == "published"
    r = _post(c, hb, f"/api/market/offers/{sugar.id}/publish")
    assert r.status_code == 400 and r.json()["detail"] == "publish_suspended"
    # القرار الثاني على بلاغ محسوم
    assert _post(c, op1, url, {"decision": "close"}).status_code == 409
    # الاعتراض: بلا نصّ مرفوض؛ ثم يُفتح ويبقى التعليق سارياً
    assert _post(c, hb, f"/api/market/offers/{sugar.id}/appeal", {}).status_code == 400
    r = _post(
        c,
        hb,
        f"/api/market/offers/{sugar.id}/appeal",
        {"note": "رخصتنا باسمنا منذ 2019", "doc_name": "license.jpg", "data_url": "data:,x"},
    )
    assert r.status_code == 200 and r.json()["offer"]["appeal_status"] == "open"
    assert r.json()["offer"]["suspended"] is True
    p = c.get("/api/platform/reports", headers=op1).json()
    assert len(p["appeals"]) == 1 and p["appeals"][0]["suspended_by_name"] == "م. الطيب"
    aurl = f"/api/platform/appeals/{sid}/{sugar.id}/decide"
    # من علّق لا يحسم اعتراضه
    r = _post(c, op1, aurl, {"decision": "reverse", "note": "مستند مقنع"})
    assert r.status_code == 409 and r.json()["detail"] == "same_reviewer"
    r = _post(c, op2, aurl, {"decision": "reverse", "note": "مستند مقنع"})
    assert r.status_code == 200 and r.json()["appeal"]["appeal_status"] == "reversed"
    mine = c.get(f"/api/market/offers/{sugar.id}", headers=hb).json()["offer"]
    assert mine["suspended"] is False and mine["appeal_decision_note"] == "مستند مقنع"
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="ledger_attempt_refused").count() == 1
        assert OperatorAccessLog.objects.filter(action="offer_suspended").count() == 1
        assert OperatorAccessLog.objects.filter(action="appeal_reverse").count() == 1
    # ---- PLT-08: لا خلافات = empty؛ ثم خلاف من استلام ناقص
    d = c.get("/api/platform/disputes", headers=op1).json()
    assert d["state"] == "empty" and d["open_count"] == 0
    # VP12: بلا خلافات لا متوسط استجابة ولا «ضمن الهدف»
    assert d["response_samples"] == 0 and d["within_target"] is False
    sh = _post(
        c,
        hb,
        f"/api/market/orders/{oid}/shipments",
        {"lines": [{"offer_id": str(sugar.id), "qty": 8}]},
    ).json()["shipments"][0]["id"]
    r = _post(
        c,
        h,
        f"/api/market/orders/{oid}/receive",
        {
            "shipment_id": sh,
            "open_dispute": True,
            "lines": [{"offer_id": str(sugar.id), "qty_received": 7, "reason": "صندوق لم يصل"}],
        },
    )
    assert r.status_code == 200 and r.json()["open_disputes"] == ["DSP-1"]
    d = c.get("/api/platform/disputes", headers=op1).json()
    assert d["state"] == "ready" and d["open_count"] == 1 and d["near_limit_count"] == 0
    row = d["disputes"][0]
    assert row["ref_label"] == "DSP-1" and "↔" in row["parties"] and row["remaining_hours"] > 0
    assert row["limit_note"].startswith("ضمن الحدّ") or "المنصة تحفظ" in row["limit_note"]
    assert d["response_target_hours"] == 8 and d["intervention_days"] == 14
    durl = f"/api/platform/disputes/{row['tenant_id']}/{row['id']}"
    assert _post(c, op1, f"{durl}/suggest", {}).status_code == 400
    r = _post(c, op1, f"{durl}/suggest", {"note": "إعادة جدولة موثَّقة بين الطرفين"})
    assert r.status_code == 200 and r.json()["dispute"]["limit_note"].startswith(
        "ضمن الحدّ — مسار مقترَح: إعادة جدولة"
    )
    # الإحالة الخارجية باسم من أحال — ولا رصيد يتحرّك، والطلب يبقى في خلاف
    r = _post(c, op1, f"{durl}/refer")
    assert r.status_code == 200 and r.json()["dispute"]["referred"] is True
    assert r.json()["dispute"]["referred_by_name"] == "م. الطيب"
    assert _post(c, op1, f"{durl}/refer").status_code == 409
    d = c.get("/api/platform/disputes", headers=op1).json()
    assert d["referred_week"] == 1 and d["closed_30d"] == 0
    with platform_context():
        assert MarketOrder.unscoped.get(id=oid).status == "disputed"
    ev = c.get(f"/api/market/orders/{oid}", headers=h).json()["events"]
    assert any(e["kind"] == "dispute_referred" for e in ev)
    assert any(e["kind"] == "mediator_suggested" for e in ev)


def test_health_and_backups(ctx: dict[str, Any]) -> None:  # noqa: F811
    """PLT-09: عدّادات وأطوار وأزمنة بلا محتوى؛ جهاز متأخر يظهر عدداً واسم متجره لا معاملاته؛
    العقدة المتعثّرة = `server_error` وتُغذّي PUB-03. PLT-10: النسخة التي لم تُجرَّب ليست نسخة —
    التجربة المعزولة تُسجَّل بمن نفّذها وRPO/RTO نتيجةً؛ الاستعادة الحيّة تُمنع حتى تكتمل الشروط
    الأربعة ولا تُنفَّذ من هنا (ACC-75)."""
    from datetime import timedelta

    from django.utils import timezone

    from core.models import Session
    from stingops.health import record_backup
    from stingops.models import ServerBackup

    c = Client()
    oh = _operator_headers("op9", "طيب — تشغيل")
    oh2 = _operator_headers("op10", "سارة")
    now = timezone.now()
    env_name = os.environ.get("STING_ENV", "")  # اسم البيئة الفعلي (test محلياً، ci في CI)
    # ---- PLT-09
    h = c.get("/api/platform/health", headers=oh).json()
    assert h["state"] == "ready" and [r["key"] for r in h["rows"]][:2] == ["phases", "oldest"]
    body = str(h)
    for banned in ("invoice", "INV-", "amount", "party_name"):
        assert banned not in body
    assert h["cards"]["late_devices"] == 0 and h["cards"]["p95_limit_ms"] == 800
    # جهاز أبلغ عن 4 أحداث معلّقة ولم يُرَ منذ 5 أيام → متأخر (عدد ومتجر، لا محتوى)
    with platform_context():
        s = Session.objects.filter(tenant=ctx["tenant"], device__isnull=False).first()
        assert s is not None
        s.reported_pending = 4
        s.reported_pending_at = now - timedelta(days=5)
        s.last_seen_at = now - timedelta(days=5)
        s.save(update_fields=["reported_pending", "reported_pending_at", "last_seen_at"])
    h = c.get("/api/platform/health", headers=oh).json()
    assert h["cards"]["late_devices"] == 1 and h["cards"]["late_tenants"] == 1
    oldest = next(r for r in h["rows"] if r["key"] == "oldest")
    assert oldest["status"] == "stuck" and ctx["tenant"].name in oldest["meaning"]
    assert "بلا محو صامت" in oldest["meaning"]
    # معلّق بلا أي كتابة خادمية حديثة = عقدة متعثّرة → server_error، وPUB-03 «متعطل» في المزامنة
    assert h["state"] == "server_error" and h["node"]["held_queue"] == 4
    st = Client().get("/api/public/status").json()
    assert next(x for x in st["components"] if x["id"] == "sync")["state"] == "down"
    with platform_context():
        s.reported_pending = 0
        s.save(update_fields=["reported_pending"])
    st = Client().get("/api/public/status").json()
    assert next(x for x in st["components"] if x["id"] == "sync")["state"] == "ok"
    # ---- PLT-10: بلا نسخ
    b = c.get("/api/platform/backups", headers=oh).json()
    assert b["state"] == "ready" and b["backups"] == [] and b["achieved"]["rpo_minutes"] is None
    ok1 = record_backup(
        kind="nightly", taken_at=now - timedelta(hours=8), size_bytes=1200, status="ok"
    )
    record_backup(kind="weekly", taken_at=now - timedelta(days=4), size_bytes=9000, status="ok")
    b = c.get("/api/platform/backups", headers=oh).json()
    assert b["backups"][0]["integrity_label"] == "صالحة" and b["backups"][0]["last_drill"] is None
    # تجربة معزولة: RPO = عمر النسخة، RTO مقاس، سلامة 100%، باسم من نفّذها
    r = _post(c, oh, f"/api/platform/backups/{ok1.id}/drill")
    assert r.status_code == 200
    d = r.json()["drill"]
    assert d["result"] == "ok" and d["integrity_pct"] == 100 and d["by_name"] == "طيب — تشغيل"
    assert 470 <= d["rpo_minutes"] <= 490 and d["rto_minutes"] >= 1
    assert r.json()["achieved"]["rpo_minutes"] == d["rpo_minutes"]
    assert r.json()["backups"][0]["integrity_label"] == "صالحة ومختبَرة"
    # نسخة ليلية فاشلة = server_error، والفاشلة لا تُجرَّب ولا تُستعاد
    bad = record_backup(
        kind="nightly", taken_at=now - timedelta(hours=1), size_bytes=0, status="failed"
    )
    b = c.get("/api/platform/backups", headers=oh).json()
    assert b["state"] == "server_error" and b["nightly_failed"] is True
    assert b["last_valid_at"].startswith((now - timedelta(hours=8)).date().isoformat())
    r = _post(c, oh, f"/api/platform/backups/{bad.id}/drill")
    assert r.status_code == 400 and r.json()["detail"] == "backup_unusable"
    # استعادة حيّة: الشروط الأربعة — بلا شيء تُمنع بتسمية الناقص، ولا تُنفَّذ أبداً من هنا
    r = _post(c, oh, f"/api/platform/backups/{ok1.id}/live", {})
    assert r.status_code == 400 and r.json()["detail"] == "live_restore_requirements"
    assert r.json()["extra"]["missing"] == [
        "تأكيد كتابيّ لاسم البيئة",
        "موافقة مشغّل ثانٍ",
        "نافذة صيانة معلَنة للتجار",
    ]
    r = _post(
        c,
        oh,
        f"/api/platform/backups/{ok1.id}/live",
        {"environment": env_name, "second_approver": "طيب — تشغيل"},
    )
    assert "موافقة مشغّل ثانٍ" in r.json()["extra"]["missing"]  # الموافق الثاني ليس أنا
    assert "تأكيد كتابيّ لاسم البيئة" not in r.json()["extra"]["missing"]
    r = _post(
        c,
        oh,
        f"/api/platform/backups/{ok1.id}/live",
        {"environment": env_name, "second_approver": "سارة"},
    )
    assert r.json()["extra"]["missing"] == ["نافذة صيانة معلَنة للتجار"]
    # الفاشلة تُمنع ولو اكتمل الباقي
    assert (
        _post(
            c,
            oh2,
            f"/api/platform/backups/{bad.id}/live",
            {"environment": env_name, "second_approver": "طيب — تشغيل"},
        ).status_code
        == 400
    )
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="live_restore_blocked").count() == 4
        assert OperatorAccessLog.objects.filter(action="live_restore_requested").count() == 0
        assert OperatorAccessLog.objects.filter(action="restore_drill").count() == 1
        assert ServerBackup.objects.count() == 3


def test_m0_board_and_entitlements(
    ctx: dict[str, Any],  # noqa: F811
    two_tenants: Any,
) -> None:
    """PLT-11: أرقام M0 من السجلّ — زيارات مجهولة معدودة، وكل مرحلة بمقامها، والتجميع بختمه الزمني
    (`stale` بعد يوم)، وغير حاسم يُقال كذلك (ACC-146)، وقيمة التجارة مرة واحدة (ACC-142).
    PLT-12: الاستحقاق على مستوى الباقة يغيّر `has_feature` فوراً؛ لا تجاوز عام ولا فوق مستأجر؛
    علم بلا نطاق يُمنع."""
    from datetime import timedelta

    from django.utils import timezone

    from core import subscription
    from core.tenancy import tenant_context
    from stingops.models import M0Snapshot

    c = Client()
    oh = _operator_headers("op11", "طيب — تشغيل")
    month = timezone.localdate().strftime("%Y-%m")
    # ---- PLT-11: بلا تجميع = loading؛ زيارتان مجهولتان تُعدّان بلا هوية
    assert c.get("/api/platform/m0", headers=oh).json()["state"] == "loading"
    Client().get("/api/public/market")
    Client().get("/api/public/market/search?q=سكر")
    r = c.post("/api/platform/m0", {"month": month}, content_type="application/json", headers=oh)
    assert r.status_code == 200
    p = r.json()
    assert p["state"] == "empty"  # فرص أقل من 15 → غير حاسم
    st = {s["key"]: s for s in p["snapshot"]["stages"]}
    assert st["visit"]["value"] == 2 and st["visit"]["ratio"] == ""
    assert (
        st["register"]["ratio"].endswith("من الزيارات")
        and st["paid"]["note"] == "لا يُقسم على الزيارات"
    )
    assert p["snapshot"]["targets"]["conclusive"] is False
    assert p["snapshot"]["targets"]["opportunities_min"] == 15
    assert p["snapshot"]["trade"]["executed_value_minor"] == "0"
    # تجميع قديم (أمس) → stale ويبقى مقروءاً بختمه
    with platform_context():
        snap = M0Snapshot.objects.get(month=month)
        snap.computed_at = timezone.now() - timedelta(hours=30)
        snap.save(update_fields=["computed_at"])
    p = c.get(f"/api/platform/m0?month={month}", headers=oh).json()
    assert p["state"] == "stale" and p["snapshot"]["stages"][0]["value"] == 2
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="m0_computed").count() == 1
    # ---- PLT-12: الاستحقاقات
    e = c.get("/api/platform/entitlements", headers=oh).json()
    assert [r["feature"] for r in e["rows"]] == [
        "multi_branch",
        "market_private_prices",
        "market_publish",
        "campaigns",
    ]
    single = next(pl for pl in e["plans"] if pl["code"] == "single")
    cell = next(x for x in single["cells"] if x["feature"] == "market_private_prices")
    assert cell["enabled"] is False and cell["overridden"] is False
    with tenant_context(ctx["tenant"].id):
        sub = subscription.ensure_subscription()
        sub.plan_code = "single"
        sub.save(update_fields=["plan_code"])
        assert subscription.has_feature("market_private_prices") is False
    # لا تجاوز عام ولا فوق مستأجر
    r = _post(
        c,
        oh,
        "/api/platform/entitlements",
        {
            "plan_code": "single",
            "feature": "market_private_prices",
            "enabled": True,
            "apply_all": True,
        },
    )
    assert r.status_code == 403 and r.json()["detail"] == "no_global_override"
    r = _post(
        c,
        oh,
        "/api/platform/entitlements",
        {"tenant_id": str(ctx["tenant"].id), "feature": "market_private_prices", "enabled": True},
    )
    assert r.status_code == 403
    # على مستوى الباقة: يرثه المستأجر فوراً
    r = _post(
        c,
        oh,
        "/api/platform/entitlements",
        {"plan_code": "single", "feature": "market_private_prices", "enabled": True},
    )
    assert r.status_code == 200
    saved = r.json()["saved"]
    assert saved["feature_label"] == "قوائم أسعار خاصة للسوق" and saved["plan_name"] == "فرع واحد"
    assert saved["changed_by_name"] == "طيب — تشغيل"
    with tenant_context(ctx["tenant"].id):
        assert subscription.has_feature("market_private_prices") is True
    with tenant_context(two_tenants.b.id):
        sub_b = subscription.ensure_subscription()
        assert sub_b.plan_code != "single" or subscription.has_feature("market_private_prices")
    # حدّ الفروع صلب — لا يُبدَّل كعلم
    r = _post(
        c,
        oh,
        "/api/platform/entitlements",
        {"plan_code": "single", "feature": "multi_branch", "enabled": True},
    )
    assert r.status_code == 400 and r.json()["detail"] == "feature_invalid"
    # علم تشغيل بلا نطاق يُمنع؛ بنطاق باقة يُحفظ
    r = _post(c, oh, "/api/platform/flags", {"key": "market_beta", "enabled": True})
    assert r.status_code == 400 and r.json()["detail"] == "scope_required"
    r = _post(
        c,
        oh,
        "/api/platform/flags",
        {"key": "market_beta", "scope_kind": "plan", "scope": "dual", "enabled": True},
    )
    assert r.status_code == 200 and r.json()["flags"][0]["scope"] == "dual"
    assert (
        _post(
            c,
            oh,
            "/api/platform/flags",
            {"key": "x", "scope_kind": "env", "scope": "prod", "apply_all": True},
        ).status_code
        == 403
    )
    with platform_context():
        assert OperatorAccessLog.objects.filter(action="entitlement_changed").count() == 1
        assert OperatorAccessLog.objects.filter(action="flag_changed").count() == 1


def test_operator_session_survives_reload_8h_cap_and_logout() -> None:
    """فحص 2026-10-17 VP01 (0005 §١٦٨): الدخول يضع Cookie `HttpOnly` بمسار الإدارة؛ الاستئناف يدوّره
    ويعيد الهوية والدور؛ بعد ثماني ساعات من الدخول يُرفض؛ الخروج يُلغي الجلسة في الخادم."""
    from datetime import timedelta

    from django.utils import timezone

    from core.models import Session
    from stingops.models import OperatorAccessLog
    from stingops.views import OPERATOR_COOKIE

    c = Client()
    acc = create_account("ops.huda@sting.internal", "very-secret-ops", "هدى")
    with platform_context():
        op = User.unscoped.create(
            tenant=None,
            username="ops-h",
            display_name="هدى — تشغيل",
            is_platform_staff=True,
            account=acc,
        )
        ensure_operator(op, "admin")
    r = _post(
        c,
        {},
        "/api/platform/login",
        {"email": "ops.huda@sting.internal", "password": "very-secret-ops"},
    )
    assert r.status_code == 200
    cookie = r.cookies[OPERATOR_COOKIE]
    assert (
        cookie["httponly"] and cookie["path"] == "/api/platform/" and cookie["samesite"] == "Strict"
    )
    # «إعادة التحميل»: لا رمز في الذاكرة — الـCookie يستأنف ويدوّر
    r2 = c.post("/api/platform/resume")
    assert r2.status_code == 200 and r2.json()["display_name"] == "هدى — تشغيل"
    assert r2.json()["access"] and r2.cookies[OPERATOR_COOKIE].value != cookie.value
    oh = {"Authorization": f"Bearer {r2.json()['access']}"}
    assert c.get("/api/platform/tenants", headers=oh).status_code == 200
    # سقف الثماني ساعات من الدخول الأصلي — الاستئناف لا يمدّده
    with platform_context():
        sid = r2.json()["session_id"]
        Session.unscoped.filter(id=sid).update(
            created_at=timezone.now() - timedelta(hours=8, minutes=1)
        )
    # ولا يمدّده التدوير العام برمز التجديد من جسم الرد (مراجعة 2026-12-23 م٦)
    r_body = c.post(
        "/api/auth/refresh",
        {"refresh": r2.json()["refresh"]},
        content_type="application/json",
    )
    assert r_body.status_code == 401
    r3 = c.post("/api/platform/resume")
    assert r3.status_code == 401 and r3.json()["detail"] == "session_expired"
    # دخول جديد ثم خروج: الجلسة تُلغى في الخادم والـCookie يُمسح
    r = _post(
        c,
        {},
        "/api/platform/login",
        {"email": "ops.huda@sting.internal", "password": "very-secret-ops"},
    )
    sid = r.json()["session_id"]
    assert c.post("/api/platform/logout").status_code == 204
    with platform_context():
        assert Session.unscoped.get(id=sid).revoked_at is not None
        assert {a.action for a in OperatorAccessLog.objects.filter(operator=op)} >= {
            "login",
            "resume",
            "logout",
        }
    assert c.post("/api/platform/resume").status_code == 401


def test_similar_owner_names_are_shown_to_the_operator(ctx: dict[str, Any]) -> None:  # noqa: F811
    """0005 §٢٦١: الاسم لا يمنع التسجيل، فيُعرض تشابهه للمشغّل — مالك بحساب آخر واسم مطابق بعد
    التطبيع يظهر؛ ومالك مختلف الاسم لا يظهر."""
    from core.auth.memberships import create_tenant
    from core.models import Tenant

    c = Client()
    oh = _operator_headers("ops_similar", "هدى — تشغيل")
    with platform_context():
        owner = User.unscoped.get(tenant=ctx["tenant"], is_owner=True)
        owner_name = (owner.account.display_name if owner.account else "") or owner.display_name
        twin = create_account("twin@example.com", "x" * 12, f"  {owner_name}  ")
        other = create_account("other@example.com", "x" * 12, "اسم مختلف تماماً")
    for acc, name, rid in (
        (twin, "محل التوأم", "0199bbbb-0000-7000-8000-000000000001"),
        (other, "محل آخر", "0199bbbb-0000-7000-8000-000000000002"),
    ):
        create_tenant(
            acc,
            client_request_id=uuid.UUID(rid),
            name=name,
            sector="grocery",
            currency="SDG",
            first_branch_name="",
        )
    d = c.get(f"/api/platform/tenants/{ctx['tenant'].id}", headers=oh).json()["tenant"]
    assert [s["tenant_name"] for s in d["similar_owners"]] == ["محل التوأم"]
    with platform_context():
        twin_tenant = Tenant.unscoped.get(name="محل التوأم")
    d2 = c.get(f"/api/platform/tenants/{twin_tenant.id}", headers=oh).json()["tenant"]
    assert [s["tenant_id"] for s in d2["similar_owners"]] == [str(ctx["tenant"].id)]


@pytest.fixture
def _fresh_limits() -> Any:
    from django.core.cache import cache

    cache.clear()
    yield
    cache.clear()


def _operator_account(email: str, password: str) -> Any:
    acc = create_account(email, password, "مشغّل")
    with platform_context():
        op = User.unscoped.create(
            tenant=None,
            username=email.split("@")[0],
            display_name="مشغّل — اختبار",
            is_platform_staff=True,
            account=acc,
        )
        ensure_operator(op, "admin")
    return acc


def test_operator_login_locks_after_failures(_fresh_limits: Any) -> None:
    """مراجعة 2026-12-24 (ج٤): باب المشغّل كان بلا عدّاد. الآن قفل الحساب نفسه الذي يحرس دخول
    المتاجر: خمس محاولات فاشلة ثم انتظار معلن، وكلمة المرور الصحيحة لا تفتح أثناءه."""
    from datetime import timedelta

    from django.utils import timezone

    from core.models import Account

    c = Client()
    acc = _operator_account("ops.lock@sting.internal", "very-secret-ops")
    login = "/api/platform/login"
    wrong = {"email": "ops.lock@sting.internal", "password": "guess"}
    right = {"email": "ops.lock@sting.internal", "password": "very-secret-ops"}
    for _ in range(4):
        r = _post(c, {}, login, wrong)
        assert (r.status_code, r.json()["detail"]) == (400, "invalid_credentials")
    r = _post(c, {}, login, wrong)
    assert (r.status_code, r.json()["detail"]) == (429, "retry_after")
    assert r.json()["retry_after_seconds"] == 30 and r.headers["Retry-After"] == "30"
    r = _post(c, {}, login, right)
    assert (r.status_code, r.json()["detail"]) == (429, "retry_after")
    with platform_context():
        Account.unscoped.filter(id=acc.id).update(
            locked_until=timezone.now() - timedelta(seconds=1)
        )
    r = _post(c, {}, login, right)
    assert r.status_code == 200, r.json()
    with platform_context():
        fresh = Account.unscoped.get(id=acc.id)
    assert fresh.failed_logins == 0 and fresh.locked_until is None


def test_operator_login_does_not_confirm_a_store_password_past_its_lock(
    ctx: dict[str, Any],  # noqa: F811
    _fresh_limits: Any,
) -> None:
    """ردّ «حساب متجر» يؤكد كلمة مرور مالك. التخمين من هذا الباب يُحسب على قفل الحساب نفسه، فلا
    يصل إليه أحد من وراء قفل دخول المتاجر (ج٤)."""
    from core.models import Account

    c = Client()
    owner_account = create_account("owner.lock@example.com", "owner-pass-1", "مالك")
    with platform_context():
        owner = User.unscoped.get(id=ctx["users"]["owner"].id)
        owner.account = owner_account
        owner.save(update_fields=["account"])
    login = "/api/platform/login"
    for _ in range(5):
        _post(c, {}, login, {"email": "owner.lock@example.com", "password": "guess"})
    with platform_context():
        locked = Account.unscoped.get(id=owner_account.id)
    assert locked.failed_logins == 5 and locked.locked_until is not None
    r = _post(c, {}, login, {"email": "owner.lock@example.com", "password": "owner-pass-1"})
    assert (r.status_code, r.json()["detail"]) == (429, "retry_after")
    # والقفل واحد: دخول المتاجر يراه أيضاً
    r = _post(
        c,
        {},
        "/api/auth/account/login",
        {"identifier": "owner.lock@example.com", "password": "owner-pass-1"},
    )
    assert r.status_code == 429


def test_operator_login_is_limited_per_address(
    monkeypatch: pytest.MonkeyPatch, _fresh_limits: Any
) -> None:
    """تخمين من عنوان واحد على حسابات كثيرة لا يراه قفل الحساب — حدّ لكل عنوان (ج٤)."""
    from stingops import views

    monkeypatch.setattr(views, "LOGIN_IP_FAILURES", 3)
    c = Client()
    _operator_account("ops.ip@sting.internal", "very-secret-ops")
    login = "/api/platform/login"
    for n in range(3):
        r = _post(c, {}, login, {"email": f"nobody{n}@sting.internal", "password": "guess"})
        assert r.status_code == 400
    r = _post(c, {}, login, {"email": "ops.ip@sting.internal", "password": "very-secret-ops"})
    assert (r.status_code, r.json()["detail"]) == (429, "retry_after")
    assert r.json()["retry_after_seconds"] == views.LOGIN_IP_WINDOW_SECONDS
