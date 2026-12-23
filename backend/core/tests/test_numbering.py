"""م١٦: مستندان متزامنان يأخذان رقمين مختلفين، وحذف مسودة لا يعيد رقماً مستعملاً."""

from __future__ import annotations

import threading
import time

import pytest
from django.db import connections

from conftest import TwoTenants
from core.models import Branch
from core.numbering import next_number
from core.tenancy import tenant_context

pytestmark = pytest.mark.django_db(transaction=True)


def test_concurrent_documents_get_different_numbers(two_tenants: TwoTenants) -> None:
    """`Branch.code` حقل تسلسل مستعار: الهدف القفل والعدّ لا الجدول."""
    tid = two_tenants.a.id
    got: list[str] = []

    def one(i: int) -> None:
        try:
            with tenant_context(tid):
                code = next_number(Branch.objects.all(), "code", lambda n: f"N{n}")
                time.sleep(0.1)  # نافذة السباق: كان الثاني يقرأ العدد نفسه هنا
                Branch.objects.create(tenant_id=tid, code=code, name=f"ف{i}")
                got.append(code)
        finally:
            connections.close_all()

    threads = [threading.Thread(target=one, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(got) == len(set(got)) == 4


def test_deleted_row_does_not_reuse_a_taken_number(two_tenants: TwoTenants) -> None:
    tid = two_tenants.a.id
    with tenant_context(tid):
        base = Branch.objects.count()
        for i in (1, 2):
            Branch.objects.create(tenant_id=tid, code=f"N{base + i}", name=f"ف{i}")
        Branch.objects.filter(code=f"N{base + 1}").delete()
        assert next_number(Branch.objects.all(), "code", lambda n: f"N{n}") == f"N{base + 3}"
