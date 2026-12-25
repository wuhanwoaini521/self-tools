import { describe, expect, it } from "vitest";
import {
  PERIOD_ONE_LINERS,
  RIVER_ANTIQUITY_WIDTH,
  RIVER_HW_MAX,
  RIVER_HW_MIN,
  RIVER_MAIN_PERIOD_IDS,
  RIVER_MIN_WIDTH,
  RIVER_OVERVIEW_CONTROL_POINTS,
  RIVER_PARALLEL_GROUPS,
  buildRiverBranchPath,
  buildRiverOverview,
  buildRiverStoryBranch,
  clampLabelAngle,
  createRiverGeometry,
  createRiverZoom,
  layoutRiverZoomCards,
  formatYear,
  formatYearRange,
  layoutRiverLabels,
  layoutRiverZoomEventLabels,
  normalizeRelationDirection,
  partitionRiverPeriods,
  relationTier,
  riverHalfWidth,
  riverZoomT,
  riverZoomYearAt,
  riverSegmentWidths,
  splitDenseStage,
  truncateRiverZoomLabel,
} from "./river";
import type { SemanticPeriod, SemanticPeriodEvent } from "./semanticTypes";

const PERIOD_IDS = [
  "period-antiquity",
  "period-xia",
  "period-shang",
  "period-western-zhou",
  "period-spring-autumn",
  "period-warring-states",
  "period-qin",
  "period-western-han",
  "period-xin",
  "period-eastern-han",
  "period-late-eastern-han",
  "period-three-kingdoms",
  "period-western-jin",
  "period-sixteen-kingdoms",
  "period-eastern-jin",
  "period-northern-southern",
  "period-sui",
  "period-tang",
  "period-five-dynasties-ten-kingdoms",
  "period-song-liao-jin",
  "period-liao",
  "period-northern-song",
  "period-western-xia",
  "period-jin",
  "period-southern-song",
  "period-yuan",
  "period-ming",
  "period-qing",
  "period-late-qing",
  "period-modern",
  "period-republic",
];

function period(
  id: string,
  start: number | null,
  end: number | null,
): SemanticPeriod {
  return {
    id,
    name_zh_cn: id,
    start_year: start,
    end_year: end,
  };
}

const PERIODS: SemanticPeriod[] = [
  period("period-antiquity", null, -2070),
  period("period-xia", -2070, -1600),
  period("period-shang", -1600, -1046),
  period("period-western-zhou", -1046, -771),
  period("period-spring-autumn", -770, -476),
  period("period-warring-states", -475, -221),
  period("period-qin", -221, -207),
  period("period-western-han", -206, 8),
  period("period-xin", 9, 23),
  period("period-eastern-han", 25, 220),
  period("period-late-eastern-han", 184, 220),
  period("period-three-kingdoms", 220, 280),
  period("period-western-jin", 265, 316),
  period("period-sixteen-kingdoms", 304, 439),
  period("period-eastern-jin", 317, 420),
  period("period-northern-southern", 420, 589),
  period("period-sui", 581, 618),
  period("period-tang", 618, 907),
  period("period-five-dynasties-ten-kingdoms", 907, 960),
  period("period-song-liao-jin", 907, 1279),
  period("period-liao", 916, 1125),
  period("period-northern-song", 960, 1127),
  period("period-western-xia", 1038, 1227),
  period("period-jin", 1115, 1234),
  period("period-southern-song", 1127, 1279),
  period("period-yuan", 1271, 1368),
  period("period-ming", 1368, 1644),
  period("period-qing", 1644, 1912),
  period("period-late-qing", 1840, 1911),
  period("period-modern", 1840, 1949),
  period("period-republic", 1912, 1949),
];

function event(id: string, start: number): SemanticPeriodEvent {
  return {
    id,
    name_zh_cn: id,
    start_year: start,
    end_year: start,
    people_count: 0,
    relation_count: 0,
    evidence_count: 0,
  };
}

describe("年代格式", () => {
  it("负数、正数与未知年份都转成人话", () => {
    expect(formatYear(-2070)).toBe("公元前2070年");
    expect(formatYear(618)).toBe("618年");
    expect(formatYear(0)).toBe("年代不详");
    expect(formatYear(null)).toBe("年代不详");
    expect(formatYear(undefined)).toBe("年代不详");
  });

  it("approximate 时加「约」，未知年份不硬加", () => {
    expect(formatYear(-221, { approximate: true })).toBe("约公元前221年");
    expect(formatYear(618, { approximate: true })).toBe("约618年");
    expect(formatYear(null, { approximate: true })).toBe("年代不详");
  });

  it("年代区间处理同公元、同公元前与跨公元", () => {
    expect(formatYearRange(-2070, -1600, true)).toBe(
      "约公元前2070—公元前1600年",
    );
    expect(formatYearRange(618, 907)).toBe("618—907年");
    expect(formatYearRange(-206, 8)).toBe("公元前206—公元8年");
  });

  it("同年只显一年，缺失端省略，两端皆缺返回年代不详", () => {
    expect(formatYearRange(618, 618)).toBe("618年");
    expect(formatYearRange(-221, -221, true)).toBe("约公元前221年");
    expect(formatYearRange(-221, null)).toBe("公元前221年");
    expect(formatYearRange(null, -2070)).toBe("公元前2070年");
    expect(formatYearRange(null, undefined)).toBe("年代不详");
  });
});

describe("关系动词收敛", () => {
  it("因果、帮忙、时间、归属分别落到对应档位", () => {
    expect(relationTier("leads_to")).toEqual({
      tier: "caused",
      label: "导致了",
    });
    expect(relationTier("causes")).toEqual({ tier: "caused", label: "导致了" });
    expect(relationTier("contributes_to")).toEqual({
      tier: "helped",
      label: "帮了忙",
    });
    expect(relationTier("precedes")).toEqual({
      tier: "before",
      label: "时间在前",
    });
    expect(relationTier("follows")).toEqual({
      tier: "before",
      label: "时间在前",
    });
    expect(relationTier("part_of")).toEqual({
      tier: "belongs",
      label: "属于",
    });
  });

  it("未知动词按「时间在前」兜底", () => {
    expect(relationTier("related_to")).toEqual({
      tier: "before",
      label: "时间在前",
    });
    expect(relationTier("")).toEqual({ tier: "before", label: "时间在前" });
  });
});

