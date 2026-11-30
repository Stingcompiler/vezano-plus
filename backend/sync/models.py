"""سجل العمليات المقبولة وأعضائها (§٥.٣، §٨.٣، §٨.٥).

- `Operation`: هوية واحدة لكل (tenant, operation_id) — `UNIQUE` هو ما يمنع تكرار النقل.
- `Member`: كل عضو بهويته الثابتة وتجزئته القانونية ورقم `server_seq` من عداد المستأجر.
- `QuarantinedOperation`: الرفض الدائم والتعارض يُحفظان بأصلهما للمراجعة، لا يُمحيان (§٩.٣).
- الحمولات تُحفظ كما وصلت (JSONB) لإعادة إنتاج التجزئة بإصدارها الأصلي (§٨.٤).
"""

from __future__ import annotations

from typing import ClassVar

from django.db import models
from django.utils import timezone

from core.models import Tenant, TenantScoped
from core.tenancy import TenantManager


class SyncState(models.Model):
    """عداد المستأجر وجيله (§٨.٥). صف واحد لكل مستأجر؛ القفل عليه يسرلسل الكتابة."""

    tenant = models.OneToOneField(
        Tenant, on_delete=models.CASCADE, primary_key=True, related_name="sync_state"
    )
    sync_epoch = models.CharField(max_length=64)
    sync_counter = models.BigIntegerField(default=0)

    objects: ClassVar[TenantManager] = TenantManager()
    unscoped: ClassVar[models.Manager[SyncState]] = models.Manager()

    def __str__(self) -> str:
        return f"{self.tenant_id}@{self.sync_epoch}#{self.sync_counter}"


class Operation(TenantScoped):
    class Status(models.TextChoices):
        ACCEPTED = "accepted", "مقبولة"

    operation_id = models.UUIDField()
    kind = models.CharField(max_length=64)
    op_version = models.PositiveSmallIntegerField()
    device = models.UUIDField()
    actor_user = models.UUIDField()
    members_hash = models.CharField(max_length=64)
    hash_version = models.PositiveSmallIntegerField()
    sync_epoch = models.CharField(max_length=64)
    #: رقم أول عضو — للترتيب فقط؛ أعضاء العملية لهم أرقامهم
    server_seq = models.BigIntegerField()
    received_at = models.DateTimeField(auto_now_add=True)
    #: منفّذ العملية ودوره في فرع الجهاز لحظة تنفيذها (0005 §٢٩٧): تُقاس العملية بهما عند الرفع،
    #: ويبقيان للمراجعة بأثر رجعي ولو تغيّر الدور أو سُحب الفرع بعدها — لا يُمحى شيء
    executor_user = models.UUIDField(null=True, blank=True)
    executor_role = models.CharField(max_length=40, blank=True, default="")
    executor_role_name = models.CharField(max_length=100, blank=True, default="")

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_operation_tenant_id"),
            models.UniqueConstraint(
                fields=["tenant", "operation_id"], name="sync_operation_unique"
            ),
        ]
        indexes = [models.Index(fields=["tenant", "server_seq"], name="sync_op_seq_idx")]

    def __str__(self) -> str:
        return f"{self.kind}:{self.operation_id}"


class Member(TenantScoped):
    operation = models.ForeignKey(Operation, on_delete=models.PROTECT, related_name="members")
    entity = models.CharField(max_length=64)
    entity_id = models.UUIDField()
    schema_version = models.PositiveSmallIntegerField()
    payload = models.JSONField()
    content_hash = models.CharField(max_length=64)
    server_seq = models.BigIntegerField()

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_member_tenant_id"),
            # لكل أثر أعمال عملية مالكة واحدة (§٨.٣ بند ٥)
            models.UniqueConstraint(
                fields=["tenant", "entity", "entity_id"], name="sync_member_entity_unique"
            ),
            models.UniqueConstraint(fields=["tenant", "server_seq"], name="sync_member_seq_unique"),
        ]

    def __str__(self) -> str:
        return f"{self.entity}:{self.entity_id}"


