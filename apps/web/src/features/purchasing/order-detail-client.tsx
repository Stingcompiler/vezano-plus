"use client";

import { orderQty } from "@sting/app-core";
import { Button, formatMinor, Frame, Notice, Status, Table, TextField } from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/shifts/shifts.css";
import "@/features/sys/sys.css";
import "./purchasing.css";
import { AppNav } from "@/features/home/app-nav";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";
import { useOnline } from "@/lib/online";

import { awaitsSend, OrderPrintDoc, useOrderSend } from "./order-send";
import { STATUS_STATE } from "./orders-client";

type State =
  | "loading"
  | "ready"
  | "offline"
  | "server_error"
  | "permission_denied"
  | "validation_error"
  | "saving"
  | "success";

interface OrderLine {
  readonly id: string;
  readonly item_name: string;
  readonly unit_name: string;
  readonly factor_milli: string;
  readonly qty_milli: string;
  readonly received_base_qty_milli: string;
  /** يغيب عن أمين المخزن — الخادم لا يرسل المال لمن لا يراه */
  readonly est_unit_price_minor?: string;
  readonly est_total_minor?: string;
}

export interface OrderDetail {
  readonly id: string;
  readonly number: string;
  readonly supplier_name: string;
  readonly status: string;
  readonly status_label: string;
  readonly status_hint: string;
  readonly estimated_total_minor: string;
  readonly value_hidden: boolean;
  readonly note: string;
  readonly created_by_name: string;
  readonly created_at: string;
  readonly sent_at: string;
  readonly cancelled_reason: string;
  readonly lines: readonly OrderLine[];
}

interface Payload {
  order: OrderDetail;
  can_manage: boolean;
  ask_name: string;
  shop_name: string;
}

const CANCELLABLE = new Set(["open", "sent", "unsent", "partial"]);

/** المستلَم بوحدة الشراء: الأساسي ÷ المعامل. */
const receivedQty = (l: OrderLine) =>
  orderQty(
    String((BigInt(l.received_base_qty_milli || "0") * 1000n) / BigInt(l.factor_milli || "1000")),
  );

/**
 * PUR-06 — تفاصيل أمر الشراء (I-16، 0005 §٣٠٢؛ بلا إطار مرسوم): الأصناف والكميات وما استُلم منها.
 * أمين المخزن يفتح الأمر ليستلم بناءً عليه — بلا الأسعار (الخادم لا يرسلها له). المالك والمحاسب: السعر
 * التقديري، و«اطبع» و«شارك عبر واتساب» (الأمر «مُرسل» بعدهما وحدهما — د-٦)، و«سجّل مستند الشراء»،
 * و«ألغِ الأمر» بسبب إلزامي. أونلاين.
 */
