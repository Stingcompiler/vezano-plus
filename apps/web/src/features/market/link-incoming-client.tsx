"use client";

import { Button, Frame, Notice, Status, TextField } from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/pos/pos.css";
import "@/features/sys/sys.css";
import "@/features/org/org.css";
import "@/features/public/public.css";
import "@/features/approvals/approvals.css";
import "./market.css";
import { AppNav } from "@/features/home/app-nav";
import { dayMonth } from "@/features/home/format";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";
import { useOnline } from "@/lib/online";

type State =
  | "loading"
  | "ready"
  | "empty"
  | "offline"
  | "server_error"
  | "permission_denied"
  | "phase_locked"
  | "saving"
  | "validation_error"
  | "conflict"
  | "success";

export interface IncomingLink {
  id: string;
  party_name: string;
  status: "requested" | "accepted" | "rejected" | "cancelled";
  status_label: string;
  requested_by_name: string;
  requested_at: string;
  decided_at: string;
  decided_by_name: string;
  note: string;
  requester_name: string;
}
interface Payload {
  state: "ready" | "phase_locked";
  can_decide: boolean;
  requests: IncomingLink[];
  pending_count: number;
}

const DM = ({ iso }: { iso: string }) => {
  const { day, month } = dayMonth(iso);
  return (
    <>
      <span className="sting-mono">{day}</span> {month}
    </>
  );
};

/**
 * LINK-06 «طلبات ربط من عملائك» (M-02؛ 0005 §٣٠٣): المحلّ يطلب ربط مورّده في دفتره بمنشأتك، والمالك
 * يقبل أو يرفض بسبب يراه المحل. غير مرسومة: من مكوّنات قائمة، والحالات في 0005 §٣٠٣.
 */
