import { formatMinorShort } from "@sting/app-core";
import { bankReferenceUsed } from "@sting/sync-core";
import { tx } from "@sting/texts";
import {
  AppText,
  Button,
  FONT,
  GroupedList,
  ListRow,
  Screen,
  SPACE,
  TextField,
  ThemedText as Text,
  StateView,
} from "@sting/ui-native";
import { useState } from "react";

import { PayMethods, SaleDone } from "@/components/sale-parts";
import { useSale } from "@/lib/pos";
import { getStorage } from "@/lib/storage";

const T = "POS-14";
/** أطول مرجع يقبله الخادم (`sync/kinds.py::BANK_REFERENCE_MAX`). */
const BANK_REFERENCE_MAX = 120;

function M({ children }: { children: string }) {
  return <Text style={{ fontFamily: FONT.monoSemiBold, writingDirection: "ltr" }}>{children}</Text>;
}

/**
 * POS-14 — الدفع بتحويل (S-07؛ 0005 §٢٩٦)، نظير الويب: الإجمالي كله تحويل بمرجع لازم، يُفحص على
 * الجهاز (لا يُستهلك مرتين) ثم في الخادم. خارج الدرج، ويدخل «تحويلات تنتظر المطابقة» حتى يطابقه المالك.
 */
export default function PayBank() {
  const sale = useSale();
  const { draft, party, totals, phase, push } = sale;
  const [reference, setReference] = useState("");
  const [touched, setTouched] = useState(false);
  const [refUsed, setRefUsed] = useState(false);

  const total = totals.totalMinor;
  const ref = reference.trim();
  const blocked = !ref || refUsed;

  const state =
    phase === "saving"
      ? "saving"
      : phase === "saved"
        ? push === "failed"
          ? "server_error"
          : push === "synced"
            ? "success"
            : "saved_local"
        : touched && blocked
          ? "validation_error"
          : "ready";

  const commit = async () => {
    setTouched(true);
    if (!draft || blocked || phase !== "idle") return;
    if (await bankReferenceUsed(await getStorage(), ref)) {
      setRefUsed(true);
      return;
    }
    const saved = await sale.save(draft.lines, [
      { method: "bank", amountMinor: total.toString(), reference: ref },
    ]);
    if (!saved) return;
    await sale.pushAfterSave();
  };

  if (phase === "saved" && sale.sale)
    return (
      <Screen screenId={T} state={state} title={tx(T, "الدفع بتحويل")}>
        <SaleDone sale={sale.sale} push={push} />
        <GroupedList>
          <ListRow
            title={tx(T, "تحويل بنكي · المرجع")}
            trailing={<M>{sale.sale.bank_reference ?? ""}</M>}
            last
          />
        </GroupedList>
        <AppText variant="note" muted style={{ marginVertical: SPACE["2"] }}>
          {tx(
            T,
            "التحويل خارج الدرج. يظهر في «تحويلات تنتظر المطابقة» حتى يطابقه المالك من كشف البنك.",
          )}
        </AppText>
      </Screen>
    );

  return (
    <Screen screenId={T} state={state} title={tx(T, "الدفع بتحويل")}>
      <PayMethods current="bank" />
      <GroupedList>
        <ListRow
          title={tx(T, "الإجمالي")}
          trailing={<M>{formatMinorShort(total.toString())}</M>}
          last
        />
      </GroupedList>
      <TextField
        label={tx(T, "مرجع التحويل")}
        hint={tx(T, "رقم العملية كما في إشعار التحويل")}
        value={reference}
        onChangeText={(v) => {
          setReference(v);
          setRefUsed(false);
        }}
        onBlur={() => setTouched(true)}
        maxLength={BANK_REFERENCE_MAX}
        autoCapitalize="characters"
        error={
          refUsed
            ? tx(T, "مرجع تحويل لا يُستهلك مرتين")
            : touched && !ref
              ? tx(T, "اكتب مرجع التحويل.")
              : undefined
        }
        mono
        required
      />
      <AppText variant="note" muted style={{ marginVertical: SPACE["2"] }}>
        {tx(
          T,
          "التحويل خارج الدرج. يظهر في «تحويلات تنتظر المطابقة» حتى يطابقه المالك من كشف البنك.",
        )}
      </AppText>
      <AppText variant="note" muted style={{ marginBottom: SPACE["2"] }}>
        {party
          ? `${tx(T, "العميل")} ${party.name} ${tx(T, "· إن لم يصل التحويل يُضاف المبلغ إلى ذمّته.")}`
          : tx(T, "بلا عميل مسمّى: إن لم يصل التحويل يبقى المبلغ غير محصَّل.")}
      </AppText>
      {sale.saveError ? (
        <StateView state="server_error" title={tx(T, "لم يُحفظ البيع")}>
          <AppText variant="secondary">{tx(T, "تعذّر الحفظ. أعد المحاولة.")}</AppText>
        </StateView>
      ) : null}
      <Button
        label={`${tx(T, "حفظ البيع —")} ${formatMinorShort(total.toString())} ${tx(T, "ج.س")}`}
        financial
        loading={phase === "saving"}
        disabledReason={
          !draft?.lines.length
            ? tx(T, "السلة فارغة")
            : !ref
              ? tx(T, "اكتب مرجع التحويل.")
              : undefined
        }
        onPress={() => void commit()}
      />
    </Screen>
  );
}
