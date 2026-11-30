import { formatMinor, hhmm } from "@sting/app-core";
import type { StoredOperation } from "@sting/platform";
import { describeOperation } from "@sting/sync-core";
import { tx } from "@sting/texts";
import { AppText, Button, Screen, SPACE, StateView, TextField, useColors } from "@sting/ui-native";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { View } from "react-native";

import { DayLabel, N } from "@/components/ops/ui";
import { useSession } from "@/lib/session";

const T = "ORG-12";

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
  readonly can_acknowledge: boolean;
}

interface Box {
  readonly can_review: boolean;
  readonly items: readonly FlagItem[];
}

/** خلية الدور كما في ORG-02 — نظير `CELL_TEXT` في الويب. */
const CELL_TEXT: Record<string, string> = {
  no: tx(T, "لا"),
  limit: tx(T, "حتى"),
  branch: tx(T, "فرعه"),
  own_customer: tx(T, "عميل البيع فقط"),
  cash_only: tx(T, "نقداً فقط"),
  propose: tx(T, "اقتراح فقط"),
};

const REASON_TEXT: Record<string, string> = {
  role_forbidden: tx(T, "ليست من صلاحية دوره."),
  over_limit: tx(T, "فوق حدّ دوره."),
  cash_only: tx(T, "دوره يقبض نقداً فقط."),
  other_branch: tx(T, "خارج فرعه."),
};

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

/**
 * ORG-12 — «عمليات فوق الصلاحية» على الهاتف (O-03؛ د-٢؛ 0005 §٢٩٧) — نظير الويب: ما قبله الخادم فوق
 * صلاحية دور منفّذه، بمن وماذا ودوره والصلاحية وحدّها والمبلغ. «اطّلعت» يُدقَّق ولا يمحو شيئاً.
 */