describe("关系方向归一", () => {
  it("follows 的 source 是后发生方，归一后翻转", () => {
    const years = new Map<string, number | null>([
      ["earlier", 50],
      ["later", 100],
    ]);
    const result = normalizeRelationDirection(
      {
        relation_type: "follows",
        source_event_id: "later",
        target_event_id: "earlier",
      },
      years,
    );
    expect(result.fromId).toBe("earlier");
    expect(result.toId).toBe("later");
    expect(result.tier).toBe("before");
    expect(result.label).toBe("时间在前");
  });

  it("leads_to 方向本来就是原因在前，不翻转", () => {
    const years: Record<string, number | null> = {
      cause: 50,
      effect: 100,
    };
    const result = normalizeRelationDirection(
      {
        relation_type: "leads_to",
        source_event_id: "cause",
        target_event_id: "effect",
      },
      years,
    );
    expect(result.fromId).toBe("cause");
    expect(result.toId).toBe("effect");
    expect(result.tier).toBe("caused");
  });

  it("年份与语义方向矛盾时以年份为准翻转，且不修改输入", () => {
    const relation = {
      relation_type: "leads_to",
      source_event_id: "late",
      target_event_id: "early",
    };
    const snapshot = { ...relation };
    const years = new Map<string, number | null>([
      ["late", 200],
      ["early", 100],
    ]);
    const result = normalizeRelationDirection(relation, years);
    expect(result.fromId).toBe("early");
    expect(result.toId).toBe("late");
    expect(result.tier).toBe("caused");
    expect(result.label).toBe("导致了");
    expect(relation).toEqual(snapshot);
  });

  it("part_of 不定向且不因年份翻转，始终保留 source → target", () => {
    const years = new Map<string, number | null>([
      ["child", 200],
      ["parent", 100],
    ]);
    const result = normalizeRelationDirection(
      {
        relation_type: "part_of",
        source_event_id: "child",
        target_event_id: "parent",
      },
      years,
    );
    expect(result.fromId).toBe("child");
    expect(result.toId).toBe("parent");
    expect(result.tier).toBe("belongs");
    expect(result.label).toBe("属于");
  });

  it("缺少年份时不臆测翻转", () => {
    const result = normalizeRelationDirection(
      {
        relation_type: "precedes",
        source_event_id: "a",
        target_event_id: "b",
      },
      new Map(),
    );
    expect(result.fromId).toBe("a");
    expect(result.toId).toBe("b");
  });
});

describe("河段宽度与平行分道", () => {
  const result = riverSegmentWidths(PERIODS);
  const byId = new Map(result.map((segment) => [segment.id, segment]));

  it("短朝代有最小宽度保底，上古给固定小宽", () => {
    const qin = byId.get("period-qin")!;
    const antiquity = byId.get("period-antiquity")!;
    expect(qin.widthFlex).toBeGreaterThanOrEqual(RIVER_MIN_WIDTH);
    expect(qin.widthFlex).toBe(RIVER_MIN_WIDTH);
    expect(antiquity.widthFlex).toBe(RIVER_ANTIQUITY_WIDTH);
    expect(antiquity.widthFlex).toBeLessThan(byId.get("period-xia")!.widthFlex);
  });

  it("唐比秦宽，但按 sqrt 压缩而非随年数线性增长", () => {
    const qin = byId.get("period-qin")!;
    const tang = byId.get("period-tang")!;
    expect(tang.widthFlex).toBeGreaterThan(qin.widthFlex);
    expect(tang.widthFlex).toBeCloseTo(Math.sqrt(907 - 618), 5);
    const linearRatio = (907 - 618) / (221 - 207);
    expect(tang.widthFlex / qin.widthFlex).toBeLessThan(linearRatio / 4);
  });

  it("31 段全部保留，输出与输入同序", () => {
    expect(result).toHaveLength(31);
    expect(result.map((segment) => segment.id)).toEqual(
      PERIODS.map((item) => item.id),
    );
    expect(result.map((segment) => segment.id).sort()).toEqual(
      [...PERIOD_IDS].sort(),
    );
  });

  it("宋辽金夏并立重叠组分到不同 lane", () => {
    const umbrella = byId.get("period-song-liao-jin")!;
    const liao = byId.get("period-liao")!;
    const northernSong = byId.get("period-northern-song")!;
    const westernXia = byId.get("period-western-xia")!;
    const jin = byId.get("period-jin")!;
    const southernSong = byId.get("period-southern-song")!;
    expect(
      new Set(
        [umbrella, liao, northernSong, westernXia, jin].map((item) => item.lane),
      ).size,
    ).toBe(5);
    expect(umbrella.isParallel).toBe(false);
    expect(liao.isParallel).toBe(true);
    expect(southernSong.lane).not.toBe(umbrella.lane);
    expect(southernSong.lane).not.toBe(jin.lane);
    expect(southernSong.lane).not.toBe(westernXia.lane);
  });

  it("其他并立/重叠时期也分到不同河道", () => {
    const overlapPairs: [string, string][] = [
      ["period-late-eastern-han", "period-eastern-han"],
      ["period-three-kingdoms", "period-western-jin"],
      ["period-sixteen-kingdoms", "period-eastern-jin"],
      ["period-northern-southern", "period-sui"],
      ["period-yuan", "period-southern-song"],
      ["period-late-qing", "period-qing"],
      ["period-modern", "period-republic"],
    ];
    for (const [leftId, rightId] of overlapPairs) {
      expect(byId.get(leftId)!.lane).not.toBe(byId.get(rightId)!.lane);
    }
  });

  it("主干道按时间顺序推进且互不重叠", () => {
    const main = result.filter((segment) => segment.lane === 0);
    expect(main.length).toBeGreaterThan(0);
    const sortedByStart = [...main].sort((left, right) => {
      const a = PERIODS.find((item) => item.id === left.id)!;
      const b = PERIODS.find((item) => item.id === right.id)!;
      const aStart = a.start_year ?? Number.NEGATIVE_INFINITY;
      const bStart = b.start_year ?? Number.NEGATIVE_INFINITY;
      return aStart - bStart;
    });
    expect(sortedByStart.map((segment) => segment.id)).toEqual(
      main.map((segment) => segment.id),
    );
    for (let index = 1; index < main.length; index += 1) {
      const previous = PERIODS.find((item) => item.id === main[index - 1].id)!;
      const current = PERIODS.find((item) => item.id === main[index].id)!;
      expect(previous.end_year ?? Number.NEGATIVE_INFINITY).toBeLessThanOrEqual(
        current.start_year ?? Number.NEGATIVE_INFINITY,
      );
    }
  });
});

