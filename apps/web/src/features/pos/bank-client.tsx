"use client";

import { bankReferenceUsed } from "@sting/sync-core";
import {
  Button,
  formatMinor,
  formatQty,
  Frame,
  Money,
  Notice,
  SyncIndicator,
  TextField,
} from "@sting/ui-web";
import { useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/shifts/shifts.css";
import { hhmm } from "@/features/home/format";
import { getStorage } from "@/lib/storage";

import { PayMethods } from "./pay-methods";
import { PosNav } from "./pos-nav";
import { useSale } from "./use-sale";

type State =
  "ready" | "validation_error" | "saving" | "saved_local" | "success" | "server_error" | "partial";

/** أطول مرجع يقبله الخادم (`sync/kinds.py::BANK_REFERENCE_MAX`). */
export const BANK_REFERENCE_MAX = 120;

/**
 * POS-14 — الدفع بتحويل (S-07؛ 0005 §٢٩٦؛ غير مرسومة): الشريحة الرابعة «تحويل» بجانب «نقداً» و«آجل»
 * و«مختلط». الإجمالي كله تحويل بمرجع لازم: يُفحص على الجهاز (لا يُستهلك مرتين) ثم في الخادم. التحويل
 * خارج الدرج، ويدخل «تحويلات تنتظر المطابقة» (PTY-10) حتى يطابقه المالك من كشف البنك. العميل المسمّى
 * اختياري — وبه يصير التحويل الذي لم يصل ديناً عليه.
 */
export function BankClient() {
  const sale = useSale("/pos/pay/bank");
  const { draft, party, totals, phase, shift, online } = sale;
  const [reference, setReference] = useState("");
  const [touched, setTouched] = useState(false);
  const [refUsed, setRefUsed] = useState(false);

  const total = totals.totalMinor;
  const ref = reference.trim();
  const missing = !ref;
  const overStock = sale.overStockOf(draft?.lines ?? []);
  const blocked = missing || refUsed;

  const state: State =
    phase === "saving"
      ? "saving"
      : phase === "saved"
        ? sale.push === "failed"
          ? "server_error"
          : sale.push === "synced"
            ? "success"
            : "saved_local"
        : touched && blocked
          ? "validation_error"
          : overStock.length
            ? "partial"
            : "ready";

  const commit = async () => {
    setTouched(true);
    if (!draft || blocked || phase !== "idle") return;
    if (await bankReferenceUsed(getStorage(), ref)) {
      setRefUsed(true);
      return;
    }
    const saved = await sale.save(draft.lines, [
      { method: "bank", amountMinor: total.toString(), reference: ref },
    ]);
    if (!saved) return;
    await sale.pushAfterSave();
  };

  const saved = sale.sale;
  const refError = refUsed
    ? "مرجع تحويل لا يُستهلك مرتين"
    : touched && missing
      ? "اكتب مرجع التحويل."
      : undefined;

  return (
    <Frame title="نقطة البيع" nav={<PosNav currentId="pos" />} footer={null}>
      <div className="pos pos--wide pos--cols" data-screen="POS-14" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">الدفع بتحويل</h2>
            {shift ? (
              <span className="cat-head__hint">
                وردية مفتوحة <span className="sting-mono">{hhmm(shift.opened_at)}</span> ·{" "}
                {shift.user_name}
              </span>
            ) : null}
          </div>
          <div className="acc-card__body">
            {phase !== "saved" ? <PayMethods current="bank" /> : null}

            {phase === "saved" && saved ? (
              <>
                {state === "server_error" ? (
                  <Notice kind="error" title="فشل الرفع بعد الحفظ">
                    <p className="acc-lead">العملية محفوظة محلياً والخادم يردّها أو لا يُبلَغ.</p>
                  </Notice>
                ) : state === "success" ? (
                  <Notice kind="success" title="مؤكد خادمياً" />
                ) : (
                  <Notice kind="success" title="حُفظ البيع محلياً">
                    <p className="acc-lead">
                      الفاتورة <span className="sting-mono">{saved.invoice_number}</span> مسجَّلة
                      على هذا الجهاز. تُرفع تلقائياً عند عودة الاتصال — لا تُعِد البيع.
                    </p>
                  </Notice>
                )}
                <div className="shift-facts">
                  <div>
                    <span className="shift-facts__k">رقم الفاتورة</span>
                    <span className="shift-facts__v sting-mono">{saved.invoice_number}</span>
                  </div>
                  <div>
                    <span className="shift-facts__k">تحويل بنكي · المرجع</span>
                    <span className="shift-facts__v sting-mono">{saved.bank_reference ?? ""}</span>
                  </div>
                  <div>
                    <span className="shift-facts__k">الإجمالي</span>
                    <span className="shift-facts__v sting-mono">
                      {formatMinor(saved.bank_minor)}
                    </span>
                  </div>
                </div>
                <p className="acc-choice__note">
                  التحويل خارج الدرج. يظهر في «تحويلات تنتظر المطابقة» حتى يطابقه المالك من كشف
                  البنك.
                </p>
                <SyncIndicator
                  state={
                    !online
                      ? "offline"
                      : sale.push === "synced"
                        ? "synced"
                        : sale.push === "failed"
                          ? "server_error"
                          : "pending_sync"
                  }
                  lastServerAt={sale.matchedAt ? hhmm(sale.matchedAt) : null}
                  pendingCount={sale.push === "synced" ? 0 : 1}
                  pendingLabel={(n) =>
                    n === 1 ? "عملية واحدة معلقة من هذا الجهاز" : `${n} عمليات معلقة من هذا الجهاز`
                  }
                />
                <div className="cat-form__actions">
                  <Button onClick={() => sale.router.push(`/pos/receipt/${saved.id}`)} pos>
                    طباعة الإيصال
                  </Button>
                  <Button variant="secondary" onClick={() => sale.router.push("/pos")} pos>
                    بيع جديد
                  </Button>
                </div>
              </>
            ) : (
              <>
                {state === "partial" ? (
                  <Notice kind="warning" title="الكمية المطلوبة تتجاوز الرصيد الدفتري">
                    {overStock.map((o) => (
                      <p key={o.line.id} className="acc-lead">
                        {o.line.item_name}: الدفتر يقول{" "}
                        <span className="sting-mono">
                          {formatQty(o.have, o.line.decimal_places)}
                        </span>{" "}
                        والزبون يطلب{" "}
                        <span className="sting-mono">
                          {formatQty(o.need, o.line.decimal_places)}
                        </span>
                        . البضاعة أمامك — الدفتر هو الذي قد يكون متأخراً.
                      </p>
                    ))}
                  </Notice>
                ) : null}

                <div className="pos-pay__required">
                  <span>الإجمالي</span>
                  <Money minor={total.toString()} currency="ج.س" size="title" />
                </div>
                <TextField
                  label="مرجع التحويل"
                  mono
                  inputMode="text"
                  maxLength={BANK_REFERENCE_MAX}
                  value={reference}
                  onChange={(e) => {
                    setReference(e.target.value);
                    setRefUsed(false);
                  }}
                  onBlur={() => setTouched(true)}
                  hint="رقم العملية كما في إشعار التحويل"
                  error={refError}
                  required
                />
                <p className="acc-choice__note">
                  التحويل خارج الدرج. يظهر في «تحويلات تنتظر المطابقة» حتى يطابقه المالك من كشف
                  البنك.
                </p>
                {party ? (
                  <p className="cat-saving__note">
                    العميل <strong>{party.name}</strong> · إن لم يصل التحويل يُضاف المبلغ إلى ذمّته.
                  </p>
                ) : (
                  <p className="cat-saving__note">
                    بلا عميل مسمّى: إن لم يصل التحويل يبقى المبلغ غير محصَّل.
                  </p>
                )}
                {sale.saveError ? (
                  <Notice kind="error" title="لم يُحفظ البيع">
                    <p>تعذّر الحفظ. أعد المحاولة.</p>
                  </Notice>
                ) : null}
                <div className="cat-form__actions">
                  <Button
                    financial
                    pos
                    onClick={() => void commit()}
                    loading={phase === "saving"}
                    disabledReason={
                      !draft?.lines.length
                        ? "السلة فارغة"
                        : missing
                          ? "اكتب مرجع التحويل."
                          : undefined
                    }
                  >
                    حفظ البيع — <span className="sting-mono">{formatMinor(total.toString())}</span>{" "}
                    ج.س
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </Frame>
  );
}
