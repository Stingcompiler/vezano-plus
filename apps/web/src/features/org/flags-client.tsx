"use client";

import type { StoredOperation } from "@sting/platform";
import { describeOperation } from "@sting/sync-core";
import { Button, formatMinor, Frame, Notice, Status, TextField } from "@sting/ui-web";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import "@/features/acc/acc.css";
import "@/features/home/home.css";
import "@/features/catalog/catalog.css";
import "@/features/approvals/approvals.css";
import "./org.css";
import { AppNav } from "@/features/home/app-nav";
import { hhmm } from "@/features/home/format";
import { MonoText } from "@/features/org/mono";
import { DayLabel } from "@/features/pos/invoices-client";
import { api } from "@/lib/api";
import { useApp } from "@/lib/app-context";
import { useOnline } from "@/lib/online";

type State = "loading" | "ready" | "empty" | "permission_denied" | "offline" | "server_error";

interface MemberView {
  readonly entity: string;
  readonly id: string;
  readonly payload: Record<string, unknown>;
}

export interface FlagItem {
  readonly id: string;
  readonly operation_id: string;
  readonly kind: string;
  readonly members: readonly MemberView[];
  readonly permission: string;
  readonly permission_label: string;
  readonly reason: string;
  readonly cell_value: string;
  readonly limit_minor: string | null;
  readonly amount_minor: string | null;
  readonly executor_name: string;
  readonly role_code: string;
  readonly role_name: string;
  readonly branch_name: string;
  readonly device_name: string;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly acknowledged_by_name: string;
  readonly can_acknowledge: boolean;
}

interface Box {
  readonly can_review: boolean;
  readonly items: readonly FlagItem[];
}

/** خلية الدور كما في ORG-02 (الحدّ يُعرض رقماً في mono بجانبها). */
const CELL_TEXT: Record<string, string> = {
  no: "لا",
  limit: "حتى",
  branch: "فرعه",
  own_customer: "عميل البيع فقط",
  cash_only: "نقداً فقط",
  propose: "اقتراح فقط",
};

/** لماذا وُسمت — بلغة المحل. */
const REASON_TEXT: Record<string, string> = {
  role_forbidden: "ليست من صلاحية دوره.",
  over_limit: "فوق حدّ دوره.",
  cash_only: "دوره يقبض نقداً فقط.",
  other_branch: "خارج فرعه.",
};

/** يُشكَّل من أعضاء العملية ليوصف بلغة المحل كما في SYS-01/02/03. */
function asStored(item: FlagItem): StoredOperation {
  return {
    operationId: item.operation_id,
    kind: item.kind,
    opVersion: 1,
    dependencies: [],
    members: item.members.map((m) => ({ ...m, schemaVersion: 1, serverSeq: null })),
    state: "synced",
    createdLocalSeq: 0,
    snapshotRelation: "none",
  };
}

function Mono({ children }: { children: string }) {
  return <span className="sting-mono">{children}</span>;
}

/**
 * ORG-12 — «عمليات فوق الصلاحية» (O-03؛ د-٢؛ 0005 §٢٩٧؛ غير مرسومة): ما قبله الخادم من الأجهزة فوق
 * صلاحية دور منفّذه — لم يُرفض لأن الجهاز عمل بلا اتصال. لكل عملية: من، وماذا، ودوره لحظة التنفيذ،
 * والصلاحية وحدّها، والمبلغ. «اطّلعت» يُسجَّل في التدقيق ولا يمحو شيئاً؛ التصحيح بمساره (مرتجع، سند،
 * أو تعديل الدور في «الأدوار والصلاحيات»).
 */
