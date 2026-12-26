/**
 * 历史树目录的纯函数层（无 React 依赖，便于单测）。
 *
 * 树层级：朝代 → 阶段 → 事件。只根据已加载的 period detail 构建，
 * 不编造承继关系；时间重叠的朝代通过 periodsOverlap 如实标出「并存」。
 */
import {
  PERIOD_ERA_GROUPS,
  eventsForStage,
  stageDisplayTitle,
} from "./periodDetailHelpers";
import {
  formatYearRange,
  normalizeRelationDirection,
  relationTier,
  type RelationTierName,
} from "./river";
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticPeriodEvent,
  SemanticPeriodStage,
} from "./semanticTypes";

function isKnownYear(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value !== 0;
}

function normalizedText(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function matchesQuery(value: string | null | undefined, needle: string): boolean {
  if (!needle) return false;
  return normalizedText(value).includes(needle);
}

export function stageKey(periodId: string, index: number): string {
  return `${periodId}::${index}`;
}

export interface TreeEventNode {
  event: SemanticPeriodEvent;
  matched: boolean;
}

export interface TreeStageNode {
  key: string;
  periodId: string;
  index: number;
  stage: SemanticPeriodStage;
  title: string;
  events: TreeEventNode[];
  matched: boolean;
  /** 后端未给出阶段时，把该朝代全部事件合成一个「全期」阶段。 */
  synthetic: boolean;
}

export interface TreePeriodNode {
  id: string;
  period: SemanticPeriod;
  eraLabel: string;
  rangeLabel: string;
  loaded: boolean;
  stages: TreeStageNode[];
  /** 与当前朝代时间区间真实重叠的其它朝代 id（不含自身）。 */
  concurrentIds: string[];
  matched: boolean;
}

export interface TreeEraGroup {
  label: string;
  periods: TreePeriodNode[];
}

/** 按传统大时代排序时期（未知项落到「其他」），保留输入中的顺序作为组内顺序。 */
export function orderTreePeriods(
  periods: readonly SemanticPeriod[],
): { period: SemanticPeriod; eraLabel: string }[] {
  const byId = new Map(periods.map((period) => [period.id, period]));
  const used = new Set<string>();
  const ordered: { period: SemanticPeriod; eraLabel: string }[] = [];
  for (const group of PERIOD_ERA_GROUPS) {
    for (const id of group.ids) {
      if (used.has(id)) continue;
      const period = byId.get(id);
      if (!period) continue;
      used.add(id);
      ordered.push({ period, eraLabel: group.label });
    }
  }
  for (const period of periods) {
    if (used.has(period.id)) continue;
    used.add(period.id);
    ordered.push({ period, eraLabel: "其他" });
  }
  return ordered;
}

/**
 * 两个朝代的时间区间是否真实重叠。
 * 边界相接（如唐 907 结束、五代 907 开始）不算重叠，避免把前后相继误标为并存。
 * 任一端缺年份时无法判定，返回 false（不编造并存关系）。
 */
export function periodsOverlap(a: SemanticPeriod, b: SemanticPeriod): boolean {
  if (a.id === b.id) return false;
  if (
    !isKnownYear(a.start_year) ||
    !isKnownYear(a.end_year) ||
    !isKnownYear(b.start_year) ||
    !isKnownYear(b.end_year)
  ) {
    return false;
  }
  return a.start_year < b.end_year && b.start_year < a.end_year;
}

/** 计算每个朝代与哪些朝代并存（按传入 periods 的顺序）。 */
export function computeConcurrentPeriods(
  periods: readonly SemanticPeriod[],
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const period of periods) result.set(period.id, []);
  for (let i = 0; i < periods.length; i += 1) {
    for (let j = i + 1; j < periods.length; j += 1) {
      const left = periods[i];
      const right = periods[j];
      if (!periodsOverlap(left, right)) continue;
      result.get(left.id)?.push(right.id);
      result.get(right.id)?.push(left.id);
    }
  }
  return result;
}

function syntheticPeriodStage(
  period: SemanticPeriod,
  events: readonly SemanticPeriodEvent[],
): SemanticPeriodStage {
  const eventStarts = events
    .map((event) => event.start_year)
    .filter(isKnownYear);
  const eventEnds = events
    .map((event) => event.end_year)
    .filter(isKnownYear);
  const start = isKnownYear(period.start_year)
    ? period.start_year
    : eventStarts.length
      ? Math.min(...eventStarts)
      : 0;
  const end = isKnownYear(period.end_year)
    ? period.end_year
    : eventEnds.length
      ? Math.max(...eventEnds)
      : start;
  return {
    index: 0,
    start_year: start,
    end_year: end,
    opening_event_id: "",
    opening_event_name: "",
    event_count: events.length,
  };
}

