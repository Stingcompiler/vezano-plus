import { formatMinor } from "@sting/app-core";
import { AppText, Button, Chip, GroupedList, StateView, TextField } from "@sting/ui-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  Cells,
  M,
  Note,
  Para,
  Row,
  Shell,
  Stack,
  StatusWord,
} from "@/components/market-orders/parts";
import { num, type Rejection, safeGet, safePost } from "@/features/market-orders/lib";
import { LedgerStep } from "@/features/market-orders/ledger-step";
import { MO_TEXTS, tOf } from "@/features/market-orders/texts";
import type { Detail, OrderRow } from "@/features/market-orders/types";
import { useDoc } from "@/features/market-orders/use-doc";
import { useSession } from "@/lib/session";

const T = "ORD-09";
const t = tOf(T);
const t1 = tOf("ORD-01");
const t5 = tOf("ORD-05");
type State =
  "ready" | "validation_error" | "partial" | "conflict" | "success" | "stale" | "offline";

interface RLine {
  offer_id: string;
  public_name: string;
  pack_label: string;
  unit_name: string;
  requested: number;
  confirmed: number;
  shipped_in_this: number;
  received_before: number;
  shipped_total: number;
  price_minor: string;
}

/** M-01 (د-١؛ كالويب `ReceiveLedger`): الاستلام فعل واحد يُدخل المخزون، أو الخطوة الناقصة. */
interface ReceiveLedger {
  m3: boolean;
  supplier_linked: boolean;
  can_convert: boolean;
  one_step: boolean;
  missing: "" | "m3" | "link" | "mapping" | "permission";
  party_name: string;
  branch_name: string;
  lines: {
    offer_id: string;
    offer_name: string;
    supplier_unit: string;
    item_name: string;
    unit_name: string;
    factor_milli: string;
    price_minor: string;
  }[];
  unmapped: { offer_id: string; name: string; unit_name: string }[];
}

interface Payload {
  ledger?: ReceiveLedger | null | undefined;
  order: OrderRow;
  shipment: {
    id: string;
    number: number;
    ref_label: string;
    shipped_at: string;
    received_at: string;
    received_lines: unknown[];
    dispute_opened: boolean;
  } | null;
  pending_shipments: string[];
  lines: RLine[];
}

interface Edit {
  received: string;
  rejected: string;
  reason: string;
}

type Done = Detail & {
  received: string;
  shipment_id?: string;
  gap: number;
  dispute_opened: boolean;
  posted?: { converted: boolean; code: string; local_number: string } | null | undefined;
};

