import { formatMinorShort, formatQty, hhmm } from "@sting/app-core";
import {
  type LocalSale,
  readRemoteSale,
  readReversal,
  readSale,
  seesOtherDevices,
  unitDisplay,
} from "@sting/sync-core";
import { tx } from "@sting/texts";
import {
  AppText,
  Button,
  FONT,
  GroupedList,
  ListRow,
  Screen,
  StateView,
  ThemedText as Text,
} from "@sting/ui-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";

import { dayLabel, localDateSuspect, type RowSync } from "@/lib/invoices";
import { readShiftContext } from "@/lib/pos";
import { useSession } from "@/lib/session";
import { getStorage } from "@/lib/storage";

const T = "POS-09";
const LABEL: Record<RowSync, string> = {
  local: tx(T, "محفوظ محلياً"),
  pending: tx(T, "معلّق المزامنة"),
  synced: tx(T, "مؤكد خادمياً"),
  reversed: tx(T, "مؤكد خادمياً"),
};

type BankState = "" | "pending" | "matched" | "not_arrived";

interface Detail {
  readonly sale: LocalSale;
  readonly sync: RowSync;
  /** `pulled`: نسخة مسحوبة من جهاز آخر حين لا يُجيب الخادم — تُقرأ ولا تُردّ ولا تُطبع. */
  readonly source: "local" | "server" | "pulled";
  /** وضع التحويل وسبب الخصم من الخادم (S-07، S-15؛ 0005 §٢٩٦). */
  readonly bankState?: BankState;
  readonly bankReference?: string;
  readonly lostReason?: string;
  readonly discountReason?: string;
  /** فاتورة بلا عميل: تحويلها الذي «لم يصل» ناقص ما خُصم منه بالمرتجعات (0005 §٣٠٠). */
  readonly uncollected?: string;
}

interface ServerExtra {
  readonly sync_state?: "synced" | "reversed";
  readonly bank_state?: BankState;
  readonly bank_reference?: string;
  readonly discount_reason?: string;
  readonly uncollected_minor?: string;
  readonly payments?: readonly { readonly method: string; readonly not_arrived_reason?: string }[];
}

const extra = (b: ServerExtra) => ({
  bankState: b.bank_state ?? "",
  bankReference: b.bank_reference ?? "",
  discountReason: b.discount_reason ?? "",
  uncollected: b.uncollected_minor ?? "0",
  lostReason: b.payments?.find((p) => p.method === "bank")?.not_arrived_reason ?? "",
});

const BANK_LABEL: Record<Exclude<BankState, "">, string> = {
  pending: tx(T, "ينتظر المطابقة"),
  matched: tx(T, "مطابق"),
  not_arrived: tx(T, "لم يصل"),
};

function M({ children }: { children: string }) {
  return <Text style={{ fontFamily: FONT.monoMedium, writingDirection: "ltr" }}>{children}</Text>;
}

/**
 * POS-09 (تفاصيل) — الفاتورة بسطورها ودفعاتها ووضع مزامنتها وجودة تاريخها. المحلي يُقرأ فوراً؛ فاتورة جهاز
 * آخر تحتاج اتصالاً بسبب معلن. إعادة الطباعة نسخة عبر POS-08، والمرتجع الكلي أو الجزئي POS-10.
 */
