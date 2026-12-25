/**
 * 历史页视图切换与位置记忆（纯函数，便于单测）。
 *
 * 视图：长河（默认）/ 星图（第二期星图视图）/ 树目录（旧脉络视图）。
 * 只读解析 URL hash（`#history?period=period-tang&view=river`），
 * 不改写 hash，避免与 App.tsx 现有页面级 hash 路由互相覆盖。
 */

export type HistoryView = "river" | "star" | "tree";

export const HISTORY_VIEW_KEY = "history-view";
export const HISTORY_PERIOD_KEY = "history-period";
export const HISTORY_STAR_INTRO_KEY = "history-star-intro-seen";
export const DEFAULT_HISTORY_VIEW: HistoryView = "river";
export const DEFAULT_HISTORY_PERIOD_ID = "period-tang";

export const HISTORY_VIEWS: readonly { id: HistoryView; label: string }[] = [
  { id: "river", label: "长河" },
  { id: "star", label: "星图" },
  { id: "tree", label: "树目录" },
];

export function isHistoryView(value: unknown): value is HistoryView {
  return value === "river" || value === "star" || value === "tree";
}

export function parseHistoryHash(hash: string): {
  period: string | null;
  view: HistoryView | null;
} {
  const raw = (hash ?? "").replace(/^#/, "");
  const queryStart = raw.indexOf("?");
  if (queryStart < 0) return { period: null, view: null };
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(raw.slice(queryStart + 1));
  } catch {
    return { period: null, view: null };
  }
  const period = params.get("period")?.trim() || null;
  const viewRaw = params.get("view")?.trim().toLowerCase() ?? "";
  return {
    period,
    view: isHistoryView(viewRaw) ? viewRaw : null,
  };
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredView(storage: StorageLike | null = defaultStorage()): HistoryView {
  try {
    const value = storage?.getItem(HISTORY_VIEW_KEY);
    return isHistoryView(value) ? value : DEFAULT_HISTORY_VIEW;
  } catch {
    return DEFAULT_HISTORY_VIEW;
  }
}

export function readStoredPeriod(
  storage: StorageLike | null = defaultStorage(),
): string | null {
  try {
    const value = storage?.getItem(HISTORY_PERIOD_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function persistView(
  view: HistoryView,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(HISTORY_VIEW_KEY, view);
  } catch {
    // 隐私模式或存储被禁用时静默降级为仅当前会话生效。
  }
}

export function persistPeriod(
  periodId: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    if (periodId) storage?.setItem(HISTORY_PERIOD_KEY, periodId);
  } catch {
    // 同上：存储不可用不影响浏览。
  }
}

export function readStarIntroSeen(
  storage: StorageLike | null = defaultStorage(),
): boolean {
  try {
    const value = storage?.getItem(HISTORY_STAR_INTRO_KEY)?.trim().toLowerCase();
    return value === "1" || value === "true";
  } catch {
    return false;
  }
}

export function persistStarIntroSeen(
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(HISTORY_STAR_INTRO_KEY, "1");
  } catch {
    // 隐私模式或存储被禁用时静默降级。
  }
}

/**
 * 初始状态解析：
 * 1. hash 明确指定 view 时以 hash 为准，不触发首次星图开场；
 * 2. 未见过星图开场且无 hash view 时，首次默认星图（由调用方写入标记）；
 * 3. 之后按既有记忆，最后默认长河。
 */
export function resolveInitialHistoryState(
  hash: string,
  storage: StorageLike | null = defaultStorage(),
): { view: HistoryView; periodId: string; starIntroPending: boolean } {
  const parsed = parseHistoryHash(hash);
  const periodId = parsed.period ?? readStoredPeriod(storage) ?? "";
  if (parsed.view) {
    return { view: parsed.view, periodId, starIntroPending: false };
  }
  if (!readStarIntroSeen(storage)) {
    return { view: "star", periodId, starIntroPending: true };
  }
  return {
    view: readStoredView(storage),
    periodId,
    starIntroPending: false,
  };
}

/** 把记忆/深链/缺省值解析为当前时期；未知 id 回退默认（唐）或首个时期。 */
export function resolveSelectedPeriodId(
  periods: readonly { id: string }[],
  requestedId: string | null | undefined,
): string {
  if (!periods.length) return requestedId?.trim() ?? "";
  const requested = requestedId?.trim();
  if (requested && periods.some((period) => period.id === requested)) {
    return requested;
  }
  if (periods.some((period) => period.id === DEFAULT_HISTORY_PERIOD_ID)) {
    return DEFAULT_HISTORY_PERIOD_ID;
  }
  return periods[0].id;
}
