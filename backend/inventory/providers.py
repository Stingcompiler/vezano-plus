"""مساهمات المخزون: مُطبِّق حركة المخزون، أرصدة POS-01، وعدّ حركات الصنف (قفل الوحدة الأساسية)."""

from __future__ import annotations

import uuid
from collections.abc import Iterable

from catalog import services as catalog_services
from inventory.models import DamageRecord, StockAdjustment, StockOpening
from inventory.services import (
    MOVEMENT_SOURCE_RESOLVERS,
    adjustment_sources,
    apply_count_line,
    apply_count_session,
    apply_goods_receipt,
    apply_goods_receipt_line,
    apply_quarantine_movement,
    apply_stock_movement,
    apply_stock_transfer,
    apply_stock_transfer_line,
    apply_transfer_receipt,
    apply_transfer_receipt_line,
    branch_balances,
    damage_sources,
    item_movement_count,
    opening_sources,
    receipt_sources,
    receipt_transfer_sources,
    transfer_sources,
)
from sync.appliers import register_applier
from sync.reference import register_resolver

register_applier("inventory.StockMovement", apply_stock_movement)
catalog_services.BALANCE_PROVIDERS.append(branch_balances)
catalog_services.ITEM_MOVEMENT_PROVIDERS.append(lambda item: item_movement_count(item.id))
register_applier("inventory.QuarantineMovement", apply_quarantine_movement)
register_applier("inventory.GoodsReceipt", apply_goods_receipt)
register_applier("inventory.GoodsReceiptLine", apply_goods_receipt_line)
MOVEMENT_SOURCE_RESOLVERS["inventory.GoodsReceipt"] = receipt_sources
MOVEMENT_SOURCE_RESOLVERS["inventory.StockOpening"] = opening_sources
register_applier("inventory.CountSession", apply_count_session)
register_applier("inventory.CountLine", apply_count_line)
MOVEMENT_SOURCE_RESOLVERS["inventory.StockAdjustment"] = adjustment_sources
MOVEMENT_SOURCE_RESOLVERS["inventory.DamageRecord"] = damage_sources
register_applier("inventory.StockTransfer", apply_stock_transfer)
register_applier("inventory.StockTransferLine", apply_stock_transfer_line)
MOVEMENT_SOURCE_RESOLVERS["inventory.StockTransfer"] = transfer_sources
register_applier("inventory.TransferReceipt", apply_transfer_receipt)
register_applier("inventory.TransferReceiptLine", apply_transfer_receipt_line)
MOVEMENT_SOURCE_RESOLVERS["inventory.TransferReceipt"] = receipt_transfer_sources

# PUR-03/04: ذمّة المورد من مستندات الشراء المعتمدة ناقص المرتجعات المقبولة
from inventory.purchase_docs import (  # noqa: E402
    bulk_supplier_owed_from_purchases,
    supplier_documents_approved,
    supplier_owed_from_purchases,
    supplier_statement_lines_from_purchases,
)
from parties import services as _party_services  # noqa: E402

_party_services.SUPPLIER_OWED_PROVIDERS.append(supplier_owed_from_purchases)
_party_services.BULK_SUPPLIER_OWED_PROVIDERS.append(bulk_supplier_owed_from_purchases)
_party_services.SUPPLIER_DOCUMENT_PROVIDERS.append(supplier_documents_approved)
_party_services.SUPPLIER_STATEMENT_LINE_PROVIDERS.append(supplier_statement_lines_from_purchases)


# «قرارات تنتظرك» في الرئيسية: مستندات شراء تنتظر الاعتماد، وأصناف نفد رصيدها
from typing import Any  # noqa: E402

from core import home as _home  # noqa: E402


