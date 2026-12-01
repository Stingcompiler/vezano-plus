import { formatMinor, orderQty } from "@sting/app-core";
import type { StateCode } from "@sting/design";
import { tx } from "@sting/texts";
import {
  AppText,
  Button,
  GroupedList,
  ListRow,
  Screen,
  SPACE,
  StateView,
  TextField,
} from "@sting/ui-native";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { Lead, M, Note, Notice, StatusWord } from "@/components/purchasing/parts";
import { useSession } from "@/lib/session";

import { awaitsSend, type SendableOrder, useOrderSend } from "./order-send";
import { STATUS_STATE } from "./orders";

const T = "PUR-06";
type State = Extract<
  StateCode,
  | "loading"
  | "ready"
  | "offline"
  | "server_error"
  | "permission_denied"
  | "validation_error"
  | "saving"
  | "success"
>;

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

interface OrderDetail extends SendableOrder {
  readonly status_label: string;
  readonly status_hint: string;
  readonly estimated_total_minor: string;
  readonly value_hidden: boolean;
  readonly created_by_name: string;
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

const receivedQty = (l: OrderLine) =>
  orderQty(
    String((BigInt(l.received_base_qty_milli || "0") * 1000n) / BigInt(l.factor_milli || "1000")),
  );

/**
 * PUR-06 — تفاصيل أمر الشراء (نظير `order-detail-client.tsx`؛ I-16، 0005 §٣٠٢): الأصناف والكميات وما
 * استُلم. أمين المخزن يرى الكميات بلا الأسعار. المالك والمحاسب: «اطبع» و«شارك عبر واتساب» (الأمر
 * «مُرسل» بعدهما وحدهما)، و«سجّل مستند الشراء»، و«ألغِ الأمر» بسبب إلزامي. أونلاين.
 */
export function OrderDetailScreen({ orderId }: { orderId: string }) {
  const router = useRouter();
  const { api } = useSession();
  const [data, setData] = useState<Payload | null>(null);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [denied, setDenied] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [done, setDone] = useState<"sent" | "cancelled" | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const { data, response } = await api.GET("/api/inventory/purchasing/orders/{order_id}", {
          params: { path: { order_id: orderId } },
        });
        if (response.status === 403) return setDenied(true);
        if (response.status === 404) return router.replace("/purchasing/orders");
        const body = data as unknown as Payload | undefined;
        if (!response.ok || !body) return setFailed(true);
        setData(body);
      } catch {
        setOffline(true);
      }
    })();
  }, [api, orderId, router]);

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
      const r = await api.POST("/api/inventory/purchasing/orders/{order_id}/{action}", {
        params: { path: { order_id: order.id, action: "cancel" } },
        body: { reason: reason.trim() } as never,
      });
      const got = r.data as unknown as { order?: OrderDetail } | undefined;
      if (r.response.ok && got?.order) {
        const next = got.order;
        setData((d) => (d ? { ...d, order: { ...d.order, ...next } } : d));
        setCancelOpen(false);
        setDone("cancelled");
      } else setFailed(true);
    } catch {
      setOffline(true);
    } finally {
      setCancelling(false);
    }
  };

  const state: State = denied
    ? "permission_denied"
    : offline && !data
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
  const goDocument = () =>
    order &&
    router.push({ pathname: "/purchasing/orders/[id]/document", params: { id: order.id } });

  return (
    <Screen screenId={T} state={state} title={tx(T, "المشتريات")}>
      <AppText variant="note" muted style={{ marginBottom: SPACE["3"] }}>
        {tx(
          T,
          "أمر الشراء لا يحرّك مخزوناً ولا مالاً. الذي يحرّكهما مستند الشراء حين يُستلم ويُعتمد.",
        )}
      </AppText>
      {state === "permission_denied" ? (
        <StateView state="permission_denied" title={tx(T, "أوامر الشراء لمن يستلم أو يلتزم")}>
          {null}
        </StateView>
      ) : null}
      {state === "offline" || (offline && data) ? (
        <StateView state="offline" title={tx(T, "بلا اتصال")}>
          <AppText variant="secondary">{tx(T, "يحتاج اتصالاً")}</AppText>
        </StateView>
      ) : null}
      {state === "server_error" ? (
        <StateView state="server_error" title={tx(T, "تعذّر التحميل. أعد المحاولة.")}>
          {null}
        </StateView>
      ) : null}
      {state === "loading" ? (
        <StateView state="loading" title={tx(T, "جارٍ التحميل")}>
          {null}
        </StateView>
      ) : null}

      {order && data ? (
        <>
          <AppText variant="title" style={{ marginBottom: SPACE["2"] }}>
            {tx(T, "أمر الشراء")} <M>{order.number}</M> · {order.supplier_name}
          </AppText>
          {done === "sent" && order.status === "sent" ? (
            <Notice
              state="success"
              title={
                <>
                  {tx(T, "أُرسل الأمر")} <M>{order.number}</M>
                </>
              }
            >
              <Lead>{tx(T, "الأمر محفوظ ومُرسل. لم يتحرّك مخزون ولا ذمّة.")}</Lead>
            </Notice>
          ) : null}
          {manage && order.status === "unsent" ? (
            <Notice
              state="server_error"
              title={
                <>
                  {tx(T, "حُفظ الأمر")} <M>{order.number}</M> {tx(T, "ولم يُرسل")}
                </>
              }
            >
              <Lead>{tx(T, "الأمر محفوظ ومُعلَّم «لم يُرسل» مع زرّ إعادة.")}</Lead>
            </Notice>
          ) : null}
          {manage && order.status === "open" ? (
            <Notice state="ready" title={tx(T, "محفوظ — لم يُرسل")}>
              <Lead>{tx(T, "اطبعه أو شاركه عبر واتساب — يُعلَّم «مُرسل» بعدها.")}</Lead>
            </Notice>
          ) : null}

          <GroupedList>
            <ListRow
              title={tx(T, "الحالة")}
              trailing={
                <StatusWord
                  state={STATUS_STATE[order.status] ?? "ready"}
                  label={order.status_label}
                />
              }
            />
            <ListRow
              title={tx(T, "أُنشئ")}
              last={!order.sent_at && !order.note && hideValue}
              trailing={
                <AppText>
                  <M>{order.created_at.slice(0, 10)}</M> · {order.created_by_name}
                </AppText>
              }
            />
            {order.sent_at ? (
              <ListRow
                title={tx(T, "أُرسل")}
                last={!order.note && hideValue}
                trailing={<M>{order.sent_at.slice(0, 10)}</M>}
              />
            ) : null}
            {order.note ? (
              <ListRow
                title={tx(T, "ملاحظة")}
                last={hideValue}
                trailing={<AppText>{order.note}</AppText>}
              />
            ) : null}
            {!hideValue ? (
              <ListRow
                title={tx(T, "القيمة التقديرية")}
                last
                trailing={
                  <M>
                    {order.estimated_total_minor ? formatMinor(order.estimated_total_minor) : "—"}
                  </M>
                }
              />
            ) : null}
          </GroupedList>
          <Note>{order.status_hint}</Note>
          {order.status === "cancelled" && order.cancelled_reason ? (
            <Lead>
              {`${tx("PUR-01", "أُلغي بسبب مكتوب:")} ${order.cancelled_reason}${tx("PUR-01", ". الأمر يبقى في السجل ولا يُحذف.")}`}
            </Lead>
          ) : null}

          <GroupedList title={tx(T, "أمر الشراء")}>
            {order.lines.map((l, i) => (
              <ListRow
                key={l.id}
                title={l.item_name}
                last={i === order.lines.length - 1}
                trailing={
                  <View style={{ alignItems: "flex-end", gap: 2 }}>
                    <AppText>
                      <M>{orderQty(l.qty_milli)}</M> {l.unit_name}
                    </AppText>
                    <AppText variant="note" muted>
                      {tx(T, "استُلم")} <M>{receivedQty(l)}</M>
                    </AppText>
                    {!hideValue ? (
                      <M>{l.est_total_minor ? formatMinor(l.est_total_minor) : "—"}</M>
                    ) : null}
                  </View>
                }
              />
            ))}
          </GroupedList>
          {hideValue ? (
            <Note>
              {tx(T, "القيمة التقديرية")} {tx(T, "· عمود القيمة محجوب عن أمين المخزن.")}
            </Note>
          ) : null}

          {cancelOpen ? (
            <View style={{ gap: SPACE["2"], marginBottom: SPACE["4"] }}>
              <TextField
                label={tx(T, "السبب — إلزامي")}
                value={reason}
                onChangeText={setReason}
                error={attempted && !reason.trim() ? tx(T, "السبب مطلوب") : undefined}
                required
              />
              <Button
                label={tx(T, "ألغِ الأمر")}
                variant="danger"
                loading={cancelling}
                onPress={() => void cancel()}
              />
              <Button
                label={tx(T, "تراجع")}
                variant="quiet"
                onPress={() => {
                  setCancelOpen(false);
                  setAttempted(false);
                }}
              />
            </View>
          ) : null}

          <View style={{ gap: SPACE["2"] }}>
            {manage && order.status !== "cancelled" && order.status !== "received" ? (
              <>
                <Button label={tx(T, "سجّل مستند الشراء")} financial onPress={goDocument} />
                <Button
                  label={tx(T, "اطبع")}
                  variant={awaitsSend(order.status) ? "primary" : "secondary"}
                  loading={sender.busy && sender.last === "print"}
                  onPress={() => sender.send("print")}
                />
                <Button
                  label={tx(T, "شارك عبر واتساب")}
                  variant="secondary"
                  loading={sender.busy && sender.last === "whatsapp"}
                  onPress={() => sender.send("whatsapp")}
                />
              </>
            ) : null}
            {manage && order.status === "received" ? (
              <Button label={tx(T, "افتح مستند الشراء")} financial onPress={goDocument} />
            ) : null}
            {manage && CANCELLABLE.has(order.status) && !cancelOpen ? (
              <Button
                label={tx(T, "ألغِ الأمر")}
                variant="quiet"
                onPress={() => setCancelOpen(true)}
              />
            ) : null}
            <Button
              label={tx(T, "أوامر الشراء")}
              variant="quiet"
              onPress={() => router.push("/purchasing/orders")}
            />
          </View>
          {!manage ? (
            <Note>
              {tx(T, "أمين المخزن يرى الأمر ليستلم بناءً عليه. الإرسال والإلغاء للمالك والمحاسب.")}
            </Note>
          ) : null}
        </>
      ) : null}
    </Screen>
  );
}
