"use client";

import {
  orderQty,
  type PurchaseOrderDoc,
  purchaseOrderShareText,
  whatsappShareUrl,
} from "@sting/app-core";
import { PrintDoc, printDocument } from "@sting/ui-web";
import { useState } from "react";

import { api } from "@/lib/api";
import { docTitle } from "@/lib/print/doc-title";

export type SendChannel = "print" | "whatsapp";

/** ما يلزم لإرسال الأمر: الرقم والحالة والسطور كما يراها المورد. */
export interface SendableOrder extends PurchaseOrderDoc {
  readonly id: string;
  readonly status: string;
  readonly created_at: string;
}

/** «محفوظ — لم يُرسل» أو فشل تعليمه: الطباعة أو المشاركة تُعلّمه «مُرسل» (د-٦، 0005 §٣٠٢). */
export const awaitsSend = (status: string) => status === "open" || status === "unsent";

/**
 * الأمر المطبوع للمورد: الرأس والمورد والأصناف بكمياتها بوحدة الشراء — بلا السعر التقديري. لا يُرسم على
 * الشاشة؛ الورقة وحدها (`printDocument`).
 */
export function OrderPrintDoc({ order, shop }: { order: SendableOrder; shop: string }) {
  return (
    <PrintDoc title={docTitle("أمر شراء", order.number, shop)} screen="hidden">
      <article
        className="c-print__receipt c-print__receipt--a4"
        aria-label={`أمر شراء ${order.number}`}
      >
        <header className="c-print__head">
          <p className="c-print__shop">{shop || "—"}</p>
          <p>
            أمر شراء <span className="sting-mono">#{order.number}</span>
          </p>
          <p className="sting-mono">{order.created_at.slice(0, 10)}</p>
        </header>
        <dl className="c-print__lines">
          <div className="c-print__line">
            <dt>المورد</dt>
            <dd>{order.supplier_name}</dd>
          </div>
          {order.lines.map((l, i) => (
            <div key={i} className="c-print__line">
              <dt>{l.item_name}</dt>
              <dd>
                <span className="sting-mono">{orderQty(l.qty_milli)}</span> {l.unit_name}
              </dd>
            </div>
          ))}
          {order.note ? (
            <div className="c-print__line">
              <dt>ملاحظة</dt>
              <dd>{order.note}</dd>
            </div>
          ) : null}
        </dl>
      </article>
    </PrintDoc>
  );
}

/**
 * «اطبع» و«شارك عبر واتساب»: الإرسال الفعلي على الجهاز أولاً (حوار الطباعة، أو محادثة واتساب يختارها
 * المستخدم)، ثم يُعلَم الخادم بالقناة فيصير الأمر «مُرسل». الأمر المُرسل يُعاد طبعه ومشاركته بلا نداء.
 * فشل التعليم يعيد الأمر كما ردّه الخادم («لم يُرسل») ويبقى الفعل نفسه إعادةً.
 */
export function useOrderSend<O extends SendableOrder>(
  order: O | null,
  shop: string,
  onOrder: (o: O) => void,
) {
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<SendChannel | null>(null);
  const [failed, setFailed] = useState(false);

  const mark = async (o: O, channel: SendChannel) => {
    if (!awaitsSend(o.status)) return;
    setBusy(true);
    setFailed(false);
    try {
      const r = await api().POST("/api/inventory/purchasing/orders/{order_id}/{action}", {
        params: { path: { order_id: o.id, action: "send" } },
        body: { channel } as never,
      });
      const got = (r.data ??
        (r.error as unknown as { extra?: { order?: O } } | undefined)?.extra) as
        { order?: O } | undefined;
      if (got?.order) onOrder({ ...o, ...got.order });
      if (!r.response.ok) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const send = (channel: SendChannel) => {
    if (!order || busy) return;
    setLast(channel);
    // المشاركة تُفتح داخل النقرة نفسها وإلا حجبها المتصفح
    if (channel === "whatsapp") {
      window.open(whatsappShareUrl(purchaseOrderShareText(order, shop)), "_blank", "noopener");
    } else {
      printDocument();
    }
    void mark(order, channel);
  };

  return { send, resend: () => last && send(last), busy, failed, last };
}
