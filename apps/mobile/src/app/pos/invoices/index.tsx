import { formatMinorShort, hhmm } from "@sting/app-core";
import { tx } from "@sting/texts";
import {
  AppText,
  Chip,
  FONT,
  GroupedList,
  ListRow,
  ROW_RTL,
  Screen,
  SPACE,
  StateView,
  TextField,
  useColors,
  ThemedText as Text,
} from "@sting/ui-native";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";

import {
  customRangeOk,
  dayLabel,
  type InvoiceRow,
  localDay,
  localInvoiceRows,
  matchesQuery,
  pulledInvoiceRows,
  type Range,
  type ServerSale,
  serverInvoiceRow,
} from "@/lib/invoices";
import { useSession } from "@/lib/session";

const T = "POS-09";
type SyncFilter = "all" | "pending";
const LABEL = {
  local: tx(T, "محفوظ محلياً"),
  pending: tx(T, "معلّق المزامنة"),
  synced: tx(T, "مؤكد خادمياً"),
  reversed: tx(T, "مؤكد خادمياً"),
} as const;

/**
 * POS-09 — قائمة الفواتير (خطة الجوال M2). المحلي فوراً وفواتير الأجهزة الأخرى تلحق موسومة؛ كل فاتورة بوضع
 * مزامنتها (محلي، في الطابور، مؤكَّد)؛ الصف ذو التاريخ المشكوك فيه معلَّم والأصل لم يُعدَّل (ACC-77).
 * الكاشير يرى نطاقه (فواتير جهازه وورديته) والمجاميع بابها «تقرير المبيعات».
 */
