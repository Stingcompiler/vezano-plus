"use client";

import {
  Button,
  formatMinor,
  formatQty,
  Frame,
  Notice,
  SelectField,
  Status,
  SwitchField,
  TextField,
} from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/sys/sys.css";
import "@/features/org/org.css";
import "./purchasing.css";
import { AppNav } from "@/features/home/app-nav";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";

type State = "ready" | "validation_error" | "permission_denied" | "success";

export interface DocLine {
  id: string;
  item_name: string;
  unit_name: string;
  ordered_qty_milli: string;
  received_qty_milli: string;
  unit_price_minor: string;
  est_unit_price_minor: string;
  line_total_minor: string;
  excess_reason: string;
  is_gift: boolean;
  returned_qty_milli: string;
  diff: "" | "qty" | "price";
  /** سطر يدوي بلا أمر ولا استلام (I-15) — يُزال من المسوّدة */
  removable: boolean;
}

/** صنف الكتالوج لسطر يدوي: وحدة الشراء ومعاملها. */
interface ItemOpt {
  id: string;
  name: string;
  base_unit_code: string;
  base_unit_name: string;
  units: { code: string; name: string }[];
}

interface Blocker {
  code:
    | "invoice_number_required"
    | "excess_reason_required"
    | "price_required"
    | "receipt_link_required"
    | "lines_required";
  line_id?: string;
  item_name?: string;
  received_qty_milli?: string;
  ordered_qty_milli?: string;
  receipt_id?: string;
  receipt_number?: string;
}

/** استلام INV-04 قائم (د-١ — 0005 §٢٨٩): مرشّح للربط أو مربوط بالمستند. */
export interface ReceiptBrief {
  receipt_id: string;
  receipt_number: string;
  supplier_name: string;
  user_name: string;
  occurred_at: string;
}

export interface Doc {
  id: string;
  number: string;
  order_id: string;
  order_number: string;
  supplier_id: string;
  supplier_name: string;
  branch_name: string;
  supplier_invoice_number: string;
  status: "draft" | "referred" | "approved";
  status_label: string;
  total_minor: string;
  order_estimated_minor: string;
  diff_count: number;
  due_days: number;
  lines: DocLine[];
  approved_by_name: string;
  approved_at: string;
  referred_to_name: string;
  effects: {
    stock?: { item_name: string; qty_milli: string; unit_name: string }[];
    cost?: { item_name: string; before_minor: string; after_minor: string; unit_name: string }[];
    branch_name?: string;
    payable_minor?: string;
    linked_receipts?: string[];
  };
  linked_receipts: ReceiptBrief[];
  receipt_candidates: ReceiptBrief[];
  blockers: Blocker[];
  /** المسوّدة غير المربوطة باستلام تقبل سطراً يدوياً (I-15، 0005 §٣٠٤) */
  can_edit_lines: boolean;
  approval: {
    viewer_name: string;
    limit_minor: string;
    over_limit: boolean;
    can_approve: boolean;
  };
}

/** كميات الشراء غالباً صحيحة (كراتين)؛ الكسور تُعرض بثلاث منازل حين تقع. */
export const qty = (milli: string): string =>
  formatQty(milli, BigInt(milli || "0") % 1000n === 0n ? 0 : 3);

/** «حدّك 3,000 وهذا 4,415» — الكسور تُعرض حين تقع، بلا تقريب. */
const wholeMinor = (minor: string): string =>
  BigInt(minor || "0") % 100n === 0n ? formatMinor(minor).replace(/\.00$/, "") : formatMinor(minor);

/** «+8 كراتين سكر و+6 أرز و+8 زيت في المخزن الرئيسي.» */
function stockSentence(fx: Doc["effects"]): string {
  const parts = (fx.stock ?? []).map(
    (s, i) => `+${qty(s.qty_milli)} ${i === 0 ? `${s.unit_name} ` : ""}${s.item_name}`,
  );
  return `${parts.join(" و")} في ${fx.branch_name ?? ""}.`;
}

