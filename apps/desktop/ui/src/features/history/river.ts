/**
 * 历史长河的纯函数层：年代文案、关系方向、河段宽度/分道、阶段切分。
 *
 * 不依赖 React 与后端实现，便于单测覆盖，供后续长河 UI 直接复用。
 */

/** 历史年份是否可用：0、null 与非法数字都按「年代不详」处理。 */
function isKnownYear(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value !== 0;
}

function formatSingleYear(
  year: number | null | undefined,
  approximate: boolean,
): string {
  if (!isKnownYear(year)) return "年代不详";
  const core = year < 0 ? `公元前${Math.abs(year)}年` : `${year}年`;
  return approximate ? `约${core}` : core;
}

/** 人话年代：负数 →「公元前2070年」，正数 →「618年」，0/null →「年代不详」。 */
export function formatYear(
  year: number | null | undefined,
  opts?: { approximate?: boolean },
): string {
  return formatSingleYear(year, opts?.approximate === true);
}

/**
 * 年代区间文案：
 * - 同为公元后：「618—907年」；
 * - 同为公元前：「约公元前2070—公元前1600年」；
 * - 跨公元：「公元前206—公元8年」；
 * - 同年只显示一年；缺失的一端省略。
 */
export function formatYearRange(
  start: number | null | undefined,
  end: number | null | undefined,
  approximate = false,
): string {
  const hasStart = isKnownYear(start);
  const hasEnd = isKnownYear(end);
  if (!hasStart && !hasEnd) return "年代不详";
  if (!hasStart) return formatSingleYear(end, approximate);
  if (!hasEnd) return formatSingleYear(start, approximate);
  if (start === end) return formatSingleYear(start, approximate);

  const prefix = approximate ? "约" : "";
  if (start < 0 && end < 0) {
    return `${prefix}公元前${Math.abs(start)}—公元前${Math.abs(end)}年`;
  }
  if (start > 0 && end > 0) {
    return `${prefix}${start}—${end}年`;
  }
  if (start < 0 && end > 0) {
    return `${prefix}公元前${Math.abs(start)}—公元${end}年`;
  }
  // 反向跨公元属于异常数据，两端都保留「年」以免歧义。
  return `${prefix}${start}年—公元前${Math.abs(end)}年`;
}

export type RelationTierName = "caused" | "helped" | "before" | "belongs";

export interface RelationTierInfo {
  tier: RelationTierName;
  label: string;
}

const RELATION_TIERS: Record<string, RelationTierInfo> = {
  leads_to: { tier: "caused", label: "导致了" },
  causes: { tier: "caused", label: "导致了" },
  contributes_to: { tier: "helped", label: "帮了忙" },
  precedes: { tier: "before", label: "时间在前" },
  follows: { tier: "before", label: "时间在前" },
  part_of: { tier: "belongs", label: "属于" },
};

/** 关系动词收敛：因果三档（caused / helped）+ 时间（before）+ 归属（belongs）。 */
export function relationTier(relationType: string): RelationTierInfo {
  const key = (relationType ?? "").trim().toLowerCase();
  const known = RELATION_TIERS[key];
  return known
    ? { tier: known.tier, label: known.label }
    : { tier: "before", label: "时间在前" };
}

export type RelationYearLookup =
  | ReadonlyMap<string, number | null | undefined>
  | Readonly<Record<string, number | null | undefined>>;

export interface RelationDirectionInput {
  relation_type: string;
  source_event_id: string;
  target_event_id: string;
}

export interface NormalizedRelationDirection extends RelationTierInfo {
  fromId: string;
  toId: string;
}

function lookupEventYear(
  years: RelationYearLookup,
  eventId: string,
): number | null {
  const maybeMap = years as ReadonlyMap<string, number | null | undefined>;
  const value =
    typeof maybeMap.get === "function"
      ? maybeMap.get(eventId)
      : (years as Readonly<Record<string, number | null | undefined>>)[eventId];
  return isKnownYear(value) ? value : null;
}

/**
 * 关系方向归一：归一后 from 始终是更早/原因方。
 *
 * 源数据语义：follows 的 source 是后发生方（需要翻转）；precedes / leads_to /
 * causes / contributes_to 的 source 是先发生/原因方；part_of 保持 source → target。
 * 若两边都有年份且与语义方向矛盾（非 part_of），以年份为准翻转。
 * 纯函数，不修改传入对象。
 */
export function normalizeRelationDirection(
  rel: RelationDirectionInput,
  years: RelationYearLookup,
): NormalizedRelationDirection {
  const type = (rel.relation_type ?? "").trim().toLowerCase();
  const tierInfo = relationTier(type);

  let fromId = rel.source_event_id;
  let toId = rel.target_event_id;

  if (type === "follows") {
    fromId = rel.target_event_id;
    toId = rel.source_event_id;
  }

  if (type !== "part_of") {
    const fromYear = lookupEventYear(years, fromId);
    const toYear = lookupEventYear(years, toId);
    if (fromYear !== null && toYear !== null && fromYear > toYear) {
      const swapped = fromId;
      fromId = toId;
      toId = swapped;
    }
  }

  return { fromId, toId, tier: tierInfo.tier, label: tierInfo.label };
}

export interface RiverPeriodLike {
  id: string;
  start_year?: number | null;
  end_year?: number | null;
}

export interface RiverSegmentWidth {
  id: string;
  /** 供 flex 分配使用的相对宽度（跨度开方压缩，短段有保底）。 */
  widthFlex: number;
  /** 是否与主河道重叠、分到平行河道。 */
  isParallel: boolean;
  /** 0 = 主河道，>0 = 平行河道。 */
  lane: number;
}

export interface RiverWidthOptions {
  /** 最小宽度保底，默认 4（秦 14 年这一级也能可点可读）。 */
  minWidth?: number;
  /** 起始年代缺失（上古）时的固定小宽，默认 3。 */
  antiquityWidth?: number;
  /** 开方后的整体缩放，默认 1。 */
  scale?: number;
}

export const RIVER_MIN_WIDTH = 4;
export const RIVER_ANTIQUITY_WIDTH = 3;

function isPeriodYear(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function riverSpan(period: RiverPeriodLike): number | null {
  if (!isPeriodYear(period.start_year)) return null;
  if (!isPeriodYear(period.end_year)) return 0;
  return Math.max(0, period.end_year - period.start_year);
}

/**
 * 河段宽度与平行分道。
 *
 * - 宽度：sqrt(跨度) 压缩长朝代优势，短朝代用 minWidth 保底；start 缺失给固定小宽。
 * - 分道：按 start 排序后首次适配贪心分 lane，与已有 lane 不重叠可回到 lane 0；
 *   浏览型大时期（宋辽金时期、近现代、东汉末、晚清等）同样参与，不丢弃任何时期。
 * - 输出顺序与输入一致，用 id 映射回原时期。
 */
export function riverSegmentWidths(
  periods: readonly RiverPeriodLike[],
  opts?: RiverWidthOptions,
): RiverSegmentWidth[] {
  const minWidth =
    Number.isFinite(opts?.minWidth) && (opts?.minWidth ?? 0) > 0
      ? (opts?.minWidth as number)
      : RIVER_MIN_WIDTH;
  const antiquityWidth =
    Number.isFinite(opts?.antiquityWidth) && (opts?.antiquityWidth ?? 0) > 0
      ? (opts?.antiquityWidth as number)
      : RIVER_ANTIQUITY_WIDTH;
  const scale =
    Number.isFinite(opts?.scale) && (opts?.scale ?? 0) > 0
      ? (opts?.scale as number)
      : 1;

  const rows = periods.map((period, index) => {
    const span = riverSpan(period);
    const widthFlex =
      span === null
        ? antiquityWidth
        : Math.max(minWidth, Math.sqrt(span) * scale);
    const overlapStart = isPeriodYear(period.start_year)
      ? period.start_year
      : Number.NEGATIVE_INFINITY;
    const overlapEnd = isPeriodYear(period.end_year)
      ? period.end_year
      : isPeriodYear(period.start_year)
        ? period.start_year
        : Number.NEGATIVE_INFINITY;
    return { period, index, widthFlex, overlapStart, overlapEnd, lane: 0 };
  });

  // 同起点时较长者先占主河道，保证大时期与主干的稳定性。
  const ordered = [...rows].sort(
    (left, right) =>
      left.overlapStart - right.overlapStart ||
      right.overlapEnd - left.overlapEnd ||
      left.index - right.index,
  );

  const laneEnds: number[] = [];
  for (const row of ordered) {
    let lane = laneEnds.findIndex((laneEnd) => row.overlapStart >= laneEnd);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(row.overlapEnd);
    } else {
      laneEnds[lane] = Math.max(laneEnds[lane], row.overlapEnd);
    }
    row.lane = lane;
  }

  return rows.map((row) => ({
    id: row.period.id,
    widthFlex: row.widthFlex,
    isParallel: row.lane > 0,
    lane: row.lane,
  }));
}