def _home_decisions(viewer: _home.Viewer, out: dict[str, Any]) -> None:
    if not viewer.can_see_finance:
        return
    from catalog.models import Item
    from core.models import Branch
    from inventory.models import PurchaseDocument
    from inventory.services import branch_balances

    docs = PurchaseDocument.objects.filter(
        status__in=[PurchaseDocument.Status.DRAFT, PurchaseDocument.Status.REFERRED]
    ).order_by("created_at")
    if not viewer.is_owner and viewer.branch is not None:
        docs = docs.filter(branch_id=viewer.branch.id)
    for d in docs[:3]:
        out["decisions"].append(
            {
                "id": f"purchase-doc:{d.id}",
                "title": f"مستند شراء {d.number} ينتظر اعتمادك",
                "detail": f"{d.supplier_name} · {_home.money_short(d.total_minor)}",
                "action": "راجع واعتمد",
                "href": f"/purchasing/documents/{d.id}",
                "severity": "warn",
            }
        )
    # I-02 (0005 §٢٩٥): استلام دخل المخزون ولم يدخل الذمّة — «حوّل إلى مستند شراء»
    from inventory.purchase_docs import unpriced_receipts
    from inventory.purchasing import can_create

    if can_create(viewer):
        for rc in unpriced_receipts(viewer)[:3]:
            out["decisions"].append(
                {
                    "id": f"receipt-unpriced:{rc.id}",
                    "title": f"استلام {rc.receipt_number} ينتظر مستند الشراء",
                    "detail": f"{rc.supplier_name} · {rc.user_name}".strip(" ·"),
                    "action": "حوّل إلى مستند شراء",
                    "href": f"/inventory/receipts/{rc.id}",
                    "severity": "warn",
                }
            )
    # I-10 (0005 §٢٩٥): جرد أُغلق ولم يُسوَّ — لمن يسوّي في فرعه (خلية «تسوية جرد»)
    from core.permissions import can
    from inventory.models import CountSession

    for cs in (
        CountSession.objects.filter(status="closed").select_related("branch").order_by("closed_at")
    ):
        if not can(viewer, "stock_adjust", branch_id=cs.branch_id).allowed:
            continue
        out["decisions"].append(
            {
                "id": f"count-pending:{cs.id}",
                "title": "جرد ينتظر التسوية",
                "detail": f"{cs.session_number} · {cs.branch.name} · {cs.user_name}".strip(" ·"),
                "action": "مراجعة الفروق",
                "href": f"/inventory/count/{cs.id}/review",
                "severity": "warn",
            }
        )
        if sum(1 for d in out["decisions"] if str(d["id"]).startswith("count-pending:")) >= 3:
            break
    branches = (
        [viewer.branch]
        if not viewer.is_owner and viewer.branch is not None
        else list(Branch.objects.filter(is_active=True))
    )
    active = dict(Item.objects.filter(is_active=True).values_list("id", "name"))
    out_ids: dict[Any, str] = {}
    for b in branches:
        for item_id, bal in branch_balances(b.id).items():
            if item_id in active and bal <= 0:
                out_ids[item_id] = active[item_id]
    if out_ids:
        names = sorted(out_ids.values())
        more = f" و{len(names) - 2} غيرها" if len(names) > 2 else ""
        out["decisions"].append(
            {
                "id": "stock-out",
                "title": _home.counted(
                    len(names), "صنف نفد", "صنفان نفدا", "أصناف نفدت", "صنفاً نفد"
                ),
                "detail": "، ".join(names[:2]) + more,
                "action": "أنشئ أمر شراء",
                "href": "/purchasing/orders/new",
                "severity": "warn",
            }
        )


_home.HOME_PROVIDERS.append(_home_decisions)


def _resolve_branch_docs(model: Any) -> Any:
    """مستند مخزون كُتب على الخادم (افتتاحي، تسوية، تالف): يصل الجهاز بمعرّفه وفرعه وحدهما —
    إشارة أن رصيد الفرع تغيّر فيُجلب؛ الأثر نفسه في الرصيد لا في المستند
    (docs/device-data-sync.md §٢.٤)."""

    def resolve(_tenant_id: uuid.UUID, ids: Iterable[uuid.UUID]) -> dict[uuid.UUID, dict[str, Any]]:
        rows = model.objects.filter(id__in=list(ids)).values_list("id", "branch_id")
        return {pk: {"id": str(pk), "branch_id": str(branch)} for pk, branch in rows}

    return resolve


register_resolver("inventory.StockOpening", _resolve_branch_docs(StockOpening))
register_resolver("inventory.StockAdjustment", _resolve_branch_docs(StockAdjustment))
register_resolver("inventory.DamageRecord", _resolve_branch_docs(DamageRecord))