describe("PERIOD_ONE_LINERS", () => {
  it("31 个 period id 全部有一句话定位", () => {
    expect(Object.keys(PERIOD_ONE_LINERS).sort()).toEqual(
      [...PERIOD_IDS].sort(),
    );
    for (const id of PERIOD_IDS) {
      const line = PERIOD_ONE_LINERS[id];
      expect(typeof line).toBe("string");
      expect(line.trim().length).toBeGreaterThan(0);
    }
  });

  it("示例文案保持准确克制", () => {
    expect(PERIOD_ONE_LINERS["period-tang"]).toBe("诗歌与长安的时代");
    expect(PERIOD_ONE_LINERS["period-xin"]).toBe("王莽建立的短命王朝");
    expect(PERIOD_ONE_LINERS["period-antiquity"]).toBe(
      "传说时代，还没有可靠年份",
    );
  });
});

describe("splitDenseStage", () => {
  it("空数组返回 []", () => {
    expect(splitDenseStage([])).toEqual([]);
  });

  it("33 个事件按默认 12 条切成 3 块，不丢不重且保持顺序", () => {
    const events = Array.from({ length: 33 }, (_, index) =>
      event(`event-${index + 1}`, 618 + index),
    );
    const chunks = splitDenseStage(events);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((chunk) => chunk.length)).toEqual([12, 12, 9]);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(12);
    }
    const flattened = chunks.flat().map((item) => item.id);
    expect(flattened).toEqual(events.map((item) => item.id));
    expect(new Set(flattened).size).toBe(33);
  });

  it("支持自定义 maxPerChunk 且不修改输入", () => {
    const events = Array.from({ length: 5 }, (_, index) =>
      event(`event-${index + 1}`, 700 + index),
    );
    const before = events.map((item) => item.id);
    const chunks = splitDenseStage(events, 2);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2, 2, 1]);
    expect(events.map((item) => item.id)).toEqual(before);
  });
});

/* ------------------------- 弯曲长河 v3 纯函数测试 ------------------------- */

const PERIOD_NAMES: Record<string, string> = {
  "period-antiquity": "上古",
  "period-xia": "夏",
  "period-shang": "商",
  "period-western-zhou": "西周",
  "period-spring-autumn": "春秋",
  "period-warring-states": "战国",
  "period-qin": "秦",
  "period-western-han": "西汉",
  "period-xin": "新",
  "period-eastern-han": "东汉",
  "period-late-eastern-han": "东汉末",
  "period-three-kingdoms": "三国",
  "period-western-jin": "西晋",
  "period-sixteen-kingdoms": "十六国",
  "period-eastern-jin": "东晋",
  "period-northern-southern": "南北朝",
  "period-sui": "隋",
  "period-tang": "唐",
  "period-five-dynasties-ten-kingdoms": "五代十国",
  "period-song-liao-jin": "宋辽金时期",
  "period-liao": "辽",
  "period-northern-song": "北宋",
  "period-western-xia": "西夏",
  "period-jin": "金",
  "period-southern-song": "南宋",
  "period-yuan": "元",
  "period-ming": "明",
  "period-qing": "清",
  "period-late-qing": "晚清",
  "period-modern": "近现代",
  "period-republic": "中华民国",
};

const PERIOD_EVENT_COUNTS: Record<string, number> = {
  "period-antiquity": 0,
  "period-xia": 4,
  "period-shang": 4,
  "period-western-zhou": 13,
  "period-spring-autumn": 24,
  "period-warring-states": 37,
  "period-qin": 14,
  "period-western-han": 45,
  "period-xin": 6,
  "period-eastern-han": 14,
  "period-late-eastern-han": 22,
  "period-three-kingdoms": 14,
  "period-western-jin": 12,
  "period-sixteen-kingdoms": 13,
  "period-eastern-jin": 8,
  "period-northern-southern": 25,
  "period-sui": 24,
  "period-tang": 60,
  "period-five-dynasties-ten-kingdoms": 15,
  "period-song-liao-jin": 10,
  "period-liao": 3,
  "period-northern-song": 24,
  "period-western-xia": 6,
  "period-jin": 6,
  "period-southern-song": 16,
  "period-yuan": 30,
  "period-ming": 54,
  "period-qing": 21,
  "period-late-qing": 40,
  "period-modern": 1,
  "period-republic": 53,
};

const RIVER_PERIODS: SemanticPeriod[] = PERIODS.map((item) => ({
  ...item,
  name_zh_cn: PERIOD_NAMES[item.id] ?? item.id,
  event_count: PERIOD_EVENT_COUNTS[item.id] ?? 0,
}));

