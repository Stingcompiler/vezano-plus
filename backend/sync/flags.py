"""ORG-12 «عمليات فوق الصلاحية» (O-03؛ د-٢؛ 0005 §٢٩٧): ما قُبل من الأجهزة فوق صلاحية دور منفّذه.

- يراها من يحسم «مراجعة تعارض وحجر» في المصفوفة (المالك دائماً) — كـSYS-03.
- لكل عملية: من نفّذها، وماذا (أعضاؤها كما قُبلت فيصفها الجهاز بلغة المحل)، ودوره لحظة التنفيذ،
  والصلاحية وخليتها وحدّها، ومبلغها.
- «اطّلعت» يُسجَّل باسم من اطّلع ووقته وملاحظته الاختيارية، ويُدقَّق. لا يُلغي العملية ولا يمحو
  الوسم: التصحيح (مرتجع، سند، تعديل المصفوفة) قرار منفصل بمساره.
- منفّذ العملية لا يطّلع على وسمه.
"""

from __future__ import annotations

import uuid
from typing import Any

from django.db import transaction
from django.utils import timezone

from core import org
from core.models import Device, User
from sync.governance import KIND_WORDS
from sync.models import Member, OperationFlag


class FlagRejected(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _iso(dt: Any) -> str:
    return dt.isoformat().replace("+00:00", "Z") if dt else ""


def _str(v: int | None) -> str | None:
    return None if v is None else str(v)


def _label(key: str) -> str:
    spec = org.PERMISSION_BY_KEY.get(key)
    return spec.label if spec else key


def flag_payload(f: OperationFlag, viewer: User | None = None) -> dict[str, Any]:
    op = f.operation
    members = [
        {"entity": m.entity, "id": str(m.entity_id), "payload": m.payload}
        for m in Member.objects.filter(operation=op).order_by("server_seq")
    ]
    device = Device.objects.filter(id=f.device).only("name").first()
    return {
        "id": str(f.id),
        "operation_id": str(op.operation_id),
        "kind": f.kind,
        "members": members,
        "permission": f.permission,
        "permission_label": _label(f.permission),
        "reason": f.reason,
        "cell_value": f.cell_value,
        "limit_minor": _str(f.limit_minor),
        "amount_minor": _str(f.amount_minor),
        "executor_name": f.executor_name,
        "role_code": f.role_code,
        "role_name": f.role_name,
        "branch_name": f.branch_name,
        "device_name": device.name if device else "",
        "occurred_at": _iso(f.occurred_at),
        "received_at": _iso(op.received_at),
        "acknowledged_at": _iso(f.acknowledged_at),
        "acknowledged_by_name": f.acknowledged_by_name,
        "acknowledge_note": f.acknowledge_note,
        "can_acknowledge": (
            f.acknowledged_at is None and viewer is not None and viewer.id != f.executor_user
        ),
    }


def open_flags() -> list[OperationFlag]:
    """ما لم يُطّلع عليه — الأحدث تنفيذاً أولاً."""
    return list(
        OperationFlag.objects.filter(acknowledged_at__isnull=True)
        .select_related("operation")
        .order_by("-occurred_at", "-created_at")
    )


def acknowledge(f: OperationFlag, *, actor: User, note: str = "") -> OperationFlag:
    """«اطّلعت»: يُسجَّل ويُدقَّق؛ العملية والوسم يبقيان."""
    if f.acknowledged_at is not None:
        raise FlagRejected("already_acknowledged")
    if f.executor_user == actor.id:
        raise FlagRejected("self_acknowledge")
    from core import audit
    from core.models import Branch

    with transaction.atomic():
        f.acknowledged_at = timezone.now()
        f.acknowledged_by = actor.id
        f.acknowledged_by_name = actor.display_name
        f.acknowledge_note = note.strip()[:500]
        f.save(
            update_fields=[
                "acknowledged_at",
                "acknowledged_by",
                "acknowledged_by_name",
                "acknowledge_note",
            ]
        )
        audit.record(
            kind="operation_flag.acknowledged",
            title=f"اطّلاع على عملية فوق صلاحية {f.executor_name}",
            actor=actor,
            branch=Branch.objects.filter(id=f.branch).first() if f.branch else None,
            detail=f"{KIND_WORDS.get(f.kind, f.kind)} · {_label(f.permission)} · {f.role_name}",
            reason=f.acknowledge_note,
            ref_entity="sync.OperationFlag",
            ref_id=f.id,
        )
    return f


def get(flag_id: uuid.UUID) -> OperationFlag | None:
    return OperationFlag.objects.filter(id=flag_id).select_related("operation").first()
