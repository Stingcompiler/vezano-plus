"use client";

import { Button, Frame, Notice, Status } from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/sys/sys.css";
import "@/features/org/org.css";
import "@/features/public/public.css";
import "./market.css";
import { AppNav } from "@/features/home/app-nav";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";
import { useOnline } from "@/lib/online";

type State = "loading" | "ready" | "offline" | "server_error" | "phase_locked";

interface Payload {
  state: "ready" | "phase_locked";
  parties: unknown[];
  linked_count: number;
}

/** خطوات LINK-01…05 بترتيب العمل — المسارات من T3.17. */
export const LINK_STEPS: readonly { id: string; title: string; note: string; href: string }[] = [
  {
    id: "LINK-01",
    title: "ربط الموردين بمنشآتهم",
    note: "مرة لكل مورد، وبموافقة المنشأة.",
    href: "/market/link/parties",
  },
  {
    id: "LINK-02",
    title: "مطابقة الأصناف",
    note: "مرة لكل صنف: صنف المورد ووحدته = كم من وحدتك.",
    href: "/market/link/items",
  },
  {
    id: "LINK-03",
    title: "تحويل الاستلام إلى مستند",
    note: "شحنة استُلمت في السوق وحدها تدخل المخزون والذمّة من هنا.",
    href: "/market/link/receipts",
  },
  {
    id: "LINK-04",
    title: "المستندات والفروق",
    note: "رقمك ورقم المورد جنباً إلى جنب، وإثباتات الدفع المعلّقة.",
    href: "/market/link/documents",
  },
  {
    id: "LINK-05",
    title: "المرتجعات إلى مستند عكسي",
    note: "بالكمية التي وافق عليها المورد وحدها.",
    href: "/market/link/returns",
  },
];

/**
 * LINK-00 «الربط بالدفتر» (M-12؛ 0005 §٣٠٣): مدخل واحد تحت «السوق — الشراء» يجمع خطوات LINK-01…05
 * بترتيبها. غير مرسومة: من مكوّنات قائمة، بالحالات loading/ready/offline/server_error/phase_locked.
 */
export function LinkHubClient() {
  const router = useRouter();
  const app = useApp();
  const online = useOnline();
  const [data, setData] = useState<Payload | null>(null);
  const [failed, setFailed] = useState(false);
  const appRef = useRef(app);
  appRef.current = app;

  const load = useCallback(async () => {
    try {
      const { data, response } = await api().GET("/api/market/link/parties");
      const b = data as unknown as Payload | undefined;
      if (!response.ok || !b) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setData(b);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    const app = appRef.current;
    if (!app.tokens && !app.expired) {
      router.replace("/login?next=%2Fmarket%2Flink");
      return;
    }
    if (online) void load();
  }, [router, online, load]);

  const state: State = !online
    ? "offline"
    : failed
      ? "server_error"
      : !data
        ? "loading"
        : data.state === "phase_locked"
          ? "phase_locked"
          : "ready";

  return (
    <Frame title="الربط" nav={<AppNav currentId="market-link" />} footer={null}>
      <div className="sys mp cus" data-screen="LINK-00" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">الربط بالدفتر</h2>
            <span className="cat-head__hint">
              ما تشتريه من السوق يدخل دفترك بعد خطوتين تُعملان مرة واحدة: ربط المورد بمنشأته،
              ومطابقة أصنافه. بعدهما يُدخل الاستلام المخزون مباشرة.
            </span>
          </div>
          <div className="acc-card__body">
            {state === "offline" ? (
              <Notice kind="offline" title="بلا اتصال">
                <p className="acc-lead">الربط يعمل على الخادم. يظهر عند الاتصال.</p>
              </Notice>
            ) : null}
            {state === "server_error" ? (
              <Notice
                kind="error"
                title="تعذّر الجلب"
                action={<Button onClick={() => void load()}>أعد المحاولة</Button>}
              >
                <p className="acc-lead">لم يتغيّر شيء. أعد المحاولة بعد قليل.</p>
              </Notice>
            ) : null}
            {state === "loading" ? <Status state="loading" label="جارٍ الجلب" /> : null}
            {state === "phase_locked" ? (
              <Notice kind="locked" title="مرحلة الربط لم تُفتح بعد">
                <p className="acc-lead">
                  «ربط الأطراف بالسوق يُفتح في مرحلة لاحقة. حتى ذلك الحين يعمل دفترك كاملاً وأطرافك
                  المحلية كما هي — لا ينقصك شيء اليوم.»
                </p>
              </Notice>
            ) : null}
            {state === "ready" && data ? (
              <ul className="cus-list">
                {LINK_STEPS.map((s, i) => (
                  <li key={s.id}>
                    <Button variant="quiet" onClick={() => router.push(s.href)}>
                      <span className="sting-mono">{i + 1}</span>
                      {` · ${s.title}`}
                    </Button>
                    <div className="cus-sub">{s.note}</div>
                    {s.id === "LINK-01" ? (
                      <div className="cus-sub">
                        مربوط <span className="sting-mono">{data.linked_count}</span> من{" "}
                        <span className="sting-mono">{data.parties.length}</span>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      </div>
    </Frame>
  );
}