function svgNumbers(path: string): number[] {
  return (path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

describe("弯曲长河：主干/并立划分", () => {
  it("31 个 period 全部分入主干或并立支流，不丢不重", () => {
    const partition = partitionRiverPeriods(RIVER_PERIODS);
    const parallelPeriods = partition.parallel.flatMap(
      (bucket) => bucket.periods,
    );
    const allIds = [...partition.main, ...parallelPeriods].map(
      (item) => item.id,
    );
    expect(allIds).toHaveLength(31);
    expect(new Set(allIds).size).toBe(31);
    expect([...allIds].sort()).toEqual([...PERIOD_IDS].sort());
  });

  it("主干按样张 id 顺序排列，共 22 段", () => {
    const partition = partitionRiverPeriods(RIVER_PERIODS);
    expect(partition.main.map((item) => item.id)).toEqual([
      ...RIVER_MAIN_PERIOD_IDS,
    ]);
    expect(partition.main).toHaveLength(22);
  });

  it("并立/浏览型时期归入四个支流分组", () => {
    const partition = partitionRiverPeriods(RIVER_PERIODS);
    expect(partition.parallel.map((bucket) => bucket.label)).toEqual([
      "东汉末",
      "东晋·十六国",
      "宋辽金·辽·西夏·金",
      "晚清·近现代",
    ]);
    const byGroup = new Map(
      partition.parallel.map((bucket) => [
        bucket.id,
        bucket.periods.map((item) => item.id),
      ]),
    );
    expect(byGroup.get("late-eastern-han")).toEqual([
      "period-late-eastern-han",
    ]);
    expect(byGroup.get("eastern-jin-sixteen-kingdoms")).toEqual([
      "period-sixteen-kingdoms",
      "period-eastern-jin",
    ]);
    expect(byGroup.get("song-liao-jin")).toEqual([
      "period-song-liao-jin",
      "period-liao",
      "period-western-xia",
      "period-jin",
    ]);
    expect(byGroup.get("late-qing-modern")).toEqual([
      "period-late-qing",
      "period-modern",
    ]);
    expect(RIVER_PARALLEL_GROUPS).toHaveLength(4);
  });

  it("未知 period 兜底进主干并按年代排序，不丢数据", () => {
    const extraStart = period("period-unknown-a", 1000, 1010);
    const extraUndated = period("period-unknown-b", null, null);
    const partition = partitionRiverPeriods([
      ...RIVER_PERIODS,
      extraStart,
      extraUndated,
    ]);
    const mainIds = partition.main.map((item) => item.id);
    const unnamedIndex = mainIds.indexOf("period-northern-song");
    const unknownIndex = mainIds.indexOf("period-unknown-a");
    const southernIndex = mainIds.indexOf("period-southern-song");
    expect(unnamedIndex).toBeGreaterThanOrEqual(0);
    expect(unknownIndex).toBeGreaterThan(unnamedIndex);
    expect(unknownIndex).toBeLessThan(southernIndex);
    expect(mainIds).toContain("period-unknown-b");
    const allCount =
      partition.main.length +
      partition.parallel.reduce(
        (sum, bucket) => sum + bucket.periods.length,
        0,
      );
    expect(allCount).toBe(33);
  });
});

describe("弯曲长河：河段长度、宽度与插值", () => {
  const overview = buildRiverOverview(RIVER_PERIODS);
  const byId = new Map(
    overview.main.map((segment) => [segment.period.id, segment]),
  );

  it("t0/t1/tm 归一化单调且落在边距内", () => {
    expect(overview.main.length).toBeGreaterThan(0);
    expect(overview.main[0].t0).toBeCloseTo(0.035, 6);
    expect(overview.main[overview.main.length - 1].t1).toBeCloseTo(0.965, 6);
    for (let index = 0; index < overview.main.length; index += 1) {
      const segment = overview.main[index];
      expect(segment.t0).toBeGreaterThanOrEqual(0);
      expect(segment.t1).toBeLessThanOrEqual(1);
      expect(segment.t0).toBeLessThan(segment.tm);
      expect(segment.tm).toBeLessThan(segment.t1);
      if (index > 0) {
        expect(segment.t0).toBeCloseTo(overview.main[index - 1].t1, 8);
        expect(segment.tm).toBeGreaterThan(overview.main[index - 1].tm);
      }
      expect(segment.span).toBeGreaterThanOrEqual(14);
    }
    // 上古缺 start 时仍有跨度保底。
    expect(byId.get("period-antiquity")!.span).toBeGreaterThanOrEqual(14);
  });

  it("河宽密度单调：唐 > 清，上古最细，且全部落在 7..30", () => {
    const tang = byId.get("period-tang")!;
    const qing = byId.get("period-qing")!;
    const antiquity = byId.get("period-antiquity")!;
    expect(tang.hw).toBeGreaterThan(qing.hw);
    expect(antiquity.hw).toBeCloseTo(RIVER_HW_MIN, 6);
    for (const segment of overview.main) {
      expect(segment.hw).toBeGreaterThanOrEqual(RIVER_HW_MIN);
      expect(segment.hw).toBeLessThanOrEqual(RIVER_HW_MAX);
      expect(segment.hw).toBeGreaterThanOrEqual(antiquity.hw);
    }
    expect(tang.hw).toBeGreaterThan(antiquity.hw);
    // 同一跨度下事件越多河越宽（密度单调）。
    const base = period("period-density", 600, 900);
    const sparse = { ...base, event_count: 5 };
    const dense = { ...base, event_count: 50 };
    expect(riverHalfWidth(dense)).toBeGreaterThan(riverHalfWidth(sparse));
  });

  it("并立政权数从数据推导并抬高对应主干段河宽", () => {
    const qing = byId.get("period-qing")!;
    const tang = byId.get("period-tang")!;
    expect(qing.parallelCount).toBeGreaterThan(0);
    expect(tang.parallelCount).toBe(0);
    const qingWithoutParallel = riverHalfWidth(
      qing.period,
      0,
    );
    expect(qing.hw).toBeGreaterThanOrEqual(qingWithoutParallel);
  });

  it("widthAt 在段中点回到该段 hw，且段间平滑插值", () => {
    const tangIndex = overview.main.findIndex(
      (segment) => segment.period.id === "period-tang",
    );
    const tang = overview.main[tangIndex];
    const next = overview.main[tangIndex + 1];
    expect(overview.widthAt(tang.tm)).toBeCloseTo(tang.hw, 6);
    expect(overview.widthAt(next.tm)).toBeCloseTo(next.hw, 6);
    const between = (tang.tm + next.tm) / 2;
    const interpolated = overview.widthAt(between);
    const minWidth = Math.min(tang.hw, next.hw);
    const maxWidth = Math.max(tang.hw, next.hw);
    expect(interpolated).toBeGreaterThanOrEqual(minWidth - 1e-6);
    expect(interpolated).toBeLessThanOrEqual(maxWidth + 1e-6);
  });
});

describe("弯曲长河：河道几何与标签", () => {
  const overview = buildRiverOverview(RIVER_PERIODS);
  const geometry = createRiverGeometry(
    RIVER_OVERVIEW_CONTROL_POINTS,
    overview.widthAt,
  );

  it("Catmull-Rom 采样 at(t) 返回有限坐标、单位切向与半宽", () => {
    expect(geometry.length).toBeGreaterThan(0);
    expect(geometry.samples.length).toBeGreaterThan(10);
    for (const t of [0, 0.1, 0.5, 0.9, 1]) {
      const sample = geometry.at(t);
      for (const value of [
        sample.x,
        sample.y,
        sample.dx,
        sample.dy,
        sample.nx,
        sample.ny,
        sample.w,
      ]) {
        expect(Number.isFinite(value)).toBe(true);
      }
      expect(Math.hypot(sample.dx, sample.dy)).toBeCloseTo(1, 6);
      expect(sample.w).toBeGreaterThanOrEqual(RIVER_HW_MIN);
    }
  });

  it("band 与 line 返回非空 SVG path，全部坐标有限", () => {
    const band = geometry.band(0.1, 0.35, 1);
    expect(band.startsWith("M")).toBe(true);
    expect(band.endsWith("Z")).toBe(true);
    const bandNumbers = svgNumbers(band);
    expect(bandNumbers.length).toBeGreaterThan(20);
    expect(bandNumbers.every((value) => Number.isFinite(value))).toBe(true);

    const line = geometry.line(0.1, 0.35, 0.4);
    expect(line.startsWith("M")).toBe(true);
    const lineNumbers = svgNumbers(line);
    expect(lineNumbers.length).toBeGreaterThan(10);
    expect(lineNumbers.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("标签角度限幅 ±12°，河宽够时进入河面，窄段贴岸引线", () => {
    expect(clampLabelAngle(80)).toBe(12);
    expect(clampLabelAngle(-80)).toBe(-12);
    expect(clampLabelAngle(12)).toBe(12);
    expect(clampLabelAngle(80, 20)).toBe(20);
    expect(clampLabelAngle(Number.NaN)).toBe(0);

    const labels = layoutRiverLabels(overview.main, geometry);
    const byId = new Map(labels.map((label) => [label.id, label]));
    expect(labels).toHaveLength(overview.main.length);
    for (const label of labels) {
      expect(label.angle).toBeGreaterThanOrEqual(-12);
      expect(label.angle).toBeLessThanOrEqual(12);
      expect(Number.isFinite(label.x)).toBe(true);
      expect(Number.isFinite(label.y)).toBe(true);
    }
    const tang = byId.get("period-tang")!;
    expect(tang.inRiver).toBe(true);
    expect(tang.leader).toBeNull();
    const antiquity = byId.get("period-antiquity")!;
    expect(antiquity.inRiver).toBe(false);
    expect(antiquity.leader).not.toBeNull();
    expect(antiquity.x).toBeGreaterThanOrEqual(52);
    expect(antiquity.x).toBeLessThanOrEqual(1388);
    expect(antiquity.y).toBeLessThan(antiquity.anchorY);
    const republic = byId.get("period-republic")!;
    expect(republic.inRiver || republic.leader !== null).toBe(true);
    expect(republic.showYear).toBe(false);
  });

  it("标签防撞：选中段优先、相邻错位/缩字号/窄段只显名，全部夹在安全边距内", () => {
    const labels = layoutRiverLabels(overview.main, geometry, {
      selectedId: "period-tang",
    });
    expect(labels).toHaveLength(overview.main.length);
    const byId = new Map(labels.map((label) => [label.id, label]));
    for (const label of labels) {
      expect(label.bounds.x0).toBeGreaterThanOrEqual(44);
      expect(label.bounds.x1).toBeLessThanOrEqual(1440 - 44);
      expect(label.bounds.y0).toBeGreaterThanOrEqual(150);
      expect(label.bounds.y1).toBeLessThanOrEqual(520);
      expect(label.fontSize).toBeGreaterThanOrEqual(12);
      expect(label.fontSize).toBeLessThanOrEqual(30);
    }
    for (let leftIndex = 0; leftIndex < labels.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < labels.length; rightIndex += 1) {
        const left = labels[leftIndex].bounds;
        const right = labels[rightIndex].bounds;
        const overlap =
          left.x1 > right.x0 &&
          right.x1 > left.x0 &&
          left.y1 > right.y0 &&
          right.y1 > left.y0;
        expect(overlap, `${labels[leftIndex].label} / ${labels[rightIndex].label}`).toBe(false);
      }
    }
    const tang = byId.get("period-tang")!;
    const fiveDynasties = byId.get("period-five-dynasties-ten-kingdoms")!;
    const northernSong = byId.get("period-northern-song")!;
    const republic = byId.get("period-republic")!;
    expect(tang.inRiver).toBe(true);
    expect(tang.leader).toBeNull();
    expect(tang.angle).toBe(0);
    expect(tang.fontSize).toBeGreaterThanOrEqual(28);
    expect(fiveDynasties.showYear).toBe(false);
    expect(fiveDynasties.inRiver).toBe(false);
    expect(fiveDynasties.y).toBeLessThan(tang.y);
    expect(fiveDynasties.fontSize).toBeLessThanOrEqual(16);
    expect(
      fiveDynasties.bounds.y1 <= tang.bounds.y0 ||
        fiveDynasties.bounds.x1 <= tang.bounds.x0 ||
        fiveDynasties.bounds.x0 >= tang.bounds.x1,
    ).toBe(true);
    expect(northernSong.bounds.x1).toBeLessThanOrEqual(1440 - 44);
    expect(republic.showYear).toBe(false);
    expect(republic.bounds.x1).toBeLessThanOrEqual(1440 - 44);
    const shore = labels.filter((label) => !label.inRiver);
    expect(shore.some((label) => label.leader !== null)).toBe(true);
  });

  it("支流 cubic path 起终点在主干南侧且不穿越主干", () => {
    const from = overview.findMain("period-eastern-han")!;
    const to = overview.findMain("period-western-jin")!;
    const branch = buildRiverBranchPath(geometry, from.tm, to.tm, 76);
    const anchorFrom = geometry.at(from.tm);
    const anchorTo = geometry.at(to.tm);
    expect(branch.start.y).toBeGreaterThan(anchorFrom.y);
    expect(branch.end.y).toBeGreaterThan(anchorTo.y);
    expect(branch.control1.y).toBeGreaterThan(branch.start.y);
    expect(branch.control2.y).toBeGreaterThan(branch.end.y);
    expect(branch.path.startsWith("M")).toBe(true);
    expect(branch.path).toContain("C");
    const numbers = svgNumbers(branch.path);
    expect(numbers.length).toBe(8);
    expect(numbers.every((value) => Number.isFinite(value))).toBe(true);
  });
});

describe("弯曲长河：朝代放大与故事支流", () => {
  const stages = [
    { start_year: 618, end_year: 625, event_count: 4 },
    { start_year: 626, end_year: 629, event_count: 4 },
    { start_year: 630, end_year: 689, event_count: 11 },
    { start_year: 690, end_year: 704, event_count: 2 },
    { start_year: 705, end_year: 874, event_count: 33 },
    { start_year: 875, end_year: 907, event_count: 6 },
  ];
  const zoom = createRiverZoom({ startYear: 618, endYear: 907, stages });

  it("阶段密度河宽落在 13..30", () => {
    expect(zoom.stageHalfWidths).toHaveLength(stages.length);
    for (const width of zoom.stageHalfWidths) {
      expect(width).toBeGreaterThanOrEqual(13);
      expect(width).toBeLessThanOrEqual(30);
    }
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const width = zoom.widthAt(t);
      expect(Number.isFinite(width)).toBe(true);
      expect(width).toBeGreaterThanOrEqual(12.999);
      expect(width).toBeLessThanOrEqual(30.001);
    }
  });

  it("tOf 开方映射单调且在 [0,1] 内，yearAt 可逆", () => {
    const years = [618, 620, 650, 700, 800, 875, 907];
    const ts = years.map((year) => zoom.tOf(year));
    expect(ts[0]).toBeCloseTo(0, 6);
    expect(ts[ts.length - 1]).toBeCloseTo(1, 6);
    for (let index = 1; index < ts.length; index += 1) {
      expect(ts[index]).toBeGreaterThan(ts[index - 1]);
    }
    for (const year of years) {
      expect(zoom.yearAt(zoom.tOf(year))).toBeCloseTo(year, 4);
    }
    expect(zoom.tOf(500)).toBe(0);
    expect(zoom.tOf(1000)).toBe(1);
    expect(riverZoomT(690.25, 618, 907)).toBeCloseTo(0.5, 6);
    expect(riverZoomYearAt(0.5, 618, 907)).toBeCloseTo(690.25, 6);
  });

  it("放大几何与故事支流节点参数化（采样近似 pointAtLength）", () => {
    const geometry = zoom.geometry();
    expect(geometry.length).toBeGreaterThan(0);
    const branch = buildRiverStoryBranch(
      geometry,
      zoom.tOf(724),
      zoom.tOf(852),
      { depth: 228, nodeCount: 9 },
    );
    expect(branch.path.startsWith("M")).toBe(true);
    expect(branch.path).toContain("Q");
    expect(branch.length).toBeGreaterThan(0);
    expect(branch.nodes).toHaveLength(9);
    for (let index = 0; index < branch.nodes.length; index += 1) {
      const node = branch.nodes[index];
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
      if (index > 0) {
        expect(node.fraction).toBeGreaterThan(branch.nodes[index - 1].fraction);
        expect(node.distance).toBeGreaterThan(
          branch.nodes[index - 1].distance,
        );
      }
    }
    const startPoint = branch.pointAtLength(0);
    const endPoint = branch.pointAtLength(branch.length);
    expect(startPoint.x).toBeCloseTo(branch.start.x, 6);
    expect(startPoint.y).toBeCloseTo(branch.start.y, 6);
    expect(endPoint.x).toBeCloseTo(branch.end.x, 6);
    expect(endPoint.y).toBeCloseTo(branch.end.y, 6);

    const custom = buildRiverStoryBranch(
      geometry,
      zoom.tOf(700),
      zoom.tOf(800),
      { nodeFractions: [0.2, 0.5, 0.8] },
    );
    expect(custom.nodes.map((node) => node.fraction)).toEqual([0.2, 0.5, 0.8]);
    expect(custom.control.y).toBeGreaterThan(custom.start.y);

    // 支流从主河南岸分叉，而不是从河心起弧。
    const startSample = geometry.at(zoom.tOf(724));
    expect(branch.start.y).toBeGreaterThan(
      startSample.y + startSample.w * 0.9,
    );
    expect(branch.end.y).toBeGreaterThan(
      geometry.at(zoom.tOf(852)).y + geometry.at(zoom.tOf(852)).w * 0.9,
    );
  });

  it("放大卡片布局：两岸交替、同岸最小间距防撞且不越界", () => {
    const items = [
      { id: "a", x: 320, y: 300 },
      { id: "b", x: 335, y: 304 },
      { id: "c", x: 350, y: 294 },
      { id: "d", x: 420, y: 310 },
      { id: "e", x: 450, y: 288 },
      { id: "f", x: 900, y: 330 },
      { id: "g", x: 1380, y: 320 },
    ];
    const placed = layoutRiverZoomCards(items, {
      viewWidth: 1440,
      viewHeight: 720,
      sideMargin: 150,
      cardHalfWidth: 82,
      cardHeight: 88,
      cardOffset: 32,
      cardStep: 96,
      topMargin: 64,
      bottomMargin: 14,
      gap: 8,
    });
    expect(placed).toHaveLength(items.length);
    const rects = placed.map((item) => {
      const edgeY =
        item.side === "above"
          ? item.y - 32 - item.stack * 96
          : item.y + 32 + item.stack * 96;
      return item.side === "above"
        ? { x0: item.cardX - 82, x1: item.cardX + 82, y0: edgeY - 88, y1: edgeY, side: item.side }
        : { x0: item.cardX - 82, x1: item.cardX + 82, y0: edgeY, y1: edgeY + 88, side: item.side };
    });
    placed.forEach((item, index) => {
      expect(item.side).toBe(index % 2 === 0 ? "above" : "below");
      expect(rects[index].x0).toBeGreaterThanOrEqual(8);
      expect(rects[index].x1).toBeLessThanOrEqual(1440 - 8);
      expect(rects[index].y0).toBeGreaterThanOrEqual(64);
      expect(rects[index].y1).toBeLessThanOrEqual(720 - 14);
    });
    for (let left = 0; left < rects.length; left += 1) {
      for (let right = left + 1; right < rects.length; right += 1) {
        const a = rects[left];
        const b = rects[right];
        const overlap =
          a.x1 + 8 > b.x0 &&
          b.x1 + 8 > a.x0 &&
          a.y1 + 8 > b.y0 &&
          b.y1 + 8 > a.y0;
        expect(overlap, `${placed[left].id} / ${placed[right].id}`).toBe(false);
      }
    }
  });
});

describe("朝代放大：major 事件节点常显标签", () => {
  function overlaps(
    left: { x0: number; y0: number; x1: number; y1: number },
    right: { x0: number; y0: number; x1: number; y1: number },
  ): boolean {
    return (
      left.x1 > right.x0 &&
      right.x1 > left.x0 &&
      left.y1 > right.y0 &&
      right.y1 > left.y0
    );
  }

  function axisSeparation(
    left: { x0: number; y0: number; x1: number; y1: number },
    right: { x0: number; y0: number; x1: number; y1: number },
  ): number {
    return Math.max(
      Math.max(left.x0 - right.x1, right.x0 - left.x1),
      Math.max(left.y0 - right.y1, right.y0 - left.y1),
    );
  }

  it("密集区域两岸交替+错层，可见标签互不重叠且夹在安全区内", () => {
    const seeds = [
      { id: "e1", x: 302, y: 268, radius: 7.4, label: "玄武门之变", yearText: "626年" },
      { id: "e2", x: 312, y: 270, radius: 7.4, label: "贞观之治", yearText: "627—649年" },
      { id: "e3", x: 320, y: 264, radius: 7.4, label: "安史之乱", yearText: "755—763年" },
      { id: "e4", x: 332, y: 272, radius: 7.4, label: "黄巢起义", yearText: "875—884年" },
      { id: "e5", x: 345, y: 260, radius: 7.4, label: "开元盛世", yearText: "713—741年" },
      { id: "e6", x: 360, y: 274, radius: 7.4, label: "武周代唐", yearText: "690年" },
    ];
    const labels = layoutRiverZoomEventLabels(seeds, {
      viewWidth: 1440,
      viewHeight: 560,
    });
    expect(labels).toHaveLength(seeds.length);
    for (const label of labels) {
      expect(label.visible).toBe(true);
      expect(label.fontSize).toBeGreaterThanOrEqual(9.5);
      expect(label.fontSize).toBeLessThanOrEqual(11.5);
      expect(label.bounds.x0).toBeGreaterThanOrEqual(10);
      expect(label.bounds.x1).toBeLessThanOrEqual(1430);
      expect(label.bounds.y0).toBeGreaterThanOrEqual(44);
      expect(label.bounds.y1).toBeLessThanOrEqual(546);
    }
    // x 最靠左的两个相邻节点优先分居两岸。
    expect(labels[0].side).toBe("above");
    expect(labels[1].side).toBe("below");
    const visible = labels.filter((label) => label.visible);
    expect(visible.some((label) => label.stack > 0)).toBe(true);
    for (let left = 0; left < visible.length; left += 1) {
      for (let right = left + 1; right < visible.length; right += 1) {
        const gap = axisSeparation(visible[left].bounds, visible[right].bounds);
        expect(gap, `${visible[left].id} / ${visible[right].id}`).toBeGreaterThanOrEqual(8);
        expect(
          overlaps(visible[left].bounds, visible[right].bounds),
          `${visible[left].id} / ${visible[right].id}`,
        ).toBe(false);
      }
    }
  });

  it("bounds 计入描边/字距与每侧 padding，不按乐观字宽估算", () => {
    const label = layoutRiverZoomEventLabels([
      { id: "safe", x: 600, y: 300, radius: 7.4, label: "牛李党争" },
    ])[0];
    expect(label.visible).toBe(true);
    expect(label.showYear).toBe(false);
    const chars = Array.from(label.text).length;
    // CSS 为 0.02em 字距 + 3px 描边；bounds 还要在可见墨迹外留出安全边距。
    const renderedInkWidth = chars * label.fontSize * 1.02 + 3;
    const boundsWidth = label.bounds.x1 - label.bounds.x0;
    const boundsHeight = label.bounds.y1 - label.bounds.y0;
    expect(boundsWidth).toBeGreaterThanOrEqual(renderedInkWidth + 3);
    expect(boundsHeight).toBeGreaterThanOrEqual(label.fontSize * 1.2 + 3);
  });

  it("唐后段密集标签全部常显，且两两至少留出安全 gap", () => {
    const seeds = [
      { id: "event-liangshui-fa", x: 1046.1, y: 271.6, radius: 7.4, label: "两税法实施", yearText: "780年" },
      { id: "event-jianzhong-zhi-luan", x: 1049.2, y: 270.3, radius: 7.4, label: "建中之乱（泾原兵变、奉天之难）", yearText: "781—784年" },
      { id: "event-huanguan-shence-jun", x: 1096.7, y: 258.2, radius: 7.4, label: "宦官统领神策军（神策中尉制度确立）", yearText: "796—806年" },
      { id: "event-yongzhen-gexin", x: 1125.2, y: 260.3, radius: 7.4, label: "永贞革新", yearText: "805年" },
      { id: "event-yuanhe-xuefan", x: 1128.2, y: 260.9, radius: 7.4, label: "元和削藩", yearText: "806—820年" },
      { id: "event-yuanhe-zhongxing", x: 1138.1, y: 263.3, radius: 7.4, label: "元和中兴", yearText: "806—820年" },
      { id: "event-huai-xi-zhi-zhan", x: 1160.6, y: 271.0, radius: 7.4, label: "淮西之战（李愬雪夜入蔡州）", yearText: "817年" },
      { id: "event-niu-li-dangzheng", x: 1171.8, y: 275.7, radius: 7.4, label: "牛李党争", yearText: "821—846年" },
      { id: "event-ganlu-zhi-bian", x: 1209.1, y: 293.8, radius: 7.4, label: "甘露之变", yearText: "835年" },
      { id: "event-huichang-miefo", x: 1234.7, y: 306.9, radius: 7.4, label: "会昌灭佛", yearText: "845年" },
      { id: "event-dazhong-zhizhi", x: 1239.9, y: 309.4, radius: 7.4, label: "大中之治", yearText: "847—859年" },
      { id: "event-pangxun-qiyi", x: 1297.0, y: 330.1, radius: 7.4, label: "庞勋起义", yearText: "869年" },
      { id: "event-wangxianzhi-qiyi", x: 1323.2, y: 332.5, radius: 7.4, label: "王仙芝起义", yearText: "875—878年" },
      { id: "event-huangchao-ru-changan", x: 1326.3, y: 332.5, radius: 7.4, label: "黄巢攻入长安、唐僖宗入蜀", yearText: "880—881年" },
      { id: "event-huangchao-baiwang", x: 1334.3, y: 332.3, radius: 7.4, label: "黄巢败亡", yearText: "883—884年" },
      { id: "event-zhuwen-jueshi", x: 1344.4, y: 331.6, radius: 7.4, label: "朱温势力上升", yearText: "883—901年" },
      { id: "event-zhuwen-qian-du", x: 1385.5, y: 325.5, radius: 7.4, label: "朱温控制唐廷、迁都洛阳", yearText: "903—904年" },
    ];
    const labels = layoutRiverZoomEventLabels(seeds, {
      viewWidth: 1440,
      viewHeight: 560,
      sideMargin: 10,
      topMargin: 48,
      bottomMargin: 16,
    });
    expect(labels.every((label) => label.visible)).toBe(true);
    for (const label of labels) {
      expect(label.bounds.x0).toBeGreaterThanOrEqual(10);
      expect(label.bounds.x1).toBeLessThanOrEqual(1430);
      expect(label.bounds.y0).toBeGreaterThanOrEqual(48);
      expect(label.bounds.y1).toBeLessThanOrEqual(544);
    }
    for (let left = 0; left < labels.length; left += 1) {
      for (let right = left + 1; right < labels.length; right += 1) {
        expect(
          axisSeparation(labels[left].bounds, labels[right].bounds),
          `${labels[left].id} / ${labels[right].id}`,
        ).toBeGreaterThanOrEqual(8 - 1e-6);
      }
    }
  });

  it("过长名称截断，窄处可省略年份或缩小字号", () => {
    expect(truncateRiverZoomLabel("这是一个非常非常长的事件名称", 6)).toBe(
      "这是一个非…",
    );
    const longName = layoutRiverZoomEventLabels([
      {
        id: "long",
        x: 500,
        y: 280,
        radius: 7.4,
        label: "这是一个非常非常长的事件名称",
        yearText: "1644—1912年",
      },
    ])[0];
    expect(longName.visible).toBe(true);
    expect(Array.from(longName.text).length).toBeLessThanOrEqual(9);
    expect(longName.text.endsWith("…")).toBe(true);

    const tight = layoutRiverZoomEventLabels(
      [
        { id: "t1", x: 100, y: 80, radius: 7.4, label: "事件甲", yearText: "618年" },
      ],
      { viewWidth: 220, viewHeight: 150, topMargin: 10, bottomMargin: 10, fontSize: 12, minFontSize: 9 },
    )[0];
    expect(tight.visible).toBe(true);
    expect(tight.bounds.y0).toBeGreaterThanOrEqual(10);
    expect(tight.bounds.y1).toBeLessThanOrEqual(140);
    expect(tight.fontSize).toBeLessThanOrEqual(12);
  });

  it("极端拥挤时允许降级隐藏，但其余常显标签绝不重叠", () => {
    const seeds = Array.from({ length: 24 }, (_, index) => ({
      id: `dense-${index}`,
      x: 400,
      y: 75,
      radius: 7.4,
      label: `事件${index}`,
      yearText: "700年",
    }));
    const labels = layoutRiverZoomEventLabels(seeds, {
      viewWidth: 1440,
      viewHeight: 150,
      topMargin: 10,
      bottomMargin: 10,
      maxStacks: 1,
      maxChars: 6,
      shortChars: 3,
    });
    expect(labels).toHaveLength(seeds.length);
    const visible = labels.filter((label) => label.visible);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(seeds.length);
    expect(labels.some((label) => !label.visible)).toBe(true);
    for (const label of visible) {
      expect(label.bounds.y0).toBeGreaterThanOrEqual(10);
      expect(label.bounds.y1).toBeLessThanOrEqual(140);
    }
    for (let left = 0; left < visible.length; left += 1) {
      for (let right = left + 1; right < visible.length; right += 1) {
        expect(
          overlaps(visible[left].bounds, visible[right].bounds),
          `${visible[left].id} / ${visible[right].id}`,
        ).toBe(false);
      }
    }
  });

  it("避让已有卡片障碍矩形，优先去不冲突的一侧", () => {
    const labels = layoutRiverZoomEventLabels(
      [{ id: "a", x: 400, y: 300, radius: 7.4, label: "安史之乱", yearText: "755—763年" }],
      {
        viewWidth: 1440,
        viewHeight: 560,
        avoidBounds: [{ x0: 340, y0: 200, x1: 460, y1: 292 }],
      },
    );
    expect(labels[0].visible).toBe(true);
    expect(
      overlaps(labels[0].bounds, { x0: 340, y0: 200, x1: 460, y1: 292 }),
    ).toBe(false);
  });
});
