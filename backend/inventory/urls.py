from django.urls import path

from inventory.grow_views import GrowReplenishView, GrowSuppliersView
from inventory.purchasing_views import (
    CostMarginView,
    PurchaseDocumentActionView,
    PurchaseDocumentDetailView,
    PurchaseDocumentsView,
    PurchaseOrderActionView,
    PurchaseOrderDetailView,
    PurchaseOrderDocumentView,
    PurchaseOrderPreviewView,
    PurchaseOrdersView,
    PurchaseReturnDetailView,
    PurchaseReturnRejectedView,
    ReceiptDetailView,
    ReceiptDocumentView,
    ReceiptsView,
)
from inventory.views import (
    CountSessionReviewView,
    CountSessionsView,
    ItemDamageView,
    ItemMovementsView,
    ItemQuarantineView,
    OpeningApproveView,
    OpeningsView,
    StockBalancesView,
    TransferCancelView,
    TransferDetailView,
    TransferSettleView,
    TransfersView,
)

urlpatterns = [
    path("inventory/balances", StockBalancesView.as_view(), name="inventory-balances"),
    path("inventory/openings", OpeningsView.as_view(), name="inventory-openings"),
    path("inventory/count-sessions", CountSessionsView.as_view(), name="inventory-counts"),
    path("inventory/transfers", TransfersView.as_view(), name="inventory-transfers"),
    path(
        "inventory/transfers/<uuid:transfer_id>",
        TransferDetailView.as_view(),
        name="inventory-transfer",
    ),
    path(
        "inventory/transfers/<uuid:transfer_id>/cancel",
        TransferCancelView.as_view(),
        name="inventory-transfer-cancel",
    ),
    path(
        "inventory/transfers/<uuid:transfer_id>/settle",
        TransferSettleView.as_view(),
        name="inventory-transfer-settle",
    ),
    # INV-11 الاستلامات و«حوّل إلى مستند شراء» (I-02، 0005 §٢٩٥)
    path("inventory/receipts", ReceiptsView.as_view(), name="inventory-receipts"),
    path(
        "inventory/receipts/<uuid:receipt_id>",
        ReceiptDetailView.as_view(),
        name="inventory-receipt",
    ),
    path(
        "inventory/receipts/<uuid:receipt_id>/document",
        ReceiptDocumentView.as_view(),
        name="inventory-receipt-document",
    ),
    path(
        "inventory/count-sessions/<uuid:session_id>",
        CountSessionReviewView.as_view(),
        name="inventory-count-review",
    ),
    path(
        "inventory/openings/<uuid:opening_id>/approve",
        OpeningApproveView.as_view(),
        name="inventory-opening-approve",
    ),
    path(
        "inventory/items/<uuid:item_id>/damage",
        ItemDamageView.as_view(),
        name="inventory-item-damage",
    ),
    path(
        "inventory/items/<uuid:item_id>/quarantine",
        ItemQuarantineView.as_view(),
        name="inventory-item-quarantine",
    ),
    path(
        "inventory/items/<uuid:item_id>/movements",
        ItemMovementsView.as_view(),
        name="inventory-item-movements",
    ),
    # PUR-01/02 (T2.13)
    path("inventory/purchasing/orders", PurchaseOrdersView.as_view(), name="purchase-orders"),
    path(
        "inventory/purchasing/orders/preview",
        PurchaseOrderPreviewView.as_view(),
        name="purchase-order-preview",
    ),
    path(
        "inventory/purchasing/orders/<uuid:order_id>",
        PurchaseOrderDetailView.as_view(),
        name="purchase-order",
    ),
    path(
        "inventory/purchasing/orders/<uuid:order_id>/document",
        PurchaseOrderDocumentView.as_view(),
        name="purchase-order-document",
    ),
    path(
        "inventory/purchasing/orders/<uuid:order_id>/<str:action>",
        PurchaseOrderActionView.as_view(),
        name="purchase-order-action",
    ),
    # PUR-05 (T2.15)
    path("inventory/purchasing/cost-margin", CostMarginView.as_view(), name="purchase-cost-margin"),
    # PUR-03/04 (T2.14)
    path(
        "inventory/purchasing/documents",
        PurchaseDocumentsView.as_view(),
        name="purchase-documents",
    ),
    path(
        "inventory/purchasing/documents/<uuid:document_id>",
        PurchaseDocumentDetailView.as_view(),
        name="purchase-document",
    ),
    path(
        "inventory/purchasing/documents/<uuid:document_id>/<str:action>",
        PurchaseDocumentActionView.as_view(),
        name="purchase-document-action",
    ),
    path(
        "inventory/purchasing/returns/<uuid:return_id>",
        PurchaseReturnDetailView.as_view(),
        name="purchase-return",
    ),
    path(
        "inventory/purchasing/returns/<uuid:return_id>/rejected",
        PurchaseReturnRejectedView.as_view(),
        name="purchase-return-rejected",
    ),
    # GROW-01/02 (M4 — T3.27)
    path("grow/replenish", GrowReplenishView.as_view(), name="grow-replenish"),
    path("grow/suppliers", GrowSuppliersView.as_view(), name="grow-suppliers"),
]
