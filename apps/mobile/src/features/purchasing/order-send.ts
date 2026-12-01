import {
  orderQty,
  type PurchaseOrderDoc,
  purchaseOrderShareText,
  whatsappShareUrl,
} from "@sting/app-core";
import { tx } from "@sting/texts";
import * as Print from "expo-print";
import { useState } from "react";
import { Linking } from "react-native";

import { printPage } from "@/lib/print-page";
import { useSession } from "@/lib/session";

const S = "shared:features/purchasing/order-send.tsx";

export type SendChannel = "print" | "whatsapp";

/** ما يلزم لإرسال الأمر (نظير `SendableOrder` في الويب). */
export interface SendableOrder extends PurchaseOrderDoc {
  readonly id: string;
  readonly status: string;
  readonly created_at: string;
}

/** «محفوظ — لم يُرسل» أو فشل تعليمه: الطباعة أو المشاركة تُعلّمه «مُرسل» (د-٦، 0005 §٣٠٢). */
export const awaitsSend = (status: string) => status === "open" || status === "unsent";

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** الأمر المطبوع للمورد (نظير `OrderPrintDoc` في الويب): الأصناف بكمياتها بوحدة الشراء، بلا أسعار. */
export function orderPrintHtml(o: SendableOrder, shop: string): string {
  const title = tx(S, "أمر شراء");
  const row = (k: string, v: string) =>
    `<tr><th style="text-align:right;padding:4px 8px">${esc(k)}</th><td style="padding:4px 8px">${v}</td></tr>`;
  return printPage(
    `${title} ${o.number}${shop ? ` — ${shop}` : ""}`,
    `<h3>${esc(shop || "—")}</h3><h2>${esc(title)} <span dir="ltr">#${esc(o.number)}</span></h2>
<p dir="ltr">${esc(o.created_at.slice(0, 10))}</p>
<table>${row(tx(S, "المورد"), esc(o.supplier_name))}${o.lines
      .map((l) =>
        row(
          l.item_name,
          `<span dir="ltr">${esc(orderQty(l.qty_milli))}</span> ${esc(l.unit_name)}`,
        ),
      )
      .join("")}${o.note ? row(tx(S, "ملاحظة"), esc(o.note)) : ""}</table>`,
  );
}

/**
 * «اطبع» و«شارك عبر واتساب» (نظير `useOrderSend` في الويب): الإرسال الفعلي على الجهاز أولاً — طباعة
 * النظام، أو واتساب بمحادثة يختارها المستخدم — ثم يُعلَم الخادم بالقناة فيصير الأمر «مُرسل». إلغاء
 * الطباعة أو تعذّر فتح واتساب لا يعلّمه. الأمر المُرسل يُعاد طبعه ومشاركته بلا نداء.
 */
export function useOrderSend<O extends SendableOrder>(
  order: O | null,
  shop: string,
  onOrder: (o: O) => void,
) {
  const { api } = useSession();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<SendChannel | null>(null);
  const [failed, setFailed] = useState(false);

  const mark = async (o: O, channel: SendChannel) => {
    if (!awaitsSend(o.status)) return;
    const r = await api.POST("/api/inventory/purchasing/orders/{order_id}/{action}", {
      params: { path: { order_id: o.id, action: "send" } },
      body: { channel } as never,
    });
    const got = (r.data ?? (r.error as unknown as { extra?: { order?: O } } | undefined)?.extra) as
      { order?: O } | undefined;
    if (got?.order) onOrder({ ...o, ...got.order });
    if (!r.response.ok) setFailed(true);
  };

  const send = async (channel: SendChannel) => {
    if (!order || busy) return;
    setLast(channel);
    setBusy(true);
    setFailed(false);
    try {
      if (channel === "whatsapp") {
        await Linking.openURL(whatsappShareUrl(purchaseOrderShareText(order, shop)));
      } else {
        await Print.printAsync({ html: orderPrintHtml(order, shop) });
      }
    } catch {
      setBusy(false);
      return; // لم يُرسل شيء — لا يُعلَّم
    }
    try {
      await mark(order, channel);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return {
    send: (c: SendChannel) => void send(c),
    resend: () => (last ? void send(last) : undefined),
    busy,
    failed,
    last,
  };
}
