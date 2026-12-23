"""رقم المستند التالي (مراجعة 2026-12-23 م١٦).

كان كل رقم `count() + 1` بلا قفل: مستندان في اللحظة نفسها يأخذان الرقم نفسه فيسقط الثاني بخطأ 500
(أو يتكرر الرقم حيث لا قيد). هنا قفل استشاري لكل (منشأة، جدول) يُمسك حتى نهاية المعاملة، ثم أول رقم
غير مستعمل من `count() + 1` — فالأرقام القائمة وتسلسلها كما هما، ومسودة محذوفة لا تعيد رقماً مستعملاً.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from typing import Any

from django.db import connection, models

from core.tenancy import require_tenant


def _lock(table: str, tenant_id: uuid.UUID) -> None:
    assert connection.in_atomic_block, "numbering requires an open transaction"
    with connection.cursor() as cur:
        cur.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", [f"{table}:{tenant_id}"]
        )


def next_number(
    rows: models.QuerySet[Any],
    field: str = "number",
    fmt: Callable[[int], Any] = lambda n: n,
) -> Any:
    """`rows` صفوف التسلسل في المنشأة الحالية؛ `fmt` شكل الرقم كما يُحفظ في `field`."""
    _lock(rows.model._meta.db_table, require_tenant())
    n = rows.count() + 1
    while rows.model._default_manager.filter(**{field: fmt(n)}).exists():
        n += 1
    return fmt(n)