export function LinkIncomingClient() {
  const router = useRouter();
  const app = useApp();
  const online = useOnline();
  const [data, setData] = useState<Payload | null>(null);
  const [failed, setFailed] = useState(false);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [missing, setMissing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<IncomingLink | null>(null);
  const [conflict, setConflict] = useState(false);
  const appRef = useRef(app);
  appRef.current = app;

  const load = useCallback(async () => {
    try {
      const { data, response } = await api().GET("/api/market/link/incoming");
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
      router.replace("/login?next=%2Fmarket%2Flink%2Fincoming");
      return;
    }
    if (online) void load();
  }, [router, online, load]);

  const decide = async (x: IncomingLink, action: "accept" | "reject") => {
    const reason = (reasons[x.id] ?? "").trim();
    if (action === "reject" && !reason) {
      setMissing(x.id);
      return;
    }
    setMissing(null);
    setConflict(false);
    setDone(null);
    setBusy(x.id);
    try {
      const r = await api().POST("/api/market/link/incoming/{link_id}/{action}", {
        params: { path: { link_id: x.id, action } },
        body: (action === "reject" ? { reason } : {}) as never,
      });
      const b = (r.data ?? r.error) as unknown as
        { link?: IncomingLink; detail?: string } | undefined;
      if (r.response.ok && b?.link) setDone({ ...x, ...b.link });
      else if (b?.detail === "already_decided" || r.response.status === 404) setConflict(true);
      else if (b?.detail === "reason_required") setMissing(x.id);
      else setFailed(true);
      await load();
    } finally {
      setBusy(null);
    }
  };

  const pending = (data?.requests ?? []).filter((x) => x.status === "requested");
  const decided = (data?.requests ?? []).filter((x) => x.status !== "requested");
  const state: State = !online
    ? "offline"
    : failed
      ? "server_error"
      : !data
        ? "loading"
        : data.state === "phase_locked"
          ? "phase_locked"
          : busy
            ? "saving"
            : conflict
              ? "conflict"
              : missing
                ? "validation_error"
                : done
                  ? "success"
                  : !data.can_decide
                    ? "permission_denied"
                    : data.requests.length === 0
                      ? "empty"
                      : "ready";

  return (
    <Frame title="السوق" nav={<AppNav currentId="market-link-incoming" />} footer={null}>
      <div className="sys mp cus" data-screen="LINK-06" data-state={state}>
        <div className="cat-table pos-card">
          <div className="cat-head">
            <h2 className="cat-head__title">طلبات ربط من عملائك</h2>
            <span className="cat-head__hint">
              محلّ يطلب ربط مورّده في دفتره بمنشأتك، لتدخل شحناتك إليه دفترَه بموافقته. قبولك لا
              يغيّر شيئاً في دفترك.
            </span>
          </div>
          <div className="acc-card__body">
            {state === "offline" ? (
              <Notice kind="offline" title="بلا اتصال">
                <p className="acc-lead">الطلبات والقرار فيها على الخادم. تظهر عند الاتصال.</p>
              </Notice>
            ) : null}
            {state === "server_error" ? (
              <Notice
                kind="error"
                title="تعذّر جلب الطلبات"
                action={<Button onClick={() => void load()}>أعد المحاولة</Button>}
              >
                <p className="acc-lead">لم يتغيّر شيء. أعد المحاولة بعد قليل.</p>
              </Notice>
            ) : null}
            {state === "loading" ? <Status state="loading" label="جارٍ جلب الطلبات" /> : null}
            {state === "phase_locked" ? (
              <Notice kind="locked" title="مرحلة الربط لم تُفتح بعد">
                <p className="acc-lead">
                  «ربط الأطراف بالسوق يُفتح في مرحلة لاحقة. حتى ذلك الحين يعمل دفترك كاملاً وأطرافك
                  المحلية كما هي — لا ينقصك شيء اليوم.»
                </p>
              </Notice>
            ) : null}
            {state === "permission_denied" ? (
              <Notice kind="locked" title="القرار للمالك">
                <p className="acc-lead">قبول الربط أو رفضه قرار مالك المنشأة.</p>
              </Notice>
            ) : null}
            {state === "empty" ? (
              <Notice kind="empty" title="لا طلبات ربط">
                <p className="acc-lead">
                  حين يطلب محلّ ربط دفتره بمنشأتك يظهر طلبه هنا ويصلك إشعار.
                </p>
              </Notice>
            ) : null}
            {state === "conflict" ? (
              <Notice kind="warning" title="حُسم هذا الطلب من قبل">
                <p className="acc-lead">لم يتغيّر شيء بضغطك. القائمة محدَّثة.</p>
              </Notice>
            ) : null}
            {state === "success" && done ? (
              <Notice
                kind="success"
                title={done.status === "accepted" ? "قُبل الربط" : "رُفض الطلب"}
              >
                <p className="acc-lead">
                  {done.status === "accepted"
                    ? `يستطيع ${done.requester_name} الآن تحويل شحناتك إليه مستندات في دفتره.`
                    : `يرى ${done.requester_name} سببك في شاشة الربط عنده.`}
                </p>
              </Notice>
            ) : null}

            {data && data.state === "ready" && pending.length ? (
              <ul className="apr-list">
                {pending.map((x) => (
                  <li key={x.id} className="c-card apr-item">
                    <div className="apr-item__head">
                      <h3 className="apr-item__title">{x.requester_name}</h3>
                      <span className="acc-choice__note">
                        <DM iso={x.requested_at} /> · {x.requested_by_name}
                      </span>
                    </div>
                    <p className="acc-lead">يربط بمنشأتك المورّد «{x.party_name}» في دفتره.</p>
                    {data.can_decide ? (
                      <>
                        <TextField
                          label="سبب الرفض — يراه المحل"
                          value={reasons[x.id] ?? ""}
                          onChange={(e) => setReasons((r) => ({ ...r, [x.id]: e.target.value }))}
                          error={missing === x.id ? "اكتب سبب الرفض." : undefined}
                        />
                        <div className="apr-item__actions">
                          <Button
                            pos
                            onClick={() => void decide(x, "accept")}
                            loading={busy === x.id}
                          >
                            اقبل الربط
                          </Button>
                          <Button
                            variant="secondary"
                            onClick={() => void decide(x, "reject")}
                            disabledReason={busy === x.id ? "جارٍ الحفظ" : undefined}
                          >
                            ارفض
                          </Button>
                        </div>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            {data && data.state === "ready" && decided.length ? (
              <>
                <h3 className="cat-head__title">طلبات حُسمت</h3>
                <ul className="cus-list">
                  {decided.map((x) => (
                    <li key={x.id}>
                      <strong>{x.requester_name}</strong> · «{x.party_name}»
                      <div className="cus-sub">
                        {x.decided_by_name}
                        {x.decided_at ? (
                          <>
                            {" "}
                            · <DM iso={x.decided_at} />
                          </>
                        ) : null}
                        {x.note ? ` · ${x.note}` : ""}
                      </div>
                      <Status
                        state={x.status === "accepted" ? "success" : "stale"}
                        label={x.status_label}
                      />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </Frame>
  );
}
