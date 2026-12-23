"""محرك قبول PUSH (§٨.٣) — يطبّق قواعد القبول العشر.

1. معاملة مستقلة لكل عملية (لا atomic خارجي يلف النقل).
2. الأعضاء قائمة كاملة وثابتة؛ الناقص يرفض العملية كلها؛ التحقق يتبع kind/op_version.
3. UNIQUE(tenant, operation_id) + تفرد الأعضاء يمنعان التكرار؛ الإعادة تُقارن بالمحتوى لا بالترتيب.
4. العضو الزائد/الناقص/المختلف → conflicted؛ لا عضو جديد تحت هوية معتمدة.
5. لكل أثر عملية مالكة واحدة؛ المرجع إلى أثر قديم تبعية لا عضو.
6. التبعية غير المؤكدة تُرفق كاملة في النقل نفسه أو تنتظر.
7. التبعيات بترتيب طوبولوجي مع كشف الدورات؛ رفض الأب يمنع التابع لا المستقل.
8. القيود المؤجلة داخل العملية (المفاتيح المركبة DEFERRABLE في الهجرات).
9. ACK بعد COMMIT الحقيقي؛ فشل الالتزام يُسجَّل رفضاً بعد التراجع.
10. انقطاع الرد ≠ فشل: الإعادة بنفس الهويات → duplicate للملتزم.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

from django.db import DatabaseError, OperationalError, transaction

from core.tenancy import require_tenant, tenant_context
from sync.appliers import BusinessConflict, apply_member
from sync.canonical import HASH_VERSION, CanonicalError, content_hash, members_hash
from sync.counter import EpochMismatch, lock_and_reserve
from sync.governance import govern, record_flags
from sync.kinds import KindError, KindSpec, get_kind
from sync.models import Member, Operation, QuarantinedOperation
from sync.models_log import SyncLog
from sync.scopes import scope_for

logger = logging.getLogger(__name__)

Status = Literal["accepted", "duplicate", "conflicted", "rejected", "pending_dependency"]

PROTOCOL_VERSION = 1


@dataclass(frozen=True)
class MemberReceipt:
    entity: str
    id: str
    server_seq: str


@dataclass
class OperationResult:
    operation_id: str
    status: Status
    code: str = ""
    detail: str = ""
    member_receipts: list[MemberReceipt] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"operation_id": self.operation_id, "status": self.status}
        if self.code:
            out["code"] = self.code
        if self.detail:
            out["detail"] = self.detail
        if self.member_receipts:
            out["member_receipts"] = [r.__dict__ for r in self.member_receipts]
        return out


@dataclass(frozen=True)
class PushResponse:
    protocol_version: int
    sync_epoch: str
    request_id: str
    results: list[OperationResult]
    server_seq_high: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "protocol_version": self.protocol_version,
            "sync_epoch": self.sync_epoch,
            "request_id": self.request_id,
            "results": [r.as_dict() for r in self.results],
            # معلومة تشخيص — لا يجوز تقديم مؤشرات PULL إليها (§٨.٣)
            "server_seq_high": self.server_seq_high,
        }


class PushError(Exception):
    def __init__(self, code: str, detail: str = "") -> None:
        self.code, self.detail = code, detail
        super().__init__(f"{code}: {detail}")


# ------------------------------------------------------------------ التحقق البنيوي
def _uuid(value: Any, what: str) -> uuid.UUID:
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError) as e:
        raise KindError(f"{what}: not a uuid") from e


def _check_id_fields(entity: str, fields: tuple[str, ...], payload: Mapping[str, Any]) -> None:
    """كل حقل معرّف في الحمولة (`…_id`، وعناصر `…_ids`) معرّف صالح أو فارغ — يُرفض هنا رفضاً دائماً
    مسمّى، لا في المُطبِّق باستثناء يُسقط النقل (مراجعة 2026-11-10 ع-٣)."""
    for name in fields:
        value = payload.get(name)
        if value in (None, ""):
            continue
        if name.endswith("_id"):
            _uuid(value, f"{entity}.{name}")
        elif name.endswith("_ids") and isinstance(value, list):
            for item in value:
                _uuid(item, f"{entity}.{name}")


@dataclass(frozen=True)
class ParsedMember:
    entity: str
    entity_id: uuid.UUID
    schema_version: int
    payload: Mapping[str, Any]
    content_hash: str


@dataclass(frozen=True)
class ParsedOperation:
    operation_id: uuid.UUID
    kind: str
    op_version: int
    spec: KindSpec
    dependencies: tuple[uuid.UUID, ...]
    members: tuple[ParsedMember, ...]
    members_hash: str
    raw: Mapping[str, Any]

    @property
    def member_keys(self) -> set[tuple[str, uuid.UUID]]:
        return {(m.entity, m.entity_id) for m in self.members}


def parse_operation(raw: Mapping[str, Any]) -> ParsedOperation:
    """يتحقق من الغلاف والأعضاء والحقول القانونية ويحسب التجزئات؛ أي خلل = KindError (رفض دائم)."""
    op_id = _uuid(raw.get("operation_id"), "operation_id")
    kind = str(raw.get("kind", ""))
    try:
        op_version = int(raw.get("op_version", 0))
    except (TypeError, ValueError) as e:
        raise KindError("op_version: not an int") from e
    spec = get_kind(kind, op_version)
    deps = tuple(_uuid(d, "dependency") for d in raw.get("dependencies", []) or [])
    raw_members = raw.get("members")
    if not isinstance(raw_members, list) or not raw_members:
        raise KindError("members: empty")

    parsed: list[ParsedMember] = []
    seen: set[tuple[str, uuid.UUID]] = set()
    for m in raw_members:
        if not isinstance(m, Mapping):
            raise KindError("member must be an object")
        entity = str(m.get("entity", ""))
        espec = spec.entities.get(entity)
        if espec is None:
            raise KindError(f"member entity {entity!r} not allowed for {kind}")
        entity_id = _uuid(m.get("id"), "member id")
        if (entity, entity_id) in seen:
            raise KindError(f"duplicate member {entity}:{entity_id}")
        seen.add((entity, entity_id))
        if str(m.get("schema_version", "")) != str(espec.schema_version):
            raise KindError(f"{entity}: unsupported schema_version")
        payload = m.get("payload")
        if not isinstance(payload, dict):
            raise KindError(f"{entity}: payload must be an object")
        missing = [f for f in espec.required if payload.get(f) in (None, "")]
        if missing:
            raise KindError(f"{entity}: missing {missing}")
        try:
            digest = content_hash(payload, espec.fields)
        except CanonicalError as e:
            raise KindError(f"{entity}: {e}") from e
        if espec.id_field is not None and str(payload.get(espec.id_field)) != str(entity_id):
            raise KindError(f"{entity}: {espec.id_field} must equal member id")
        _check_id_fields(entity, espec.fields, payload)
        espec.validate(payload)
        parsed.append(ParsedMember(entity, entity_id, espec.schema_version, payload, digest))

    counts: dict[str, int] = {}
    for m in parsed:
        counts[m.entity] = counts.get(m.entity, 0) + 1
    for entity, (lo, hi) in spec.members.items():
        n = counts.get(entity, 0)
        if n < lo or (hi is not None and n > hi):
            raise KindError(
                f"{entity}: expected {lo}..{hi if hi is not None else '∞'} members, got {n}"
            )

    grouped: dict[str, list[Mapping[str, Any]]] = {}
    for m in parsed:
        grouped.setdefault(m.entity, []).append(m.payload)
    spec.validate_operation(grouped)

    return ParsedOperation(
        operation_id=op_id,
        kind=kind,
        op_version=op_version,
        spec=spec,
        dependencies=deps,
        members=tuple(parsed),
        members_hash=members_hash({(m.entity, str(m.entity_id)): m.content_hash for m in parsed}),
        raw=raw,
    )


# ------------------------------------------------------------------ الترتيب الطوبولوجي (بند ٧)
def order_operations(
    ops: list[ParsedOperation],
) -> tuple[list[ParsedOperation], dict[uuid.UUID, str]]:
    """يرتّب حسب التبعيات داخل النقل؛ يعيد (المرتّبة، الدورات المكتشفة كأخطاء).

    ما لا تبعية بينه يُطبَّق بترتيب الجهاز في النقل (طابوره بترتيب الحفظ) لا بترتيب المعرّف:
    معرّفا UUIDv7 في الملّي ثانية نفسها قد ينعكسان فيسبق المرتجعُ بيعَه (0005 §١٣٠)."""
    by_id = {op.operation_id: op for op in ops}
    position = {op.operation_id: i for i, op in enumerate(ops)}
    # التبعية قد تشير إلى operation_id أو إلى entity_id لعضو في عملية داخل النقل
    entity_owner: dict[uuid.UUID, uuid.UUID] = {
        m.entity_id: op.operation_id for op in ops for m in op.members
    }
    graph: dict[uuid.UUID, set[uuid.UUID]] = {}
    for op in ops:
        edges: set[uuid.UUID] = set()
        for dep in op.dependencies:
            target = dep if dep in by_id else entity_owner.get(dep)
            if target is not None and target != op.operation_id:
                edges.add(target)
        graph[op.operation_id] = edges

    ordered: list[ParsedOperation] = []
    state: dict[uuid.UUID, int] = {}  # 0 unvisited, 1 visiting, 2 done
    cyclic: dict[uuid.UUID, str] = {}

    def visit(node: uuid.UUID, path: list[uuid.UUID]) -> None:
        st = state.get(node, 0)
        if st == 2:
            return
        if st == 1:
            cycle = path[path.index(node) :] + [node]
            for n in cycle:
                cyclic[n] = "dependency_cycle"
            return
        state[node] = 1
        for dep in sorted(graph[node], key=lambda d: position[d]):
            visit(dep, [*path, node])
        state[node] = 2
        ordered.append(by_id[node])

    for op in ops:
        visit(op.operation_id, [])
    return ordered, cyclic


# ------------------------------------------------------------------ القبول
def _dependency_satisfied(
    tenant_id: uuid.UUID, dep: uuid.UUID, accepted_now: set[uuid.UUID], entities_now: set[uuid.UUID]
) -> bool:
    if dep in accepted_now or dep in entities_now:
        return True
    if Operation.unscoped.filter(tenant_id=tenant_id, operation_id=dep).exists():
        return True
    return Member.unscoped.filter(tenant_id=tenant_id, entity_id=dep).exists()


def _compare_existing(existing: Operation, op: ParsedOperation) -> OperationResult:
    """الإعادة: مطابقة كاملة → duplicate بأرقامها الأصلية؛ أي اختلاف → conflicted (بند ٣–٤)."""
    if existing.kind != op.kind or existing.op_version != op.op_version:
        return OperationResult(str(op.operation_id), "conflicted", "kind_mismatch")
    if existing.members_hash != op.members_hash:
        existing_keys = {(m.entity, m.entity_id) for m in existing.members.all()}
        if existing_keys != op.member_keys:
            return OperationResult(str(op.operation_id), "conflicted", "membership_mismatch")
        return OperationResult(str(op.operation_id), "conflicted", "content_mismatch")
    receipts = [
        MemberReceipt(m.entity, str(m.entity_id), str(m.server_seq))
        for m in existing.members.order_by("server_seq")
    ]
    return OperationResult(str(op.operation_id), "duplicate", member_receipts=receipts)


def _quarantine(
    tenant_id: uuid.UUID,
    device_id: uuid.UUID,
    raw: Mapping[str, Any],
    reason: str,
    code: str,
    detail: str,
) -> None:
    op_id = raw.get("operation_id")
    try:
        op_uuid = uuid.UUID(str(op_id))
    except (ValueError, TypeError):
        op_uuid = uuid.UUID(int=0)
    with tenant_context(tenant_id):
        QuarantinedOperation.unscoped.create(
            tenant_id=tenant_id,
            operation_id=op_uuid,
            device=device_id,
            reason=reason,
            code=code,
            detail=detail[:2000],
            original=dict(raw),
        )


#: حقول الحمولة التي تحمل فرع العملية — يجب أن تساوي فرع الجهاز الناقل. `branch_to_id` وجهة
#: التحويل: فرع آخر من المنشأة نفسها بطبيعته، يتحقق منه مُطبِّق التحويل.
_BRANCH_FIELDS = ("branch_id", "branch_from_id")
#: حقول الحمولة التي تنسب العملية إلى مستخدم — يجب أن يكون من المنشأة نفسها
_USER_FIELDS = ("user_id", "actor_user_id")


def _identity_problem(
    tenant_id: uuid.UUID, branch_id: str, op: ParsedOperation
) -> tuple[str, str] | None:
    """(الرمز، التفصيل) إن حملت العملية فرعاً غير فرع جهازها أو مستخدماً من خارج المنشأة.

    الجهاز مسجَّل لفرع واحد (§١٠.١) وكل عميل يكتب فرع جهازه؛ فرع آخر لا يأتي إلا من طلب مُعدّ:
    جهاز الفرع الأول كان يكتب بيعاً ومخزوناً في الثاني، وفرع غير موجود يُقبل بيعاً بلا أثر مخزني.
    المُدخِل يجوز أن يختلف عن صاحب الجلسة (جهاز مشترك يرفع عمل زميل دون اتصال) لكنه من المنشأة."""
    from core.models import User

    users: set[str] = set()
    for m in op.members:
        if branch_id:
            for name in _BRANCH_FIELDS:
                value = m.payload.get(name)
                if value not in (None, "") and str(value) != branch_id:
                    return "branch_out_of_scope", f"{m.entity}.{name}"
        users.update(str(m.payload[n]) for n in _USER_FIELDS if m.payload.get(n))
    for raw in sorted(users):
        if not _is_uuid(raw) or not User.unscoped.filter(tenant_id=tenant_id, id=raw).exists():
            return "user_out_of_scope", raw
    return None


def _commit_operation(
    tenant_id: uuid.UUID,
    device_id: uuid.UUID,
    actor_user_id: uuid.UUID,
    op: ParsedOperation,
    expected_epoch: str,
    scope_id: str = "",
) -> OperationResult:
    """معاملة واحدة للعملية: قفل المستأجر → فحص التكرار → حجز الأرقام → إدراج → COMMIT → ACK.

    السياق يُفتح هنا لا حول النقل كله: كان النقل بمئات العمليات معاملة واحدة تقفل كل أجهزة
    المستأجر حتى آخره، وتضيع كلها إن انتهت مهلة الطلب (مراجعة 2026-12-23 م٨).

    القفل يسبق فحص التكرار عمداً: إعادة النقل نفسه من مسارين متزامنين (بند ١٠) تجد الأول ملتزماً
    فتعود duplicate، لا تصطدم بقيد التفرد فتُرفض. لا يُحجز رقم للمكرر (الحجز بعد الفحص).
    """
    try:
        with tenant_context(tenant_id):
            return _commit_operation_tx(
                tenant_id, device_id, actor_user_id, op, expected_epoch, scope_id
            )
    except BusinessConflict as e:
        # تراجعت المعاملة كلها؛ يُحجر الأصل بسببه (بند ٤)
        return OperationResult(str(op.operation_id), "conflicted", e.code, e.detail)


def _commit_operation_tx(
    tenant_id: uuid.UUID,
    device_id: uuid.UUID,
    actor_user_id: uuid.UUID,
    op: ParsedOperation,
    expected_epoch: str,
    scope_id: str,
) -> OperationResult:
    with transaction.atomic():
        lock_and_reserve(tenant_id, 0, expected_epoch=expected_epoch)
        existing = Operation.unscoped.filter(
            tenant_id=tenant_id, operation_id=op.operation_id
        ).first()
        if existing is not None:
            return _compare_existing(existing, op)
        # عملية جديدة: فرعها ومُدخِلها يُقاسان بالجهاز المصادَق لا بما تحمله (مراجعة 2026-11-10)
        out_of_scope = _identity_problem(tenant_id, scope_id, op)
        if out_of_scope is not None:
            return OperationResult(str(op.operation_id), "rejected", *out_of_scope)
        # عضو يحمل هوية أثر معتمد تحت عملية أخرى (بند ٤–٥)
        taken = Member.unscoped.filter(
            tenant_id=tenant_id, entity_id__in=[m.entity_id for m in op.members]
        ).exists()
        if taken:
            return OperationResult(str(op.operation_id), "conflicted", "member_already_owned")
        # صلاحية دور المنفّذ في فرع الجهاز لحظة التنفيذ (0005 §٢٩٧): التجاوز يُقبل ويُوسم، وعمل
        # المعطَّل بعد تعطيله يرفع BusinessConflict فيُحجر
        gov = govern(tenant_id, scope_id, actor_user_id, op, device_id)
        state, first_seq = lock_and_reserve(
            tenant_id, len(op.members), expected_epoch=expected_epoch
        )
        operation = Operation.unscoped.create(
            tenant_id=tenant_id,
            operation_id=op.operation_id,
            kind=op.kind,
            op_version=op.op_version,
            device=device_id,
            actor_user=actor_user_id,
            members_hash=op.members_hash,
            hash_version=HASH_VERSION,
            sync_epoch=state.sync_epoch,
            server_seq=first_seq,
            executor_user=gov.executor_id,
            executor_role=gov.role_code,
            executor_role_name=gov.role_name,
        )
        receipts: list[MemberReceipt] = []
        for offset, m in enumerate(sorted(op.members, key=lambda x: (x.entity, str(x.entity_id)))):
            seq = first_seq + offset
            Member.unscoped.create(
                tenant_id=tenant_id,
                operation=operation,
                entity=m.entity,
                entity_id=m.entity_id,
                schema_version=m.schema_version,
                payload=dict(m.payload),
                content_hash=m.content_hash,
                server_seq=seq,
            )
            receipts.append(MemberReceipt(m.entity, str(m.entity_id), str(seq)))
            scope, group = scope_for(m.entity)
            SyncLog.unscoped.create(
                tenant_id=tenant_id,
                scope=scope,
                scope_id=scope_id if scope == "branch" else "",
                entity_group=group,
                entity=m.entity,
                entity_id=m.entity_id,
                server_seq=seq,
            )
        # الإسقاطات بترتيب أعضاء النوع في سجلّه (الرأس قبل سطوره) لا بترتيب الأرقام الأبجدي —
        # داخل معاملة القبول نفسها فلا يُرى عضو بلا إسقاطه (§١٠.٣)
        spec = get_kind(op.kind, op.op_version)
        order = {entity: i for i, entity in enumerate(spec.members)}
        for m in sorted(op.members, key=lambda x: (order.get(x.entity, 99), str(x.entity_id))):
            apply_member(tenant_id, device_id, actor_user_id, m.entity, m.entity_id, m.payload)
        record_flags(tenant_id, device_id, operation, op, gov)
    # هنا فقط — بعد COMMIT الحقيقي — يُعاد ACK (بند ٩)
    return OperationResult(str(op.operation_id), "accepted", member_receipts=receipts)


def push(
    *,
    device_id: uuid.UUID,
    actor_user_id: uuid.UUID,
    envelope: Mapping[str, Any],
    branch_id: str = "",
    tenant_id: uuid.UUID | None = None,
) -> PushResponse:
    """يعالج نقلاً كاملاً. المستأجر من المصادقة (`tenant_id`) أو من السياق القائم، لا من الحمولة.

    بـ`tenant_id` وبلا سياق خارجي تُلتزم كل عملية بمعاملتها. داخل سياق قائم (الاختبار والعرض) تصير
    المعاملات نقاط حفظ والالتزام عند خروجه.
    `branch_id` فرع الجهاز الناقل (من المصادقة): يحدد `scope_id` للكيانات الفرعية في sync_log.
    """
    tenant_id = tenant_id or require_tenant()
    if not branch_id:
        # منادٍ لم يمرّر الفرع: يُشتق من الجهاز نفسه، فلا يُفهرَس كيان فرعي بمفتاح فارغ لا يقرؤه
        # سحب، ولا يسقط فحص الفرع (مراجعة 2026-11-10 ع-٥)
        from core.models import Device

        with tenant_context(tenant_id):
            own = Device.unscoped.filter(tenant_id=tenant_id, id=device_id).values_list(
                "branch_id", flat=True
            )
            branch_id = str(own.first() or "")
    if envelope.get("protocol_version") != PROTOCOL_VERSION:
        raise PushError("protocol_version_unsupported", str(envelope.get("protocol_version")))
    request_id = str(envelope.get("request_id", ""))
    epoch = str(envelope.get("sync_epoch", ""))
    from sync.counter import ensure_state

    with tenant_context(tenant_id):
        state = ensure_state(tenant_id)
    if epoch != state.sync_epoch:
        # الجيل القديم لا يُقبل ولا يُطبَّق (§٨.١٢) — الجهاز ينتقل إلى مسار إعادة التهيئة
        raise PushError("epoch_mismatch", state.sync_epoch)

    raw_ops = envelope.get("operations")
    if not isinstance(raw_ops, list):
        raise PushError("operations_missing")

    results: dict[uuid.UUID, OperationResult] = {}
    parsed: list[ParsedOperation] = []
    failed_now: set[uuid.UUID] = set()
    # هويات أعضاء العمليات الفاشلة في هذا النقل — التابع الذي يشير إليها يُرفض لا ينتظر
    failed_entities: set[uuid.UUID] = set()
    for raw in raw_ops:
        try:
            parsed.append(parse_operation(raw))
        except Exception as e:
            # KindError رفض مسمّى؛ وأي استثناء آخر من مُحقِّق نوعٍ صادف شكلاً لم يتوقعه (قائمة مكان
            # نص…) رفضٌ دائم مثله لا 500 يُسقط النقل (مراجعة 2026-11-10 ع-٣)
            if isinstance(e, KindError):
                why = str(e)
            else:
                logger.exception("push: operation could not be parsed")
                why = f"malformed operation: {type(e).__name__}"
            op_id = str(raw.get("operation_id", "")) if isinstance(raw, Mapping) else ""
            _quarantine(
                tenant_id,
                device_id,
                raw if isinstance(raw, Mapping) else {"raw": raw},
                "rejected",
                "validation",
                why,
            )
            key = uuid.UUID(op_id) if _is_uuid(op_id) else uuid.uuid4()
            results[key] = OperationResult(op_id or str(key), "rejected", "validation", why)
            failed_now.add(key)
            if isinstance(raw, Mapping):
                for m in raw.get("members") or []:
                    mid = str(m.get("id", "")) if isinstance(m, Mapping) else ""
                    if _is_uuid(mid):
                        failed_entities.add(uuid.UUID(mid))

    ordered, cyclic = order_operations(parsed)
    for cyc_id, code in cyclic.items():
        op = next(o for o in parsed if o.operation_id == cyc_id)
        _quarantine(tenant_id, device_id, op.raw, "rejected", code, "")
        results[cyc_id] = OperationResult(str(cyc_id), "rejected", code)
        failed_now.add(cyc_id)
        failed_entities.update(m.entity_id for m in op.members)

    accepted_now: set[uuid.UUID] = set()
    entities_now: set[uuid.UUID] = set()
    for op in ordered:
        if op.operation_id in results:
            continue
        # بند ٦–٧: أب فاشل يمنع التابع؛ أب غائب عن القاعدة والنقل → انتظار قابل للاستئناف
        blocked = [d for d in op.dependencies if d in failed_now or d in failed_entities]
        if blocked:
            results[op.operation_id] = OperationResult(
                str(op.operation_id), "rejected", "dependency_rejected", str(blocked[0])
            )
            failed_now.add(op.operation_id)
            continue
        with tenant_context(tenant_id):
            unmet = [
                d
                for d in op.dependencies
                if not _dependency_satisfied(tenant_id, d, accepted_now, entities_now)
            ]
        if unmet:
            results[op.operation_id] = OperationResult(
                str(op.operation_id), "pending_dependency", "dependency_unconfirmed", str(unmet[0])
            )
            continue
        try:
            result = _commit_operation(tenant_id, device_id, actor_user_id, op, epoch, branch_id)
        except EpochMismatch as e:
            raise PushError("epoch_mismatch", e.expected) from e
        except OperationalError:
            # قفل متبادل أو اتصال سقط: عابر لا عيب في العملية — يخرج 500 فيعيد الجهاز النقل، وما
            # التُزم قبلها يعود duplicate
            raise
        except DatabaseError as e:
            # فشل الالتزام (قيد مؤجل مثلاً): تراجعت المعاملة؛ يُسجَّل رفضاً بأصله (بند ٩)
            _quarantine(tenant_id, device_id, op.raw, "rejected", "commit_failed", str(e)[:500])
            result = OperationResult(str(op.operation_id), "rejected", "commit_failed")
        except Exception as e:
            # استثناء لم يتوقعه التحقق ولا المُطبِّق: نقطة حفظ العملية تراجعت عنها وحدها. كان يخرج
            # من هنا فيردّ الخادم 500 ويتراجع عن الظرف كله، والجهاز يعيده بلا نهاية فيتوقف طابوره
            # (مراجعة 2026-11-10 ع-٣). تُحجر بأصلها وسببها، ويُسجَّل الأثر كاملاً للتشخيص.
            logger.exception("push: operation %s (%s) failed in applier", op.operation_id, op.kind)
            detail = f"{type(e).__name__}: {e}"[:500]
            _quarantine(tenant_id, device_id, op.raw, "rejected", "commit_failed", detail)
            result = OperationResult(str(op.operation_id), "rejected", "commit_failed")
        if result.status == "conflicted":
            _quarantine(tenant_id, device_id, op.raw, "conflicted", result.code, result.detail)
        elif result.status == "rejected" and result.code.endswith("_out_of_scope"):
            _quarantine(tenant_id, device_id, op.raw, "rejected", result.code, result.detail)
        if result.status in ("accepted", "duplicate"):
            accepted_now.add(op.operation_id)
            entities_now.update(m.entity_id for m in op.members)
        else:
            failed_now.add(op.operation_id)
            failed_entities.update(m.entity_id for m in op.members)
        results[op.operation_id] = result

    # نحافظ على ترتيب الطلب في الرد
    ordered_results: list[OperationResult] = []
    for raw in raw_ops:
        rid = str(raw.get("operation_id", "")) if isinstance(raw, Mapping) else ""
        match = next((r for r in results.values() if r.operation_id == rid), None)
        if match is not None:
            ordered_results.append(match)
    known = {r.operation_id for r in ordered_results}
    ordered_results.extend(r for r in results.values() if r.operation_id not in known)

    with tenant_context(tenant_id):
        state.refresh_from_db()
    return PushResponse(
        PROTOCOL_VERSION, state.sync_epoch, request_id, ordered_results, str(state.sync_counter)
    )


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
        return True
    except (ValueError, TypeError):
        return False
