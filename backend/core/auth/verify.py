"""رمز التحقق المحايد للقناة (G-02 — 13-D8) وبديله اليدوي (0005 §٢).

السياسة كلها هنا وتُعاد للواجهة في كل استجابة، فلا تُكرَّر ثوابت في العميل:
- الرمز ست خانات يعيش `code_ttl_seconds`؛ إعادة الإرسال بعد `resend_after_seconds` وبحدّ
  `max_resends`؛ بعد `max_send_failures` فشلاً في الإرسال يُقترح التحقق اليدوي.
- المرسِل واجهة `VerificationSender` تبنيها `core.auth.senders` من البيئة (واتساب ثم نصية للهاتف،
  SMTP للبريد — 0005 §١١٧)؛ بلا إعداد يبقى `StoredSender` يحفظ الرمز ليُقرأ في التطوير من نقطة
  السيناريو، ويفشل عمداً تحت مفتاح العطل `verify_send_fail`.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import uuid
from dataclasses import asdict, dataclass
from datetime import timedelta
from typing import Any, Protocol

from django.conf import settings
from django.contrib.auth.hashers import check_password, make_password
from django.db import transaction
from django.db.models import Sum
from django.utils import timezone
from rest_framework_simplejwt.tokens import Token

from core.auth.accounts import normalize_identifier
from core.ids import uuid7
from core.models import ManualVerificationRequest, VerificationCode
from core.scenario import faults
from core.tenancy import platform_context

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class VerifyPolicy:
    code_length: int = 6
    code_ttl_seconds: int = 10 * 60
    resend_after_seconds: int = 60
    max_resends: int = 2
    max_send_failures: int = 3
    max_confirm_attempts: int = 5

    def as_dict(self) -> dict[str, int]:
        return asdict(self)


POLICY = VerifyPolicy()


class VerificationSender(Protocol):
    def send(self, identifier: str, code: str) -> None:
        """يرفع SendFailed عند تعذّر الإرسال."""


class SendFailed(Exception):
    pass


# الرموز الأخيرة بالنص للتطوير فقط — تُقرأ عبر حارس السيناريو (§١٥.٤)، لا في الإنتاج
_dev_codes: dict[tuple[str, str], str] = {}


class StoredSender:
    def send(self, identifier: str, code: str) -> None:
        if "verify_send_fail" in faults.active():
            raise SendFailed
        if faults.enabled():
            _dev_codes[(identifier, "*")] = code


_SENDER: VerificationSender | None = None


def sender() -> VerificationSender:
    """المرسِل من البيئة (0005 §١١٧ — `core.auth.senders`)؛ يُبنى مرة عند أول إرسال."""
    global _SENDER
    if _SENDER is None:
        from core.auth.senders import build_sender

        _SENDER = build_sender()
    return _SENDER


def dev_code_for(identifier: str) -> str | None:
    if not faults.enabled():
        return None
    return _dev_codes.get((normalize_identifier(identifier)[0], "*"))


class VerifiedTicket(Token):
    """يثبت أن المعرّف تحقّق لغرض بعينه؛ تستهلكه الخطوة التالية (تسجيل/كلمة مرور جديدة)."""

    token_type = "verified"  # noqa: S105 — نوع الرمز لا سرّ
    lifetime = timedelta(minutes=15)


class ResendTooSoon(Exception):
    def __init__(self, retry_after_seconds: int) -> None:
        super().__init__(str(retry_after_seconds))
        self.retry_after_seconds = retry_after_seconds


class ResendLimit(Exception):
    pass


class SendUnavailable(Exception):
    """فشل الإرسال؛ `failures` كم مرة، و`manual_suggested` حين بلغ الحدّ."""

    def __init__(self, failures: int) -> None:
        super().__init__(str(failures))
        self.failures = failures
        self.manual_suggested = failures >= POLICY.max_send_failures


class CodeExpired(Exception):
    pass


class CodeInvalid(Exception):
    def __init__(self, attempts_left: int) -> None:
        super().__init__(str(attempts_left))
        self.attempts_left = attempts_left


def _code_for(record_id: uuid.UUID) -> str:
    """رمز السجل مشتقّ من هويته بمفتاح الخادم: إعادة الإرسال ترسل الرمز نفسه (D26) دون حفظه نصاً.

    كان كل طلب يولّد رمزاً عشوائياً جديداً ويرسله، والمحفوظ تجزئة الأول وحده، فالرمز المُعاد لا
    يُقبل أبداً (مراجعة 2026-12-23 م١).
    """
    digest = hmac.new(
        settings.SECRET_KEY.encode(), b"verify:" + str(record_id).encode(), hashlib.sha256
    ).digest()
    return str(int.from_bytes(digest[:8], "big") % 10**POLICY.code_length).zfill(POLICY.code_length)


def _live(identifier: str, purpose: str, now: Any) -> VerificationCode | None:
    return (
        VerificationCode.unscoped.select_for_update()
        .filter(
            identifier=identifier, purpose=purpose, consumed_at__isnull=True, expires_at__gt=now
        )
        .order_by("-created_at")
        .first()
    )


@dataclass(frozen=True)
class RequestResult:
    expires_at: Any
    resend_after_seconds: int
    resends_left: int
    sends: int


def _phone_sends_today(now: Any) -> int:
    """ما أُرسل إلى هواتف في آخر 24 ساعة — كل رسالة منها بثمن."""
    total = (
        VerificationCode.unscoped.filter(created_at__gt=now - timedelta(days=1))
        .exclude(identifier__contains="@")
        .aggregate(n=Sum("sends"))["n"]
    )
    return int(total or 0)


def _record_failure(record_id: uuid.UUID, before: tuple[int, Any] | None) -> int:
    """المزوّد رفض: تُعاد عدّادات الإرسال كما كانت، ويزيد عدّاد الفشل على آخر سجل حديث."""
    now = timezone.now()
    with platform_context():
        live = VerificationCode.unscoped.select_for_update().get(id=record_id)
        if before is not None:
            live.sends, live.last_sent_at = before
        else:
            # لم يُرسل قط: منتهٍ منذ الآن فلا يُقبل تأكيده، والفشل يتراكم على سابقه إن وُجد
            earlier = (
                VerificationCode.unscoped.select_for_update()
                .filter(
                    identifier=live.identifier,
                    purpose=live.purpose,
                    consumed_at__isnull=True,
                    created_at__gt=now - timedelta(seconds=POLICY.code_ttl_seconds),
                )
                .exclude(id=live.id)
                .order_by("-created_at")
                .first()
            )
            if earlier is not None:
                live.delete()
                live = earlier
            else:
                live.sends, live.expires_at = 0, now
        live.send_failures += 1
        live.save(update_fields=["sends", "last_sent_at", "expires_at", "send_failures"])
        return int(live.send_failures)


def request_code(raw_identifier: str, purpose: str) -> RequestResult:
    """إرسال أول أو إعادة إرسال. لا يكشف وجود الحساب: الرمز يُنشأ للمعرّف أياً كان (رفض R-05).

    يُحجز الإرسال في السجل ويُلتزم، ثم يُنادى المزوّد **خارج** المعاملة: كان بطؤه يُمسك قفل الصف
    واتصال القاعدة طوال المهلة (مراجعة 2026-12-23 م٩)، والحجز قبله يمنع طلبين متزامنين من إرسالين.
    """
    identifier, _ = normalize_identifier(raw_identifier)
    now = timezone.now()
    before: tuple[int, Any] | None = None
    with platform_context():
        live = _live(identifier, purpose, now)
        if live is not None:
            since = (now - live.last_sent_at).total_seconds()
            if since < POLICY.resend_after_seconds:
                raise ResendTooSoon(int(POLICY.resend_after_seconds - since) + 1)
            if live.sends - 1 >= POLICY.max_resends:
                raise ResendLimit
        if "@" not in identifier and _phone_sends_today(now) >= settings.STING_PHONE_CODES_PER_DAY:
            logger.error("verify: daily phone code ceiling reached")
            raise ResendLimit
        if live is None:
            new_id = uuid7()
            live = VerificationCode.unscoped.create(
                id=new_id,
                identifier=identifier,
                purpose=purpose,
                code_hash=make_password(_code_for(new_id)),
                expires_at=now + timedelta(seconds=POLICY.code_ttl_seconds),
                last_sent_at=now,
            )
        else:
            # الرمز يبقى نفسه عند إعادة الإرسال — «فتصل ثلاثة رموز ويُربك أيّها الصالح» (D26)
            before = (live.sends, live.last_sent_at)
            live.sends += 1
            live.last_sent_at = now
            # المرسَل هو المقبول: يطابق التجزئة القائمة، ويصحّح سجلاً أُنشئ قبل الاشتقاق
            live.code_hash = make_password(_code_for(live.id))
            live.save(update_fields=["sends", "last_sent_at", "code_hash"])
    try:
        sender().send(identifier, _code_for(live.id))
    except SendFailed:
        raise SendUnavailable(_record_failure(live.id, before)) from None
    return RequestResult(
        expires_at=live.expires_at,
        resend_after_seconds=POLICY.resend_after_seconds,
        resends_left=max(POLICY.max_resends - (live.sends - 1), 0),
        sends=live.sends,
    )


def confirm_code(raw_identifier: str, purpose: str, code: str) -> str:
    """يعيد تذكرة «تحقّق» أو يرفع CodeExpired / CodeInvalid (بعد المعاملة ليبقى عدّاد المحاولات)."""
    identifier, _ = normalize_identifier(raw_identifier)
    now = timezone.now()
    failure: Exception | None = None
    with platform_context(), transaction.atomic():
        live = _live(identifier, purpose, now)
        if live is None or live.confirm_attempts >= POLICY.max_confirm_attempts:
            failure = CodeExpired()
        elif not check_password(code.strip().translate(_DIGITS), live.code_hash):
            live.confirm_attempts += 1
            live.save(update_fields=["confirm_attempts"])
            failure = CodeInvalid(POLICY.max_confirm_attempts - live.confirm_attempts)
        else:
            live.consumed_at = now
            live.save(update_fields=["consumed_at"])
    if failure is not None:
        raise failure
    ticket = VerifiedTicket()
    ticket["idn"] = identifier
    ticket["purpose"] = purpose
    return str(ticket)


_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")


def open_manual_request(
    raw_identifier: str, purpose: str, tenant_name: str
) -> ManualVerificationRequest:
    identifier, _ = normalize_identifier(raw_identifier)
    with platform_context():
        return ManualVerificationRequest.unscoped.create(
            identifier=identifier, purpose=purpose, tenant_name=tenant_name.strip()
        )