/** 构建树层级：朝代 → 阶段 → 事件；未加载详情的朝代只有朝代节点。 */
export function buildHistoryTree(
  periods: readonly SemanticPeriod[],
  details: Readonly<Record<string, SemanticPeriodDetail>>,
): TreePeriodNode[] {
  const concurrent = computeConcurrentPeriods(periods);
  return orderTreePeriods(periods).map(({ period, eraLabel }) => {
    const detail = details[period.id];
    const loaded = Boolean(detail);
    const stages: TreeStageNode[] =
      detail && loaded
        ? (detail.stages ?? []).length
          ? (detail.stages ?? []).map((stage) => ({
              key: stageKey(period.id, stage.index),
              periodId: period.id,
              index: stage.index,
              stage,
              title: stageDisplayTitle(stage, period.name_zh_cn, detail.stages),
              events: eventsForStage(detail.events ?? [], stage).map(
                (event) => ({ event, matched: false }),
              ),
              matched: false,
              synthetic: false,
            }))
          : (detail.events ?? []).length
            ? (() => {
                const stage = syntheticPeriodStage(period, detail.events);
                return [
                  {
                    key: stageKey(period.id, stage.index),
                    periodId: period.id,
                    index: stage.index,
                    stage,
                    title: stageDisplayTitle(stage, period.name_zh_cn, [stage]),
                    events: detail.events.map((event) => ({
                      event,
                      matched: false,
                    })),
                    matched: false,
                    synthetic: true,
                  },
                ];
              })()
            : []
        : [];
    return {
      id: period.id,
      period,
      eraLabel,
      rangeLabel: formatYearRange(
        period.start_year,
        period.end_year,
        period.date_precision === "approximate",
      ),
      loaded,
      stages,
      concurrentIds: concurrent.get(period.id) ?? [],
      matched: false,
    };
  });
}

/** 把朝代节点按连续的大时代标签分组（用于渲染分区）。 */
export function groupTreeByEra(
  nodes: readonly TreePeriodNode[],
): TreeEraGroup[] {
  const groups: TreeEraGroup[] = [];
  for (const node of nodes) {
    const last = groups[groups.length - 1];
    if (last && last.label === node.eraLabel) {
      last.periods.push(node);
    } else {
      groups.push({ label: node.eraLabel, periods: [node] });
    }
  }
  return groups;
}

export interface TreeSearchResult {
  query: string;
  active: boolean;
  /** 搜索时只保留匹配分支；清空时等于原节点。 */
  nodes: TreePeriodNode[];
  matchedPeriodIds: string[];
  matchedStageKeys: string[];
  matchedEventIds: string[];
  expandPeriodIds: string[];
  expandStageKeys: string[];
  /** 所有尚未加载详情的朝代。 */
  unloadedPeriodIds: string[];
  /** 仅朝代名命中、但详情尚未加载的朝代（其事件无法被搜索）。 */
  matchingUnloadedPeriodIds: string[];
  totalMatches: number;
}

/**
 * 在已加载的树数据中过滤朝代/阶段/事件，并给出需要自动展开的祖先链。
 * 未加载详情的朝代只参与朝代名匹配，同时回传未加载列表让界面提示按需加载。
 */
