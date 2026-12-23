"use client";

import {
  decidePermission,
  EMPTY_RETURN_HISTORY,
  type LocalReturn,
  type LocalSale,
  type LocalShift,
  readOpenShift,
  readReturnHistory,
  readReversal,
  readSale,
  type ReturnCondition,
  type ReturnHistory,
  returnTotals,
  unreceivedBank,
  saleFromServer,
  saveReturnLocally,
  type ServerReturnRow,
  unitDisplay,
} from "@sting/sync-core";
import {
  Button,
  formatMinor,
  formatQty,
  Frame,
  Notice,
  PrintDoc,
  printDocument,
  RadioGroupField,
  Receipt,
  type ReceiptLine,
  SyncIndicator,
  Table,
} from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/shifts/shifts.css";
import { hhmm } from "@/features/home/format";
import { readHomeCache } from "@/features/home/home-cache";
import { recordPrintFailure } from "@/lib/diagnostics";
import { docTitle } from "@/lib/print/doc-title";
import { printReceiptOnDevice } from "@/lib/print/printers";
import { type ShiftContext, readShiftContext } from "@/features/shifts/context";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";
import { useOnline } from "@/lib/online";
import { getStorage } from "@/lib/storage";
import { pushPending } from "@/lib/sync";

import { PosNav } from "./pos-nav";
import { today } from "./use-sale";

type State =
  "ready" | "partial" | "validation_error" | "permission_denied" | "saved_local" | "success";

/**
 * وثيقة المرتجع المطبوعة (S-16؛ 0005 §٢٩٦): ورقة للزبون ومرجع لأي نزاع لاحق — من أي فاتورة، وما
 * رُدّ بقيمته بعد خصم الفاتورة، وأين ذهب الردّ (نقداً، أو من الذمّة، أو تحويلاً)، ومن ردّه وأين.
 */
export function returnDocLines(ret: LocalReturn, who: { branchName?: string }): ReceiptLine[] {
  const lines: ReceiptLine[] = [
    { label: "من الفاتورة", value: ret.invoice_number, mono: true },
    ...ret.lines.map((l) => ({
      label: `${l.item_name} — ${trimQty(l.qty_milli, l.decimal_places)} ${unitDisplay(l.unit_code)}`,
      value: formatMinor(l.line_total_minor),
      mono: true,
    })),
    {
      label: "قيمة المرتجع بعد خصم الفاتورة",
      value: formatMinor(ret.total_minor),
      mono: true,
      strong: true,
    },
  ];
  if (BigInt(ret.cash_minor) > 0n)
    lines.push({ label: "رُدّ نقداً", value: formatMinor(ret.cash_minor), mono: true });
  if (BigInt(ret.credit_minor) > 0n)
    lines.push({
      // بلا عميل لا ذمّة: الجزء الآجل هو تحويل «لم يصل» يُخصم مما لم يُحصَّل (0005 §٢٩٩)
      label: !ret.party_id
        ? "خُصم مما لم يُحصَّل"
        : ret.party_name
          ? `خُصم من الذمّة — ${ret.party_name}`
          : "خُصم من الذمّة",
      value: formatMinor(ret.credit_minor),
      mono: true,
    });
  if (BigInt(ret.bank_minor ?? "0") > 0n)
    lines.push({
      label: "رُدّ تحويلاً بنكياً",
      value: formatMinor(ret.bank_minor ?? "0"),
      mono: true,
    });
  if (ret.user_name) lines.push({ label: "الكاشير", value: ret.user_name, mono: false });
  if (who.branchName) lines.push({ label: "الفرع", value: who.branchName, mono: false });
  return lines;
}

interface RowState {
  readonly line: LocalSale["lines"][number];
  readonly sold: bigint;
  readonly returned: bigint;
  readonly available: bigint;
  readonly now: bigint;
}

const trimQty = (milli: bigint | string, dp: number) =>
  formatQty(milli.toString(), dp as 0 | 1 | 2 | 3)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");

