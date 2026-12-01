import type { StateCode } from "@sting/design";
import { tx } from "@sting/texts";
import { AppText, Button, Screen, SPACE, StateView } from "@sting/ui-native";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { SelectField } from "@/components/catalog/select-field";
import { Head, Lead, Notice } from "@/components/purchasing/parts";
import { useSession } from "@/lib/session";

const T = "PUR-07";
type State = Extract<
  StateCode,
  "loading" | "ready" | "empty" | "offline" | "server_error" | "permission_denied" | "saving"
>;

/**
 * PUR-07 — «مستند شراء مباشر» (نظير `direct-new-client.tsx`؛ I-15، د-٧، 0005 §٣٠٤): يُختار المورد
 * فتُنشأ مسوّدة بلا أمر ولا استلام، والأصناف والأسعار تُضاف في PUR-03. للمالك والمحاسب. أونلاين.
 */
export function DirectNewScreen() {
  const router = useRouter();
  const { api } = useSession();
  const [suppliers, setSuppliers] = useState<{ id: string; name: string }[] | null>(null);
  const [supplier, setSupplier] = useState("");
  const [denied, setDenied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const { data, response } = await api.GET("/api/inventory/purchasing/orders", {
          params: { query: { scope: "open" } },
        });
        const body = data as unknown as
          { suppliers: { id: string; name: string }[]; can_create: boolean } | undefined;
        if (response.status === 403 || (body && !body.can_create)) return setDenied(true);
        if (!response.ok || !body) return setFailed(true);
        setSuppliers(body.suppliers);
        setSupplier((cur) => cur || body.suppliers[0]?.id || "");
      } catch {
        setOffline(true);
      }
    })();
  }, [api]);

  const start = async () => {
    if (!supplier || busy) return;
    setBusy(true);
    try {
      const { data, response } = await api.POST("/api/inventory/purchasing/documents", {
        body: { supplier_id: supplier } as never,
      });
      const body = data as unknown as { document: { id: string } } | undefined;
      if (response.ok && body)
        router.push({ pathname: "/purchasing/documents/[id]", params: { id: body.document.id } });
      else if (response.status === 403) setDenied(true);
      else setFailed(true);
    } catch {
      setOffline(true);
    } finally {
      setBusy(false);
    }
  };

  const state: State = denied
    ? "permission_denied"
    : offline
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
    <Screen screenId={T} state={state} title={tx(T, "المشتريات")}>
      <Head
        title={tx(T, "مستند شراء مباشر")}
        hint={tx(
          T,
          "فاتورة من بائع جملة بلا أمر: المورد والأصناف والأسعار. الاعتماد يُدخل المخزون ويرفع ذمّة المورد.",
        )}
      />
      {state === "permission_denied" ? (
        <Notice state="permission_denied" title={tx(T, "الاعتماد للمالك والمحاسب")}>
          <Lead>{tx(T, "الاعتماد توقيع على مبلغ — أمين المخزن يستلم ولا يعتمد.")}</Lead>
        </Notice>
      ) : null}
      {state === "offline" ? (
        <StateView state="offline" title={tx(T, "بلا اتصال")}>
          <AppText variant="secondary">{tx(T, "يحتاج اتصالاً")}</AppText>
        </StateView>
      ) : null}
      {state === "server_error" ? (
        <StateView state="server_error" title={tx(T, "تعذّر التحميل. أعد المحاولة.")}>
          {null}
        </StateView>
      ) : null}
      {state === "loading" ? (
        <StateView state="loading" title={tx(T, "جارٍ التحميل")}>
          {null}
        </StateView>
      ) : null}
      {state === "empty" ? (
        <StateView state="empty" title={tx(T, "لا موردين")}>
          <Button
            label={tx(T, "مورد جديد")}
            variant="secondary"
            onPress={() => router.push("/parties/new-supplier")}
          />
        </StateView>
      ) : null}
      {suppliers && suppliers.length > 0 && !denied ? (
        <View style={{ gap: SPACE["2"] }}>
          <SelectField
            label={tx(T, "المورد")}
            value={supplier}
            onChange={setSupplier}
            options={suppliers.map((s) => ({ value: s.id, label: s.name }))}
          />
          <Button
            label={tx(T, "ابدأ المستند")}
            financial
            loading={busy}
            disabledReason={!supplier ? tx(T, "اختر المورد") : undefined}
            onPress={() => void start()}
          />
          <Button
            label={tx(T, "مورد جديد")}
            variant="quiet"
            onPress={() => router.push("/parties/new-supplier")}
          />
          <Button
            label={tx(T, "أوامر الشراء")}
            variant="quiet"
            onPress={() => router.push("/purchasing/orders")}
          />
        </View>
      ) : null}
    </Screen>
  );
}