export default function Invoices() {
  const router = useRouter();
  const c = useColors();
  const { api } = useSession();
  const [range, setRange] = useState<Range>("today");
  const [syncFilter, setSyncFilter] = useState<SyncFilter>("all");
  const [local, setLocal] = useState<InvoiceRow[] | null>(null);
  const [server, setServer] = useState<InvoiceRow[]>([]);
  const [pulled, setPulled] = useState<InvoiceRow[]>([]);
  const [offline, setOffline] = useState(false);
  // البحث والمدى المخصّص (S-15؛ 0005 §٢٩٦) — نظير الويب
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const customOk = customRangeOk(from, to);
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  useFocusEffect(
    useCallback(() => {
      void localInvoiceRows().then(setLocal);
      void pulledInvoiceRows().then(setPulled);
      if (range === "custom" && !customOk) return;
      void api
        .GET("/api/sales", {
          params: {
            query: {
              range,
              branch: "mine",
              ...(range === "custom" ? { from, to } : {}),
              ...(q ? { q } : {}),
            },
          },
        })
        .then(({ data, response }) => {
          const body = data as unknown as { rows?: ServerSale[] } | undefined;
          if (response.ok && body?.rows) {
            setServer(body.rows.map(serverInvoiceRow));
            setOffline(false);
          }
        })
        .catch(() => setOffline(true));
    }, [api, range, q, from, to, customOk]),
  );

  const rows = useMemo(() => {
    const byId = new Map<string, InvoiceRow>();
    for (const r of pulled) byId.set(r.id, r);
    for (const r of server) byId.set(r.id, r);
    for (const r of local ?? []) byId.set(r.id, r);
    const startOfDay = new Date().setHours(0, 0, 0, 0);
    const since = range === "today" ? startOfDay : startOfDay - 6 * 86_400_000;
    const inRange = (r: InvoiceRow) =>
      range === "custom"
        ? customOk && localDay(r.occurredAt) >= from && localDay(r.occurredAt) <= to
        : q
          ? true
          : new Date(r.occurredAt).getTime() >= since;
    return [...byId.values()]
      .filter((r) => inRange(r) && matchesQuery(r, q))
      .filter((r) => (syncFilter === "pending" ? r.sync === "local" || r.sync === "pending" : true))
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  }, [local, server, pulled, range, syncFilter, q, from, to, customOk]);

  const state =
    local === null ? "loading" : offline ? "offline" : rows.length === 0 ? "empty" : "ready";
  return (
    <Screen screenId={T} state={state} title={tx(T, "قائمة الفواتير")}>
      <View
        style={{
          flexDirection: ROW_RTL,
          flexWrap: "wrap",
          gap: SPACE["2"],
          marginBottom: SPACE["3"],
        }}
      >
        <Chip label={tx(T, "اليوم")} on={range === "today"} onPress={() => setRange("today")} />
        <Chip label={tx(T, "هذا الأسبوع")} on={range === "week"} onPress={() => setRange("week")} />
        <Chip
          label={tx(T, "مدى مخصّص")}
          on={range === "custom"}
          onPress={() => setRange("custom")}
        />
        <Chip
          label={syncFilter === "pending" ? tx(T, "معلّق فقط") : tx(T, "كل حالات المزامنة")}
          on={syncFilter === "pending"}
          onPress={() => setSyncFilter(syncFilter === "all" ? "pending" : "all")}
        />
      </View>
      <TextField
        label={tx(T, "بحث برقم الفاتورة أو اسم العميل")}
        hint={tx(T, "يبحث في كل التواريخ ما لم تختر مدى مخصّصاً.")}
        value={query}
        onChangeText={setQuery}
        autoCorrect={false}
      />
      {range === "custom" ? (
        <View style={{ flexDirection: ROW_RTL, gap: SPACE["2"] }}>
          <View style={{ flex: 1 }}>
            <TextField
              label={tx(T, "من")}
              value={from}
              onChangeText={setFrom}
              placeholder="2026-11-01"
              keyboardType="numbers-and-punctuation"
              mono
            />
          </View>
          <View style={{ flex: 1 }}>
            <TextField
              label={tx(T, "إلى")}
              value={to}
              onChangeText={setTo}
              placeholder="2026-11-30"
              keyboardType="numbers-and-punctuation"
              error={from && to && from > to ? tx(T, "تاريخ البداية بعد النهاية.") : undefined}
              mono
            />
          </View>
        </View>
      ) : null}
      <AppText variant="note" muted style={{ marginBottom: SPACE["2"] }}>
        {tx(T, "الكاشير يرى نطاقه — فواتير جهازه وورديته.")}
      </AppText>
      {rows.length === 0 && local !== null ? (
        <StateView state="empty" title={tx(T, "لا فواتير")}>
          <AppText variant="secondary">
            {q ? tx(T, "لا فواتير بهذا البحث.") : tx(T, "لم يُسجَّل بيع بعد.")}
          </AppText>
        </StateView>
      ) : (
        <GroupedList title={tx(T, "الفواتير")}>
          {rows.map((r, i) => {
            const d = dayLabel(r.occurredAt);
            return (
              <ListRow
                key={r.id}
                title={r.number}
                subtitle={`${d.word ?? d.n} ${hhmm(r.occurredAt)} · ${r.partyName || tx(T, "نقدي")}${r.dateSuspect ? ` ${tx(T, "— تاريخ مشكوك فيه")}` : ""}`}
                trailing={
                  <View style={{ alignItems: "flex-end" }}>
                    <Text style={{ fontFamily: FONT.monoMedium, writingDirection: "ltr" }}>
                      {formatMinorShort(r.totalMinor)}
                    </Text>
                    {BigInt(r.bankMinor || "0") > 0n ? (
                      <AppText variant="note" muted>
                        {tx(T, "تحويل")}{" "}
                        <Text style={{ fontFamily: FONT.mono, writingDirection: "ltr" }}>
                          {formatMinorShort(r.bankMinor)}
                        </Text>
                      </AppText>
                    ) : null}
                    <AppText
                      variant="note"
                      style={{
                        color:
                          r.sync === "local"
                            ? c.state.saved_local.fg
                            : r.sync === "pending"
                              ? c.state.pending_sync.fg
                              : c.state.synced.fg,
                      }}
                    >
                      {LABEL[r.sync]}
                    </AppText>
                  </View>
                }
                onPress={() =>
                  router.push({ pathname: "/pos/invoices/[id]", params: { id: r.id } })
                }
                last={i === rows.length - 1}
              />
            );
          })}
        </GroupedList>
      )}
    </Screen>
  );
}
