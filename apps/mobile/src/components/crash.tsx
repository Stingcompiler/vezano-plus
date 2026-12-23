import { clientErrorReport, sendClientError } from "@sting/app-core";
import { mtx } from "@sting/texts";
import { Button, StateView } from "@sting/ui-native";
import Constants from "expo-constants";
import { type ErrorBoundaryProps, usePathname } from "expo-router";
import { useEffect } from "react";
import { SafeAreaView } from "react-native-safe-area-context";

import { API_URL } from "@/lib/session";

/** شاشة سقطت أثناء الرسم (مراجعة 2026-12-23 م٢٢): كان التطبيق يُغلق أو يبيضّ بلا مخرج ولا بلاغ. */
export function Crash({ error, retry }: ErrorBoundaryProps) {
  const path = usePathname();
  useEffect(() => {
    sendClientError(
      API_URL,
      clientErrorReport(error, {
        app: "mobile",
        version: Constants.expoConfig?.version ?? "dev",
        path,
      }),
    );
  }, [error, path]);
  return (
    <SafeAreaView style={{ flex: 1, padding: 16, justifyContent: "center" }}>
      <StateView state="server_error" title={mtx("msLoadFailed")}>
        <Button label={mtx("mdRetry")} onPress={() => void retry()} />
      </StateView>
    </SafeAreaView>
  );
}