/**
 * POS-10 — مرتجع كلي أو جزئي (03-D2 partial · 42-D34 ready/validation_error/permission_denied/
 * saved_local/success): من الفاتورة الأصل، كل سطر يعرض المُباع والمُرتجَع سابقاً والمتاح ردّه
 * (السقف تراكمي — ACC-11)؛ حالة البضاعة تُسأل (صالحة → المخزون، تالفة → الحجر — ACC-10)؛ وجهة
 * الردّ معلنة؛ مستند مستقل لا يمحو الأصل (ACC-09، القاعدة 8).
 */
export function ReturnClient({ saleId }: { saleId: string }) {
  const router = useRouter();
  const app = useApp();
  const online = useOnline();
  const [sale, setSale] = useState<LocalSale | null | undefined>(undefined);
  const [saleOpId, setSaleOpId] = useState<string | undefined>(undefined);
  const [shift, setShift] = useState<LocalShift | null | undefined>(undefined);
  const [ctx, setCtx] = useState<ShiftContext | null>(null);
  const [history, setHistory] = useState<ReturnHistory>(EMPTY_RETURN_HISTORY);
  // S-06: فاتورة ألغاها مستند عكسي لا تُردّ — يُسأل الخادم متى وُجد اتصال
  const [reversed, setReversed] = useState(false);
  const [qty, setQty] = useState<Map<string, bigint>>(new Map());
  const [condition, setCondition] = useState<ReturnCondition>("good");
  const [phase, setPhase] = useState<"idle" | "saving" | "saved">("idle");
  const [push, setPush] = useState<"none" | "synced" | "pending" | "failed">("none");
  const [saved, setSaved] = useState<{
    number: string;
    total: string;
    credit: string;
    bank: string;
    cash: string;
  } | null>(null);
  const [overTyped, setOverTyped] = useState<string | null>(null);
  const [doc, setDoc] = useState<LocalReturn | null>(null);
  const [shop, setShop] = useState("");
  const [printed, setPrinted] = useState(false);
  const [printFailed, setPrintFailed] = useState(false);
  const ids = useRef<{
    operationId: string;
    returnId: string;
    lines: string[];
    movements: string[];
  } | null>(null);
  const appRef = useRef(app);
  appRef.current = app;

  useEffect(() => {
    const app = appRef.current;
    if (!app.tokens && !app.expired) {
      router.replace(`/login?next=${encodeURIComponent(`/pos/invoices/${saleId}/return`)}`);
      return;
    }
    void (async () => {
      const storage = getStorage();
      const [s, c, local] = await Promise.all([
        readOpenShift(storage),
        readShiftContext(storage, app),
        readSale(storage, saleId),
      ]);
      setShift(s);
      setCtx(c);
      // الخادم يعرف مرتجعات الأجهزة الأخرى والعكس (S-06) — يُسأل متى وُجد اتصال، والمحلي يكفي بدونه
      type ServerSale = Parameters<typeof saleFromServer>[0] & {
        readonly sync_state?: string;
        readonly returns?: readonly ServerReturnRow[];
        readonly bank_not_arrived_minor?: string;
      };
      const fetchServer = async (): Promise<ServerSale | null> => {
        if (!navigator.onLine) return null;
        try {
          const { data, response } = await api().GET("/api/sales/{sale_id}", {
            params: { path: { sale_id: saleId } },
          });
          return response.ok && data ? data : null;
        } catch {
          return null;
        }
      };
      const applyServer = async (server: ServerSale | null) => {
        // الخادم إن أجاب، وإلا فما سحبه الجهاز من إلغاءات
        setReversed(
          server
            ? server.sync_state === "reversed"
            : (await readReversal(storage, saleId)) !== null,
        );
        // تحويل «لم يصل» يُردّ خصماً لا مالاً — يعرفه الخادم وحده (0005 §٢٩٩)
        setHistory(
          await readReturnHistory(
            storage,
            saleId,
            server?.returns ?? [],
            BigInt(server?.bank_not_arrived_minor || "0"),
          ),
        );
      };
      if (local) {
        // المحلي فوراً، والخادم يلحق فيُكمل ما رُدّ من أجهزة أخرى ويكشف العكس
        setHistory(await readReturnHistory(storage, saleId));
        // معامل الوحدة من حدث البيع إن غاب عن الإسقاط القديم
        const op = await storage.read((tx) => tx.getOperation(local.operation_id));
        const factors = new Map<string, string>();
        for (const m of op?.members ?? [])
          if (m.entity === "sales.SaleLine")
            factors.set(
              m.id,
              typeof m.payload["factor_milli"] === "string" ? m.payload["factor_milli"] : "1000",
            );
        setSale({
          ...local,
          lines: local.lines.map((l) => ({
            ...l,
            factor_milli: l.factor_milli ?? factors.get(l.id) ?? "1000",
          })),
        });
        setSaleOpId(op ? local.operation_id : undefined);
        const server = await fetchServer();
        if (server) await applyServer(server);
        return;
      }
      const server = await fetchServer();
      await applyServer(server);
      setSale(server ? saleFromServer(server) : null);
    })();
  }, [router, saleId]);

  useEffect(() => {
    if (sale === null || shift === null) router.replace(`/pos/invoices/${saleId}`);
  }, [router, sale, saleId, shift]);

  const rows: RowState[] = (sale?.lines ?? []).map((l) => {
    const sold = BigInt(l.qty_milli);
    const r = history.qtyByLine.get(l.id) ?? 0n;
    return {
      line: l,
      sold,
      returned: r,
      available: sold - r > 0n ? sold - r : 0n,
      now: qty.get(l.id) ?? 0n,
    };
  });
  const active = rows.filter((r) => r.now > 0n);
  const exceeds = rows.some((r) => r.now > r.available);
  // القيمة ما دُفع بعد خصم الفاتورة، والوجهة من الدفع الأصلي (0005 §٢٩٠) — كما يحسبها الخادم
  let totals: ReturnType<typeof returnTotals> | null = null;
  let unpriced = false;
  if (sale && active.length && !exceeds) {
    try {
      totals = returnTotals(
        sale,
        active.map((r) => ({ saleLineId: r.line.id, qtyMilli: r.now.toString() })),
        history,
      );
    } catch {
      unpriced = true;
    }
  }
  const total = totals?.totalMinor ?? 0n;
  const split = totals?.split ?? { creditMinor: 0n, bankMinor: 0n, cashMinor: 0n };
  const allAvailable = rows.reduce((a, r) => a + r.available, 0n);
  const chosen = rows.reduce((a, r) => a + r.now, 0n);
  // حدّ المرتجع حدّ واحد من خلية «مرتجع» في مصفوفة الأدوار، على قيمة المرتجع كلها بوجهاتها كلها —
  // كما يقيسه الخادم `can(viewer, "refund", amount)` (0005 §٢٩٢)؛ «لا» = صفر، والمالك بلا حدّ
  const refund = decidePermission(ctx?.permissions, ctx?.roleCode, "refund", {
    amountMinor: total,
  });
  const overCap = !refund.allowed;
  const cap = refund.unrestricted ? null : (refund.limitMinor ?? 0n);
  const capValue = total;
  // تحويل «لم يصل» يُخصم كالآجل: من ذمّة العميل، أو مما لم يُحصَّل بلا عميل (0005 §٢٩٩)
  const lost = sale ? unreceivedBank(sale, history) : 0n;
  const lostNoParty = lost > 0n && !sale?.party_id;
  const creditNoParty = split.creditMinor > 0n && !sale?.party_id && lost === 0n;
  // وجهات الدفع الأصلي تُعرض كلها، وما يُردّ إلى كلٍّ منها بجانبها
  const paidCredit = BigInt(sale?.credit_minor || "0") > 0n || lost > 0n;
  const paidBank = BigInt(sale?.bank_minor || "0") - lost > 0n;
  const paidCash = BigInt(sale?.cash_minor || "0") > 0n || (!paidCredit && !paidBank);
  const discounted = BigInt(sale?.discount_minor || "0") > 0n;

  const state: State =
    phase === "saved"
      ? push === "synced"
        ? "success"
        : "saved_local"
      : exceeds || overTyped !== null || unpriced || reversed
        ? "validation_error"
        : overCap
          ? "permission_denied"
          : chosen > 0n && chosen < allAvailable
            ? "partial"
            : "ready";

  // الخطوة وحدة كاملة (الإطار يعدّ بالقطع)؛ الكسور تُردّ كاملةً في آخر خطوة
  const step = (r: RowState, dir: 1 | -1) => {
    let next = r.now + BigInt(dir) * 1000n;
    if (dir === 1 && next > r.available && r.now < r.available) next = r.available;
    if (next < 0n) next = 0n;
    // «الكمية المرتجعة لا تتجاوز المُباع ناقص المُرتجَع سابقاً» — الزرّ يقف عند السقف
    if (next > r.available) {
      setOverTyped(r.line.id);
      return;
    }
    setOverTyped(null);
    setQty((m) => new Map(m).set(r.line.id, next));
  };

  const printDoc = async () => {
    if (!doc) return;
    const branchName = shift?.branch_name ?? "";
    const out = await printReceiptOnDevice({
      shopName: shop || "—",
      title: "مرتجع",
      number: doc.return_number,
      dateLabel: `${doc.business_date} ${hhmm(doc.occurred_at)}`,
      lines: returnDocLines(doc, { branchName }).map((l) => ({
        label: l.label,
        value: l.value,
        strong: l.strong,
      })),
      copy: printed,
    });
    if (out === "failed" || out === "unknown") {
      setPrintFailed(true);
      void recordPrintFailure();
      return;
    }
    setPrintFailed(false);
    if (out === "system") printDocument();
    setPrinted(true);
  };

  const commit = async () => {
    if (!sale || !shift || !ctx || phase !== "idle" || !active.length) return;
    if (exceeds || overCap || creditNoParty || unpriced || reversed) return;
    setPhase("saving");
    if (!ids.current)
      ids.current = {
        operationId: crypto.randomUUID(),
        returnId: crypto.randomUUID(),
        lines: active.map(() => crypto.randomUUID()),
        movements: active.map(() => crypto.randomUUID()),
      };
    const { ret } = await saveReturnLocally(getStorage(), {
      operationId: ids.current.operationId,
      returnId: ids.current.returnId,
      sale,
      saleOperationId: saleOpId,
      lines: active.map((r) => ({ saleLineId: r.line.id, qtyMilli: r.now.toString() })),
      condition,
      history,
      shift,
      branchCode: ctx.branchCode || "BR",
      devicePrefix: ctx.devicePrefix || "X",
      deviceId: ctx.deviceId,
      userId: ctx.userId,
      userName: ctx.userName,
      businessDate: shift.business_date || today(),
      occurredAt: new Date().toISOString(),
      memberIds: { lines: ids.current.lines, movements: ids.current.movements },
    });
    setDoc(ret);
    setShop((await readHomeCache())?.summary.tenant_name ?? "");
    setSaved({
      number: ret.return_number,
      total: ret.total_minor,
      credit: ret.credit_minor,
      bank: ret.bank_minor ?? "0",
      cash: ret.cash_minor,
    });
    if (!online) {
      setPush("pending");
      setPhase("saved");
      return;
    }
    try {
      const out = await pushPending();
      setPush(
        out.kind === "applied" || out.kind === "idle"
          ? "synced"
          : out.kind === "retry"
            ? "failed"
            : "pending",
      );
    } catch {
      setPush("failed");
    } finally {
      setPhase("saved");
    }
  };

  const columns = [
    {
      key: "item",
      header: "الصنف",
      render: (r: RowState) => (
        <div>
          <div>{r.line.item_name}</div>
          <div className="acc-choice__note">
            المتاح <span className="sting-mono">{trimQty(r.available, r.line.decimal_places)}</span>{" "}
            {unitDisplay(r.line.unit_code)}
          </div>
        </div>
      ),
    },
    {
      key: "sold",
      header: "مُباع",
      mono: true,
      render: (r: RowState) => trimQty(r.sold, r.line.decimal_places),
    },
    {
      key: "returned",
      header: "مُرتجَع سابقاً",
      mono: true,
      render: (r: RowState) => trimQty(r.returned, r.line.decimal_places),
    },
    {
      key: "now",
      header: "الكمية المرتجعة الآن",
      render: (r: RowState) => (
        <span className="pos-ret__step">
          <Button
            variant="icon"
            iconLabel={`إنقاص ${r.line.item_name}`}
            icon={<span aria-hidden="true">−</span>}
            onClick={() => step(r, -1)}
            disabledReason={phase !== "idle" ? "انتظر اكتمال الحفظ" : undefined}
          />
          <span className="sting-mono pos-ret__qty">{trimQty(r.now, r.line.decimal_places)}</span>
          <Button
            variant="icon"
            iconLabel={`زيادة ${r.line.item_name}`}
            icon={<span aria-hidden="true">+</span>}
            onClick={() => step(r, 1)}
            disabledReason={phase !== "idle" ? "انتظر اكتمال الحفظ" : undefined}
          />
        </span>
      ),
    },
  ];

  const overRow =
    rows.find((r) => r.line.id === overTyped) ?? rows.find((r) => r.now > r.available);

  return (
    <Frame title="نقطة البيع" nav={<PosNav currentId="invoices" />} footer={null}>
      <div className="pos pos--wide" data-screen="POS-10" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">
              {sale ? (
                <>
                  مرتجع على الفاتورة <span className="sting-mono">{sale.invoice_number}</span>
                </>
              ) : (
                "مرتجع كلي أو جزئي"
              )}
            </h2>
            <span className="cat-head__hint">الأصل يبقى كما هو؛ هذا مستند مرتجع مستقل</span>
          </div>
          <div className="acc-card__body">
            {sale && phase !== "saved" ? (
              <>
                {reversed ? (
                  <Notice kind="error" title="هذه الفاتورة أُلغيت بمستند عكسي — لا تُردّ." />
                ) : null}
                <Notice kind="info" title="من الفاتورة الأصل">
                  <p className="acc-lead">
                    المرتجع يبدأ باختيار الأصل، وكل سطر يعرض المباع والمرتَجع سابقاً والمتاح رده.
                  </p>
                </Notice>

                <Table
                  caption="سطور الأصل"
                  columns={columns}
                  rows={rows}
                  rowKey={(r) => r.line.id}
                />

                {state === "validation_error" && overRow ? (
                  <Notice kind="error" title="كمية تتجاوز المتاح">
                    <p className="acc-lead">
                      ردّ{" "}
                      <span className="sting-mono">
                        {trimQty(
                          overRow.now > overRow.available ? overRow.now : overRow.available + 1000n,
                          overRow.line.decimal_places,
                        )}
                      </span>{" "}
                      والمتاح{" "}
                      <span className="sting-mono">
                        {trimQty(overRow.available, overRow.line.decimal_places)}
                      </span>
                      .
                    </p>
                  </Notice>
                ) : null}

                <RadioGroupField
                  label="حالة البضاعة"
                  name="cond"
                  value={condition}
                  onChange={(v) => setCondition(v as ReturnCondition)}
                  options={[
                    { value: "good", label: "صالحة — تعود للمخزون" },
                    { value: "damaged", label: "تالفة — إلى الحجر أو الهالك" },
                  ]}
                />
                <p className="acc-choice__note">
                  <strong>حالة البضاعة تُسأل</strong> · صالحة تعود للمخزون؛ تالفة إلى حجر أو هالك —
                  لا تدخل المتاح للبيع.
                </p>
                <div className="shift-facts" role="group" aria-label="وجهة الرد">
                  <div>
                    <span className="shift-facts__k">وجهة الرد</span>
                    <span className="shift-facts__v">الردّ يتبع طريقة دفع الفاتورة.</span>
                  </div>
                  {paidCredit ? (
                    <div>
                      <span className="shift-facts__k">
                        {lostNoParty ? "خصماً مما لم يُحصَّل" : "خصماً من ذمة العميل"}
                      </span>
                      <span className="shift-facts__v sting-mono">
                        {formatMinor(split.creditMinor.toString())}
                      </span>
                    </div>
                  ) : null}
                  {paidBank ? (
                    <div>
                      <span className="shift-facts__k">تحويلاً بنكياً</span>
                      <span className="shift-facts__v sting-mono">
                        {formatMinor(split.bankMinor.toString())}
                      </span>
                    </div>
                  ) : null}
                  {paidCash ? (
                    <div>
                      <span className="shift-facts__k">نقداً من الصندوق</span>
                      <span className="shift-facts__v sting-mono">
                        {formatMinor(split.cashMinor.toString())}
                      </span>
                    </div>
                  ) : null}
                </div>
                {lost > 0n ? (
                  <p className="acc-choice__note">
                    {lostNoParty
                      ? "التحويل لم يصل: الردّ يُخصم مما لم يُحصَّل أولاً."
                      : "التحويل لم يصل: الردّ يُخصم من ذمّة العميل أولاً."}
                  </p>
                ) : paidCredit ? (
                  <p className="acc-choice__note">
                    الفاتورة آجلة: الردّ يُخصم من ذمّة العميل أولاً.
                  </p>
                ) : null}
                {paidCash && (paidCredit || paidBank) ? (
                  <p className="acc-choice__note">
                    الردّ نقداً لا يتجاوز ما دُفع نقداً في الفاتورة.
                  </p>
                ) : null}
                {creditNoParty ? (
                  <p className="acc-choice__note">عميل مسمّى — شرط الأثر الآجل</p>
                ) : null}

                {state === "permission_denied" ? (
                  <Notice kind="locked" title="ردّ نقدي فوق الحدّ">
                    <p className="acc-lead">
                      المرتجع يُخرج نقداً من الصندوق، وحدّه المالي حدّ الدور.
                    </p>
                    <p className="acc-choice__note">
                      الحدّ{" "}
                      <span className="sting-mono">{formatMinor((cap ?? 0n).toString())}</span> ·
                      قيمة المرتجع{" "}
                      <span className="sting-mono">{formatMinor(capValue.toString())}</span>
                    </p>
                  </Notice>
                ) : null}

                <div className="shift-facts">
                  <div>
                    <span className="shift-facts__k">
                      {discounted ? "قيمة المرتجع بعد خصم الفاتورة" : "قيمة المرتجع"}
                    </span>
                    <span className="shift-facts__v sting-mono">
                      {formatMinor(total.toString())}
                    </span>
                  </div>
                </div>
                <p className="acc-choice__note">
                  الكمية المرتجعة لا تتجاوز <strong>المُباع ناقص المُرتجَع سابقاً</strong>.
                  {rows[0] ? (
                    <>
                      {" "}
                      المتاح لـ{rows[0].line.item_name} الآن{" "}
                      <span className="sting-mono">
                        {trimQty(rows[0].available, rows[0].line.decimal_places)}
                      </span>{" "}
                      لا{" "}
                      <span className="sting-mono">
                        {trimQty(rows[0].sold, rows[0].line.decimal_places)}
                      </span>
                      .
                    </>
                  ) : null}
                </p>

                <div className="cat-form__actions">
                  <Button
                    financial
                    pos
                    onClick={() => void commit()}
                    loading={phase === "saving"}
                    disabledReason={
                      reversed
                        ? "هذه الفاتورة أُلغيت بمستند عكسي — لا تُردّ."
                        : !active.length
                          ? "اختر كمية"
                          : exceeds || overTyped || unpriced
                            ? "كمية تتجاوز المتاح"
                            : overCap
                              ? "ردّ نقدي فوق الحدّ"
                              : creditNoParty
                                ? "عميل مسمّى — شرط الأثر الآجل"
                                : undefined
                    }
                  >
                    تسجيل المرتجع
                  </Button>
                  <Button variant="quiet" onClick={() => router.push(`/pos/invoices/${saleId}`)}>
                    الفاتورة
                  </Button>
                </div>
              </>
            ) : null}

            {sale && phase === "saved" && saved ? (
              <>
                {state === "success" ? (
                  <Notice kind="success" title="سُجّل المرتجع">
                    <p className="acc-lead">مستندٌ مستقل يشير إلى أصله، والأصل باقٍ كما كان.</p>
                  </Notice>
                ) : (
                  <Notice kind="offline" title="مرتجع بلا اتصال">
                    {BigInt(saved.cash) > 0n ? (
                      <>
                        <p className="acc-lead">محفوظ محلياً، والنقد خرج من الصندوق فعلاً.</p>
                        <p className="acc-lead">
                          <strong>الصندوق لا ينتظر</strong> · حركة الصندوق تُقيَّد لحظتها محلياً —
                          العدّ في الإغلاق يطابق الواقع لا المزامنة.
                        </p>
                      </>
                    ) : null}
                  </Notice>
                )}
                <div className="shift-facts">
                  <div>
                    <span className="shift-facts__k">رقم المرتجع</span>
                    <span className="shift-facts__v sting-mono">{saved.number}</span>
                  </div>
                  <div>
                    <span className="shift-facts__k">الأصل</span>
                    <span className="shift-facts__v sting-mono">{sale.invoice_number}</span>
                  </div>
                  <div>
                    <span className="shift-facts__k">قيمة المرتجع</span>
                    <span className="shift-facts__v sting-mono">{formatMinor(saved.total)}</span>
                  </div>
                  {BigInt(saved.credit) > 0n ? (
                    <div>
                      <span className="shift-facts__k">
                        {sale.party_id ? "خصماً من ذمة العميل" : "خصماً مما لم يُحصَّل"}
                      </span>
                      <span className="shift-facts__v sting-mono">{formatMinor(saved.credit)}</span>
                    </div>
                  ) : null}
                  {BigInt(saved.bank) > 0n ? (
                    <div>
                      <span className="shift-facts__k">تحويلاً بنكياً</span>
                      <span className="shift-facts__v sting-mono">{formatMinor(saved.bank)}</span>
                    </div>
                  ) : null}
                  {BigInt(saved.cash) > 0n ? (
                    <div>
                      <span className="shift-facts__k">نقداً من الصندوق</span>
                      <span className="shift-facts__v sting-mono">{formatMinor(saved.cash)}</span>
                    </div>
                  ) : null}
                  <div>
                    <span className="shift-facts__k">حالة البضاعة</span>
                    <span className="shift-facts__v">
                      {condition === "good"
                        ? "صالحة — تعود للمخزون"
                        : "تالفة — إلى الحجر أو الهالك"}
                    </span>
                  </div>
                </div>
                <SyncIndicator
                  state={!online ? "offline" : push === "synced" ? "synced" : "pending_sync"}
                  lastServerAt={push === "synced" ? hhmm(new Date().toISOString()) : null}
                  pendingCount={push === "synced" ? 0 : 1}
                  pendingLabel={(n) =>
                    n === 1 ? "عملية واحدة معلقة من هذا الجهاز" : `${n} عمليات معلقة من هذا الجهاز`
                  }
                />
                {printFailed ? (
                  <Notice kind="warning" title="حُفظ المرتجع — لم تتم الطباعة">
                    <p className="acc-lead">
                      المرتجع <span className="sting-mono">{saved.number}</span> مسجَّل. المشكلة في
                      الطابعة وحدها.
                    </p>
                  </Notice>
                ) : null}
                {doc ? (
                  <PrintDoc title={docTitle("مرتجع", doc.return_number, shop)}>
                    <Receipt
                      shopName={shop || "—"}
                      title="مرتجع"
                      number={doc.return_number}
                      dateLabel={`${doc.business_date} ${hhmm(doc.occurred_at)}`}
                      lines={returnDocLines(doc, { branchName: shift?.branch_name ?? "" })}
                      copy={printed}
                      footer={push !== "synced" ? <span>محفوظ على الجهاز</span> : null}
                    />
                  </PrintDoc>
                ) : null}
                <div className="cat-form__actions">
                  <Button onClick={() => void printDoc()} pos>
                    {printed ? "إعادة طباعة نسخة" : "طباعة وثيقة المرتجع"}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => router.push(`/pos/invoices/${saleId}`)}
                    pos
                  >
                    الفاتورة
                  </Button>
                  <Button variant="secondary" onClick={() => router.push("/pos")} pos>
                    بيع جديد
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </Frame>
  );
}
