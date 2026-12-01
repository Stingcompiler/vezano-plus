import type { StateCode } from "@sting/design";
import { tx } from "@sting/texts";
import { AppText, Button, GroupedList, Screen, StateView, TextField } from "@sting/ui-native";
import { useState } from "react";

import { FetchFail } from "@/components/market-seller/fetch-fail";
import { Heading, M, Note, Row, Stack, StateWord } from "@/components/market-seller/parts";
import { dm, netState, safeGet, send, useServerGet } from "@/features/market-seller/lib";
import { MS_TEXTS } from "@/features/market-seller/texts";
import { useSession } from "@/lib/session";

const T = "LINK-06";

interface IncomingLink {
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

/** LINK-06 «طلبات ربط من عملائك» (M-02؛ 0005 §٣٠٣) — كالويب: قبول، أو رفض بسبب يراه المحل. */
export default function LinkIncomingScreen() {
  const { api } = useSession();
  const srv = useServerGet<Payload>("cache.market.link.incoming", () =>
    safeGet(() => api.GET("/api/market/link/incoming")),
  );
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [missing, setMissing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<IncomingLink | null>(null);
  const [conflict, setConflict] = useState(false);
  const [offlineTry, setOfflineTry] = useState(false);
  const data = srv.shown;

  const decide = async (x: IncomingLink, action: "accept" | "reject") => {
    const reason = (reasons[x.id] ?? "").trim();
    if (action === "reject" && !reason) {
      setMissing(x.id);
      return;
    }
    setMissing(null);
    setConflict(false);
    setDone(null);
    setOfflineTry(false);
    setBusy(x.id);
    try {
      const r = await send<{ link?: IncomingLink; detail?: string }>(() =>
        api.POST("/api/market/link/incoming/{link_id}/{action}", {
          params: { path: { link_id: x.id, action } },
          body: (action === "reject" ? { reason } : {}) as never,
        }),
      );
      if (r.kind === "offline") return setOfflineTry(true);
      if (r.kind === "ok" && r.body.link) setDone({ ...x, ...r.body.link });
      else if (r.body?.detail === "already_decided" || r.status === 404) setConflict(true);
      else if (r.body?.detail === "reason_required") setMissing(x.id);
      await srv.reload();
    } finally {
      setBusy(null);
    }
  };

  const net = netState(srv.net, srv.fromCache, srv.status);
  const pending = (data?.requests ?? []).filter((x) => x.status === "requested");
  const decided = (data?.requests ?? []).filter((x) => x.status !== "requested");
  const state: StateCode =
    data?.state === "phase_locked"
      ? "phase_locked"
      : busy
        ? "saving"
        : conflict
          ? "conflict"
          : missing
            ? "validation_error"
            : done
              ? "success"
              : (net ??
                (!data
                  ? "loading"
                  : !data.can_decide
                    ? "permission_denied"
                    : data.requests.length === 0
                      ? "empty"
                      : "ready"));
  const lock = srv.fromCache ? MS_TEXTS.needsServer : undefined;

  return (
    <Screen
      screenId={T}
      state={state}
      title={tx(T, "طلبات ربط من عملائك")}
      onRefresh={() => void srv.reload()}
    >
      <Note>
        {tx(
          T,
          "محلّ يطلب ربط مورّده في دفتره بمنشأتك، لتدخل شحناتك إليه دفترَه بموافقته. قبولك لا يغيّر شيئاً في دفترك.",
        )}
      </Note>
      <FetchFail net={net} hasData={Boolean(data)} onRetry={() => void srv.reload()} />
      {net && data ? <Note>{MS_TEXTS.cached}</Note> : null}
      {offlineTry ? <Note tone="danger">{MS_TEXTS.needsServer}</Note> : null}
      {state === "loading" ? <StateView state="loading" title={tx(T, "جارٍ جلب الطلبات")} /> : null}
      {state === "phase_locked" ? (
        <StateView state="phase_locked" title={tx(T, "مرحلة الربط لم تُفتح بعد")}>
          <AppText variant="secondary">
            {tx(
              T,
              "«ربط الأطراف بالسوق يُفتح في مرحلة لاحقة. حتى ذلك الحين يعمل دفترك كاملاً وأطرافك المحلية كما هي — لا ينقصك شيء اليوم.»",
            )}
          </AppText>
        </StateView>
      ) : null}
      {state === "permission_denied" && data ? (
        <StateView state="permission_denied" title={tx(T, "القرار للمالك")}>
          <AppText variant="secondary">{tx(T, "قبول الربط أو رفضه قرار مالك المنشأة.")}</AppText>
        </StateView>
      ) : null}
      {state === "empty" ? (
        <StateView state="empty" title={tx(T, "لا طلبات ربط")}>
          <AppText variant="secondary">
            {tx(T, "حين يطلب محلّ ربط دفتره بمنشأتك يظهر طلبه هنا ويصلك إشعار.")}
          </AppText>
        </StateView>
      ) : null}
      {state === "conflict" ? (
        <StateView state="conflict" title={tx(T, "حُسم هذا الطلب من قبل")}>
          <AppText variant="secondary">{tx(T, "لم يتغيّر شيء بضغطك. القائمة محدَّثة.")}</AppText>
        </StateView>
      ) : null}
      {state === "success" && done ? (
        <StateView
          state="success"
          title={done.status === "accepted" ? tx(T, "قُبل الربط") : tx(T, "رُفض الطلب")}
        >
          <AppText variant="secondary">
            {done.status === "accepted"
              ? `${tx(T, "يستطيع")} ${done.requester_name} ${tx(T, "الآن تحويل شحناتك إليه مستندات في دفتره.")}`
              : `${tx(T, "يرى")} ${done.requester_name} ${tx(T, "سببك في شاشة الربط عنده.")}`}
          </AppText>
        </StateView>
      ) : null}

      {data && data.state === "ready" && pending.length ? (
        <GroupedList>
          {pending.map((x, i) => (
            <Row
              key={x.id}
              title={<AppText variant="bodyStrong">{x.requester_name}</AppText>}
              sub={
                <>
                  <M>{dm(x.requested_at)}</M> · {x.requested_by_name}
                  {"\n"}
                  {tx(T, "يربط بمنشأتك المورّد «")}
                  {x.party_name}
                  {tx(T, "» في دفتره.")}
                </>
              }
              last={i === pending.length - 1}
            />
          ))}
        </GroupedList>
      ) : null}
      {data && data.state === "ready" && data.can_decide
        ? pending.map((x) => (
            <Stack key={`d:${x.id}`}>
              <AppText variant="bodyStrong">{x.requester_name}</AppText>
              <TextField
                label={tx(T, "سبب الرفض — يراه المحل")}
                value={reasons[x.id] ?? ""}
                onChangeText={(v) => setReasons((r) => ({ ...r, [x.id]: v }))}
                error={missing === x.id ? tx(T, "اكتب سبب الرفض.") : undefined}
              />
              <Button
                label={tx(T, "اقبل الربط")}
                financial
                loading={busy === x.id}
                onPress={() => void decide(x, "accept")}
                disabledReason={lock}
              />
              <Button
                label={tx(T, "ارفض")}
                variant="secondary"
                onPress={() => void decide(x, "reject")}
                disabledReason={lock ?? (busy === x.id ? tx(T, "جارٍ الحفظ") : undefined)}
              />
            </Stack>
          ))
        : null}

      {data && data.state === "ready" && decided.length ? (
        <>
          <Heading>{tx(T, "طلبات حُسمت")}</Heading>
          <GroupedList>
            {decided.map((x, i) => (
              <Row
                key={x.id}
                title={`${x.requester_name} · «${x.party_name}»`}
                sub={
                  <>
                    {x.decided_by_name}
                    {x.decided_at ? (
                      <>
                        {" "}
                        · <M>{dm(x.decided_at)}</M>
                      </>
                    ) : null}
                    {x.note ? ` · ${x.note}` : ""}
                  </>
                }
                trailing={
                  <StateWord
                    state={x.status === "accepted" ? "success" : "stale"}
                    label={x.status_label}
                  />
                }
                last={i === decided.length - 1}
              />
            ))}
          </GroupedList>
        </>
      ) : null}
    </Screen>
  );
}