export function FlagsClient() {
  const router = useRouter();
  const app = useApp();
  const online = useOnline();
  const [box, setBox] = useState<Box | null>(null);
  const [failed, setFailed] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [ackFailed, setAckFailed] = useState<string | null>(null);
  const [done, setDone] = useState<FlagItem[]>([]);
  const [now] = useState(() => new Date());
  const appRef = useRef(app);
  appRef.current = app;

  const load = useCallback(async () => {
    try {
      const { data, response } = await api().GET("/api/sync/flags");
      const body = data as unknown as Box | undefined;
      if (!response.ok || !body) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setBox(body);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    const app = appRef.current;
    if (!app.tokens && !app.expired) {
      router.replace("/login?next=%2Forg%2Fflags");
      return;
    }
    if (online) void load();
  }, [router, online, load]);

  const acknowledge = async (item: FlagItem) => {
    setBusy(item.id);
    setAckFailed(null);
    try {
      const { data, response } = await api().POST("/api/sync/flags/{flag_id}/acknowledge", {
        params: { path: { flag_id: item.id } },
        body: { note: (notes[item.id] ?? "").trim() },
      });
      const body = data as unknown as { item: FlagItem } | undefined;
      if (response.ok && body) setDone((d) => [body.item, ...d]);
      else if (response.status !== 409) setAckFailed(item.id);
      await load();
    } catch {
      setAckFailed(item.id);
    } finally {
      setBusy(null);
    }
  };

  const items = box?.items ?? [];
  const state: State = !online
    ? "offline"
    : failed
      ? "server_error"
      : !box
        ? "loading"
        : !box.can_review
          ? "permission_denied"
          : items.length === 0
            ? "empty"
            : "ready";

  return (
    <Frame title="عمليات فوق الصلاحية" nav={<AppNav currentId="home" />} footer={null}>
      <div className="home" data-screen="ORG-12" data-state={state}>
        <div className="cat-table">
          <div className="cat-head">
            <h2 className="cat-head__title">عمليات فوق الصلاحية</h2>
          </div>
          <div className="acc-card__body">
            {state === "offline" ? (
              <Notice kind="offline" title="بلا اتصال">
                <p className="acc-lead">العمليات والاطّلاع عليها على الخادم. تظهر عند الاتصال.</p>
              </Notice>
            ) : null}
            {state === "server_error" ? (
              <Notice
                kind="error"
                title="تعذّر جلب العمليات"
                action={<Button onClick={() => void load()}>أعد المحاولة</Button>}
              >
                <p className="acc-lead">لم يتغيّر شيء. أعد المحاولة بعد قليل.</p>
              </Notice>
            ) : null}
            {state === "loading" ? <Status state="loading" label="جارٍ جلب العمليات" /> : null}
            {state === "permission_denied" ? (
              <Notice kind="locked" title="العمليات فوق الصلاحية للمالك">
                <p className="acc-lead">يراها المالك ومن منحه «مراجعة تعارض وحجر».</p>
              </Notice>
            ) : null}
            {state === "empty" ? (
              <Notice kind="empty" title="لا عمليات فوق الصلاحية">
                <p className="acc-lead">كل ما رُفع من الأجهزة ضمن صلاحيات أدوار منفّذيه.</p>
              </Notice>
            ) : null}

            {done.map((d) => (
              <p key={d.id} className="acc-choice__note" role="status">
                اطّلعتَ · عملية فوق صلاحية {d.executor_name}
              </p>
            ))}

            {state === "ready" ? (
              <>
                <p className="acc-lead">
                  قُبلت لأن الجهاز عمل بلا اتصال. لا يُحذف شيء، واطّلاعك يُسجَّل في سجل التدقيق.
                </p>
                <ul className="apr-list">
                  {items.map((item) => {
                    const d = describeOperation(asStored(item));
                    return (
                      <li key={item.id} className="c-card apr-item" data-flag={item.permission}>
                        <div className="apr-item__head">
                          <h3 className="apr-item__title">
                            عملية فوق صلاحية {item.executor_name} — تنتظر قرارك
                          </h3>
                          <span className="acc-choice__note">
                            <DayLabel iso={item.occurred_at || item.received_at} now={now} /> ·{" "}
                            <Mono>{hhmm(item.occurred_at || item.received_at)}</Mono>
                          </span>
                        </div>
                        <p className="acc-lead">
                          {d.title}
                          {d.number ? (
                            <>
                              {" "}
                              <Mono>{d.number}</Mono>
                            </>
                          ) : null}{" "}
                          · <MonoText text={d.effect} />
                        </p>
                        <p className="acc-choice__note">
                          {item.role_name || "بلا دور في الفرع"} · {item.branch_name} ·{" "}
                          {item.device_name}
                        </p>
                        <p className="acc-lead">
                          الصلاحية: {item.permission_label}
                          {item.role_code ? (
                            <>
                              {" "}
                              — {CELL_TEXT[item.cell_value] ?? ""}
                              {item.cell_value === "limit" && item.limit_minor !== null ? (
                                <>
                                  {" "}
                                  <Mono>{formatMinor(item.limit_minor)}</Mono>
                                </>
                              ) : null}
                            </>
                          ) : null}
                          .{" "}
                          {item.role_code
                            ? (REASON_TEXT[item.reason] ?? "")
                            : "لا دور له في هذا الفرع."}
                        </p>
                        {item.amount_minor !== null ? (
                          <p className="acc-choice__note">
                            المبلغ <Mono>{formatMinor(item.amount_minor)}</Mono>
                            {item.limit_minor !== null ? (
                              <>
                                {" "}
                                · الحدّ <Mono>{formatMinor(item.limit_minor)}</Mono>
                              </>
                            ) : null}
                          </p>
                        ) : null}
                        {ackFailed === item.id ? (
                          <Notice kind="error" title="لم يُسجَّل الاطّلاع">
                            <p className="acc-lead">لم يتغيّر شيء. أعد المحاولة بعد قليل.</p>
                          </Notice>
                        ) : null}
                        {item.can_acknowledge ? (
                          <>
                            <TextField
                              label="ملاحظة (اختياري)"
                              value={notes[item.id] ?? ""}
                              onChange={(e) =>
                                setNotes((n) => ({ ...n, [item.id]: e.target.value }))
                              }
                            />
                            <div className="apr-item__actions">
                              <Button
                                onClick={() => void acknowledge(item)}
                                loading={busy === item.id}
                              >
                                اطّلعت
                              </Button>
                              <Button variant="secondary" onClick={() => router.push("/org/roles")}>
                                الأدوار والصلاحيات
                              </Button>
                            </div>
                          </>
                        ) : (
                          <p className="acc-choice__note">عمليتك — يطّلع عليها غيرك.</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </Frame>
  );
}