/** 31 个浏览时期的「一句话定位」，新手人话、准确克制。 */
export const PERIOD_ONE_LINERS: Record<string, string> = {
  "period-antiquity": "传说时代，还没有可靠年份",
  "period-xia": "传说中的第一个王朝，年代尚有争议",
  "period-shang": "甲骨文与青铜礼器的王朝",
  "period-western-zhou": "分封诸侯、礼乐初立的周朝前半段",
  "period-spring-autumn": "诸侯争霸，孔子与老子的时代",
  "period-warring-states": "七雄并立，变法与百家争鸣",
  "period-qin": "中国首个大一统王朝，统一文字与度量衡",
  "period-western-han": "刘邦建立汉朝，开通丝绸之路",
  "period-xin": "王莽建立的短命王朝",
  "period-eastern-han": "光武中兴，造纸术与佛教东传",
  "period-late-eastern-han": "东汉末年，群雄割据的开端",
  "period-three-kingdoms": "魏蜀吴鼎立的三国时代",
  "period-western-jin": "短暂统一，随后八王之乱",
  "period-sixteen-kingdoms": "北方五胡十六国并立的乱世",
  "period-eastern-jin": "衣冠南渡，偏安江南的东晋",
  "period-northern-southern": "南北政权长期对峙的分裂时期",
  "period-sui": "重归统一，开凿大运河的短命王朝",
  "period-tang": "诗歌与长安的时代",
  "period-five-dynasties-ten-kingdoms": "五代更迭、十国并立的分裂时期",
  "period-song-liao-jin": "宋辽金夏长期并立的时期总览",
  "period-liao": "契丹族建立的北方王朝",
  "period-northern-song": "经济文化与市井生活繁荣的北宋",
  "period-western-xia": "党项族在西北建立的西夏政权",
  "period-jin": "女真族建立、灭辽又灭北宋的金朝",
  "period-southern-song": "偏安江南、与金对峙的南宋",
  "period-yuan": "蒙古族建立的全国性王朝",
  "period-ming": "朱元璋建立，郑和下西洋的明朝",
  "period-qing": "满洲建立的最后一个大一统王朝",
  "period-late-qing": "晚清变局，内忧外患与近代化起步",
  "period-modern": "1840 年以来的近代转型时期总览",
  "period-republic": "推翻帝制后的中华民国时期",
};

/**
 * 把过密阶段的事件按年份顺序切块（输入事件需已按年份排序），
 * 每块不超过 maxPerChunk 条，保持原顺序且不丢不重；空数组返回 []。
 */
export function splitDenseStage<T>(
  events: readonly T[],
  maxPerChunk = 12,
): T[][] {
  if (events.length === 0) return [];
  const size =
    Number.isFinite(maxPerChunk) && maxPerChunk > 0
      ? Math.max(1, Math.floor(maxPerChunk))
      : 12;
  const chunks: T[][] = [];
  for (let index = 0; index < events.length; index += size) {
    chunks.push(events.slice(index, index + size));
  }
  return chunks;
}

/* ========================================================================== *
 * 弯曲长河 v3：主干/并立划分、河宽、河道几何、标签、支流、朝代放大
 * 全部为纯函数（无 DOM / 无 React），可独立单测。
 * ========================================================================== */

/** 弯曲长河需要的时期字段：在 RiverPeriodLike 基础上读取中文名与事件数。 */
export interface RiverGeometryPeriodLike extends RiverPeriodLike {
  name_zh_cn?: string | null;
  event_count?: number | null;
}

/** 主干时期 id 顺序与样张一致；用 id 匹配而非中文名。 */
export const RIVER_MAIN_PERIOD_IDS = [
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
  "period-three-kingdoms",
  "period-western-jin",
  "period-northern-southern",
  "period-sui",
  "period-tang",
  "period-five-dynasties-ten-kingdoms",
  "period-northern-song",
  "period-southern-song",
  "period-yuan",
  "period-ming",
  "period-qing",
  "period-republic",
] as const;

export interface RiverParallelGroupDef {
  id: string;
  label: string;
  /** 归入该支流分组的并立/浏览型 period id。 */
  periodIds: readonly string[];
  /** 支流分汊起点对应的主干 period id。 */
  fromPeriodId: string;
  /** 支流汇回终点对应的主干 period id。 */
  toPeriodId: string;
  /** 南岸分汊深度（px）。 */
  depth: number;
}

/** 四组并立支流：东汉末；东晋·十六国；宋辽金·辽·西夏·金；晚清·近现代。 */
export const RIVER_PARALLEL_GROUPS: readonly RiverParallelGroupDef[] = [
  {
    id: "late-eastern-han",
    label: "东汉末",
    periodIds: ["period-late-eastern-han"],
    fromPeriodId: "period-eastern-han",
    toPeriodId: "period-western-jin",
    depth: 76,
  },
  {
    id: "eastern-jin-sixteen-kingdoms",
    label: "东晋·十六国",
    periodIds: ["period-eastern-jin", "period-sixteen-kingdoms"],
    fromPeriodId: "period-western-jin",
    toPeriodId: "period-sui",
    depth: 82,
  },
  {
    id: "song-liao-jin",
    label: "宋辽金·辽·西夏·金",
    periodIds: [
      "period-song-liao-jin",
      "period-liao",
      "period-western-xia",
      "period-jin",
    ],
    fromPeriodId: "period-five-dynasties-ten-kingdoms",
    toPeriodId: "period-yuan",
    depth: 84,
  },
  {
    id: "late-qing-modern",
    label: "晚清·近现代",
    periodIds: ["period-late-qing", "period-modern"],
    fromPeriodId: "period-qing",
    toPeriodId: "period-republic",
    depth: 72,
  },
];

export interface RiverParallelBucket<T extends RiverPeriodLike = RiverPeriodLike> {
  id: string;
  label: string;
  periodIds: readonly string[];
  fromPeriodId: string;
  toPeriodId: string;
  depth: number;
  periods: T[];
}

export interface RiverPartition<T extends RiverPeriodLike = RiverPeriodLike> {
  /** 主干序列：已知主干按样张顺序；未知 period 兜底按年代排序并入。 */
  main: T[];
  /** 并立/浏览型支流分组，仅包含输入中实际出现的分组。 */
  parallel: RiverParallelBucket<T>[];
}

function periodSortYear(period: RiverPeriodLike): number {
  if (isPeriodYear(period.start_year)) return period.start_year;
  if (isPeriodYear(period.end_year)) return period.end_year;
  return Number.POSITIVE_INFINITY;
}

function sortPeriodsByYear<T extends RiverPeriodLike>(
  items: readonly T[],
): T[] {
  return items
    .map((period, index) => ({ period, index, year: periodSortYear(period) }))
    .sort((left, right) => {
      if (left.year !== right.year) return left.year < right.year ? -1 : 1;
      return left.index - right.index;
    })
    .map((entry) => entry.period);
}

/**
 * 划分主干与并立支流。
 *
 * - 主干按 RIVER_MAIN_PERIOD_IDS（period id）排序，不依赖中文名；
 * - 并立/浏览型时期归入 RIVER_PARALLEL_GROUPS 的四个支流分组；
 * - 未识别的 period 兜底进主干，并按年代排序，保证不丢数据。
 */
export function partitionRiverPeriods<T extends RiverPeriodLike>(
  periods: readonly T[],
  groupDefs: readonly RiverParallelGroupDef[] = RIVER_PARALLEL_GROUPS,
): RiverPartition<T> {
  const mainIdSet = new Set<string>(RIVER_MAIN_PERIOD_IDS);
  const parallelGroupByPeriodId = new Map<string, string>();
  for (const def of groupDefs) {
    for (const id of def.periodIds) parallelGroupByPeriodId.set(id, def.id);
  }

  const mainById = new Map<string, T[]>();
  const parallelByGroupId = new Map<string, T[]>();
  const unknown: T[] = [];

  for (const period of periods) {
    if (mainIdSet.has(period.id)) {
      const bucket = mainById.get(period.id);
      if (bucket) bucket.push(period);
      else mainById.set(period.id, [period]);
      continue;
    }
    const groupId = parallelGroupByPeriodId.get(period.id);
    if (groupId) {
      const bucket = parallelByGroupId.get(groupId);
      if (bucket) bucket.push(period);
      else parallelByGroupId.set(groupId, [period]);
      continue;
    }
    unknown.push(period);
  }

  const knownMain: T[] = [];
  for (const id of RIVER_MAIN_PERIOD_IDS) {
    const bucket = mainById.get(id);
    if (bucket) knownMain.push(...bucket);
  }
  const unknownSorted = sortPeriodsByYear(unknown);

  // 未知 period 按年代插入主干；已知主干保持样张顺序。
  const main: T[] = [];
  let unknownIndex = 0;
  for (const period of knownMain) {
    const year = periodSortYear(period);
    while (
      unknownIndex < unknownSorted.length &&
      periodSortYear(unknownSorted[unknownIndex]) < year
    ) {
      main.push(unknownSorted[unknownIndex]);
      unknownIndex += 1;
    }
    main.push(period);
  }
  while (unknownIndex < unknownSorted.length) {
    main.push(unknownSorted[unknownIndex]);
    unknownIndex += 1;
  }

  const parallel: RiverParallelBucket<T>[] = [];
  for (const def of groupDefs) {
    const bucket = parallelByGroupId.get(def.id);
    if (!bucket || bucket.length === 0) continue;
    parallel.push({
      id: def.id,
      label: def.label,
      periodIds: def.periodIds,
      fromPeriodId: def.fromPeriodId,
      toPeriodId: def.toPeriodId,
      depth: def.depth,
      periods: sortPeriodsByYear(bucket),
    });
  }

  return { main, parallel };
}

/* ------------------------------ 河段长度与河宽 ------------------------------ */

/** 上古缺 start 时的跨度保底（对应样张 start=-2600、end=-2070）。 */
export const RIVER_ANTIQUITY_SPAN = 530;
/** 最短河段跨度保底（秦 14 年这一级仍然可读）。 */
export const RIVER_MIN_SPAN = 14;
export const RIVER_T_PADDING = 0.035;
export const RIVER_T_EXTENT = 0.93;

export function riverPeriodSpan(period: RiverPeriodLike): number {
  const start = isPeriodYear(period.start_year) ? period.start_year : null;
  const end = isPeriodYear(period.end_year) ? period.end_year : null;
  if (start === null && end === null) return RIVER_MIN_SPAN;
  if (start === null) return Math.max(RIVER_MIN_SPAN, RIVER_ANTIQUITY_SPAN);
  if (end === null) return Math.max(RIVER_MIN_SPAN, 2000 - start);
  return Math.max(RIVER_MIN_SPAN, end - start);
}

/** 半宽像素区间与密度参数（与样张一致的密度口径，压缩后落在 7..30）。 */
export const RIVER_HW_MIN = 7;
export const RIVER_HW_MAX = 30;
export const RIVER_DENSITY_CAP = 42;
export const RIVER_PARALLEL_HW_BONUS = 2;

export function riverDensity(
  period: RiverGeometryPeriodLike,
  spanOverride?: number,
): number {
  const span = Math.max(
    spanOverride ?? riverPeriodSpan(period),
    80,
  );
  const raw = period.event_count;
  const count =
    typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
  return (count / span) * 100;
}

