export { createApiClient, PUBLIC_PATHS, type ApiClientOptions } from "./api";
export {
  agoParts,
  dayMonth,
  formatMinor,
  formatMinorShort,
  formatQty,
  hhmm,
  latinDigits,
  minorToInput,
  moneyInputToMinor,
  MONTHS_AR,
  parseMoneyInput,
  planLines,
  pounds,
  type PlanLike,
} from "./format";
export {
  isEmailLike,
  isValidDemoWhatsapp,
  normalizeContactPhone,
  PASSWORD_MIN,
} from "./validation";
export { API_ERROR_CODES, API_ERRORS_BY_OPERATION, type ApiErrorCode } from "./errors.generated";
export { NAV_GROUPS, NAV_ITEMS, type NavItem } from "./nav";
export {
  checkReach,
  countPending,
  createPushTransport,
  LAST_PUSH_META,
  type LastPush,
  needsDeviceSession,
  pullPending,
  pushPending,
  type PushDeps,
  type ReachStatus,
  readHalted,
  readLastOk,
  readLastPush,
  reconcileNow,
} from "./sync";
export type {
  Attention,
  CountValue,
  Decision,
  HomeSummary,
  Kpi,
  MoneyValue,
  Notice,
  SearchResponse,
  SearchResult,
  Task,
} from "./home-types";
export {
  ACTIVE_DATABASE_KEY,
  activateTenantDatabase,
  activeDatabase,
  databaseOf,
  type KeyValueStore,
  LEGACY_DATABASE,
  legacyInspected,
  recordLegacyOwner,
  releaseDatabase,
  TENANT_LOCAL_PREFIXES,
  tenantsWithDatabase,
} from "./tenant-storage";
export {
  orderQty,
  type PurchaseOrderDoc,
  purchaseOrderShareText,
  whatsappShareUrl,
} from "./purchase-order";
export {
  clientErrorReport,
  type ClientErrorReport,
  maskPath,
  sendClientError,
} from "./client-error";