class QuarantinedOperation(TenantScoped):
    class Reason(models.TextChoices):
        CONFLICTED = "conflicted", "تعارض"
        REJECTED = "rejected", "مرفوضة"
        # SYS-07: عمل جهاز مسحوب سُلِّم إلى الحجر باعتماد مقيّد — يسترده المالك
        RECOVERED = "recovered", "مسترد"

    operation_id = models.UUIDField()
    device = models.UUIDField()
    # من أنشأ العملية على الجهاز — من الجلسة الخادمية لا من الحمولة (§٩.٣)
    actor_user = models.UUIDField(null=True, blank=True)
    reason = models.CharField(max_length=12, choices=Reason.choices)
    code = models.CharField(max_length=64)
    detail = models.TextField(blank=True, default="")
    original = models.JSONField()
    received_at = models.DateTimeField(auto_now_add=True)
    reviewed_at = models.DateTimeField(null=True, blank=True)
    reviewed_by = models.UUIDField(null=True, blank=True)
    decision = models.CharField(max_length=200, blank=True, default="")
    # مراجعة المالك (SYS-03): السبب إلزامي، والاسم يبقى مقروءاً في سجل التدقيق بعد القرار
    decision_reason = models.TextField(blank=True, default="")
    decided_by_name = models.CharField(max_length=200, blank=True, default="")

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_quarantine_tenant_id")
        ]

    def __str__(self) -> str:
        return f"{self.reason}:{self.operation_id}"


class OperationFlag(TenantScoped):
    """عملية مرفوعة فوق صلاحية دور منفّذها (O-03؛ د-٢؛ 0005 §٢٩٧): **قُبلت** لأن الجهاز عمل بلا
    اتصال، ووُسمت لتظهر للمالك في «قرارات تنتظرك». الخلية والحدّ والدور محفوظة كما قيست لحظة الرفع،
    فتعديل المصفوفة بعدها لا يغيّر الوسم. اطّلاع المالك يُسجَّل هنا وفي التدقيق، ولا يمحو شيئاً."""

    operation = models.ForeignKey(Operation, on_delete=models.PROTECT, related_name="flags")
    kind = models.CharField(max_length=64)
    #: مفتاح المصفوفة الذي قيست به العملية وسبب التجاوز (`permissions.Decision.reason`)
    permission = models.CharField(max_length=40)
    reason = models.CharField(max_length=40)
    cell_value = models.CharField(max_length=20, blank=True, default="")
    limit_minor = models.BigIntegerField(null=True, blank=True)
    #: مال العملية (البيع والمرتجع والسداد والحركة والعجز) — للعرض والترتيب
    amount_minor = models.BigIntegerField(null=True, blank=True)
    executor_user = models.UUIDField()
    executor_name = models.CharField(max_length=200, blank=True, default="")
    role_code = models.CharField(max_length=40, blank=True, default="")
    role_name = models.CharField(max_length=100, blank=True, default="")
    branch = models.UUIDField(null=True, blank=True)
    branch_name = models.CharField(max_length=200, blank=True, default="")
    device = models.UUIDField()
    occurred_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    acknowledged_at = models.DateTimeField(null=True, blank=True)
    acknowledged_by = models.UUIDField(null=True, blank=True)
    acknowledged_by_name = models.CharField(max_length=200, blank=True, default="")
    acknowledge_note = models.TextField(blank=True, default="")

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_opflag_tenant_id"),
            models.UniqueConstraint(
                fields=["tenant", "operation", "permission"], name="sync_opflag_unique"
            ),
        ]
        indexes = [models.Index(fields=["tenant", "acknowledged_at"], name="sync_opflag_open")]

    def __str__(self) -> str:
        return f"{self.permission}:{self.reason}:{self.kind}"