export function Flags() {
  const c = useColors();
  const router = useRouter();
  const { api } = useSession();
  const [box, setBox] = useState<Box | null>(null);
  const [failed, setFailed] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [ackFailed, setAckFailed] = useState<string | null>(null);
  const [done, setDone] = useState<FlagItem[]>([]);

  const load = useCallback(async () => {
    try {
      const { data, response } = await api.GET("/api/sync/flags");
      const body = data as unknown as Box | undefined;
      if (!response.ok || !body) return setFailed(true);
      setFailed(false);
      setBox(body);
    } catch {
      setFailed(true);
    }
  }, [api]);
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const acknowledge = async (item: FlagItem) => {
    setBusy(item.id);
    setAckFailed(null);
    try {
      const { data, response } = await api.POST("/api/sync/flags/{flag_id}/acknowledge", {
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
  const state = failed
    ? "server_error"
    : !box
      ? "loading"
      : !box.can_review
        ? "permission_denied"
        : items.length === 0
          ? "empty"
          : "ready";
  return (
    <Screen screenId={T} state={state} title={tx(T, "عمليات فوق الصلاحية")}>
      {state === "server_error" ? (
        <StateView state="server_error" title={tx(T, "تعذّر جلب العمليات")}>
          <AppText variant="secondary">{tx(T, "لم يتغيّر شيء. أعد المحاولة بعد قليل.")}</AppText>
          <Button label={tx(T, "أعد المحاولة")} onPress={() => void load()} />
        </StateView>
      ) : null}
      {state === "permission_denied" ? (
        <StateView state="permission_denied" title={tx(T, "العمليات فوق الصلاحية للمالك")}>
          <AppText variant="secondary">
            {tx(T, "يراها المالك ومن منحه «مراجعة تعارض وحجر».")}
          </AppText>
        </StateView>
      ) : null}
      {state === "empty" ? (
        <StateView state="empty" title={tx(T, "لا عمليات فوق الصلاحية")}>
          <AppText variant="secondary">
            {tx(T, "كل ما رُفع من الأجهزة ضمن صلاحيات أدوار منفّذيه.")}
          </AppText>
        </StateView>
      ) : null}
      {done.map((d) => (
        <AppText key={d.id} variant="note" accessibilityRole="text">
          {tx(T, "اطّلعتَ · عملية فوق صلاحية")} {d.executor_name}
        </AppText>
      ))}
      {state === "ready" ? (
        <AppText variant="secondary" style={{ marginBottom: SPACE["3"] }}>
          {tx(T, "قُبلت لأن الجهاز عمل بلا اتصال. لا يُحذف شيء، واطّلاعك يُسجَّل في سجل التدقيق.")}
        </AppText>
      ) : null}
      {state === "ready"
        ? items.map((item) => {
            const d = describeOperation(asStored(item));
            const at = item.occurred_at || item.received_at;
            return (
              <View
                key={item.id}
                style={{
                  gap: SPACE["2"],
                  padding: SPACE["3"],
                  marginBottom: SPACE["3"],
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 16,
                  backgroundColor: c.surfaceCard,
                }}
              >
                <AppText variant="bodyStrong">
                  {tx(T, "عملية فوق صلاحية")} {item.executor_name} {tx(T, "— تنتظر قرارك")}
                </AppText>
                <AppText variant="note" muted>
                  <DayLabel iso={at} /> · <N>{hhmm(at)}</N>
                </AppText>
                <AppText variant="secondary">
                  {d.title}
                  {d.number ? (
                    <>
                      {" "}
                      <N>{d.number}</N>
                    </>
                  ) : null}{" "}
                  · {d.effect}
                </AppText>
                <AppText variant="note" muted>
                  {item.role_name || tx(T, "بلا دور في الفرع")} · {item.branch_name} ·{" "}
                  {item.device_name}
                </AppText>
                <AppText variant="secondary">
                  {tx(T, "الصلاحية:")} {item.permission_label}
                  {item.role_code ? (
                    <>
                      {" — "}
                      {CELL_TEXT[item.cell_value] ?? ""}
                      {item.cell_value === "limit" && item.limit_minor !== null ? (
                        <>
                          {" "}
                          <N>{formatMinor(item.limit_minor)}</N>
                        </>
                      ) : null}
                    </>
                  ) : null}
                  .{" "}
                  {item.role_code
                    ? (REASON_TEXT[item.reason] ?? "")
                    : tx(T, "لا دور له في هذا الفرع.")}
                </AppText>
                {item.amount_minor !== null ? (
                  <AppText variant="note">
                    {tx(T, "المبلغ")} <N>{formatMinor(item.amount_minor)}</N>
                    {item.limit_minor !== null ? (
                      <>
                        {" "}
                        {tx(T, "· الحدّ")} <N>{formatMinor(item.limit_minor)}</N>
                      </>
                    ) : null}
                  </AppText>
                ) : null}
                {ackFailed === item.id ? (
                  <StateView state="server_error" title={tx(T, "لم يُسجَّل الاطّلاع")}>
                    <AppText variant="secondary">
                      {tx(T, "لم يتغيّر شيء. أعد المحاولة بعد قليل.")}
                    </AppText>
                  </StateView>
                ) : null}
                {item.can_acknowledge ? (
                  <>
                    <TextField
                      label={tx(T, "ملاحظة (اختياري)")}
                      value={notes[item.id] ?? ""}
                      onChangeText={(v) => setNotes((n) => ({ ...n, [item.id]: v }))}
                    />
                    <Button
                      label={tx(T, "اطّلعت")}
                      loading={busy === item.id}
                      onPress={() => void acknowledge(item)}
                    />
                    <Button
                      label={tx(T, "الأدوار والصلاحيات")}
                      variant="secondary"
                      onPress={() => router.push("/org/roles")}
                    />
                  </>
                ) : (
                  <AppText variant="note">{tx(T, "عمليتك — يطّلع عليها غيرك.")}</AppText>
                )}
              </View>
            );
          })
        : null}
    </Screen>
  );
}
