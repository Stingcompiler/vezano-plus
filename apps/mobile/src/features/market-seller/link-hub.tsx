import type { StateCode } from "@sting/design";
import { tx } from "@sting/texts";
import { AppText, GroupedList, Screen, StateView } from "@sting/ui-native";
import { useRouter } from "expo-router";

import { FetchFail } from "@/components/market-seller/fetch-fail";
import { M, Note, Row } from "@/components/market-seller/parts";
import { netState, safeGet, useServerGet } from "@/features/market-seller/lib";
import { MS_TEXTS } from "@/features/market-seller/texts";
import { useSession } from "@/lib/session";

const T = "LINK-00";

interface Payload {
  state: "ready" | "phase_locked";
  parties: unknown[];
  linked_count: number;
}

/** خطوات LINK-01…05 بترتيب العمل (كالويب `LINK_STEPS`). */
const STEPS = [
  {
    id: "LINK-01",
    title: tx(T, "ربط الموردين بمنشآتهم"),
    note: tx(T, "مرة لكل مورد، وبموافقة المنشأة."),
    href: "/market/link/parties",
  },
  {
    id: "LINK-02",
    title: tx(T, "مطابقة الأصناف"),
    note: tx(T, "مرة لكل صنف: صنف المورد ووحدته = كم من وحدتك."),
    href: "/market/link/items",
  },
  {
    id: "LINK-03",
    title: tx(T, "تحويل الاستلام إلى مستند"),
    note: tx(T, "شحنة استُلمت في السوق وحدها تدخل المخزون والذمّة من هنا."),
    href: "/market/link/receipts",
  },
  {
    id: "LINK-04",
    title: tx(T, "المستندات والفروق"),
    note: tx(T, "رقمك ورقم المورد جنباً إلى جنب، وإثباتات الدفع المعلّقة."),
    href: "/market/link/documents",
  },
  {
    id: "LINK-05",
    title: tx(T, "المرتجعات إلى مستند عكسي"),
    note: tx(T, "بالكمية التي وافق عليها المورد وحدها."),
    href: "/market/link/returns",
  },
] as const;

/** LINK-00 «الربط بالدفتر» (M-12؛ 0005 §٣٠٣): مدخل واحد يجمع خطوات LINK-01…05 — كالويب. */
export default function LinkHubScreen() {
  const router = useRouter();
  const { api } = useSession();
  const srv = useServerGet<Payload>("cache.market.link.hub", () =>
    safeGet(() => api.GET("/api/market/link/parties")),
  );
  const data = srv.shown;
  const net = netState(srv.net, srv.fromCache, srv.status);
  const state: StateCode =
    data?.state === "phase_locked" ? "phase_locked" : (net ?? (data ? "ready" : "loading"));

  return (
    <Screen
      screenId={T}
      state={state}
      title={tx(T, "الربط بالدفتر")}
      onRefresh={() => void srv.reload()}
    >
      <Note>
        {tx(
          T,
          "ما تشتريه من السوق يدخل دفترك بعد خطوتين تُعملان مرة واحدة: ربط المورد بمنشأته، ومطابقة أصنافه. بعدهما يُدخل الاستلام المخزون مباشرة.",
        )}
      </Note>
      <FetchFail net={net} hasData={Boolean(data)} onRetry={() => void srv.reload()} />
      {net && data ? <Note>{MS_TEXTS.cached}</Note> : null}
      {state === "loading" ? <StateView state="loading" title={tx(T, "جارٍ الجلب")} /> : null}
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
      {data && data.state === "ready" ? (
        <GroupedList>
          {STEPS.map((s, i) => (
            <Row
              key={s.id}
              title={
                <>
                  <M>{i + 1}</M> · {s.title}
                </>
              }
              sub={
                s.id === "LINK-01" ? (
                  <>
                    {s.note}
                    {"\n"}
                    {tx(T, "مربوط")} <M>{data.linked_count}</M> {tx(T, "من")}{" "}
                    <M>{data.parties.length}</M>
                  </>
                ) : (
                  s.note
                )
              }
              onPress={() => router.push(s.href)}
              last={i === STEPS.length - 1}
            />
          ))}
        </GroupedList>
      ) : null}
    </Screen>
  );
}