class SupportReport(TenantScoped):
    """تقرير دعم (SYS-11؛ §١٣.٦): ما يُرسل معروضٌ قبل الإرسال — إصدار التطبيق والجهاز ومساحته وسجل
    الأخطاء التقنية ومعرّفات العمليات المتعثّرة وحالة المزامنة؛ لا أسماء ولا مبالغ ولا رموز. الإرسال
    قرار المالك (ACC-87)."""

    reference = models.CharField(max_length=32)
    device = models.UUIDField()
    user = models.UUIDField()
    user_name = models.CharField(max_length=200, blank=True, default="")
    app_version = models.CharField(max_length=40, blank=True, default="")
    payload = models.JSONField()
    note = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_supportreport_tenant_id"),
            models.UniqueConstraint(
                fields=["tenant", "reference"], name="sync_supportreport_reference"
            ),
        ]

    def __str__(self) -> str:
        return self.reference


class Feedback(TenantScoped):
    """ملاحظة من مستخدم المنشأة إلى فريق فيزانو (0005 §٢٦٤): اقتراح أو مشكلة أو رأي. يرسلها أي دور —
    لا تحمل بيانات دفتر؛ النص يُخفى منه ما يشبه رقم هاتف قبل الحفظ. الحالة والردّ يكتبهما المشغّل
    ويراهما المرسل في «ملاحظاتي». `client_id` يجعل إعادة الإرسال من الطابور المحلي آمنة."""

    class Kind(models.TextChoices):
        SUGGESTION = "suggestion", "اقتراح"
        PROBLEM = "problem", "مشكلة"
        OPINION = "opinion", "رأي"

    class Status(models.TextChoices):
        NEW = "new", "جديدة"
        STUDYING = "studying", "قيد الدراسة"
        DONE = "done", "نُفّذت"
        DECLINED = "declined", "لن تُنفّذ"

    reference = models.CharField(max_length=32)
    client_id = models.UUIDField()
    kind = models.CharField(max_length=12, choices=Kind.choices)
    text = models.TextField()
    contact_ok = models.BooleanField(default=False)
    screen = models.CharField(max_length=40, blank=True, default="")
    platform = models.CharField(max_length=10, blank=True, default="")
    app_version = models.CharField(max_length=40, blank=True, default="")
    user = models.UUIDField()
    user_name = models.CharField(max_length=200, blank=True, default="")
    device = models.UUIDField(null=True, blank=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.NEW)
    reply = models.TextField(blank=True, default="")
    updated_by_name = models.CharField(max_length=200, blank=True, default="")
    updated_at = models.DateTimeField(null=True, blank=True)
    #: متى رأى المرسل آخر تحديث من الفريق — ما بعده «ردّ جديد»
    seen_at = models.DateTimeField(null=True, blank=True)
    #: 0005 §٢٦٧: لقطة شاشة اختيارية (data URL لصورة، حتى 1.5 ميغابايت) — يراها الفريق وحده
    attachment = models.TextField(blank=True, default="")
    attachment_name = models.CharField(max_length=120, blank=True, default="")
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_feedback_tenant_id"),
            models.UniqueConstraint(fields=["tenant", "reference"], name="sync_feedback_reference"),
            models.UniqueConstraint(fields=["tenant", "client_id"], name="sync_feedback_client_id"),
        ]
        indexes = [models.Index(fields=["status", "created_at"], name="sync_feedback_status")]

    def __str__(self) -> str:
        return self.reference


class BackupCopy(TenantScoped):
    """نسخة محلية مشفّرة مرفوعة إلى تخزين المنشأة (SYS-05 «رفع النسخة»): الغلاف كما صدر من الجهاز —
    الخادم لا يملك كلمة الحماية ولا يفكّ التشفير؛ يحفظ الغلاف ويعيد مرجعاً. حدّ الحجم 15 ميغابايت."""

    device = models.UUIDField()
    user = models.UUIDField()
    file_name = models.CharField(max_length=200)
    exported_at = models.DateTimeField()
    size_bytes = models.BigIntegerField()
    counts = models.JSONField(default=dict)
    envelope = models.TextField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["tenant", "id"], name="sync_backupcopy_tenant_id"),
        ]

    def __str__(self) -> str:
        return self.file_name


from sync.models_log import (  # noqa: E402, F401 — تسجيل النماذج
    AccessManifest,
    BootstrapImage,
    BootstrapPage,
    Snapshot,
    SyncLog,
)