export function OrderDetailClient({ orderId }: { orderId: string }) {
  const router = useRouter();
  const app = useApp();
  const online = useOnline();
  const [data, setData] = useState<Payload | null>(null);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [done, setDone] = useState<"sent" | "cancelled" | null>(null);
  const appRef = useRef(app);
  appRef.current = app;

  useEffect(() => {
    const app = appRef.current;
    if (!app.tokens && !app.expired) {
      router.replace(`/login?next=${encodeURIComponent(`/purchasing/orders/${orderId}`)}`);
      return;
    }
    if (!navigator.onLine) return;
    void (async () => {
      try {
        const { data, response } = await api().GET("/api/inventory/purchasing/orders/{order_id}", {
          params: { path: { order_id: orderId } },
        });
        if (response.status === 403) {
          setDenied(true);
          return;
        }
        if (response.status === 404) {
          router.replace("/purchasing/orders");
          return;
        }
        const body = data as unknown as Payload | undefined;
        if (!response.ok || !body) {
          setFailed(true);
          return;
        }
        setFailed(false);
        setData(body);
      } catch {
        setFailed(true);
      }
    })();
  }, [router, orderId, online]);

  const order = data?.order ?? null;
  const sender = useOrderSend(order, data?.shop_name ?? "", (o) => {
    setData((d) => (d ? { ...d, order: { ...d.order, ...o } } : d));
    if (o.status === "sent") setDone("sent");
  });

  const cancel = async () => {
    if (!order || cancelling) return;
    setAttempted(true);
    if (!reason.trim()) return;
    setCancelling(true);
    try {
      const r = await api().POST("/api/inventory/purchasing/orders/{order_id}/{action}", {
        params: { path: { order_id: order.id, action: "cancel" } },
        body: { reason: reason.trim() } as never,
      });
      const got = r.data as unknown as { order?: OrderDetail } | undefined;
      if (r.response.ok && got?.order) {
        const next = got.order;
        setData((d) => (d ? { ...d, order: { ...d.order, ...next } } : d));
        setCancelOpen(false);
        setDone("cancelled");
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setCancelling(false);
    }
  };

  const state: State = denied
    ? "permission_denied"
    : !online && !data
      ? "offline"
      : failed || sender.failed
        ? "server_error"
        : !data
          ? "loading"
          : cancelling || sender.busy
            ? "saving"
            : cancelOpen && attempted && !reason.trim()
              ? "validation_error"
              : done
                ? "success"
                : "ready";

  const manage = data?.can_manage ?? false;
  const hideValue = order?.value_hidden ?? true;
  const columns = [
    { key: "item", header: "الصنف", render: (l: OrderLine) => l.item_name },
    {
      key: "qty",
      header: "الكمية",
      render: (l: OrderLine) => (
        <>
          <span className="sting-mono">{orderQty(l.qty_milli)}</span> {l.unit_name}
        </>
      ),
    },
    {
      key: "got",
      header: "استُلم",
      render: (l: OrderLine) => (
        <>
          <span className="sting-mono">{receivedQty(l)}</span> {l.unit_name}
        </>
      ),
    },
    ...(hideValue
      ? []
      : [
          {
            key: "price",
            header: "السعر التقديري",
            mono: true,
            render: (l: OrderLine) =>
              l.est_unit_price_minor ? formatMinor(l.est_unit_price_minor) : "—",
          },
          {
            key: "value",
            header: "القيمة التقديرية",
            mono: true,
            render: (l: OrderLine) => (l.est_total_minor ? formatMinor(l.est_total_minor) : "—"),
          },
        ]),
  ];

  return (
    <Frame title="المشتريات" nav={<AppNav currentId="purchasing" />} footer={null}>
      <div className="sys pur" data-screen="PUR-06" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">
              أمر الشراء{" "}
              {order ? (
                <>
                  <span className="sting-mono">{order.number}</span> · {order.supplier_name}
                </>
              ) : null}
            </h2>
            <span className="cat-head__hint">
              أمر الشراء لا يحرّك مخزوناً ولا مالاً. الذي يحرّكهما مستند الشراء حين يُستلم ويُعتمد.
            </span>
          </div>
          <div className="acc-card__body">
            {state === "permission_denied" ? (
              <Notice kind="locked" title="أوامر الشراء لمن يستلم أو يلتزم" />
            ) : null}
            {state === "offline" ? (
              <Notice kind="offline" title="بلا اتصال">
                <p className="acc-lead">يحتاج اتصالاً</p>
              </Notice>
            ) : null}
            {state === "server_error" ? (
              <Notice kind="error" title="تعذّر التحميل. أعد المحاولة." />
            ) : null}
            {state === "loading" ? <Notice kind="info" title="جارٍ التحميل" /> : null}

            {order && data ? (
              <>
                {done === "sent" && order.status === "sent" ? (
                  <Notice
                    kind="success"
                    title={
                      <>
                        أُرسل الأمر <span className="sting-mono">{order.number}</span>
                      </>
                    }
                  >
                    <p className="acc-lead">الأمر محفوظ ومُرسل. لم يتحرّك مخزون ولا ذمّة.</p>
                  </Notice>
                ) : null}
                {manage && order.status === "unsent" ? (
                  <Notice
                    kind="warning"
                    title={
                      <>
                        حُفظ الأمر <span className="sting-mono">{order.number}</span> ولم يُرسل
                      </>
                    }
                  >
                    <p className="acc-lead">الأمر محفوظ ومُعلَّم «لم يُرسل» مع زرّ إعادة.</p>
                  </Notice>
                ) : null}
                {manage && order.status === "open" ? (
                  <Notice kind="info" title="محفوظ — لم يُرسل">
                    <p className="acc-lead">اطبعه أو شاركه عبر واتساب — يُعلَّم «مُرسل» بعدها.</p>
                  </Notice>
                ) : null}

                <div className="shift-facts">
                  <div>
                    <span className="shift-facts__k">الحالة</span>
                    <span className="shift-facts__v">
                      <Status
                        state={STATUS_STATE[order.status] ?? "ready"}
                        label={order.status_label}
                      />
                    </span>
                  </div>
                  <div>
                    <span className="shift-facts__k">أُنشئ</span>
                    <span className="shift-facts__v">
                      <span className="sting-mono">{order.created_at.slice(0, 10)}</span> ·{" "}
                      {order.created_by_name}
                    </span>
                  </div>
                  {order.sent_at ? (
                    <div>
                      <span className="shift-facts__k">أُرسل</span>
                      <span className="shift-facts__v sting-mono">
                        {order.sent_at.slice(0, 10)}
                      </span>
                    </div>
                  ) : null}
                  {order.note ? (
                    <div>
                      <span className="shift-facts__k">ملاحظة</span>
                      <span className="shift-facts__v">{order.note}</span>
                    </div>
                  ) : null}
                  {!hideValue ? (
                    <div>
                      <span className="shift-facts__k">القيمة التقديرية</span>
                      <span className="shift-facts__v sting-mono">
                        {order.estimated_total_minor
                          ? formatMinor(order.estimated_total_minor)
                          : "—"}
                      </span>
                    </div>
                  ) : null}
                </div>
                <p className="acc-choice__note">{order.status_hint}</p>
                {order.status === "cancelled" && order.cancelled_reason ? (
                  <p className="acc-lead">
                    {`أُلغي بسبب مكتوب: ${order.cancelled_reason}. الأمر يبقى في السجل ولا يُحذف.`}
                  </p>
                ) : null}

                <Table
                  caption="أمر الشراء"
                  columns={columns}
                  rows={order.lines}
                  rowKey={(l) => l.id}
                />
                {hideValue ? (
                  <p className="acc-choice__note">
                    <strong>القيمة التقديرية</strong> · عمود القيمة محجوب عن أمين المخزن.
                  </p>
                ) : null}

                {manage ? <OrderPrintDoc order={order} shop={data.shop_name} /> : null}

                {cancelOpen ? (
                  <div className="acc-choice">
                    <TextField
                      label="السبب — إلزامي"
                      value={reason}
                      onChange={(ev) => setReason(ev.target.value)}
                      error={attempted && !reason.trim() ? "السبب مطلوب" : undefined}
                      required
                    />
                    <div className="cat-form__actions">
                      <Button variant="danger" onClick={() => void cancel()} loading={cancelling}>
                        ألغِ الأمر
                      </Button>
                      <Button
                        variant="quiet"
                        onClick={() => {
                          setCancelOpen(false);
                          setAttempted(false);
                        }}
                      >
                        تراجع
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="cat-form__actions">
                  {manage && order.status !== "cancelled" && order.status !== "received" ? (
                    <Button
                      financial
                      pos
                      onClick={() => router.push(`/purchasing/orders/${order.id}/document`)}
                    >
                      سجّل مستند الشراء
                    </Button>
                  ) : null}
                  {manage && order.status === "received" ? (
                    <Button
                      pos
                      onClick={() => router.push(`/purchasing/orders/${order.id}/document`)}
                    >
                      افتح مستند الشراء
                    </Button>
                  ) : null}
                  {manage && order.status !== "cancelled" && order.status !== "received" ? (
                    <>
                      <Button
                        variant={awaitsSend(order.status) ? "primary" : "secondary"}
                        onClick={() => sender.send("print")}
                        loading={sender.busy && sender.last === "print"}
                      >
                        اطبع
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => sender.send("whatsapp")}
                        loading={sender.busy && sender.last === "whatsapp"}
                      >
                        شارك عبر واتساب
                      </Button>
                    </>
                  ) : null}
                  {manage && CANCELLABLE.has(order.status) && !cancelOpen ? (
                    <Button variant="quiet" onClick={() => setCancelOpen(true)}>
                      ألغِ الأمر
                    </Button>
                  ) : null}
                  <Button variant="quiet" onClick={() => router.push("/purchasing/orders")}>
                    أوامر الشراء
                  </Button>
                </div>
                {!manage ? (
                  <p className="acc-choice__note">
                    أمين المخزن يرى الأمر ليستلم بناءً عليه. الإرسال والإلغاء للمالك والمحاسب.
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      </div>
    </Frame>
  );
}
