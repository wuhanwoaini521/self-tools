import { describe, expect, it } from "vitest";
import {
  HISTORY_PERIOD_KEY,
  HISTORY_STAR_INTRO_KEY,
  HISTORY_VIEW_KEY,
  parseHistoryHash,
  persistPeriod,
  persistStarIntroSeen,
  persistView,
  readStarIntroSeen,
  readStoredPeriod,
  readStoredView,
  resolveInitialHistoryState,
  resolveSelectedPeriodId,
} from "./historyViewState";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

describe("parseHistoryHash", () => {
  it("解析 period 与 view，支持 #history?... 形式", () => {
    expect(parseHistoryHash("#history?period=period-tang&view=river")).toEqual({
      period: "period-tang",
      view: "river",
    });
    expect(parseHistoryHash("#history?view=tree")).toEqual({
      period: null,
      view: "tree",
    });
    expect(parseHistoryHash("#history?period=period-qin&view=star")).toEqual({
      period: "period-qin",
      view: "star",
    });
  });

  it("无参数、无问号与未知 view 安全降级", () => {
    expect(parseHistoryHash("#history")).toEqual({ period: null, view: null });
    expect(parseHistoryHash("#history?period=&view=unknown")).toEqual({
      period: null,
      view: null,
    });
    expect(parseHistoryHash("")).toEqual({ period: null, view: null });
  });
});

describe("localStorage 记忆", () => {
  it("默认长河，读写视图与时期", () => {
    const storage = memoryStorage();
    expect(readStoredView(storage)).toBe("river");
    persistView("tree", storage);
    expect(storage.data.get(HISTORY_VIEW_KEY)).toBe("tree");
    expect(readStoredView(storage)).toBe("tree");
    expect(readStoredPeriod(storage)).toBeNull();
    persistPeriod("period-tang", storage);
    expect(storage.data.get(HISTORY_PERIOD_KEY)).toBe("period-tang");
    expect(readStoredPeriod(storage)).toBe("period-tang");
  });

  it("非法存储值回退默认，不抛错", () => {
    const storage = memoryStorage({
      [HISTORY_VIEW_KEY]: "bogus",
      [HISTORY_PERIOD_KEY]: "  ",
    });
    expect(readStoredView(storage)).toBe("river");
    expect(readStoredPeriod(storage)).toBeNull();
  });

  it("初始状态：首次默认星图，标记后按记忆，hash view 始终优先", () => {
    const fresh = memoryStorage({
      [HISTORY_PERIOD_KEY]: "period-qin",
    });
    expect(resolveInitialHistoryState("#history", fresh)).toEqual({
      view: "star",
      periodId: "period-qin",
      starIntroPending: true,
    });
    expect(fresh.data.get(HISTORY_STAR_INTRO_KEY)).toBeUndefined();

    // 写入标记后回到既有记忆逻辑；没有记忆时默认长河。
    persistStarIntroSeen(fresh);
    expect(fresh.data.get(HISTORY_STAR_INTRO_KEY)).toBe("1");
    expect(readStarIntroSeen(fresh)).toBe(true);
    expect(resolveInitialHistoryState("#history", fresh)).toEqual({
      view: "river",
      periodId: "period-qin",
      starIntroPending: false,
    });

    const returning = memoryStorage({
      [HISTORY_VIEW_KEY]: "tree",
      [HISTORY_PERIOD_KEY]: "period-qin",
      [HISTORY_STAR_INTRO_KEY]: "1",
    });
    expect(resolveInitialHistoryState("#history", returning)).toEqual({
      view: "tree",
      periodId: "period-qin",
      starIntroPending: false,
    });

    // hash 明确指定 view 时以 hash 为准，且不消耗首次开场标记。
    const deepLink = memoryStorage();
    expect(
      resolveInitialHistoryState("#history?view=river", deepLink),
    ).toEqual({
      view: "river",
      periodId: "",
      starIntroPending: false,
    });
    expect(deepLink.data.get(HISTORY_STAR_INTRO_KEY)).toBeUndefined();
    expect(
      resolveInitialHistoryState("#history?period=period-ming&view=tree", returning),
    ).toEqual({
      view: "tree",
      periodId: "period-ming",
      starIntroPending: false,
    });
    expect(
      resolveInitialHistoryState("#history?period=period-ming", memoryStorage()),
    ).toEqual({
      view: "star",
      periodId: "period-ming",
      starIntroPending: true,
    });
  });
});

describe("resolveSelectedPeriodId", () => {
  const periods = [
    { id: "period-antiquity" },
    { id: "period-tang" },
    { id: "period-qin" },
  ];

  it("有效请求保持原样", () => {
    expect(resolveSelectedPeriodId(periods, "period-qin")).toBe("period-qin");
  });

  it("缺失或未知请求默认落到唐，再兜底首个时期", () => {
    expect(resolveSelectedPeriodId(periods, "")).toBe("period-tang");
    expect(resolveSelectedPeriodId(periods, "period-unknown")).toBe(
      "period-tang",
    );
    expect(
      resolveSelectedPeriodId([{ id: "period-antiquity" }], "period-unknown"),
    ).toBe("period-antiquity");
    expect(resolveSelectedPeriodId([], "period-x")).toBe("period-x");
  });
});