/**
 * 半宽 hw：事件密度开方压缩到 7..30 区间，并立政权数每多一个 +2px。
 * 密度 = event_count / max(span, 80) * 100，上限 42 归一。
 */
export function riverHalfWidth(
  period: RiverGeometryPeriodLike,
  parallelCount = 0,
): number {
  const density = riverDensity(period);
  const normalized = Math.sqrt(
    Math.min(density, RIVER_DENSITY_CAP) / RIVER_DENSITY_CAP,
  );
  const count =
    Number.isFinite(parallelCount) && parallelCount > 0
      ? parallelCount
      : 0;
  const raw =
    RIVER_HW_MIN +
    (RIVER_HW_MAX - RIVER_HW_MIN) * normalized +
    count * RIVER_PARALLEL_HW_BONUS;
  return Math.min(RIVER_HW_MAX, Math.max(RIVER_HW_MIN, raw));
}

function periodsOverlap(
  left: RiverGeometryPeriodLike,
  right: RiverGeometryPeriodLike,
): boolean {
  const leftStart = isPeriodYear(left.start_year)
    ? left.start_year
    : isPeriodYear(left.end_year)
      ? left.end_year
      : null;
  const leftEnd = isPeriodYear(left.end_year) ? left.end_year : leftStart;
  const rightStart = isPeriodYear(right.start_year)
    ? right.start_year
    : isPeriodYear(right.end_year)
      ? right.end_year
      : null;
  const rightEnd = isPeriodYear(right.end_year) ? right.end_year : rightStart;
  if (leftStart === null || leftEnd === null || rightStart === null || rightEnd === null) {
    return false;
  }
  return Math.min(leftEnd, rightEnd) > Math.max(leftStart, rightStart);
}

/** 主干段对应的并立政权数：从并立 period 与主干年份重叠推导。 */
export function riverParallelOverlapCount(
  mainPeriod: RiverGeometryPeriodLike,
  parallelPeriods: readonly RiverGeometryPeriodLike[],
): number {
  let count = 0;
  for (const parallel of parallelPeriods) {
    if (periodsOverlap(mainPeriod, parallel)) count += 1;
  }
  return count;
}

export interface RiverMainSegment<
  T extends RiverGeometryPeriodLike = RiverGeometryPeriodLike,
> {
  period: T;
  index: number;
  /** 实际参与 sqrt 压缩的年份跨度（上古有保底）。 */
  span: number;
  /** sqrt(span) 压缩权重。 */
  weight: number;
  /** 归一化河道参数 [0,1]，前后各留 0.035 边距。 */
  t0: number;
  t1: number;
  tm: number;
  /** 主干段对应的并立政权数。 */
  parallelCount: number;
  density: number;
  /** 半宽 hw（px）。 */
  hw: number;
}

/**
 * 主干布局：t0/t1/tm 由 sqrt(span) 归一化（0.035..0.965），
 * 同时计算密度半宽 hw 与并立数。
 */
export function layoutRiverMainSegments<
  T extends RiverGeometryPeriodLike,