const qtyOfMilli = (milli: bigint) => {
  const whole = milli / 1000n;
  const frac = (milli % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
};
const toBig = (v: string | undefined) => (/^\d+$/.test((v ?? "").trim()) ? BigInt(v ?? "0") : 0n);

const ordinal = (n: number) =>
  ["", t("الأولى"), t("الثانية"), t("الثالثة"), t("الرابعة"), t("الخامسة")][n] ??
  `${t("رقم")} ${n}`;
const digits = (s: string) => s.replace(/\D/g, "");

/** ORD-09 — استلام جزئي ورفض كمية (08-D4 partial · 41-D33 ready/validation_error/conflict/success): أربعة أرقام لا رقم واحد. */
export default function Receive() {
  const router = useRouter();
  const { api } = useSession();
  const { id, shipment: wanted = "" } = useLocalSearchParams<{ id: string; shipment?: string }>();
  const doc = useDoc<Payload>(
    `market.order.${id}.receive.${wanted}`,
    useCallback(
      () =>
        safeGet<Payload>(() =>
          api.GET("/api/market/orders/{order_id}/receive", {
            params: { path: { order_id: id }, query: wanted ? { shipment: wanted } : {} },
          }),
        ),
      [api, id, wanted],
    ),
  );
  const p = doc.shown;
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<{ code: string; max: number | undefined } | null>(
    null,
  );
  const [done, setDone] = useState<Done | null>(null);
  const [openDispute, setOpenDispute] = useState(false);
  const seeded = useRef("");

  useEffect(() => {
    if (doc.notFound) router.replace(`/market/orders/${id}`);
  }, [doc.notFound, router, id]);
  useEffect(() => {
    const k = `${id}:${wanted}:${p?.shipment?.id ?? ""}`;
    if (!p || seeded.current === k) return;
    seeded.current = k;
    setEdits(
      Object.fromEntries(
        p.lines.map((l) => [
          l.offer_id,
          { received: String(l.shipped_in_this), rejected: "0", reason: "" },
        ]),
      ),
    );
  }, [p, id, wanted]);

  const lines = p?.lines ?? [];
  const over = lines.filter((l) => {
    const e = edits[l.offer_id];
    return e && num(e.received) + num(e.rejected) > l.shipped_in_this && !e.reason.trim();
  });
  const rejectedNoReason = lines.filter((l) => {
    const e = edits[l.offer_id];
    return e && num(e.rejected) > 0 && !e.reason.trim();
  });
  const anyRejected = lines.some((l) => num(edits[l.offer_id]?.rejected) > 0);
  const gapTotal = lines.reduce((acc, l) => {
    const e = edits[l.offer_id];
    return acc + Math.max(0, l.shipped_in_this - Math.min(num(e?.received), l.shipped_in_this));
  }, 0);
  const invalid = over.length > 0 || rejectedNoReason.length > 0;
  const lock = doc.fromCache ? MO_TEXTS.needsServer : undefined;

  const oneStep = Boolean(p?.ledger?.one_step) && !doc.fromCache;
  const submit = async (withDispute: boolean, postToLedger = false) => {
    setAttempted(true);
    setServerError(null);
    if (invalid || busy || !p?.shipment) return;
    setBusy(true);
    try {
      const shipment = p.shipment;
      const r = await safePost<Done & Rejection & { extra?: { max?: number } }>(() =>
        api.POST("/api/market/orders/{order_id}/receive", {
          params: { path: { order_id: id } },
          body: {
            shipment_id: shipment.id,
            open_dispute: withDispute,
            post_to_ledger: postToLedger,
            lines: lines.map((l) => ({
              offer_id: l.offer_id,
              qty_received: num(edits[l.offer_id]?.received),
              qty_rejected: num(edits[l.offer_id]?.rejected),
              reason: edits[l.offer_id]?.reason ?? "",
              disposition: num(edits[l.offer_id]?.rejected) ? "return" : "",
            })),
          } as never,
        }),
      );
      if (r.kind === "offline") return;
      if (r.ok && r.body && "order" in r.body) setDone(r.body);
      else
        setServerError({
          code: r.body?.detail ?? "server_error",
          max: r.body?.extra?.max,
        });
    } finally {
      setBusy(false);
    }
  };

  const down = doc.net === "offline" || doc.net === "failed";
  const state: State = done
    ? "success"
    : (attempted && over.length > 0) || serverError?.code === "exceeds_shipped"
      ? "validation_error"
      : !p && down
        ? "offline"
        : doc.fromCache
          ? "stale"
          : anyRejected
            ? "conflict"
            : gapTotal > 0
              ? "partial"
              : "ready";
  const firstOver =
    over[0] ?? lines.find((l) => l.offer_id === (serverError ? lines[0]?.offer_id : "")) ?? null;
  const toDetail = () => router.push(`/market/orders/${id}`);
  const setEdit = (oid: string, e: Edit, patch: Partial<Edit>) =>
    setEdits((c) => ({ ...c, [oid]: { ...e, ...patch } }));

  return (
    <Shell
      id={T}
      state={state}
      title={t("استلام جزئي ورفض كمية — أربعة أرقام لا رقم واحد")}
      hint={t("دفتر المشتري ودفتر البائع مستقلان، والفارق يُسجَّل خلافاً لا يُسوّى تلقائياً.")}
      cached={doc.fromCache}
    >
      {state === "offline" ? <StateView state="offline" title={t1("بلا اتصال")} /> : null}

      {state === "success" && done ? (
        <StateView state="success" title={t("سُجّل الاستلام")}>
          <Para>
            {done.posted?.converted
              ? t("سُجّل الاستلام ودخل المخزون.")
              : t("سُجّل الاستلام في السوق. لم يدخل المخزون بعد.")}{" "}
            <M>{done.received}</M>
            {done.gap ? (
              <>
                {" "}
                {t("· الفارق")} <M>{done.gap}</M>{" "}
                {done.dispute_opened ? t("— فُتح خلاف الفارق") : t("— محجوز حتى يُغلق")}
              </>
            ) : (
              ` ${t("· مطابقة")}`
            )}
          </Para>
          {done.posted?.converted ? (
            <>
              <Note>
                {t5("مستند الشراء:")} <M>{done.posted.local_number}</M>
              </Note>
              <Note>
                {t("الذمّة من المستلم")}{" "}
                {t(
                  "· تُقيَّد قيمة ما استُلم فقط. والمرفوض لا يُقيَّد ولا يُحذف — يبقى بندَ مطالبة. قيمة المستلم",
                )}{" "}
                <M>{formatMinor(done.received_value_minor)}</M>.
              </Note>
            </>
          ) : (
            <Note>
              {t("الذمّة من المستلم")}{" "}
              {t(
                "· حين يدخل المخزون تُقيَّد قيمة ما استُلم فقط. والمرفوض لا يُقيَّد ولا يُحذف — يبقى بندَ مطالبة. قيمة المستلم",
              )}{" "}
              <M>{formatMinor(done.received_value_minor)}</M>.
            </Note>
          )}
          {done.posted && !done.posted.converted && done.posted.code === "duplicate_receipt" ? (
            <Note>{t("هذه الشحنة سُجِّلت يدوياً بالفعل")}</Note>
          ) : null}
          {done.ledger && done.shipment_id && !done.posted?.converted ? (
            <LedgerStep
              ledger={done.ledger}
              shipmentId={done.shipment_id}
              onGo={(href) => router.push(href)}
            />
          ) : null}
          <Button label={t("تفاصيل الطلب")} onPress={toDetail} />
        </StateView>
      ) : null}
      {state === "validation_error" ? (
        <StateView state="validation_error" title={t("استلام يتجاوز المتبقّي")}>
          <Para>
            {firstOver ? (
              <>
                {t("المتبقّي")} <M>{firstOver.shipped_in_this}</M> {t("والعدّ")}{" "}
                <M>
                  {num(edits[firstOver.offer_id]?.received) +
                    num(edits[firstOver.offer_id]?.rejected)}
                </M>
                .
              </>
            ) : rejectedNoReason.length ? (
              t("رفض كمية يحتاج سبباً مكتوباً.")
            ) : serverError ? (
              <>
                {t("الخادم رفض العدّ: الأقصى")} <M>{serverError.max ?? ""}</M>.
              </>
            ) : null}
          </Para>
          <Note>
            {t("رفض خادمي لا تحذير")}{" "}
            {t(
              "· الاستلام التراكمي لا يتجاوز المشحون. الزيادة تُسجَّل بسبب مكتوب وتُحال إلى مراجعة الفرق.",
            )}
          </Note>
        </StateView>
      ) : null}
      {state === "conflict" ? (
        <StateView state="conflict" title={t("رفض كمية يدّعي البائع تسليمها")}>
          <Para>{t("رفضتَ كميةً، والمورد يقول سلّمها سليمة.")}</Para>
          <Note>
            {t("دفتران مستقلان")}{" "}
            {t("· لا تسوية تلقائية ولا ترجيح. كلٌّ يقيّد ما يقرّ به، والفرق محجوز حتى يُغلق.")}
          </Note>
        </StateView>
      ) : null}
      {state === "ready" && p?.shipment ? (
        <StateView state="ready" title={t("أربعة أعمدة وعمود تعدّه")}>
          <Para>{t("مطلوب ومؤكَّد ومشحون — والخامس ما تعدّه أنت. والمشحون معروضٌ صراحةً.")}</Para>
          <Note>
            {t("لماذا يُعرض المشحون")}{" "}
            {t(
              "· لأنه دعوى الطرف الآخر لا رقمُ النظام (كما في استلام التحويل الداخلي). أنت تُقرّ بما وصلك مقابل ما يدّعي أنه أرسله.",
            )}
          </Note>
        </StateView>
      ) : null}

      {p && !p.shipment && !done ? (
        <StateView state="empty" title={t("لا شحنة بانتظار الاستلام")}>
          <Button label={t("تفاصيل الطلب")} onPress={toDetail} />
        </StateView>
      ) : null}

      {p?.shipment && !done ? (
        <>
          <Stack>
            <StatusWord
              tone={state === "partial" || state === "conflict" ? "partial" : "stale"}
              label={
                state === "partial"
                  ? t("تنفيذ جزئي")
                  : state === "conflict"
                    ? t("خلاف")
                    : t("استلام")
              }
            />
          </Stack>
          <AppText variant="title">
            {t("استلام الشحنة")} <M>{p.shipment.ref_label}</M> {t("من الطلب")}{" "}
            <M>{p.order.number_label}</M>
          </AppText>
          <Note>
            {t("الشحنة")} {ordinal(p.shipment.number)} · {p.order.supplier_name}
          </Note>
          <GroupedList>
            {lines.map((l, i) => {
              const e = edits[l.offer_id] ?? { received: "0", rejected: "0", reason: "" };
              const gap = l.shipped_in_this - Math.min(num(e.received), l.shipped_in_this);
              return (
                <Row
                  key={l.offer_id}
                  title={l.public_name}
                  sub={l.pack_label || l.unit_name}
                  dim={gap > 0}
                  last={i === lines.length - 1}
                >
                  <Cells
                    items={[
                      [t("مطلوب"), <M key="a">{l.requested}</M>],
                      [t("مؤكد"), <M key="b">{l.confirmed}</M>],
                      [t("مشحون"), <M key="c">{l.shipped_in_this}</M>],
                    ]}
                  />
                  <TextField
                    label={`${t("مستلم فعلاً —")} ${l.public_name}`}
                    mono
                    keyboardType="number-pad"
                    value={e.received}
                    onChangeText={(x) => setEdit(l.offer_id, e, { received: digits(x) })}
                  />
                  <TextField
                    label={`${t("مرفوض —")} ${l.public_name}`}
                    mono
                    keyboardType="number-pad"
                    value={e.rejected}
                    onChangeText={(x) => setEdit(l.offer_id, e, { rejected: digits(x) })}
                  />
                  {gap > 0 || num(e.rejected) > 0 ? (
                    <>
                      <Note>
                        {t("الفارق وسببه")}: {t("فارق")} <M>{gap}</M>
                        {num(e.rejected) ? (
                          <>
                            {" "}
                            {t("· مرفوض")} <M>{num(e.rejected)}</M>
                          </>
                        ) : null}
                      </Note>
                      <TextField
                        label={`${t("سبب الفارق —")} ${l.public_name}`}
                        value={e.reason}
                        onChangeText={(x) => setEdit(l.offer_id, e, { reason: x })}
                        error={
                          attempted &&
                          !e.reason.trim() &&
                          (num(e.rejected) > 0 ||
                            num(e.received) + num(e.rejected) > l.shipped_in_this)
                            ? t("سبب مكتوب مطلوب")
                            : undefined
                        }
                      />
                    </>
                  ) : (
                    <StatusWord tone="success" label={t("مطابق")} />
                  )}
                </Row>
              );
            })}
          </GroupedList>
          {oneStep ? (
            <>
              <AppText variant="bodyStrong">{t("ما يكتبه هذا الإجراء في دفترك:")}</AppText>
              <Note>
                {t(
                  "إدخال مخزون بالكميات المستلمة فعلاً، وذمة للمورد بقيمة المستلم وحده. المشحون غير المستلم لا يُخصم من مخزونك ولا يُحتسب عليك.",
                )}
              </Note>
            </>
          ) : (
            <>
              <AppText variant="bodyStrong">{t("ما يكتبه هذا الإجراء:")}</AppText>
              <Note>
                {t(
                  "يسجّل في السوق ما استلمته فعلاً وما رفضته. لا يُدخل المخزون ولا يكتب ذمّة في دفترك — يدخلان حين تحوّل الاستلام إلى مستند شراء بعد ربط المورد بمنشأته. المشحون غير المستلم لا يُحتسب عليك.",
                )}
              </Note>
            </>
          )}
          <AppText variant="bodyStrong">{t("ما لا يكتبه:")}</AppText>
          <Note>
            {t(
              "لا يُعدّل دفتر المورد ولا يُلغي مطالبته. هو يقول «شحنت 8»، وأنت تقول «استلمت 7». الرقمان يبقيان، ويُفتح خلاف في «الخلافات» يحمله موظف من الطرفين لا خوارزمية.",
            )}
          </Note>
          {oneStep && p.ledger ? (
            <OneStepPreview
              ledger={p.ledger}
              shipmentLabel={p.shipment.ref_label}
              received={(oid) => edits[oid]?.received}
            />
          ) : p.ledger ? (
            <MissingStep ledger={p.ledger} onGo={(href) => router.push(href)} />
          ) : null}
          <Stack>
            {oneStep ? (
              <>
                {gapTotal > 0 ? (
                  <Chip
                    label={t("افتح خلافاً بالأدلة")}
                    on={openDispute}
                    onPress={() => setOpenDispute((v) => !v)}
                  />
                ) : null}
                <Button
                  label={t("سجّل الاستلام وأدخل المخزون")}
                  financial
                  loading={busy}
                  onPress={() => void submit(gapTotal > 0 && openDispute, true)}
                  disabledReason={lock}
                />
              </>
            ) : gapTotal > 0 ? (
              <>
                <Button
                  label={t("تسجيل الاستلام وفتح خلاف الفارق")}
                  financial
                  loading={busy}
                  onPress={() => void submit(true)}
                  disabledReason={lock}
                />
                <Button
                  label={t("تسجيل الاستلام دون خلاف")}
                  variant="secondary"
                  loading={busy}
                  onPress={() => void submit(false)}
                  disabledReason={lock}
                />
              </>
            ) : (
              <Button
                label={t("تسجيل الاستلام")}
                financial
                loading={busy}
                onPress={() => void submit(false)}
                disabledReason={lock}
              />
            )}
            <Button
              label={t("إلغاء المتبقي")}
              variant="quiet"
              onPress={() => router.push(`/market/orders/${id}/cancel-remaining`)}
            />
          </Stack>
        </>
      ) : null}
    </Shell>
  );
}

/** معاينة أثر الفعل الواحد بنصوص LINK-03 نفسها (كالويب). */
function OneStepPreview({
  ledger,
  shipmentLabel,
  received,
}: {
  ledger: ReceiveLedger;
  shipmentLabel: string;
  received: (offerId: string) => string | undefined;
}) {
  const rows = ledger.lines.map((l) => {
    const n = toBig(received(l.offer_id));
    return { ...l, n, myQty: n * BigInt(l.factor_milli), value: n * BigInt(l.price_minor) };
  });
  const payable = rows.reduce((a, r) => a + r.value, 0n);
  return (
    <Stack>
      <AppText variant="bodyStrong">{t("معاينة الأثر قبل التحويل")}</AppText>
      <Note>{t("مستند استلام جديد في دفترك")} · PD-…</Note>
      <Note>
        {t("يشير إلى شحنة السوق")} <M>{shipmentLabel}</M> {t("كمصدر — مصدر واحد معلَن")}
      </Note>
      <AppText variant="bodyStrong">
        {t("المخزون —")} {ledger.branch_name}
      </AppText>
      {rows.map((l) => (
        <Note key={l.offer_id}>
          {l.item_name} · <M>{qtyOfMilli(l.myQty)}</M> {l.unit_name} (<M>{String(l.n)}</M>{" "}
          {l.supplier_unit} × <M>{qtyOfMilli(BigInt(l.factor_milli))}</M>)
        </Note>
      ))}
      <AppText variant="bodyStrong">{t("ذمّة المورد")}</AppText>
      <Note>
        <M>{formatMinor(String(payable))}</M> ·{" "}
        {t("تُسجَّل كما في الطلب المؤكَّد، لا كما في أي سعر حالي")}
      </Note>
      <AppText variant="bodyStrong">{t("ما لا يحدث")}</AppText>
      <Note>
        {t("لا سداد")} · {t("التحويل يسجّل الالتزام ولا يدفع شيئاً")}
      </Note>
      <Note>
        {t("لا شيء من هذا يحدث قبل ضغطك. المعاينة هي العقد: تقرأ الأثر كاملاً ثم تُقرّه.")}
      </Note>
    </Stack>
  );
}

/** الخطوة الناقصة قبل الاستلام بفعل واحد — بزرّها (M-01؛ كالويب). */
function MissingStep({ ledger, onGo }: { ledger: ReceiveLedger; onGo: (href: string) => void }) {
  if (ledger.missing === "m3")
    return (
      <Note>
        {t("ربط السوق بدفترك غير مفعَّل لمنشأتك بعد، فأدخِل البضاعة مخزونك بمستند شراء.")}
      </Note>
    );
  if (ledger.missing === "link")
    return (
      <Stack>
        <Note>
          {t(
            "لإدخال البضاعة المخزون: اربط المورد بمنشأته، ثم طابق الأصناف، ثم حوّل الاستلام إلى مستند شراء.",
          )}
        </Note>
        <Button
          label={t("اربط المورد")}
          variant="secondary"
          onPress={() => onGo("/market/link/parties")}
        />
      </Stack>
    );
  if (ledger.missing === "mapping")
    return (
      <Stack>
        <Note>{t("الاستلام فيه صنف لم يُطابَق بعد، فلا يُعرف أيّ مخزون يدخل.")}</Note>
        {ledger.unmapped.map((u) => (
          <Note key={u.offer_id}>
            {u.name} · {u.unit_name} {t("— بلا مطابقة")}
          </Note>
        ))}
        <Button
          label={t("طابق الأصناف")}
          variant="secondary"
          onPress={() => onGo("/market/link/items")}
        />
      </Stack>
    );
  if (ledger.missing === "permission")
    return <Note>{t("التحويل للمالك ومدير الفرع — التزام مالي.")}</Note>;
  return null;
}