export function searchHistoryTree(
  nodes: readonly TreePeriodNode[],
  rawQuery: string,
): TreeSearchResult {
  const query = rawQuery.trim();
  const unloadedPeriodIds = nodes
    .filter((node) => !node.loaded)
    .map((node) => node.id);
  if (!query) {
    return {
      query: "",
      active: false,
      nodes: [...nodes],
      matchedPeriodIds: [],
      matchedStageKeys: [],
      matchedEventIds: [],
      expandPeriodIds: [],
      expandStageKeys: [],
      unloadedPeriodIds,
      matchingUnloadedPeriodIds: [],
      totalMatches: 0,
    };
  }
  const needle = query.toLowerCase();
  const filteredNodes: TreePeriodNode[] = [];
  const matchedPeriodIds: string[] = [];
  const matchedStageKeys: string[] = [];
  const matchedEventIds: string[] = [];
  const expandPeriodIds: string[] = [];
  const expandStageSet = new Set<string>();
  const matchingUnloadedPeriodIds: string[] = [];

  for (const node of nodes) {
    const periodMatched =
      matchesQuery(node.period.name_zh_cn, needle) ||
      matchesQuery(node.period.name_raw, needle);

    if (!node.loaded) {
      if (!periodMatched) continue;
      matchedPeriodIds.push(node.id);
      matchingUnloadedPeriodIds.push(node.id);
      expandPeriodIds.push(node.id);
      filteredNodes.push({ ...node, matched: true });
      continue;
    }

    const filteredStages: TreeStageNode[] = [];
    for (const stage of node.stages) {
      const stageMatched =
        matchesQuery(stage.title, needle) ||
        matchesQuery(stage.stage.opening_event_name, needle);
      const eventMatchedFlags = stage.events.map((item) =>
        matchesQuery(item.event.name_zh_cn, needle),
      );
      const hasMatchedEvent = eventMatchedFlags.some(Boolean);

      if (stageMatched) {
        matchedStageKeys.push(stage.key);
        expandStageSet.add(stage.key);
      }
      if (hasMatchedEvent) {
        expandStageSet.add(stage.key);
        stage.events.forEach((item, index) => {
          if (eventMatchedFlags[index]) matchedEventIds.push(item.event.id);
        });
      }

      if (periodMatched) {
        filteredStages.push({
          ...stage,
          matched: stageMatched,
          events: stage.events.map((item, index) => ({
            event: item.event,
            matched: eventMatchedFlags[index],
          })),
        });
      } else if (stageMatched) {
        filteredStages.push({
          ...stage,
          matched: true,
          events: stage.events.map((item, index) => ({
            event: item.event,
            matched: eventMatchedFlags[index],
          })),
        });
      } else if (hasMatchedEvent) {
        filteredStages.push({
          ...stage,
          matched: false,
          events: stage.events
            .map((item, index) => ({
              event: item.event,
              matched: eventMatchedFlags[index],
            }))
            .filter((item) => item.matched),
        });
      }
    }

    if (periodMatched) matchedPeriodIds.push(node.id);
    if (!periodMatched && !filteredStages.length) continue;
    expandPeriodIds.push(node.id);
    filteredNodes.push({
      ...node,
      matched: periodMatched,
      stages: filteredStages,
    });
  }

  return {
    query,
    active: true,
    nodes: filteredNodes,
    matchedPeriodIds,
    matchedStageKeys,
    matchedEventIds,
    expandPeriodIds,
    expandStageKeys: Array.from(expandStageSet),
    unloadedPeriodIds,
    matchingUnloadedPeriodIds,
    totalMatches:
      matchedPeriodIds.length + matchedStageKeys.length + matchedEventIds.length,
  };
}

/** 把文本按查询词切成高亮片段（大小写不敏感；query 为空时返回整段）。 */
export interface HighlightSegment {
  text: string;
  match: boolean;
}

export function splitHighlight(
  text: string,
  rawQuery: string,
): HighlightSegment[] {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle || !text) return [{ text, match: false }];
  const haystack = text.toLowerCase();
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index < 0) break;
    if (index > cursor) {
      segments.push({ text: text.slice(cursor, index), match: false });
    }
    segments.push({
      text: text.slice(index, index + needle.length),
      match: true,
    });
    cursor = index + needle.length;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments.length ? segments : [{ text, match: false }];
}

export interface TreeEventLocation {
  periodId: string;
  stageKey: string;
  eventId: string;
}

/** 在完整树里定位某个事件（用未过滤的节点，搜索中也能定位当前抽屉事件）。 */
export function locateEventInTree(
  nodes: readonly TreePeriodNode[],
  eventId: string | null | undefined,
): TreeEventLocation | null {
  if (!eventId) return null;
  for (const node of nodes) {
    for (const stage of node.stages) {
      for (const item of stage.events) {
        if (item.event.id === eventId) {
          return { periodId: node.id, stageKey: stage.key, eventId };
        }
      }
    }
  }
  return null;
}

export interface TreeCurrentLocation {
  periodId: string;
  stageKey: string | null;
  eventId: string | null;
  eventFound: boolean;
  periodFound: boolean;
  expandPeriodIds: string[];
  expandStageKeys: string[];
  scrollTarget: "event" | "period" | null;
}

/**
 * 当前阅读位置高亮定位：
 * - 抽屉事件在树中时，展开其朝代/阶段并滚动到事件行；
 * - 否则展开并滚动到当前选中朝代（展开其阶段）；
 * - 事件未加载/不存在时退回朝代级高亮，不编造定位。
 */
