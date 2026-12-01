"use client";

import { Button, Frame, Notice, SelectField } from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/sys/sys.css";
import "./purchasing.css";
import { AppNav } from "@/features/home/app-nav";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";
import { useOnline } from "@/lib/online";

type State =
  "loading" | "ready" | "empty" | "offline" | "server_error" | "permission_denied" | "saving";

/**
 * PUR-07 — «مستند شراء مباشر» (I-15، د-٧، 0005 §٣٠٤؛ بلا إطار مرسوم): فاتورة من بائع جملة بلا أمر ولا
 * استلام — المالك يعمل وحده. يُختار المورد فتُنشأ مسوّدة، والأصناف والأسعار تُضاف في PUR-03. للمالك
 * والمحاسب. أونلاين.
 */
export function DirectNewClient() {
  const router = useRouter();
  const app = useApp();
  const online = useOnline();
  const [suppliers, setSuppliers] = useState<{ id: string; name: string }[] | null>(null);
  const [supplier, setSupplier] = useState("");
  const [denied, setDenied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const appRef = useRef(app);
  appRef.current = app;

  useEffect(() => {
    const app = appRef.current;
    if (!app.tokens && !app.expired) {
      router.replace("/login?next=%2Fpurchasing%2Fdocuments%2Fnew");
      return;
    }
    if (!navigator.onLine) return;
    void (async () => {
      try {
        const { data, response } = await api().GET("/api/inventory/purchasing/orders", {
          params: { query: { scope: "open" } },
        });
        const body = data as unknown as
          { suppliers: { id: string; name: string }[]; can_create: boolean } | undefined;
        if (response.status === 403 || (body && !body.can_create)) {
          setDenied(true);
          return;
        }
        if (!response.ok || !body) {
          setFailed(true);
          return;
        }
        setFailed(false);
        setSuppliers(body.suppliers);
        setSupplier((cur) => cur || body.suppliers[0]?.id || "");
      } catch {
        setFailed(true);
      }
    })();
  }, [router, online]);

  const start = async () => {
    if (!supplier || busy) return;
    setBusy(true);
    try {
      const { data, response } = await api().POST("/api/inventory/purchasing/documents", {
        body: { supplier_id: supplier } as never,
      });
      const body = data as unknown as { document: { id: string } } | undefined;
      if (response.ok && body) router.push(`/purchasing/documents/${body.document.id}`);
      else if (response.status === 403) setDenied(true);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const state: State = denied
    ? "permission_denied"
    : !online && !suppliers
      ? "offline"
      : failed
        ? "server_error"
        : !suppliers
          ? "loading"
          : busy
            ? "saving"
            : suppliers.length === 0
              ? "empty"
              : "ready";

  return (
    <Frame title="المشتريات" nav={<AppNav currentId="purchasing" />} footer={null}>
      <div className="sys pur" data-screen="PUR-07" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">مستند شراء مباشر</h2>
            <span className="cat-head__hint">
              فاتورة من بائع جملة بلا أمر: المورد والأصناف والأسعار. الاعتماد يُدخل المخزون ويرفع
              ذمّة المورد.
            </span>
          </div>
          <div className="acc-card__body">
            {state === "permission_denied" ? (
              <Notice kind="locked" title="الاعتماد للمالك والمحاسب">
                <p className="acc-lead">الاعتماد توقيع على مبلغ — أمين المخزن يستلم ولا يعتمد.</p>
              </Notice>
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
            {state === "empty" ? (
              <Notice
                kind="empty"
                title="لا موردين"
                action={
                  <Button onClick={() => router.push("/parties/new-supplier")}>مورد جديد</Button>
                }
              />
            ) : null}
            {suppliers && suppliers.length > 0 && !denied ? (
              <>
                <SelectField
                  label="المورد"
                  value={supplier}
                  onChange={(e) => setSupplier(e.target.value)}
                  options={suppliers.map((s) => ({ value: s.id, label: s.name }))}
                />
                <div className="cat-form__actions">
                  <Button
                    pos
                    financial
                    onClick={() => void start()}
                    loading={busy}
                    disabledReason={!supplier ? "اختر المورد" : undefined}
                  >
                    ابدأ المستند
                  </Button>
                  <Button variant="quiet" onClick={() => router.push("/parties/new-supplier")}>
                    مورد جديد
                  </Button>
                  <Button variant="quiet" onClick={() => router.push("/purchasing/orders")}>
                    أوامر الشراء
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