export default function InvoiceDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { api } = useSession();
  const [detail, setDetail] = useState<Detail | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void (async () => {
      const storage = await getStorage();
      const local = await readSale(storage, id);
      if (local) {
        const op = await storage.read((t) => t.getOperation(local.operation_id));
        const st = op?.state ?? "local";
        const confirmed = (await readReversal(storage, id)) ? "reversed" : "synced";
        setDetail({
          sale: local,
          sync: st === "synced" ? confirmed : st === "pending" ? "pending" : "local",
          source: "local",
        });
        // المحلي أولاً، ثم يُسأل الخادم عن العكس: فاتورة ألغاها مستند عكسي لا تُعرض للمرتجع (S-06)
        if (st !== "synced") return;
        try {
          const { data, response } = await api.GET("/api/sales/{sale_id}", {
            params: { path: { sale_id: id } },
          });
          const body = data as unknown as ServerExtra | undefined;
          if (response.ok && body)
            setDetail({
              sale: local,
              sync: body.sync_state === "reversed" ? "reversed" : "synced",
              source: "local",
              ...extra(body),
            });
        } catch {
          // بلا جواب يبقى المحلي كما هو
        }
        return;
      }
      const pulled = async (): Promise<Detail | null> => {
        if (
          !seesOtherDevices(
            (await readShiftContext(storage, { deviceId: null, userId: null }))?.roleCode,
          )
        )
          return null;
        const r = await readRemoteSale(storage, id);
        return r
          ? { sale: r.sale, sync: r.reversal ? "reversed" : "synced", source: "pulled" }
          : null;
      };
      try {
        const { data, response } = await api.GET("/api/sales/{sale_id}", {
          params: { path: { sale_id: id } },
        });
        const body = data as unknown as (LocalSale & ServerExtra) | undefined;
        if (!response.ok || !body) {
          setFailed(true);
          // رفض الخادم (نطاق الكاشير، فاتورة غير موجودة) جواب — لا يُستبدل بالمسحوب
          return setDetail(response.status >= 500 ? await pulled() : null);
        }
        setDetail({
          sale: body,
          sync: body.sync_state ?? "synced",
          source: "server",
          ...extra(body),
        });
      } catch {
        setFailed(true);
        setDetail(await pulled());
      }
    })();
  }, [api, id]);

  if (detail === undefined)
    return (
      <Screen screenId={T} state="loading" title={tx(T, "الفاتورة")}>
        {null}
      </Screen>
    );
  if (detail === null)
    return (
      <Screen screenId={T} state="offline" title={tx(T, "الفاتورة")}>
        <StateView state="offline" title={tx(T, "الفاتورة لم تصل الخادم بعد")}>
          <AppText variant="secondary">
            {failed
              ? tx(T, "المجاميع من آخر مطابقة. تعذّر جلب الفاتورة من الخادم.")
              : tx(T, "هذه الفاتورة ليست على هذا الجهاز — تحتاج اتصالاً لعرضها.")}
          </AppText>
        </StateView>
      </Screen>
    );

  const { sale: s, sync } = detail;
  const d = dayLabel(s.occurred_at);
  return (
    <Screen
      screenId={T}
      state={sync === "local" ? "saved_local" : sync === "pending" ? "pending_sync" : "ready"}
      title={`${tx(T, "الفاتورة")} ${s.invoice_number}`}
    >
      <GroupedList>
        <ListRow title={tx(T, "الإجمالي")} trailing={<M>{formatMinorShort(s.total_minor)}</M>} />
        <ListRow title={tx(T, "المزامنة")} trailing={<AppText>{LABEL[sync]}</AppText>} />
        <ListRow
          title={tx(T, "الرقم والوقت")}
          trailing={
            <AppText>
              {d.word ?? d.n} <M>{hhmm(s.occurred_at)}</M>
            </AppText>
          }
        />
        <ListRow
          title={tx(T, "العميل")}
          trailing={<AppText>{s.party_name || tx(T, "نقدي")}</AppText>}
        />
        <ListRow title={tx(T, "نقداً")} trailing={<M>{formatMinorShort(s.cash_minor)}</M>} />
        <ListRow title={tx(T, "تحويل")} trailing={<M>{formatMinorShort(s.bank_minor)}</M>} />
        <ListRow title={tx(T, "آجل")} trailing={<M>{formatMinorShort(s.credit_minor)}</M>} />
        {BigInt(s.discount_minor || "0") > 0n ? (
          <ListRow
            title={tx(T, "خصم")}
            subtitle={detail.discountReason || undefined}
            trailing={<M>{`−${formatMinorShort(s.discount_minor)}`}</M>}
          />
        ) : null}
        {BigInt(s.bank_minor || "0") > 0n ? (
          <ListRow
            title={tx(T, "تحويل بنكي · المرجع")}
            subtitle={
              detail.bankState
                ? [
                    BANK_LABEL[detail.bankState],
                    detail.bankState === "not_arrived" ? detail.lostReason : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : undefined
            }
            trailing={<M>{detail.bankReference || s.bank_reference || "—"}</M>}
          />
        ) : null}
        {BigInt(detail.uncollected || "0") > 0n ? (
          <ListRow
            title={tx(T, "غير محصَّل")}
            trailing={<M>{formatMinorShort(detail.uncollected ?? "0")}</M>}
          />
        ) : null}
        {detail.source !== "server" && localDateSuspect(s) ? (
          <ListRow title={tx(T, "تاريخ مشكوك فيه")} trailing={<M>{s.business_date}</M>} />
        ) : null}
        <ListRow title={tx(T, "المنفّذ")} trailing={<AppText>{s.user_name}</AppText>} last />
      </GroupedList>

      <GroupedList title={tx(T, "سطور الفاتورة")}>
        {s.lines.map((l, i) => (
          <ListRow
            key={l.id}
            title={l.item_name}
            subtitle={`${formatQty(l.qty_milli, l.decimal_places as 0 | 1 | 2 | 3)} ${unitDisplay(l.unit_code)} × ${formatMinorShort(l.unit_price_minor)}`}
            trailing={<M>{formatMinorShort(l.line_total_minor)}</M>}
            last={i === s.lines.length - 1}
          />
        ))}
      </GroupedList>

      {detail.source !== "pulled" ? (
        <Button
          label={tx(T, "إعادة طباعة نسخة")}
          variant="secondary"
          onPress={() => router.push({ pathname: "/pos/receipt/[id]", params: { id: s.id } })}
        />
      ) : null}
      {sync !== "reversed" && detail.source !== "pulled" ? (
        <Button
          label={tx(T, "مرتجع كلي أو جزئي")}
          variant="secondary"
          onPress={() =>
            router.push({ pathname: "/pos/invoices/[id]/return", params: { id: s.id } })
          }
        />
      ) : null}
    </Screen>
  );
}