export function locateInHistoryTree(
  nodes: readonly TreePeriodNode[],
  selectedPeriodId: string,
  currentEventId?: string | null,
): TreeCurrentLocation {
  const eventLocation = locateEventInTree(nodes, currentEventId);
  const selectedNode =
    nodes.find((node) => node.id === selectedPeriodId) ?? null;
  const eventNode = eventLocation
    ? nodes.find((node) => node.id === eventLocation.periodId) ?? null
    : null;

  const expandPeriodSet = new Set<string>();
  const expandStageSet = new Set<string>();
  if (eventLocation) expandPeriodSet.add(eventLocation.periodId);
  if (selectedNode) {
    expandPeriodSet.add(selectedNode.id);
    for (const stage of selectedNode.stages) expandStageSet.add(stage.key);
  }
  if (eventLocation) expandStageSet.add(eventLocation.stageKey);

  const periodFound = Boolean(selectedNode || eventNode);
  return {
    periodId: eventLocation?.periodId ?? selectedPeriodId,
    stageKey: eventLocation?.stageKey ?? null,
    eventId: eventLocation?.eventId ?? null,
    eventFound: Boolean(eventLocation),
    periodFound,
    expandPeriodIds: Array.from(expandPeriodSet),
    expandStageKeys: Array.from(expandStageSet),
    scrollTarget: eventLocation
      ? "event"
      : selectedNode
        ? "period"
        : null,
  };
}

/** 关系动线展示项：保留已有真实关系，仅做方向归一与动词标签收敛。 */
export interface TreeRelationStep {
  eventId: string;
  name: string;
  verb: string;
  tier: RelationTierName;
}

export interface TreeRelationFlow {
  incoming: TreeRelationStep[];
  outgoing: TreeRelationStep[];
}

export interface TreeRelationLookup {
  nameOf: (eventId: string) => string | null | undefined;
  yearOf: (eventId: string) => number | null | undefined;
}

const TIER_ORDER: Record<RelationTierName, number> = {
  caused: 0,
  helped: 1,
  before: 2,
  belongs: 3,
};

/**
 * 给定事件的真实关系，拆成「前驱 → 当前事件 → 后继」两段，
 * 复用 river.ts 的 normalizeRelationDirection 归一方向，并用 relationTier 的标签做动词。
 */
export function buildEventRelationFlow(
  eventId: string,
  relations: readonly SemanticEventRelation[],
  lookup: TreeRelationLookup,
): TreeRelationFlow {
  if (!eventId || !relations.length) return { incoming: [], outgoing: [] };
  const years = new Map<string, number | null | undefined>();
  for (const relation of relations) {
    for (const id of [relation.source_event_id, relation.target_event_id]) {
      if (!years.has(id)) years.set(id, lookup.yearOf(id));
    }
  }
  const incoming: TreeRelationStep[] = [];
  const outgoing: TreeRelationStep[] = [];
  const seen = new Set<string>();
  for (const relation of relations) {
    if (
      relation.source_event_id !== eventId &&
      relation.target_event_id !== eventId
    ) {
      continue;
    }
    const normalized = normalizeRelationDirection(relation, years);
    const tier = relationTier(relation.relation_type ?? "").tier;
    const label = normalized.label || relationTier(relation.relation_type ?? "").label;
    if (normalized.toId === eventId && normalized.fromId !== eventId) {
      const otherId = normalized.fromId;
      const key = `in:${otherId}:${relation.relation_type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const name =
        lookup.nameOf(otherId) ??
        (otherId === relation.source_event_id
          ? relation.source_event_name
          : relation.target_event_name) ??
        "关联事件";
      incoming.push({ eventId: otherId, name, verb: label, tier });
    } else if (normalized.fromId === eventId && normalized.toId !== eventId) {
      const otherId = normalized.toId;
      const key = `out:${otherId}:${relation.relation_type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const name =
        lookup.nameOf(otherId) ??
        (otherId === relation.source_event_id
          ? relation.source_event_name
          : relation.target_event_name) ??
        "关联事件";
      outgoing.push({ eventId: otherId, name, verb: label, tier });
    }
  }
  const sortSteps = (steps: TreeRelationStep[]) =>
    steps.sort((left, right) => TIER_ORDER[left.tier] - TIER_ORDER[right.tier]);
  return { incoming: sortSteps(incoming), outgoing: sortSteps(outgoing) };
}