>(
  mainPeriods: readonly T[],
  parallelPeriods: readonly RiverGeometryPeriodLike[] = [],
): RiverMainSegment<T>[] {
  if (mainPeriods.length === 0) return [];
  const spans = mainPeriods.map((period) => riverPeriodSpan(period));
  const weights = spans.map((span) => Math.sqrt(span));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let acc = 0;
  return mainPeriods.map((period, index) => {
    const span = spans[index];
    const weight = weights[index];
    const t0 =
      RIVER_T_PADDING + RIVER_T_EXTENT * (total > 0 ? acc / total : 0);
    acc += weight;
    const t1 =
      RIVER_T_PADDING + RIVER_T_EXTENT * (total > 0 ? acc / total : 0);
    const parallelCount = riverParallelOverlapCount(period, parallelPeriods);
    const density = riverDensity(period, span);
    const hw = riverHalfWidth(period, parallelCount);
    return {
      period,
      index,
      span,
      weight,
      t0,
      t1,
      tm: (t0 + t1) / 2,
      parallelCount,
      density,
      hw,
    };
  });
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function smoothstep(value: number): number {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
}

export interface RiverWidthSegment {
  t0: number;
  t1: number;
  tm: number;
  hw: number;
}

/** 段间平滑插值（smoothstep），输入 t 为归一化河道参数。 */
export function riverWidthAt(
  segments: readonly RiverWidthSegment[],
  t: number,
): number {
  if (segments.length === 0) return RIVER_HW_MIN;
  const clamped = clamp01(t);
  let index = segments.findIndex((segment) => clamped < segment.t1);
  if (index < 0) index = segments.length - 1;
  const segment = segments[index];
  const previous = segments[Math.max(0, index - 1)];
  const next = segments[Math.min(segments.length - 1, index + 1)];
  if (clamped < segment.tm) {
    const denom = segment.tm - previous.tm || 1;
    return (
      previous.hw +
      (segment.hw - previous.hw) *
        smoothstep((clamped - previous.tm) / denom)
    );
  }
  const denom = next.tm - segment.tm || 1;
  return (
    segment.hw +
    (next.hw - segment.hw) *
      smoothstep((clamped - segment.tm) / denom)
  );
}

export interface RiverOverview<
  T extends RiverGeometryPeriodLike = RiverGeometryPeriodLike,
> {
  partition: RiverPartition<T>;
  main: RiverMainSegment<T>[];
  parallel: RiverParallelBucket<T>[];
  widthAt(t: number): number;
  findMain(id: string): RiverMainSegment<T> | undefined;
}

export function buildRiverOverview<T extends RiverGeometryPeriodLike>(
  periods: readonly T[],
  groupDefs: readonly RiverParallelGroupDef[] = RIVER_PARALLEL_GROUPS,
): RiverOverview<T> {
  const partition = partitionRiverPeriods(periods, groupDefs);
  const parallelPeriods = partition.parallel.flatMap(
    (bucket) => bucket.periods,
  );
  const main = layoutRiverMainSegments(partition.main, parallelPeriods);
  const byId = new Map(main.map((segment) => [segment.period.id, segment]));
  return {
    partition,
    main,
    parallel: partition.parallel,
    widthAt: (t: number) => riverWidthAt(main, t),
    findMain: (id: string) => byId.get(id),
  };
}

/* ------------------------------- 河道几何 ------------------------------- */

export type RiverControlPoint = readonly [number, number];

export interface RiverPoint {
  x: number;
  y: number;
}

export interface RiverSample extends RiverPoint {
  /** 单位切向。 */
  dx: number;
  dy: number;
  /** 单位法向（南岸方向为 +y）。 */
  nx: number;
  ny: number;
  /** 半宽 hw，由 widthFn(t) 给出。 */
  w: number;
}

/** 总览手工控制点（1440x560 量级）：源头小弯密、下游长缓弯，不规则摆动。 */
export const RIVER_OVERVIEW_CONTROL_POINTS: readonly RiverControlPoint[] = [
  [-80, 330],
  [120, 288],
  [300, 352],
  [470, 272],
  [625, 344],
  [760, 258],
  [905, 348],
  [1045, 270],
  [1185, 340],
  [1320, 292],
  [1510, 332],
];

/** 朝代放大手工控制点（1440x620 量级）。 */
export const RIVER_ZOOM_CONTROL_POINTS: readonly RiverControlPoint[] = [
  [-80, 322],
  [180, 252],
  [420, 338],
  [650, 246],
  [880, 340],
  [1100, 258],
  [1310, 332],
  [1510, 292],
];

export interface RiverGeometryOptions {
  samplesPerSegment?: number;
  bandSteps?: number;
  lineSteps?: number;
}

export interface RiverGeometry {
  readonly length: number;
  readonly samples: readonly RiverPoint[];
  /** 按弧长归一化参数 t 采样：返回位置、切向、法向与半宽 w。 */
  at(t: number): RiverSample;
  /** 返回河面闭合 band 的 SVG path d。 */
  band(t0: number, t1: number, scale?: number, steps?: number): string;
  /** 返回沿河偏移 offset（w 的比例）的 SVG path d。 */
  line(t0: number, t1: number, offset: number, steps?: number): string;
}

export interface RiverPolylineSampler {
  readonly points: readonly RiverPoint[];
  readonly length: number;
  /** 沿折线弧长取点（线性插值近似，不依赖 DOM getPointAtLength）。 */
  pointAtLength(distance: number): RiverPoint;
  pointAtFraction(fraction: number): RiverPoint;
}

export function createPolylineSampler(
  points: readonly RiverPoint[],
): RiverPolylineSampler {
  const cleaned =
    points.length > 0
      ? points.map((point) => ({ x: point.x, y: point.y }))
      : [{ x: 0, y: 0 }];
  const lengths: number[] = [0];
  for (let index = 1; index < cleaned.length; index += 1) {
    const previous = cleaned[index - 1];
    const current = cleaned[index];
    lengths.push(
      lengths[index - 1] + Math.hypot(current.x - previous.x, current.y - previous.y),
    );
  }
  const total = lengths[lengths.length - 1] ?? 0;

  const pointAtLength = (distance: number): RiverPoint => {
    if (cleaned.length === 1 || total <= 0) {
      return { x: cleaned[0].x, y: cleaned[0].y };
    }
    const d = Math.min(total, Math.max(0, Number.isFinite(distance) ? distance : 0));
    let index = 0;
    while (index < cleaned.length - 2 && lengths[index + 1] < d) {
      index += 1;
    }
    const segmentLength = lengths[index + 1] - lengths[index];
    const f = segmentLength > 0 ? (d - lengths[index]) / segmentLength : 0;
    const a = cleaned[index];
    const b = cleaned[index + 1];
    return {
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
    };
  };

  return {
    points: cleaned,
    length: total,
    pointAtLength,
    pointAtFraction: (fraction: number) =>
      pointAtLength(clamp01(fraction) * total),
  };
}

/** Catmull-Rom 中心线采样（纯函数）。 */
export function sampleCatmullRom(
  controlPoints: readonly RiverControlPoint[],
  samplesPerSegment = 26,
): RiverPoint[] {
  const raw = controlPoints
    .filter(
      (point) => Number.isFinite(point[0]) && Number.isFinite(point[1]),
    )
    .map(([x, y]) => ({ x, y }));
  if (raw.length === 0) return [{ x: 0, y: 0 }];
  if (raw.length === 1) return [{ x: raw[0].x, y: raw[0].y }];

  const steps =
    Number.isFinite(samplesPerSegment) && samplesPerSegment > 0
      ? Math.max(1, Math.floor(samplesPerSegment))
      : 26;
  const padded = [raw[0], ...raw, raw[raw.length - 1]];
  const out: RiverPoint[] = [];
  for (let i = 0; i < padded.length - 3; i += 1) {
    const p0 = padded[i];
    const p1 = padded[i + 1];
    const p2 = padded[i + 2];
    const p3 = padded[i + 3];
    for (let j = 0; j < steps; j += 1) {
      const t = j / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1.x +
          (-p0.x + p2.x) * t +
          (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
          (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
      const y =
        0.5 *
        (2 * p1.y +
          (-p0.y + p2.y) * t +
          (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
          (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
      out.push({ x, y });
    }
  }
  out.push({ x: raw[raw.length - 1].x, y: raw[raw.length - 1].y });
  return out;
}

function svgNumber(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Number(value.toFixed(digits));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export function createRiverGeometry(
  controlPoints: readonly RiverControlPoint[],
  widthFn: (t: number) => number,
  opts?: RiverGeometryOptions,
): RiverGeometry {
  const samples = sampleCatmullRom(
    controlPoints,
    opts?.samplesPerSegment ?? 26,
  );
  const sampler = createPolylineSampler(samples);
  const bandSteps =
    Number.isFinite(opts?.bandSteps) && (opts?.bandSteps ?? 0) > 0
      ? Math.max(1, Math.floor(opts?.bandSteps as number))
      : 90;
  const lineSteps =
    Number.isFinite(opts?.lineSteps) && (opts?.lineSteps ?? 0) > 0
      ? Math.max(1, Math.floor(opts?.lineSteps as number))
      : 90;

  const halfWidthAt = (t: number): number => {
    const value = widthFn(t);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };

  const at = (t: number): RiverSample => {
    const clamped = clamp01(t);
    const distance = clamped * sampler.length;
    const point = sampler.pointAtLength(distance);
    let dx = 1;
    let dy = 0;
    if (sampler.length > 0) {
      const epsilon = Math.max(0.001, sampler.length * 1e-4);
      const before = sampler.pointAtLength(Math.max(0, distance - epsilon));
      const after = sampler.pointAtLength(
        Math.min(sampler.length, distance + epsilon),
      );
      const rawDx = after.x - before.x;
      const rawDy = after.y - before.y;
      const magnitude = Math.hypot(rawDx, rawDy);
      if (magnitude > 1e-9) {
        dx = rawDx / magnitude;
        dy = rawDy / magnitude;
      }
    }
    return {
      x: point.x,
      y: point.y,
      dx,
      dy,
      nx: -dy,
      ny: dx,
      w: halfWidthAt(clamped),
    };
  };

  const band = (
    t0: number,
    t1: number,
    scale = 1,
    steps?: number,
  ): string => {
    const start = clamp01(t0);
    const end = clamp01(t1);
    const count =
      Number.isFinite(steps) && (steps ?? 0) > 0
        ? Math.max(1, Math.floor(steps as number))
        : bandSteps;
    const factor = Number.isFinite(scale) ? scale : 1;
    const left: string[] = [];
    const right: string[] = [];
    for (let index = 0; index <= count; index += 1) {
      const t = start + ((end - start) * index) / count;
      const point = at(t);
      const w = point.w * factor;
      left.push(
        `${svgNumber(point.x + point.nx * w)} ${svgNumber(point.y + point.ny * w)}`,
      );
      right.push(
        `${svgNumber(point.x - point.nx * w)} ${svgNumber(point.y - point.ny * w)}`,
      );
    }
    return `M${left.join(" L")} L${right.reverse().join(" L")} Z`;
  };

  const line = (
    t0: number,
    t1: number,
    offset: number,
    steps?: number,
  ): string => {
    const start = clamp01(t0);
    const end = clamp01(t1);
    const count =
      Number.isFinite(steps) && (steps ?? 0) > 0
        ? Math.max(1, Math.floor(steps as number))
        : lineSteps;
    const factor = Number.isFinite(offset) ? offset : 0;
    const points: string[] = [];
    for (let index = 0; index <= count; index += 1) {
      const t = start + ((end - start) * index) / count;
      const point = at(t);
      const w = point.w * factor;
      points.push(
        `${svgNumber(point.x + point.nx * w)} ${svgNumber(point.y + point.ny * w)}`,
      );
    }
    return `M${points.join(" L")}`;
  };

  return {
    length: sampler.length,
    samples: sampler.points,
    at,
    band,
    line,
  };
}

/* ------------------------------- 标签布局 ------------------------------- */

export interface RiverLabelOptions {
  viewWidth?: number;
  minInRiverHalfWidth?: number;
  minInRiverYearHalfWidth?: number;
  maxInRiverChars?: number;
  shorePaddingX?: number;
  shoreLift?: number;
  maxAngle?: number;
  minShoreYearSpanRatio?: number;
  /** 当前选中段 id：优先放置并保证完整可见。 */
  selectedId?: string;
}

export interface RiverLabelLeader {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface RiverLabelBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RiverLabelLayout {
  id: string;
  label: string;
  yearText: string;
  t: number;
  x: number;
  y: number;
  angle: number;
  inRiver: boolean;
  showYear: boolean;
  leader: RiverLabelLeader | null;
  anchorX: number;
  anchorY: number;
  /** 防撞后的字号（默认 16，挤时缩小）。 */
  fontSize: number;
  /** 标签与年份合并后的近似外接框，用于单测验证不重叠/不越界。 */
  bounds: RiverLabelBounds;
}

/** 河段标签默认转角上限：俯视河道小幅倾斜即可，避免文字被转角拉歪。 */
export const RIVER_LABEL_MAX_ANGLE = 12;

export function clampLabelAngle(
  angleDeg: number,
  limit = RIVER_LABEL_MAX_ANGLE,
): number {
  if (!Number.isFinite(angleDeg)) return 0;
  const max =
    Number.isFinite(limit) && limit > 0 ? limit : RIVER_LABEL_MAX_ANGLE;
  return Math.min(max, Math.max(-max, angleDeg));
}

const RIVER_LABEL_DEFAULT_FONT = 16;
/** 选中段默认放大字号；单字选中段再大一档（如「唐」）。 */
const RIVER_LABEL_SELECTED_FONT = 24;
const RIVER_LABEL_SELECTED_SINGLE_FONT = 30;
const RIVER_LABEL_MIN_FONT = 12;
const RIVER_YEAR_FONT = 10.5;
const RIVER_LABEL_LETTER_EM = 0.14;
const RIVER_YEAR_LETTER_EM = 0.04;

function measureRiverText(
  text: string,
  fontSize: number,
  letterEm: number,
): number {
  let width = 0;
  for (const char of Array.from(text)) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      if (char === " ") width += fontSize * 0.32;
      else if (char === "—" || char === "–") width += fontSize * 0.72;
      else width += fontSize * (0.58 + letterEm);
    } else {
      width += fontSize * (1 + letterEm);
    }
  }
  return width;
}

function compactYearForWidth(text: string): string {
  let seenBce = false;
  return text.replace(/公元前/g, (match) => {
    if (seenBce) return "前";
    seenBce = true;
    return match;
  });
}

function rotatedRectBounds(
  originX: number,
  originY: number,
  cx: number,
  cy: number,
  width: number,
  height: number,
  angleDeg: number,
): RiverLabelBounds {
  const radians = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const [rx, ry] of [
    [-width / 2, -height / 2],
    [width / 2, -height / 2],
    [width / 2, height / 2],
    [-width / 2, height / 2],
  ]) {
    const localX = cx + rx;
    const localY = cy + ry;
    const px = originX + localX * cos - localY * sin;
    const py = originY + localX * sin + localY * cos;
    x0 = Math.min(x0, px);
    y0 = Math.min(y0, py);
    x1 = Math.max(x1, px);
    y1 = Math.max(y1, py);
  }
  return { x0, y0, x1, y1 };
}

/**
 * 估算一段标签（主名 + 可选年份）的外接框。
 * 用几何原点（text x/y）与角度旋转估算，足够做防撞与边界裁切。
 */
export function riverLabelBounds(input: {
  x: number;
  y: number;
  angle: number;
  fontSize: number;
  label: string;
  inRiver: boolean;
  showYear: boolean;
  yearText: string;
}): RiverLabelBounds {
  const labelWidth = measureRiverText(
    input.label,
    input.fontSize,
    RIVER_LABEL_LETTER_EM,
  );
  const labelHeight = input.fontSize * 1.18;
  const boxes: RiverLabelBounds[] = [
    rotatedRectBounds(
      input.x,
      input.y,
      0,
      -input.fontSize * 0.34,
      labelWidth,
      labelHeight,
      input.angle,
    ),
  ];
  if (input.showYear && input.yearText) {
    const yearYear = compactYearForWidth(input.yearText);
    const yearWidth = measureRiverText(
      yearYear,
      RIVER_YEAR_FONT,
      RIVER_YEAR_LETTER_EM,
    );
    const yearHeight = RIVER_YEAR_FONT * 1.25;
    const offsetY = input.inRiver ? 19 : -19;
    boxes.push(
      rotatedRectBounds(
        input.x,
        input.y,
        0,
        offsetY - RIVER_YEAR_FONT * 0.34,
        yearWidth,
        yearHeight,
        input.angle,
      ),
    );
  }
  return {
    x0: Math.min(...boxes.map((box) => box.x0)),
    y0: Math.min(...boxes.map((box) => box.y0)),
    x1: Math.max(...boxes.map((box) => box.x1)),
    y1: Math.max(...boxes.map((box) => box.y1)),
  };
}

function boxesIntersect(
  left: RiverLabelBounds,
  right: RiverLabelBounds,
  gap = 3,
): boolean {
  return !(
    left.x1 + gap <= right.x0 ||
    right.x1 + gap <= left.x0 ||
    left.y1 + gap <= right.y0 ||
    right.y1 + gap <= left.y0
  );
}

function shiftBounds(
  bounds: RiverLabelBounds,
  dx: number,
  dy: number,
): RiverLabelBounds {
  return {
    x0: bounds.x0 + dx,
    y0: bounds.y0 + dy,
    x1: bounds.x1 + dx,
    y1: bounds.y1 + dy,
  };
}

/**
 * 主干段标签布局：
 * - hw 够宽（默认 >=19）且名字不超过 4 字：长进河面，沿河道走向小幅旋转（限幅 ±12°）；
 * - 选中段强制水平排布并放大（单字如「唐」更大），保证转角处字正、醒目；
 * - 否则贴北岸，附短引线；
 * - 年份小字：河面内需 hw>=27，岸边需河段跨度占比 >2% 且窄段只显名；
 * - 防撞：选中段优先占位并放大加粗；相邻标签依次尝试错位（挤不下时
 *   从河面上移到北岸错层，改用岸边深色字+引线）、缩小字号、隐藏年份，
 *   并把外接框夹在安全边距内（右侧留白避免裁切/渐隐遮住）。
 */
export function layoutRiverLabels<
  T extends RiverGeometryPeriodLike,
>(
  segments: readonly RiverMainSegment<T>[],
  geometry: RiverGeometry,
  opts?: RiverLabelOptions,
): RiverLabelLayout[] {
  const viewWidth =
    Number.isFinite(opts?.viewWidth) && (opts?.viewWidth ?? 0) > 0
      ? (opts?.viewWidth as number)
      : 1440;
  const minInRiverHalfWidth = opts?.minInRiverHalfWidth ?? 19;
  const minInRiverYearHalfWidth = opts?.minInRiverYearHalfWidth ?? 27;
  const maxInRiverChars = opts?.maxInRiverChars ?? 4;
  const shorePaddingX = opts?.shorePaddingX ?? 52;
  const shoreLift = opts?.shoreLift ?? 20;
  const maxAngle = opts?.maxAngle ?? RIVER_LABEL_MAX_ANGLE;
  const minShoreYearSpanRatio = opts?.minShoreYearSpanRatio ?? 0.02;
  const selectedId = opts?.selectedId ?? null;
  const edgePadding = Math.max(44, shorePaddingX);
  const topBound = 164;
  const bottomBound = 512;

  interface LabelSeed {
    segment: RiverMainSegment<T>;
    periodId: string;
    label: string;
    yearText: string;
    hasYear: boolean;
    inRiver: boolean;
    baseAngle: number;
    baseX: number;
    baseY: number;
    baseFontSize: number;
    baseShowYear: boolean;
    anchor: RiverSample;
    selected: boolean;
  }

  const seeds: LabelSeed[] = segments.map((segment) => {
    const period = segment.period;
    const rawName = (period.name_zh_cn ?? "").trim();
    const label = rawName.length > 0 ? rawName : period.id;
    const hasYear =
      isPeriodYear(period.start_year) || isPeriodYear(period.end_year);
    const yearText = hasYear
      ? formatYearRange(period.start_year, period.end_year)
      : "";
    const anchor = geometry.at(segment.tm);
    const inRiver =
      segment.hw >= minInRiverHalfWidth && label.length <= maxInRiverChars;
    const selected = selectedId === period.id;
    const spanPx = Math.abs(
      geometry.at(segment.t1).x - geometry.at(segment.t0).x,
    );
    const labelWidthAtBase = measureRiverText(
      label,
      RIVER_LABEL_DEFAULT_FONT,
      RIVER_LABEL_LETTER_EM,
    );
    const yearWidthAtBase = yearText
      ? measureRiverText(
          compactYearForWidth(yearText),
          RIVER_YEAR_FONT,
          RIVER_YEAR_LETTER_EM,
        )
      : 0;
    const compactLabelNarrow =
      label.length >= 2 && spanPx < labelWidthAtBase * 0.98;
    const compactYearNarrow =
      hasYear && spanPx < Math.max(yearWidthAtBase, labelWidthAtBase) + 4;
    const spanRatio =
      RIVER_T_EXTENT > 0
        ? (segment.t1 - segment.t0) / RIVER_T_EXTENT
        : 0;
    const selectedFontSize =
      label.length <= 1
        ? RIVER_LABEL_SELECTED_SINGLE_FONT
        : RIVER_LABEL_SELECTED_FONT;
    const baseFontSize = selected
      ? selectedFontSize
      : compactLabelNarrow
        ? Math.max(RIVER_LABEL_MIN_FONT + 1, RIVER_LABEL_DEFAULT_FONT - 2)
        : RIVER_LABEL_DEFAULT_FONT;

    if (inRiver) {
      // 选中段保持水平，避免转弯处大字沿斜线歪斜；其他段限幅小角度。
      const angle = selected
        ? 0
        : clampLabelAngle(
            (Math.atan2(anchor.dy, anchor.dx) * 180) / Math.PI,
            maxAngle,
          );
      const shift = label.length >= 4 ? -36 : 0;
      return {
        segment,
        periodId: period.id,
        label,
        yearText,
        hasYear,
        inRiver: true,
        baseAngle: angle,
        baseX: anchor.x + anchor.dx * shift,
        baseY: anchor.y + anchor.dy * shift,
        baseFontSize,
        baseShowYear:
          hasYear &&
          segment.hw >= minInRiverYearHalfWidth &&
          !compactYearNarrow,
        anchor,
        selected,
      };
    }

    const baseX = Math.min(
      viewWidth - edgePadding,
      Math.max(edgePadding, anchor.x),
    );
    const baseY = anchor.y - anchor.w - shoreLift;
    return {
      segment,
      periodId: period.id,
      label,
      yearText,
      hasYear,
      inRiver: false,
      baseAngle: 0,
      baseX,
      baseY,
      baseFontSize,
      baseShowYear:
        hasYear &&
        spanRatio > minShoreYearSpanRatio &&
        !compactYearNarrow,
      anchor,
      selected,
    };
  });

  const placed: RiverLabelBounds[] = [];
  const layouts = new Map<string, RiverLabelLayout>();
  const orderedSeeds = [...seeds].sort((left, right) => {
    if (left.selected !== right.selected) return left.selected ? -1 : 1;
    return left.segment.index - right.segment.index;
  });

  interface LabelCandidateSpec {
    inRiver: boolean;
    x: number;
    y: number;
    angle: number;
    offsets: number[];
  }

  const buildSpecs = (seed: LabelSeed): LabelCandidateSpec[] => {
    if (seed.selected) {
      return [
        {
          inRiver: seed.inRiver,
          x: seed.baseX,
          y: seed.baseY,
          angle: seed.inRiver ? seed.baseAngle : 0,
          offsets: [0],
        },
      ];
    }
    const specs: LabelCandidateSpec[] = [];
    if (seed.inRiver) {
      // 先在河面里保持居中，挤不下再上移到北岸错层（深色字 + 引线）。
      specs.push({
        inRiver: true,
        x: seed.baseX,
        y: seed.baseY,
        angle: seed.baseAngle,
        offsets: [0],
      });
      const shoreX = Math.min(
        viewWidth - edgePadding,
        Math.max(edgePadding, seed.anchor.x),
      );
      specs.push({
        inRiver: false,
        x: shoreX,
        y: seed.anchor.y - seed.anchor.w - shoreLift,
        angle: 0,
        offsets: [0, -22, -44, -66, 20],
      });
    } else {
      specs.push({
        inRiver: false,
        x: seed.baseX,
        y: seed.baseY,
        angle: 0,
        offsets: [0, -22, -44, -66, 18, -88],
      });
    }
    return specs;
  };

  for (const seed of orderedSeeds) {
    const fontCandidates: number[] = [seed.baseFontSize];
    if (!seed.selected) {
      if (seed.baseFontSize > RIVER_LABEL_MIN_FONT + 2) {
        fontCandidates.push(seed.baseFontSize - 2);
      }
      if (seed.baseFontSize > RIVER_LABEL_MIN_FONT + 1) {
        fontCandidates.push(
          Math.max(RIVER_LABEL_MIN_FONT, seed.baseFontSize - 3),
        );
      }
      if (seed.baseFontSize > RIVER_LABEL_MIN_FONT) {
        fontCandidates.push(RIVER_LABEL_MIN_FONT);
      }
    }
    const uniqueFonts = Array.from(new Set(fontCandidates));

    const yearVariants: boolean[] = seed.baseShowYear
      ? seed.selected
        ? [true]
        : [true, false]
      : [false];

    let chosen:
      | {
          x: number;
          y: number;
          fontSize: number;
          showYear: boolean;
          inRiver: boolean;
          angle: number;
          bounds: RiverLabelBounds;
        }
      | null = null;

    // 每个候选布局：先保持字号与年份尝试错位；再缩小字号；最后才放弃年份。
    const specs = buildSpecs(seed);
    outer: for (const spec of specs) {
      for (const showYear of yearVariants) {
        for (const fontSize of uniqueFonts) {
          for (const dy of spec.offsets) {
            const rawBounds = riverLabelBounds({
              x: spec.x,
              y: spec.y + dy,
              angle: spec.angle,
              fontSize,
              label: seed.label,
              inRiver: spec.inRiver,
              showYear,
              yearText: seed.yearText,
            });
            const halfX = (rawBounds.x1 - rawBounds.x0) / 2;
            const clampedX = Math.min(
              viewWidth - edgePadding - halfX,
              Math.max(edgePadding + halfX, spec.x),
            );
            let bounds = shiftBounds(rawBounds, clampedX - spec.x, 0);
            let shiftY = 0;
            if (bounds.y1 > bottomBound) shiftY = bottomBound - bounds.y1;
            else if (bounds.y0 < topBound) shiftY = topBound - bounds.y0;
            bounds = shiftBounds(bounds, 0, shiftY);
            if (!placed.some((other) => boxesIntersect(bounds, other, 4))) {
              chosen = {
                x: clampedX,
                y: spec.y + dy + shiftY,
                fontSize,
                showYear,
                inRiver: spec.inRiver,
                angle: spec.angle,
                bounds,
              };
              break outer;
            }
          }
        }
      }
    }

    if (!chosen) {
      // 极端拥挤时兜底：保持字号，放到首位并夹进安全区，保证标签不被裁切。
      const showYear = seed.selected ? seed.baseShowYear : false;
      const fallbackSpec = specs[specs.length - 1];
      const rawBounds = riverLabelBounds({
        x: fallbackSpec.x,
        y: fallbackSpec.y,
        angle: fallbackSpec.angle,
        fontSize: seed.baseFontSize,
        label: seed.label,
        inRiver: fallbackSpec.inRiver,
        showYear,
        yearText: seed.yearText,
      });
      const halfX = (rawBounds.x1 - rawBounds.x0) / 2;
      const clampedX = Math.min(
        viewWidth - edgePadding - halfX,
        Math.max(edgePadding + halfX, fallbackSpec.x),
      );
      let bounds = shiftBounds(rawBounds, clampedX - fallbackSpec.x, 0);
      let shiftY = 0;
      if (bounds.y1 > bottomBound) shiftY = bottomBound - bounds.y1;
      else if (bounds.y0 < topBound) shiftY = topBound - bounds.y0;
      bounds = shiftBounds(bounds, 0, shiftY);
      chosen = {
        x: clampedX,
        y: fallbackSpec.y + shiftY,
        fontSize: seed.baseFontSize,
        showYear,
        inRiver: fallbackSpec.inRiver,
        angle: fallbackSpec.angle,
        bounds,
      };
    }

    placed.push(chosen.bounds);
    const leader = chosen.inRiver
      ? null
      : {
          x1: seed.anchor.x,
          y1: seed.anchor.y - seed.anchor.w * 0.9,
          x2: chosen.x,
          y2: chosen.y + 7,
        };
    layouts.set(seed.periodId, {
      id: seed.periodId,
      label: seed.label,
      yearText: seed.yearText,
      t: seed.segment.tm,
      x: chosen.x,
      y: chosen.y,
      angle: chosen.angle,
      inRiver: chosen.inRiver,
      showYear: chosen.showYear,
      leader,
      anchorX: seed.anchor.x,
      anchorY: seed.anchor.y,
      fontSize: chosen.fontSize,
      bounds: chosen.bounds,
    });
  }

  return segments.map((segment) => {
    const layout = layouts.get(segment.period.id);
    if (layout) return layout;
    const period = segment.period;
    const anchor = geometry.at(segment.tm);
    return {
      id: period.id,
      label: period.name_zh_cn ?? period.id,
      yearText: "",
      t: segment.tm,
      x: anchor.x,
      y: anchor.y,
      angle: 0,
      inRiver: false,
      showYear: false,
      leader: null,
      anchorX: anchor.x,
      anchorY: anchor.y,
      fontSize: RIVER_LABEL_DEFAULT_FONT,
      bounds: {
        x0: anchor.x,
        y0: anchor.y,
        x1: anchor.x,
        y1: anchor.y,
      },
    };
  });
}

/* ------------------------- 朝代放大事件节点标签 ------------------------- */

export interface RiverZoomEventLabelSeed {
  id: string;
  /** 节点在事件河坐标系中的位置。 */
  x: number;
  y: number;
  /** 节点半径，用于让标签离开圆点。 */
  radius?: number;
  label: string;
  /** 可选年份小字；过密或窄处自动省略。 */
  yearText?: string;
}

export interface RiverZoomEventLabelOptions {
  viewWidth?: number;
  viewHeight?: number;
  sideMargin?: number;
  topMargin?: number;
  bottomMargin?: number;
  fontSize?: number;
  minFontSize?: number;
  yearFontSize?: number;
  /** 标签块与节点圆点之间的间距。 */
  labelGap?: number;
  /** 同一岸每错一层向外增加的像素。 */
  stackStep?: number;
  /** 单岸最多尝试的错层数。 */
  maxStacks?: number;
  gap?: number;
  /** 常显标签最大字数，超出截断加省略号。 */
  maxChars?: number;
  /** 实在拥挤时进一步缩短到的字数。 */
  shortChars?: number;
  /** 需要避让的已有矩形（如已放置的事件卡片）。 */
  avoidBounds?: readonly RiverLabelBounds[];
}

export interface RiverZoomEventLabelLayout {
  id: string;
  text: string;
  /** 主标签水平居中锚点与基线。 */
  x: number;
  y: number;
  side: "above" | "below";
  stack: number;
  fontSize: number;
  showYear: boolean;
  yearText: string;
  yearX: number;
  yearY: number;
  yearFontSize: number;
  /** 极端拥挤放不下时为 false（降级为悬停显名），仍保证可见标签互不重叠。 */
  visible: boolean;
  bounds: RiverLabelBounds;
}

export function truncateRiverZoomLabel(text: string, maxChars: number): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const limit =
    Number.isFinite(maxChars) && maxChars >= 1
      ? Math.max(1, Math.floor(maxChars))
      : 9;
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;
  if (limit === 1) return "…";
  return `${chars.slice(0, limit - 1).join("")}…`;
}

/**
 * 朝代放大事件河：major 节点常显小字标签的纯函数布局。
 *
 * - 按 x 排序后两岸交替（奇偶错岸），贴节点向外排；
 * - 同岸冲突时先在当前层省略年份/缩小字号/缩短名称，接着再逐层向外错开（stack）；
 * - bounds 按保守字宽/字距估算并加每侧安全 padding，冲突 gap 留足肉眼呼吸感；
 * - 过密时尽量常显；极端挤不下才标记 visible=false 降级为悬停显名，保证不重叠；
 * - 可选避让卡片等已有障碍矩形，所有可见标签夹在安全边距内。
 */
export function layoutRiverZoomEventLabels(
  seeds: readonly RiverZoomEventLabelSeed[],
  opts?: RiverZoomEventLabelOptions,
): RiverZoomEventLabelLayout[] {
  const viewWidth =
    Number.isFinite(opts?.viewWidth) && (opts?.viewWidth ?? 0) > 0
      ? (opts?.viewWidth as number)
      : 1440;
  const viewHeight =
    Number.isFinite(opts?.viewHeight) && (opts?.viewHeight ?? 0) > 0
      ? (opts?.viewHeight as number)
      : 560;
  const sideMargin = Math.max(0, opts?.sideMargin ?? 10);
  const topMargin = Math.max(0, opts?.topMargin ?? 44);
  const bottomMargin = Math.max(0, opts?.bottomMargin ?? 14);
  const baseFont =
    Number.isFinite(opts?.fontSize) && (opts?.fontSize ?? 0) > 0
      ? (opts?.fontSize as number)
      : 11.5;
  const minFont =
    Number.isFinite(opts?.minFontSize) && (opts?.minFontSize ?? 0) > 0
      ? Math.min(baseFont, opts?.minFontSize as number)
      : Math.min(baseFont, 9.5);
  const yearFont =
    Number.isFinite(opts?.yearFontSize) && (opts?.yearFontSize ?? 0) > 0
      ? (opts?.yearFontSize as number)
      : 9.5;
  const labelGap = Math.max(0, opts?.labelGap ?? 5);
  const stackStep =
    Number.isFinite(opts?.stackStep) && (opts?.stackStep ?? 0) > 0
      ? (opts?.stackStep as number)
      : 31;
  const maxStacks = Math.max(
    0,
    Math.floor(
      Number.isFinite(opts?.maxStacks) ? (opts?.maxStacks as number) : 7,
    ),
  );
  // 给防撞留真实安全边距：字形估算偏保守（宽/字距系数上调），再加每侧 padding
  // 覆盖 3px 描边与抗锯齿的可见外溢，避免只按理想字框计算而相互贴压。
  const gap = Math.max(0, opts?.gap ?? 8);
  const maxChars = Math.max(
    2,
    Math.floor(Number.isFinite(opts?.maxChars) ? (opts?.maxChars as number) : 9),
  );
  const shortChars = Math.max(
    2,
    Math.min(
      maxChars,
      Math.floor(
        Number.isFinite(opts?.shortChars) ? (opts?.shortChars as number) : 4,
      ),
    ),
  );
  const boundsPadX = 2;
  const boundsPadY = 2;
  const widthFactor = 1.03;
  const nameLetterEm = 0.06;
  const yearLetterEm = 0.04;
  const yearGap = 2;

  const placed: RiverLabelBounds[] = [];
  for (const obstacle of opts?.avoidBounds ?? []) {
    if (
      Number.isFinite(obstacle.x0) &&
      Number.isFinite(obstacle.y0) &&
      Number.isFinite(obstacle.x1) &&
      Number.isFinite(obstacle.y1) &&
      obstacle.x1 >= obstacle.x0 &&
      obstacle.y1 >= obstacle.y0
    ) {
      placed.push({ ...obstacle });
    }
  }

  const ordered = seeds
    .map((seed, index) => ({ seed, index }))
    .sort(
      (left, right) =>
        left.seed.x - right.seed.x || left.index - right.index,
    );
  const results: RiverZoomEventLabelLayout[] = new Array(seeds.length);
  const fonts =
    baseFont > minFont + 0.01 ? [baseFont, minFont] : [baseFont];

  const makeLayout = (
    seed: RiverZoomEventLabelSeed,
    text: string,
    side: "above" | "below",
    stack: number,
    fontSize: number,
    showYear: boolean,
    compactYear: string,
  ): RiverZoomEventLabelLayout => {
    const hasYear = showYear && Boolean(compactYear);
    const nameWidth =
      measureRiverText(text, fontSize, nameLetterEm) * widthFactor;
    const nameHeight = fontSize * 1.2;
    const yearWidth = hasYear
      ? measureRiverText(compactYear, yearFont, yearLetterEm) * widthFactor
      : 0;
    const yearHeight = hasYear ? yearFont * 1.2 : 0;
    const contentWidth = Math.max(nameWidth, yearWidth);
    const contentHeight = nameHeight + (hasYear ? yearGap + yearHeight : 0);
    const blockWidth = contentWidth + boundsPadX * 2;
    const blockHeight = contentHeight + boundsPadY * 2;
    const halfWidth = blockWidth / 2;
    const minX = sideMargin + halfWidth;
    const maxX = Math.max(minX, viewWidth - sideMargin - halfWidth);
    const x = Math.min(maxX, Math.max(minX, seed.x));
    const radius =
      Number.isFinite(seed.radius) && (seed.radius ?? 0) >= 0
        ? (seed.radius as number)
        : 7.4;
    const outward = radius + labelGap + stack * stackStep;
    const top =
      side === "above"
        ? seed.y - outward - blockHeight
        : seed.y + outward;
    const bounds: RiverLabelBounds = {
      x0: x - halfWidth,
      y0: top,
      x1: x + halfWidth,
      y1: top + blockHeight,
    };
    const contentTop = top + boundsPadY;
    const nameTop =
      side === "above" && hasYear
        ? contentTop + yearHeight + yearGap
        : contentTop;
    const yearTop =
      side === "above"
        ? contentTop
        : contentTop + nameHeight + yearGap;
    return {
      id: seed.id,
      text,
      x,
      y: nameTop + nameHeight * 0.82,
      side,
      stack,
      fontSize,
      showYear: hasYear,
      yearText: compactYear,
      yearX: x,
      yearY: hasYear ? yearTop + yearHeight * 0.82 : nameTop + nameHeight * 0.82,
      yearFontSize: yearFont,
      visible: false,
      bounds,
    };
  };

  ordered.forEach(({ seed, index }, orderIndex) => {
    const rawLabel = (seed.label ?? "").trim() || seed.id;
    const compactYear = compactYearForWidth((seed.yearText ?? "").trim());
    const fullText = truncateRiverZoomLabel(rawLabel, maxChars);
    const shortText = truncateRiverZoomLabel(rawLabel, shortChars);
    const variants =
      shortText !== fullText && Array.from(rawLabel).length > shortChars
        ? [fullText, shortText]
        : [fullText];
    const preferredSide: "above" | "below" =
      orderIndex % 2 === 0 ? "above" : "below";
    const otherSide: "above" | "below" =
      preferredSide === "above" ? "below" : "above";
    const sides: ("above" | "below")[] = [preferredSide, otherSide];
    const yearVariants = compactYear ? [true, false] : [false];

    let chosen: RiverZoomEventLabelLayout | null = null;
    // 由近到远逐层尝试；同一层先把年份省略/名称缩短的候选试完，
    // 再向外扩展错层，密集区域不会为了保住年份/全名而一路堆到远处或被迫隐藏。
    outer: for (let stack = 0; stack <= maxStacks; stack += 1) {
      for (const text of variants) {
        for (const side of sides) {
          for (const fontSize of fonts) {
            for (const showYear of yearVariants) {
              const candidate = makeLayout(
                seed,
                text,
                side,
                stack,
                fontSize,
                showYear,
                compactYear,
              );
              const { bounds } = candidate;
              if (
                bounds.x0 < sideMargin ||
                bounds.x1 > viewWidth - sideMargin ||
                bounds.y0 < topMargin ||
                bounds.y1 > viewHeight - bottomMargin
              ) {
                continue;
              }
              if (
                placed.some((other) => boxesIntersect(bounds, other, gap))
              ) {
                continue;
              }
              chosen = { ...candidate, visible: true };
              break outer;
            }
          }
        }
      }
    }

    if (!chosen) {
      // 实在挤不下：降级为悬停显名，不参与占位也不与其他标签重叠。
      chosen = makeLayout(
        seed,
        fullText,
        preferredSide,
        0,
        baseFont,
        false,
        compactYear,
      );
    }
    if (chosen.visible) placed.push(chosen.bounds);
    results[index] = chosen;
  });

  return results;
}

/* ------------------------------- 支流路径 ------------------------------- */

export interface RiverBranchPath {
  path: string;
  start: RiverPoint;
  end: RiverPoint;
  control1: RiverPoint;
  control2: RiverPoint;
  labelX: number;
  labelY: number;
  fromT: number;
  toT: number;
  depth: number;
}

/**
 * 南岸单侧分汊再汇合的 cubic 支流：
 * 起终点在主干南岸（y + hw*0.55），两个控制点压到更南侧（+depth），
 * 曲线整体位于主干下方，不穿越主干。
 */
export function buildRiverBranchPath(
  geometry: RiverGeometry,
  fromT: number,
  toT: number,
  depth: number,
  opts?: { bankOffset?: number },
): RiverBranchPath {
  const from = geometry.at(fromT);
  const to = geometry.at(toT);
  const bankOffset = opts?.bankOffset ?? 0.55;
  const safeDepth =
    Number.isFinite(depth) && depth > 0 ? depth : 76;
  const start: RiverPoint = {
    x: from.x,
    y: from.y + from.w * bankOffset,
  };
  const end: RiverPoint = {
    x: to.x,
    y: to.y + to.w * bankOffset,
  };
  const deltaX = to.x - from.x;
  const controlY =
    Math.max(from.y, to.y, start.y, end.y) + safeDepth;
  const control1: RiverPoint = {
    x: from.x + deltaX * 0.28,
    y: controlY,
  };
  const control2: RiverPoint = {
    x: to.x - deltaX * 0.28,
    y: controlY,
  };
  const path =
    `M${svgNumber(start.x)} ${svgNumber(start.y)} ` +
    `C${svgNumber(control1.x)} ${svgNumber(control1.y)} ` +
    `${svgNumber(control2.x)} ${svgNumber(control2.y)} ` +
    `${svgNumber(end.x)} ${svgNumber(end.y)}`;
  return {
    path,
    start,
    end,
    control1,
    control2,
    labelX: (from.x + to.x) / 2,
    labelY: controlY + 30,
    fromT,
    toT,
    depth: safeDepth,
  };
}

/* ------------------------------- 朝代放大 ------------------------------- */

export interface RiverStageLike {
  start_year: number;
  end_year: number;
  event_count: number;
}

/** 阶段密度半宽：13..30，密度 = event_count / max(span, 40) * 100。 */
export const RIVER_STAGE_HW_MIN = 13;
export const RIVER_STAGE_HW_MAX = 30;

export function riverStageHalfWidth(stage: RiverStageLike): number {
  const span = Math.max(stage.end_year - stage.start_year, 40);
  const rawCount = stage.event_count;
  const count =
    typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0
      ? rawCount
      : 0;
  const density = (count / span) * 100;
  const normalized = Math.sqrt(
    Math.min(density, RIVER_DENSITY_CAP) / RIVER_DENSITY_CAP,
  );
  return (
    RIVER_STAGE_HW_MIN +
    (RIVER_STAGE_HW_MAX - RIVER_STAGE_HW_MIN) * normalized
  );
}

/** 年份 → t：开方压缩 sqrt((year-start)/(end-start))，限幅 0..1。 */
export function riverZoomT(
  year: number,
  startYear: number,
  endYear: number,
): number {
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(startYear) ||
    !Number.isFinite(endYear)
  ) {
    return 0;
  }
  const span = endYear - startYear;
  if (span <= 0) return year <= startYear ? 0 : 1;
  return Math.sqrt(clamp01((year - startYear) / span));
}

/** t → 年份：riverZoomT 的逆变换 start + t² * (end - start)。 */
export function riverZoomYearAt(
  t: number,
  startYear: number,
  endYear: number,
): number {
  if (!Number.isFinite(startYear) || !Number.isFinite(endYear)) return 0;
  const clamped = clamp01(t);
  return startYear + clamped * clamped * (endYear - startYear);
}

export interface RiverZoomInput {
  startYear: number;
  endYear: number;
  stages: readonly RiverStageLike[];
}

export interface RiverZoomModel {
  startYear: number;
  endYear: number;
  stages: readonly RiverStageLike[];
  stageHalfWidths: number[];
  tOf(year: number): number;
  yearAt(t: number): number;
  widthAt(t: number): number;
  geometry(
    controlPoints?: readonly RiverControlPoint[],
    opts?: RiverGeometryOptions,
  ): RiverGeometry;
}

export function createRiverZoom(input: RiverZoomInput): RiverZoomModel {
  const { startYear, endYear, stages } = input;
  const stageHalfWidths = stages.map((stage) => riverStageHalfWidth(stage));
  const tOf = (year: number): number =>
    riverZoomT(year, startYear, endYear);
  const yearAt = (t: number): number =>
    riverZoomYearAt(t, startYear, endYear);
  const widthAt = (t: number): number => {
    if (stages.length === 0) return RIVER_STAGE_HW_MIN;
    const year = yearAt(t);
    let index = stages.findIndex((stage) => year < stage.end_year);
    if (index < 0) index = stages.length - 1;
    const stage = stages[index];
    const previousWidth = stageHalfWidths[Math.max(0, index - 1)];
    const currentWidth = stageHalfWidths[index];
    const f = clamp01(
      (year - stage.start_year) /
        Math.max(stage.end_year - stage.start_year, 1),
    );
    return previousWidth + (currentWidth - previousWidth) * smoothstep(f);
  };
  return {
    startYear,
    endYear,
    stages,
    stageHalfWidths,
    tOf,
    yearAt,
    widthAt,
    geometry: (
      controlPoints: readonly RiverControlPoint[] = RIVER_ZOOM_CONTROL_POINTS,
      opts?: RiverGeometryOptions,
    ) => createRiverGeometry(controlPoints, widthAt, opts),
  };
}

/* --------------------------- 放大态卡片防撞布局 --------------------------- */

export type RiverZoomCardSide = "above" | "below";

export interface RiverZoomCardSeed {
  id: string;
  x: number;
  y: number;
}

export interface RiverZoomCardPlacement extends RiverZoomCardSeed {
  cardX: number;
  side: RiverZoomCardSide;
  stack: number;
}

export interface RiverZoomCardLayoutOptions<T extends RiverZoomCardSeed = RiverZoomCardSeed> {
  viewWidth?: number;
  viewHeight?: number;
  /** 卡片中心距左右边缘的最小距离（默认 150）。 */
  sideMargin?: number;
  cardHalfWidth?: number;
  cardHeight?: number;
  /** 卡片贴河点与河岸的垂直留白（默认 32）。 */
  cardOffset?: number;
  /** 同岸上下错层的步长（默认 96，需大于卡高 + 间距）。 */
  cardStep?: number;
  topMargin?: number;
  bottomMargin?: number;
  gap?: number;
  /** 可选两岸偏好（默认严格按 index 奇偶交替）。 */
  preferredSide?: (item: T, index: number) => RiverZoomCardSide;
}

function positiveOption(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function finiteOption(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 事件河卡片防撞布局：
 * - 卡片两岸严格交替（above / below）；
 * - 同岸先上下错层，错层放不下再横向错开，保证外接框不重叠、不越出画布；
 * - 输出 cardX / side / stack 供引线与 CSS transform 共用同一套几何。
 */
export function layoutRiverZoomCards<T extends RiverZoomCardSeed>(
  items: readonly T[],
  opts?: RiverZoomCardLayoutOptions,
): Array<T & { cardX: number; side: RiverZoomCardSide; stack: number }> {
  const viewWidth = positiveOption(opts?.viewWidth, 1440);
  const viewHeight = positiveOption(opts?.viewHeight, 720);
  const sideMargin = positiveOption(opts?.sideMargin, 150);
  const cardHalfWidth = positiveOption(opts?.cardHalfWidth, 82);
  const cardHeight = positiveOption(opts?.cardHeight, 88);
  const cardOffset = finiteOption(opts?.cardOffset, 32);
  const cardStep = positiveOption(opts?.cardStep, 96);
  const topMargin = finiteOption(opts?.topMargin, 64);
  const bottomMargin = finiteOption(opts?.bottomMargin, 14);
  const gap = finiteOption(opts?.gap, 8);
  const minCenter = sideMargin;
  const maxCenter = Math.max(minCenter, viewWidth - sideMargin);

  interface CardRect {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }

  const rectFor = (
    centerX: number,
    anchorY: number,
    side: RiverZoomCardSide,
    stack: number,
  ): CardRect => {
    const edgeY =
      side === "above"
        ? anchorY - cardOffset - stack * cardStep
        : anchorY + cardOffset + stack * cardStep;
    return side === "above"
      ? {
          x0: centerX - cardHalfWidth,
          y0: edgeY - cardHeight,
          x1: centerX + cardHalfWidth,
          y1: edgeY,
        }
      : {
          x0: centerX - cardHalfWidth,
          y0: edgeY,
          x1: centerX + cardHalfWidth,
          y1: edgeY + cardHeight,
        };
  };

  const overlaps = (left: CardRect, right: CardRect): boolean =>
    !(
      left.x1 + gap <= right.x0 ||
      right.x1 + gap <= left.x0 ||
      left.y1 + gap <= right.y0 ||
      right.y1 + gap <= left.y0
    );

  const fits = (rect: CardRect): boolean =>
    rect.x0 >= 8 &&
    rect.x1 <= viewWidth - 8 &&
    rect.y0 >= topMargin &&
    rect.y1 <= viewHeight - bottomMargin;

  const placed: Record<RiverZoomCardSide, CardRect[]> = {
    above: [],
    below: [],
  };
  const horizontalJump = cardHalfWidth * 2 + gap;

  return items.map((item, index) => {
    const side: RiverZoomCardSide =
      opts?.preferredSide?.(item, index) ??
      (index % 2 === 0 ? "above" : "below");
    const desiredX = Math.min(maxCenter, Math.max(minCenter, item.x));
    const shifts = [0, horizontalJump, -horizontalJump, horizontalJump * 2, -horizontalJump * 2];
    let chosen: { x: number; stack: number } | null = null;

    for (const shift of shifts) {
      const rawX = desiredX + shift;
      const centerX = Math.min(maxCenter, Math.max(minCenter, rawX));
      if (Math.abs(centerX - rawX) > 0.5) continue;
      for (let stack = 0; stack <= 4; stack += 1) {
        const rect = rectFor(centerX, item.y, side, stack);
        if (!fits(rect)) continue;
        if (!placed[side].some((other) => overlaps(rect, other))) {
          chosen = { x: centerX, stack };
          break;
        }
      }
      if (chosen) break;
    }

    if (!chosen) {
      // 极端拥挤兜底：选冲突最少的错层，避免卡片叠成一团。
      let best = { x: desiredX, stack: 0 };
      let bestConflicts = Number.POSITIVE_INFINITY;
      for (let stack = 0; stack <= 4; stack += 1) {
        const rect = rectFor(desiredX, item.y, side, stack);
        const conflicts = placed[side].filter((other) =>
          overlaps(rect, other),
        ).length;
        if (conflicts === 0) {
          best = { x: desiredX, stack };
          break;
        }
        if (conflicts < bestConflicts) {
          bestConflicts = conflicts;
          best = { x: desiredX, stack };
        }
      }
      chosen = best;
    }

    placed[side].push(rectFor(chosen.x, item.y, side, chosen.stack));
    return { ...item, cardX: chosen.x, side, stack: chosen.stack };
  });
}

/* --------------------------- 故事支流与采样近似 --------------------------- */

export interface RiverStoryBranchOptions {
  /** 支流向南弯出的深度（px），默认 228。 */
  depth?: number;
  /** 起点/终点相对主河半宽落到南岸的比例，默认 0.96。 */
  bankOffset?: number;
  /** 起终点离开南岸的额外像素偏移，默认 2。 */
  endpointOffset?: number;
  /** 默认沿弧长均匀放 nodeCount 个节点；与 nodeFractions 二选一。 */
  nodeCount?: number;
  /** 自定义节点弧长比例（0..1）。 */
  nodeFractions?: readonly number[];
  /** 二次贝塞尔采样份数，默认 64。 */
  samples?: number;
}

export interface RiverStoryNode {
  fraction: number;
  distance: number;
  x: number;
  y: number;
}

export interface RiverStoryBranch {
  path: string;
  start: RiverPoint;
  end: RiverPoint;
  control: RiverPoint;
  labelX: number;
  labelY: number;
  length: number;
  pointAtLength(distance: number): RiverPoint;
  pointAtFraction(fraction: number): RiverPoint;
  nodes: RiverStoryNode[];
}

export function sampleQuadraticBezier(
  start: RiverPoint,
  control: RiverPoint,
  end: RiverPoint,
  steps = 64,
): RiverPoint[] {
  const count =
    Number.isFinite(steps) && steps > 0 ? Math.max(1, Math.floor(steps)) : 64;
  const out: RiverPoint[] = [];
  for (let index = 0; index <= count; index += 1) {
    const t = index / count;
    const inverse = 1 - t;
    out.push({
      x:
        inverse * inverse * start.x +
        2 * inverse * t * control.x +
        t * t * end.x,
      y:
        inverse * inverse * start.y +
        2 * inverse * t * control.y +
        t * t * end.y,
    });
  }
  return out;
}

/**
 * 故事支流（二次贝塞尔弧线）与节点参数化：
 * 不依赖 DOM getPointAtLength，用采样折线 + 线性插值近似 pointAtLength。
 */
export function buildRiverStoryBranch(
  geometry: RiverGeometry,
  startT: number,
  endT: number,
  opts?: RiverStoryBranchOptions,
): RiverStoryBranch {
  const from = geometry.at(startT);
  const to = geometry.at(endT);
  const depth =
    Number.isFinite(opts?.depth) && (opts?.depth ?? 0) > 0
      ? (opts?.depth as number)
      : 228;
  const bankOffset = Number.isFinite(opts?.bankOffset)
    ? (opts?.bankOffset as number)
    : 0.96;
  const endpointOffset = Number.isFinite(opts?.endpointOffset)
    ? (opts?.endpointOffset as number)
    : 2;
  // 从主河南岸分叉：起点沿法向落到南岸，避免从河心或远岸起弧。
  const start: RiverPoint = {
    x: from.x,
    y: from.y + from.w * bankOffset + endpointOffset,
  };
  const end: RiverPoint = {
    x: to.x,
    y: to.y + to.w * bankOffset + endpointOffset,
  };
  const control: RiverPoint = {
    x: (from.x + to.x) / 2,
    y: Math.max(from.y, to.y, start.y, end.y) + depth,
  };
  const path =
    `M${svgNumber(start.x)} ${svgNumber(start.y)} ` +
    `Q${svgNumber(control.x)} ${svgNumber(control.y)} ` +
    `${svgNumber(end.x)} ${svgNumber(end.y)}`;
  const samples = sampleQuadraticBezier(
    start,
    control,
    end,
    opts?.samples ?? 64,
  );
  const sampler = createPolylineSampler(samples);

  let fractions: number[];
  if (opts?.nodeFractions && opts.nodeFractions.length > 0) {
    fractions = opts.nodeFractions.map((fraction) => clamp01(fraction));
  } else {
    const count = Math.max(0, Math.floor(opts?.nodeCount ?? 0));
    fractions = Array.from(
      { length: count },
      (_, index) => (index + 0.5) / Math.max(count, 1),
    );
  }
  const nodes: RiverStoryNode[] = fractions.map((fraction) => {
    const point = sampler.pointAtFraction(fraction);
    return {
      fraction,
      distance: fraction * sampler.length,
      x: point.x,
      y: point.y,
    };
  });

  return {
    path,
    start,
    end,
    control,
    labelX: control.x,
    labelY:
      start.y * 0.25 + control.y * 0.5 + end.y * 0.25 + 42,
    length: sampler.length,
    pointAtLength: sampler.pointAtLength,
    pointAtFraction: sampler.pointAtFraction,
    nodes,
  };
}
