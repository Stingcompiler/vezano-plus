"""ما يسجّله السوق في سجلّات الوحدات الأخرى — بلا استيراد عكسي منها إليه."""

from __future__ import annotations

import uuid
from typing import Any

from core.home import Viewer, counted, home_provider
from market.models import MarketPartyLink
from parties import services as _party_services


def linked_party_ids(ids: list[uuid.UUID]) -> set[uuid.UUID]:
    """M-11: الأطراف المربوطة بمنشأة سوق بربط مقبول — يُقرأ في سياق المستأجر (طرفي أنا)."""
    if not ids:
        return set()
    return set(
        MarketPartyLink.objects.filter(
            party_id__in=ids, status=MarketPartyLink.Status.ACCEPTED
        ).values_list("party_id", flat=True)
    )


_party_services.MARKET_LINKED_PROVIDERS.append(linked_party_ids)


@home_provider
def _incoming_links_decision(viewer: Viewer, out: dict[str, Any]) -> None:
    """M-02: «طلبات ربط من عملائك» في «قرارات تنتظرك» للمالك — الربط قراره وحده (0005 §٨٩)."""
    if not viewer.is_owner:
        return
    from market.link import first_pending_requester, incoming_pending_count, m3_enabled

    n = incoming_pending_count()
    if not n or not m3_enabled():
        return
    out["decisions"].append(
        {
            "id": "market-link-incoming",
            "title": counted(
                n,
                "طلب ربط من عميل ينتظر قرارك",
                "طلبا ربط من عملائك ينتظران قرارك",
                "طلبات ربط من عملائك تنتظر قرارك",
                "طلب ربط من عملائك ينتظر قرارك",
            ),
            "detail": f"طلب ربط من {first_pending_requester()}",
            "action": "طلبات ربط من عملائك",
            "href": "/market/link/incoming",
            "severity": "warn",
        }
    )