export function DocumentClient({ documentId, orderId }: { documentId?: string; orderId?: string }) {
  const router = useRouter();
  const app = useApp();
  const [doc, setDoc] = useState<Doc | null>(null);
  const [denied, setDenied] = useState(false);
  const [invoice, setInvoice] = useState("");
  const [edits, setEdits] = useState<
    Record<string, { qty?: string; price?: string; reason?: string; gift?: boolean }>
  >({});
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<ItemOpt[]>([]);
  const [add, setAdd] = useState({ item: "", unit: "", qty: "", price: "" });
  const [addError, setAddError] = useState("");
  const appRef = useRef(app);
  appRef.current = app;

  const applyDoc = useCallback((d: Doc) => {
    setDoc(d);
    setInvoice(d.supplier_invoice_number);
    setEdits({});
  }, []);

  useEffect(() => {
    const app = appRef.current;
    const here = orderId
      ? `/purchasing/orders/${orderId}/document`
      : `/purchasing/documents/${documentId ?? ""}`;
    if (!app.tokens && !app.expired) {
      router.replace(`/login?next=${encodeURIComponent(here)}`);
      return;
    }
    void (async () => {
      const r = orderId
        ? await api().POST("/api/inventory/purchasing/orders/{order_id}/document", {
            params: { path: { order_id: orderId } },
          })
        : await api().GET("/api/inventory/purchasing/documents/{document_id}", {
            params: { path: { document_id: documentId ?? "" } },
          });
      if (r.response.status === 403) {
        setDenied(true);
        return;
      }
      const body = r.data as unknown as { document: Doc } | undefined;
      if (body) applyDoc(body.document);
    })().catch(() => undefined);
  }, [router, documentId, orderId, applyDoc]);

  const editable = doc?.can_edit_lines ?? false;
  useEffect(() => {
    if (!editable) return;
    void (async () => {
      const { data } = await api().GET("/api/catalog/items", { params: { query: {} } });
      const body = data as unknown as { items: ItemOpt[] } | undefined;
      if (body) setItems(body.items);
    })().catch(() => undefined);
  }, [editable]);

  const lineBody = () =>
    (doc?.lines ?? []).map((l) => {
      const e = edits[l.id] ?? {};
      return {
        id: l.id,
        received_qty_milli:
          e.qty !== undefined
            ? String(Math.round(Number(e.qty || "0") * 1000))
            : l.received_qty_milli,
        unit_price_minor:
          e.price !== undefined
            ? String(Math.round(Number(e.price || "0") * 100))
            : l.unit_price_minor,
        excess_reason: e.reason ?? l.excess_reason,
        is_gift: e.gift ?? l.is_gift,
      };
    });

  const save = async (): Promise<Doc | null> => {
    if (!doc) return null;
    const { data, response } = await api().PATCH(
      "/api/inventory/purchasing/documents/{document_id}",
      {
        params: { path: { document_id: doc.id } },
        body: { supplier_invoice_number: invoice, lines: lineBody() } as never,
      },
    );
    const body = data as unknown as { document: Doc } | undefined;
    if (response.ok && body) {
      applyDoc(body.document);
      return body.document;
    }
    return null;
  };

  const approve = async () => {
    if (!doc || busy) return;
    setBusy(true);
    setAttempted(true);
    try {
      const saved = await save();
      if (!saved || saved.blockers.length || saved.approval.over_limit) return;
      const { data, response } = await api().POST(
        "/api/inventory/purchasing/documents/{document_id}/{action}",
        { params: { path: { document_id: doc.id, action: "approve" } }, body: {} as never },
      );
      const body = data as unknown as { document: Doc } | undefined;
      if (response.ok && body) applyDoc(body.document);
    } finally {
      setBusy(false);
    }
  };

  /** «اربط بالاستلام» أو «شحنتان مختلفتان» — يُحفظ ما كُتب أولاً، ثم القرار على الاستلام. */
  const decideReceipt = async (receiptId: string, kind: "link" | "distinct") => {
    if (!doc || busy) return;
    setBusy(true);
    try {
      await save();
      const { data, response } = await api().POST(
        "/api/inventory/purchasing/documents/{document_id}/{action}",
        {
          params: { path: { document_id: doc.id, action: "receipts" } },
          body: { [kind]: [receiptId] } as never,
        },
      );
      const body = data as unknown as { document: Doc } | undefined;
      if (response.ok && body) applyDoc(body.document);
    } finally {
      setBusy(false);
    }
  };

  /** سطر يدوي (I-15): يُحفظ ما كُتب أولاً، ثم يُضاف الصنف بكميته وسعره. */
  const addLine = async () => {
    if (!doc || busy) return;
    setBusy(true);
    setAddError("");
    try {
      await save();
      const { data, error, response } = await api().POST(
        "/api/inventory/purchasing/documents/{document_id}/{action}",
        {
          params: { path: { document_id: doc.id, action: "add_line" } },
          body: {
            item_id: add.item,
            unit_code: add.unit,
            qty_milli: String(Math.round(Number(add.qty || "0") * 1000)),
            unit_price_minor: String(Math.round(Number(add.price || "0") * 100)),
          } as never,
        },
      );
      const body = data as unknown as { document: Doc } | undefined;
      if (response.ok && body) {
        applyDoc(body.document);
        setAdd({ item: "", unit: "", qty: "", price: "" });
        return;
      }
      const code = (error as unknown as { detail?: string } | undefined)?.detail;
      setAddError(
        code === "line_exists"
          ? "الصنف في المستند — عدّل كميته."
          : code === "unit_required" || code === "unit_unknown"
            ? "اختر الوحدة"
            : code === "qty_required"
              ? "الكمية مطلوبة"
              : "تعذّر الحفظ. أعد المحاولة.",
      );
    } finally {
      setBusy(false);
    }
  };

  const removeLine = async (lineId: string) => {
    if (!doc || busy) return;
    setBusy(true);
    try {
      await save();
      const { data, response } = await api().POST(
        "/api/inventory/purchasing/documents/{document_id}/{action}",
        {
          params: { path: { document_id: doc.id, action: "remove_line" } },
          body: { line_id: lineId } as never,
        },
      );
      const body = data as unknown as { document: Doc } | undefined;
      if (response.ok && body) applyDoc(body.document);
    } finally {
      setBusy(false);
    }
  };

  const refer = async () => {
    if (!doc || busy) return;
    setBusy(true);
    try {
      await save();
      const { data, response } = await api().POST(
        "/api/inventory/purchasing/documents/{document_id}/{action}",
        { params: { path: { document_id: doc.id, action: "refer" } }, body: {} as never },
      );
      const body = data as unknown as { document: Doc } | undefined;
      if (response.ok && body) applyDoc(body.document);
    } finally {
      setBusy(false);
    }
  };

  const state: State = denied
    ? "permission_denied"
    : doc?.status === "approved"
      ? "success"
      : doc?.approval.over_limit
        ? "permission_denied"
        : attempted && doc && doc.blockers.length
          ? "validation_error"
          : "ready";

  const myName = doc?.approval.viewer_name || (app.session.displayName ?? "");
  const invoiceMissing = doc?.blockers.some((b) => b.code === "invoice_number_required");
  const excessOf = (lineId: string) =>
    doc?.blockers.find((b) => b.code === "excess_reason_required" && b.line_id === lineId);
  const priceMissing = (lineId: string) =>
    doc?.blockers.some((b) => b.code === "price_required" && b.line_id === lineId);
  // المستند المربوط باستلام: الكمية ما استُلم، ولا يدخل المخزون مرة ثانية (د-١)
  const linkedNumbers = doc
    ? doc.status === "approved"
      ? (doc.effects.linked_receipts ?? [])
      : (doc.linked_receipts ?? []).map((r) => r.receipt_number)
    : [];
  const linkedLine = linkedNumbers.length ? (
    <p className="acc-lead">
      <strong>المخزون</strong> · دخل من الاستلام{" "}
      {linkedNumbers.map((n, i) => (
        <Fragment key={n}>
          {i > 0 ? "، " : ""}
          <span className="sting-mono">{n}</span>
        </Fragment>
      ))}{" "}
      — لا يدخل مرة ثانية.
    </p>
  ) : null;
  // المستند من استلام بلا أمر (I-02، 0005 §٢٩٥): لا أمر يُقارن به
  const lineNote = (l: DocLine) =>
    !doc?.order_id && l.diff === ""
      ? ""
      : l.diff === "qty"
        ? `${qty(l.ordered_qty_milli)} ${l.unit_name}`
        : l.diff === "price"
          ? `سعر ${l.unit_name}`
          : "كما في الأمر";

  return (
    <Frame title="المشتريات" nav={<AppNav currentId="purchasing" />} footer={null}>
      <div className="sys pur" data-screen="PUR-03" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">مستند الشراء واعتماده — الاعتماد توقيع على مبلغ</h2>
            <span className="cat-head__hint">هنا يتحرّك المخزون وتتحرّك الذمّة.</span>
          </div>
          <div className="acc-card__body">
            {denied ? (
              <Notice kind="locked" title="الاعتماد للمالك والمحاسب">
                <p className="acc-lead">الاعتماد توقيع على مبلغ — أمين المخزن يستلم ولا يعتمد.</p>
              </Notice>
            ) : null}

            {doc ? (
              <div className="acc-choice">
                <div className="acc-choice__head">
                  <strong>
                    مستند شراء <span className="sting-mono">{doc.number}</span>
                  </strong>
                  <Status
                    state={
                      doc.status === "approved"
                        ? "success"
                        : doc.status === "referred"
                          ? "pending_sync"
                          : "ready"
                    }
                    label={doc.status_label}
                  />
                </div>
                <p className="acc-choice__note">
                  {doc.supplier_name} · {doc.branch_name}
                  {doc.order_number ? (
                    <>
                      {" · "}
                      {doc.diff_count ? "فروق عن الأمر" : "على الأمر"}{" "}
                      <span className="sting-mono">{doc.order_number}</span>
                    </>
                  ) : null}
                </p>
                {doc.status !== "approved" ? linkedLine : null}
                {doc.diff_count && doc.status !== "approved" ? (
                  <p className="acc-lead">
                    من يعتمد يوقّع على{" "}
                    <span className="sting-mono">{formatMinor(doc.total_minor)}</span> لا على{" "}
                    <span className="sting-mono">{formatMinor(doc.order_estimated_minor)}</span>.
                  </p>
                ) : null}
              </div>
            ) : null}

            {doc && doc.status !== "approved"
              ? (doc.receipt_candidates ?? []).map((rc) => (
                  <Notice
                    key={rc.receipt_id}
                    kind="warning"
                    title={
                      <>
                        يوجد استلام <span className="sting-mono">{rc.receipt_number}</span> من{" "}
                        {rc.supplier_name} بالأصناف نفسها.
                      </>
                    }
                  >
                    <p className="acc-lead">اربطه بدل إدخال المخزون مرة ثانية.</p>
                    <div className="acc-actions">
                      <Button
                        pos
                        onClick={() => void decideReceipt(rc.receipt_id, "link")}
                        loading={busy}
                      >
                        اربط بالاستلام
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => void decideReceipt(rc.receipt_id, "distinct")}
                        loading={busy}
                      >
                        شحنتان مختلفتان
                      </Button>
                    </div>
                  </Notice>
                ))
              : null}

            {doc && state === "permission_denied" && !denied ? (
              <Notice
                kind="locked"
                title="الاعتماد فوق حدّ الصلاحية"
                action={
                  <Button
                    pos
                    onClick={() => void refer()}
                    loading={busy}
                    disabledReason={
                      doc.status === "referred" ? "أُحيل بالفعل — ينتظر توقيع المالك" : undefined
                    }
                  >
                    {doc.status === "referred"
                      ? `أُحيل إلى ${doc.referred_to_name}`
                      : `أحِل إلى ${doc.referred_to_name || "المالك"}`}
                  </Button>
                }
              >
                <p className="acc-lead">
                  حدّك <span className="sting-mono">{wholeMinor(doc.approval.limit_minor)}</span>{" "}
                  وهذا <span className="sting-mono">{wholeMinor(doc.total_minor)}</span>.
                </p>
                <p className="acc-lead">
                  <strong>الإحالة</strong> · «أحِل إلى {doc.referred_to_name || "المالك"}» ترسل
                  المستند كما هو، وتُبقيه مسوّدة لا معتمداً — والاعتماد يُنسب لمن وقّع.
                </p>
                <p className="acc-choice__note">
                  ما أدخله المحاسب من أرقام يبقى؛ الإحالة لا تعيد العمل من الصفر.
                </p>
              </Notice>
            ) : null}

            {doc &&
            state === "validation_error" &&
            doc.blockers.some((b) => b.code !== "receipt_link_required") ? (
              <Notice kind="error" title="مستند بلا رقم فاتورة المورد">
                <p className="acc-lead">
                  الاستلام مكتمل والاعتماد ممنوع: رقم فاتورة المورد فارغ، وصنفٌ استُلم بكمية تفوق
                  الأمر بلا سبب مكتوب.
                </p>
                {invoiceMissing ? (
                  <p className="acc-lead">
                    <strong>رقم الفاتورة</strong> · هو ما يُطابَق به الدفتران عند المراجعة. بدونه
                    يصير المستند داخلياً لا يُحاجَج به المورد.
                  </p>
                ) : null}
                {doc.blockers
                  .filter((b) => b.code === "excess_reason_required")
                  .map((b) => (
                    <p className="acc-lead" key={b.line_id}>
                      <strong>الزيادة</strong> · استلام{" "}
                      <span className="sting-mono">{qty(b.received_qty_milli ?? "0")}</span> مقابل{" "}
                      <span className="sting-mono">{qty(b.ordered_qty_milli ?? "0")}</span> مطلوبة
                      يحتاج سطراً: هديّة، أم خطأ المورد، أم تعديل متّفق عليه هاتفياً.
                    </p>
                  ))}
                {doc.blockers.some((b) => b.code === "lines_required") ? (
                  <p className="acc-lead">
                    <strong>الأصناف</strong> · أضف صنفاً واحداً على الأقل
                  </p>
                ) : null}
                {doc.blockers
                  .filter((b) => b.code === "price_required")
                  .map((b) => (
                    <p className="acc-lead" key={b.line_id}>
                      <strong>{b.item_name}</strong> · سعر الوحدة مطلوب للاعتماد.
                    </p>
                  ))}
                <p className="acc-choice__note">
                  الاعتماد معطّل والحفظ كمسوّدة متاح — العمل لا يضيع لأن ورقةً ناقصة.
                </p>
              </Notice>
            ) : null}

            {doc && state === "success" ? (
              <Notice
                kind="success"
                title={
                  <>
                    اعتُمد المستند <span className="sting-mono">{doc.number}</span>
                  </>
                }
                action={
                  <Button pos onClick={() => router.push(`/purchasing/documents/${doc.id}/return`)}>
                    أنشئ مرتجعاً
                  </Button>
                }
              >
                {linkedLine ? (
                  <>
                    <p className="acc-lead">تحرّكت الذمّة الآن.</p>
                    {linkedLine}
                  </>
                ) : (
                  <>
                    <p className="acc-lead">تحرّك المخزون وتحرّكت الذمّة الآن.</p>
                    <p className="acc-lead">
                      <strong>المخزون</strong> · {stockSentence(doc.effects)}
                    </p>
                  </>
                )}
                {(doc.effects.cost ?? [])
                  .filter((c) => c.before_minor !== c.after_minor && c.before_minor !== "0")
                  .map((c) => (
                    <p className="acc-lead" key={c.item_name}>
                      <strong>التكلفة</strong> · متوسط تكلفة {c.item_name}{" "}
                      {BigInt(c.after_minor) > BigInt(c.before_minor) ? "ارتفع" : "انخفض"} من{" "}
                      <span className="sting-mono">{formatMinor(c.before_minor)}</span> إلى{" "}
                      <span className="sting-mono">{formatMinor(c.after_minor)}</span> — والهامش
                      تبعه في «التكلفة والهامش».
                    </p>
                  ))}
                <p className="acc-lead">
                  <strong>الذمّة</strong> ·{" "}
                  <span className="sting-mono">
                    {formatMinor(doc.effects.payable_minor ?? doc.total_minor)}
                  </span>{" "}
                  على المنشأة ل{doc.supplier_name}، تستحق بعد{" "}
                  <span className="sting-mono">{doc.due_days}</span> يوماً.
                </p>
                <p className="acc-choice__note">
                  اعتمده {doc.approved_by_name}. الاعتماد لا يُلغى — يُعكس بمستند مضادّ.
                </p>
                {/* الدفع عند الشراء (المرحلة ٣ ب من مراجعة الأطراف — 0005 §٢٨٥): سند صرف بمبلغ المستند
                    من الدرج أو تحويلاً، يُعدَّل قبل الحفظ للدفع الجزئي */}
                <div className="cat-form__actions">
                  <Button
                    variant="secondary"
                    onClick={() =>
                      router.push(
                        `/parties/${doc.supplier_id}/pay?amount=${doc.effects.payable_minor ?? doc.total_minor}`,
                      )
                    }
                  >
                    ادفع الآن
                  </Button>
                </div>
              </Notice>
            ) : null}

            {doc ? (
              <>
                {doc.status !== "approved" ? (
                  <TextField
                    label="رقم فاتورة المورد"
                    mono
                    value={invoice}
                    onChange={(e) => setInvoice(e.target.value)}
                    error={
                      attempted && invoiceMissing && !invoice.trim()
                        ? "رقم الفاتورة مطلوب للاعتماد — هو ما يُطابَق به الدفتران عند المراجعة."
                        : undefined
                    }
                  />
                ) : (
                  <p className="acc-choice__note">
                    فاتورة المورد <span className="sting-mono">{doc.supplier_invoice_number}</span>
                  </p>
                )}
                <table className="pur-lines">
                  <thead>
                    <tr>
                      <th scope="col">الصنف</th>
                      <th scope="col">استُلم</th>
                      <th scope="col">سعر الوحدة</th>
                      <th scope="col">الإجمالي</th>
                    </tr>
                  </thead>
                  <tbody>
                    {doc.lines.map((l) => {
                      const e = edits[l.id] ?? {};
                      const ex = excessOf(l.id);
                      return (
                        <tr key={l.id} className={ex && attempted ? "pur-line--error" : undefined}>
                          <td>
                            <strong>{l.item_name}</strong>
                            {lineNote(l) ? <> — {lineNote(l)}</> : null}
                          </td>
                          <td>
                            {doc.status === "approved" || linkedNumbers.length ? (
                              <>
                                <span className="sting-mono">{qty(l.received_qty_milli)}</span>{" "}
                                {l.unit_name}
                              </>
                            ) : (
                              <>
                                <TextField
                                  label={`الكمية المستلمة — ${l.item_name}`}
                                  mono
                                  value={e.qty ?? qty(l.received_qty_milli).replace(/,/g, "")}
                                  onChange={(ev) =>
                                    setEdits((p) => ({
                                      ...p,
                                      [l.id]: { ...p[l.id], qty: ev.target.value },
                                    }))
                                  }
                                  hint={
                                    l.removable
                                      ? l.unit_name
                                      : `${l.unit_name} · المطلوب ${qty(l.ordered_qty_milli)}`
                                  }
                                />
                                {l.diff === "qty" || ex ? (
                                  <TextField
                                    label={`سبب الزيادة — ${l.item_name}`}
                                    value={e.reason ?? l.excess_reason}
                                    onChange={(ev) =>
                                      setEdits((p) => ({
                                        ...p,
                                        [l.id]: { ...p[l.id], reason: ev.target.value },
                                      }))
                                    }
                                    error={
                                      attempted && ex && !(e.reason ?? l.excess_reason).trim()
                                        ? "الزيادة عن الأمر تحتاج سبباً مكتوباً: هديّة، أم خطأ المورد، أم تعديل متّفق عليه."
                                        : undefined
                                    }
                                  />
                                ) : null}
                              </>
                            )}
                          </td>
                          <td>
                            {doc.status === "approved" ? (
                              <span className="sting-mono">{formatMinor(l.unit_price_minor)}</span>
                            ) : (
                              <>
                                {!(e.gift ?? l.is_gift) ? (
                                  <TextField
                                    label={`سعر ${l.unit_name} — ${l.item_name}`}
                                    mono
                                    value={
                                      e.price ?? formatMinor(l.unit_price_minor).replace(/,/g, "")
                                    }
                                    onChange={(ev) =>
                                      setEdits((p) => ({
                                        ...p,
                                        [l.id]: { ...p[l.id], price: ev.target.value },
                                      }))
                                    }
                                    hint={
                                      l.est_unit_price_minor
                                        ? `في الأمر ${formatMinor(l.est_unit_price_minor)}`
                                        : undefined
                                    }
                                    error={
                                      attempted && priceMissing(l.id) && e.price === undefined
                                        ? "سعر الوحدة مطلوب للاعتماد."
                                        : undefined
                                    }
                                  />
                                ) : null}
                                {(e.gift ?? l.is_gift) ||
                                Number(e.price ?? l.unit_price_minor) === 0 ? (
                                  <SwitchField
                                    label="هدية من المورد — بلا سعر"
                                    checked={e.gift ?? l.is_gift}
                                    onChange={(v) =>
                                      setEdits((p) => ({
                                        ...p,
                                        [l.id]: { ...p[l.id], gift: v },
                                      }))
                                    }
                                  />
                                ) : null}
                              </>
                            )}
                          </td>
                          <td>
                            <span className="sting-mono">{formatMinor(l.line_total_minor)}</span>
                            {editable && l.removable ? (
                              <Button
                                variant="quiet"
                                onClick={() => void removeLine(l.id)}
                                disabledReason={busy ? "جارٍ الحفظ" : undefined}
                              >
                                أزل
                              </Button>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {editable ? (
                  <div className="acc-choice" data-testid="pur-add-line">
                    {doc.lines.length === 0 ? (
                      <p className="acc-lead">أضف الأصناف كما في فاتورة المورد.</p>
                    ) : null}
                    <SelectField
                      label="الصنف"
                      value={add.item}
                      onChange={(e) => setAdd({ ...add, item: e.target.value, unit: "" })}
                      options={[
                        { value: "", label: "— اختر —" },
                        ...items.map((i) => ({ value: i.id, label: i.name })),
                      ]}
                    />
                    <SelectField
                      label="وحدة الشراء"
                      value={add.unit}
                      onChange={(e) => setAdd({ ...add, unit: e.target.value })}
                      options={[
                        { value: "", label: "— الوحدة —" },
                        ...(() => {
                          const it = items.find((i) => i.id === add.item);
                          return it
                            ? [
                                ...it.units.map((u) => ({ value: u.code, label: u.name })),
                                { value: it.base_unit_code, label: it.base_unit_name },
                              ]
                            : [];
                        })(),
                      ]}
                    />
                    <TextField
                      label="الكمية"
                      mono
                      value={add.qty}
                      onChange={(e) => setAdd({ ...add, qty: e.target.value })}
                    />
                    <TextField
                      label="سعر الوحدة"
                      mono
                      value={add.price}
                      onChange={(e) => setAdd({ ...add, price: e.target.value })}
                      error={addError || undefined}
                    />
                    <div className="acc-actions">
                      <Button
                        onClick={() => void addLine()}
                        loading={busy}
                        disabledReason={
                          !add.item
                            ? "أضف صنفاً واحداً على الأقل"
                            : !add.unit
                              ? "اختر الوحدة"
                              : !(Number(add.qty) > 0)
                                ? "الكمية مطلوبة"
                                : undefined
                        }
                      >
                        أضف صنفاً
                      </Button>
                    </div>
                  </div>
                ) : null}
                <div className="acc-choice__head">
                  <strong>الإجمالي للاعتماد</strong>
                  <span className="sting-mono home-kpi__value">{formatMinor(doc.total_minor)}</span>
                </div>
                {doc.status !== "approved" ? (
                  <div className="acc-actions">
                    {state !== "permission_denied" ? (
                      <Button pos onClick={() => void approve()} loading={busy}>
                        اعتمد باسم {myName}
                      </Button>
                    ) : null}
                    <Button onClick={() => void save()} loading={busy}>
                      احفظ كمسوّدة
                    </Button>
                    {doc.order_id ? (
                      <Button onClick={() => router.push("/purchasing/orders")}>رجوع</Button>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      </div>
    </Frame>
  );
}
