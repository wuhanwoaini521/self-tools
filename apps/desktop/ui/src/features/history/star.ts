/**
 * 历史星图（第二期）：纯函数数据层。
 *
 * - 布局只依赖事件年份与 id，确定性（同数据同位置）；
 * - 关系方向复用 river.ts 的 normalizeRelationDirection / relationTier；
 * - 只保留时期内两端都在的事件关系，重复对去重，避免连线噪点；
 * - 孤点事件标记 isolated，由视图用归属细线连到朝代中心星。
 */
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodEvent,
} from "./semanticTypes";
import {
  normalizeRelationDirection,
  relationTier,
  type RelationTierName,
} from "./river";

export const STAR_VIEW_WIDTH = 1440;
export const STAR_VIEW_HEIGHT = 820;
export const STAR_LAYOUT_LEFT = 104;
export const STAR_LAYOUT_RIGHT = 1336;
export const STAR_LAYOUT_TOP = 190;
export const STAR_LAYOUT_BOTTOM = 728;

/** 列表中事件年份（空值排最后）。 */
function isFiniteYear(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export type StarImportance = "critical" | "major" | "minor";

export interface StarViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StarLabelBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface StarNode {
  id: string;
  event: SemanticPeriodEvent;
  name: string;
  year: number | null;
  endYear: number | null;
  importance: StarImportance;
  summary: string;
  /** 时间排序坐标（0 起，越小越早）。 */
  rank: number;
  x: number;
  y: number;
  isolated: boolean;
  /** critical 常显标签的占位框（用于防撞与单测）。 */
  labelBounds: StarLabelBounds | null;
}

export interface StarEdge {
  id: string;
  fromId: string;
  toId: string;
  relationType: string;
  tier: RelationTierName;
  verb: string;
  description: string;
  /** SVG path（已在布局阶段确定，缩小/放大不变形）。 */
  path: string;
}

export interface StarLayoutOptions {
  width?: number;
  height?: number;
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

export interface StarLayout {
  width: number;
  height: number;
  center: { x: number; y: number };
  nodes: StarNode[];
  edges: StarEdge[];
  nodeById: ReadonlyMap<string, StarNode>;
  adjacency: ReadonlyMap<string, readonly string[]>;
  isolatedIds: string[];
}

const TIER_RANK: Record<RelationTierName, number> = {
  caused: 0,
  helped: 1,
  before: 2,
  belongs: 3,
};

const CRITICAL_LABEL_TOP = 45;
const CRITICAL_LABEL_BOTTOM = 38;
const CRITICAL_LABEL_GAP = 10;

function normalizeImportance(value: string | null | undefined): StarImportance {
  const key = (value ?? "").trim().toLowerCase();
  if (key === "critical") return "critical";
  if (key === "major") return "major";
  return "minor";
}

/** 稳定哈希（FNV-1a 变体），用于确定性初始位置/抖动，不使用 Math.random。 */
function hashString(input: string): number {
  let hash = 2166136261 >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function unitHash(input: string): number {
  return (hashString(input) % 100000) / 100000;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function measureStarText(
  text: string,
  fontSize: number,
  letterEm = 0,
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

function compareEvents(left: SemanticPeriodEvent, right: SemanticPeriodEvent): number {
  const leftYear = isFiniteYear(left.start_year)
    ? left.start_year
    : Number.POSITIVE_INFINITY;
  const rightYear = isFiniteYear(right.start_year)
    ? right.start_year
    : Number.POSITIVE_INFINITY;
  if (leftYear !== rightYear) return leftYear < rightYear ? -1 : 1;
  const leftEnd = isFiniteYear(left.end_year)
    ? left.end_year
    : Number.POSITIVE_INFINITY;
  const rightEnd = isFiniteYear(right.end_year)
    ? right.end_year
    : Number.POSITIVE_INFINITY;
  if (leftEnd !== rightEnd) return leftEnd < rightEnd ? -1 : 1;
  return compareCodePoints(left.id, right.id);
}

function criticalLabelBox(node: Pick<StarNode, "id" | "name" | "year" | "x" | "y">): StarLabelBounds {
  const nameWidth = measureStarText(node.name, 15, 0.04) + 14;
  const yearWidth = measureStarText(
    node.year === null ? "年代不详" : formatStarYear(node.year),
    11,
    0.14,
  ) + 8;
  const width = Math.max(nameWidth, yearWidth);
  return {
    x0: node.x - width / 2,
    x1: node.x + width / 2,
    y0: node.y - CRITICAL_LABEL_TOP,
    y1: node.y + CRITICAL_LABEL_BOTTOM,
  };
}

function boxesOverlap(
  left: StarLabelBounds,
  right: StarLabelBounds,
  gap: number,
): boolean {
  return (
    left.x0 < right.x1 + gap &&
    left.x1 + gap > right.x0 &&
    left.y0 < right.y1 + gap &&
    left.y1 + gap > right.y0
  );
}

const CHAIN_LABEL_FONT_SIZE = 13;
const CHAIN_LABEL_BASE_Y = -16;
const CHAIN_LABEL_HALF_HEIGHT = 11;
const CHAIN_LABEL_GAP = 6;
const CHAIN_LABEL_STEP = 48;

function chainLabelText(node: Pick<StarNode, "name" | "year">): string {
  return `${node.name} · ${formatStarYear(node.year)}`;
}

function chainLabelBox(node: StarNode, offsetY: number): StarLabelBounds {
  if (node.importance === "critical") {
    const base = node.labelBounds ?? criticalLabelBox(node);
    return {
      x0: base.x0,
      x1: base.x1,
      y0: base.y0 + offsetY,
      y1: base.y1 + offsetY,
    };
  }
  const width =
    measureStarText(chainLabelText(node), CHAIN_LABEL_FONT_SIZE) + 10;
  const centerY = node.y + CHAIN_LABEL_BASE_Y + offsetY;
  return {
    x0: node.x - width / 2,
    x1: node.x + width / 2,
    y0: centerY - CHAIN_LABEL_HALF_HEIGHT,
    y1: centerY + CHAIN_LABEL_HALF_HEIGHT,
  };
}

export interface StarChainLabelPlacement {
  id: string;
  offsetY: number;
  box: StarLabelBounds;
}

/**
 * 走读/聚焦链标签防撞：按 x 顺序贪心错层，重叠时上下挪动整行标签。
 * 返回每个可见节点的 y 偏移量（相对节点坐标系原点）。
 */
export function layoutStarChainLabels(
  layout: StarLayout,
  visibleIds: readonly string[],
): Map<string, StarChainLabelPlacement> {
  const placements = new Map<string, StarChainLabelPlacement>();
  const seen = new Set<string>();
  const visibleNodes: StarNode[] = [];
  for (const id of visibleIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = layout.nodeById.get(id);
    if (node) visibleNodes.push(node);
  }
  visibleNodes.sort((left, right) => {
    if (left.x !== right.x) return left.x - right.x;
    return compareCodePoints(left.id, right.id);
  });

  const obstacles: StarLabelBounds[] = [];
  for (const node of layout.nodes) {
    if (node.importance !== "critical" || seen.has(node.id)) continue;
    obstacles.push(node.labelBounds ?? criticalLabelBox(node));
  }

  const candidates = [0];
  for (let step = 1; step <= 16; step += 1) {
    candidates.push(step * CHAIN_LABEL_STEP);
    candidates.push(-step * CHAIN_LABEL_STEP);
  }

  for (const node of visibleNodes) {
    let chosenOffset = 0;
    let chosenBox = chainLabelBox(node, 0);
    let chosenBadgeBox = badgeBounds(node, 0);
    for (const offset of candidates) {
      const box = chainLabelBox(node, offset);
      const badgeBox = badgeBounds(node, offset);
      if (
        !obstacles.some(
          (other) =>
            boxesOverlap(other, box, CHAIN_LABEL_GAP) ||
            boxesOverlap(other, badgeBox, CHAIN_LABEL_GAP),
        )
      ) {
        chosenOffset = offset;
        chosenBox = box;
        chosenBadgeBox = badgeBox;
        break;
      }
    }
    obstacles.push(chosenBox, chosenBadgeBox);
    placements.set(node.id, {
      id: node.id,
      offsetY: chosenOffset,
      box: chosenBox,
    });
  }
  return placements;
}

function badgeBounds(node: StarNode, offsetY: number): StarLabelBounds {
  const offset = starBadgeOffset(node, offsetY);
  const cx = node.x + offset.x;
  const cy = node.y + offset.y;
  const radius = 9;
  return {
    x0: cx - radius,
    x1: cx + radius,
    y0: cy - radius,
    y1: cy + radius,
  };
}

/**
 * 星图全景镜头：包含全部星位与常显标签，横向留边；
 * 纵向保留完整画布高度，避免顶部标题/底部图例遮挡星位。
 */
export function fitStarOverviewViewBox(
  layout: StarLayout,
  padding = 48,
): StarViewBox {
  if (!layout.nodes.length) {
    return {
      x: 0,
      y: 0,
      width: layout.width,
      height: layout.height,
    };
  }
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  for (const node of layout.nodes) {
    const box = node.labelBounds ?? {
      x0: node.x - 22,
      x1: node.x + 22,
      y0: node.y - 22,
      y1: node.y + 22,
    };
    if (box.x0 < minX) minX = box.x0;
    if (box.x1 > maxX) maxX = box.x1;
  }
  const pad = Math.max(0, padding);
  const x0 = clamp(minX - pad, 0, layout.width);
  const x1 = clamp(maxX + pad, 0, layout.width);
  return {
    x: x0,
    y: 0,
    width: Math.max(1, x1 - x0),
    height: layout.height,
  };
}

interface RelationCandidate {
  fromId: string;
  toId: string;
  relationType: string;
  tier: RelationTierName;
  verb: string;
  description: string;
  confidence: number | null;
}

function isBetterCandidate(
  candidate: RelationCandidate,
  current: RelationCandidate,
): boolean {
  const tierDiff = TIER_RANK[candidate.tier] - TIER_RANK[current.tier];
  if (tierDiff !== 0) return tierDiff < 0;
  const descA = candidate.description ? 1 : 0;
  const descB = current.description ? 1 : 0;
  if (descA !== descB) return descA > descB;
  const confA = candidate.confidence ?? 0;
  const confB = current.confidence ?? 0;
  if (confA !== confB) return confA > confB;
  const typeDiff = compareCodePoints(
    candidate.relationType,
    current.relationType,
  );
  if (typeDiff !== 0) return typeDiff < 0;
  const fromDiff = compareCodePoints(candidate.fromId, current.fromId);
  if (fromDiff !== 0) return fromDiff < 0;
  return compareCodePoints(candidate.toId, current.toId) < 0;
}

function cleanRelationDescription(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** 只保留两端都在当前朝代的事件关系，按无向事件对去重（优先因果 > 帮忙 > 时间 > 归属）。 */
export function buildStarEdges(
  events: readonly SemanticPeriodEvent[],
  relations: readonly SemanticEventRelation[],
): Omit<StarEdge, "path">[] {
  const eventIds = new Set(events.map((event) => event.id));
  const years = new Map<string, number | null | undefined>(
    events.map((event) => [event.id, event.start_year]),
  );
  const bestByPair = new Map<string, RelationCandidate>();
  for (const relation of relations) {
    if (
      !eventIds.has(relation.source_event_id) ||
      !eventIds.has(relation.target_event_id)
    ) {
      continue;
    }
    const normalized = normalizeRelationDirection(relation, years);
    if (normalized.fromId === normalized.toId) continue;
    const tierInfo = relationTier(relation.relation_type ?? "");
    const candidate: RelationCandidate = {
      fromId: normalized.fromId,
      toId: normalized.toId,
      relationType: (relation.relation_type ?? "").trim().toLowerCase(),
      tier: tierInfo.tier,
      verb: tierInfo.label,
      description: cleanRelationDescription(relation.description_zh_cn),
      confidence: relation.confidence ?? null,
    };
    const pairKey = [candidate.fromId, candidate.toId].sort().join("|");
    const current = bestByPair.get(pairKey);
    if (!current || isBetterCandidate(candidate, current)) {
      bestByPair.set(pairKey, candidate);
    }
  }
  return [...bestByPair.values()]
    .sort((left, right) => {
      const fromDiff = compareCodePoints(left.fromId, right.fromId);
      if (fromDiff !== 0) return fromDiff;
      const toDiff = compareCodePoints(left.toId, right.toId);
      if (toDiff !== 0) return toDiff;
      return compareCodePoints(left.relationType, right.relationType);
    })
    .map((candidate) => ({
      id: `${candidate.fromId}->${candidate.toId}:${candidate.relationType}`,
      fromId: candidate.fromId,
      toId: candidate.toId,
      relationType: candidate.relationType,
      tier: candidate.tier,
      verb: candidate.verb,
      description: candidate.description,
    }));
}

function buildEdgePath(
  from: { x: number; y: number },
  to: { x: number; y: number },
): string {
  // 关系线统一为直线段：作为星座线下的次级层，不画弧线以免交叠成线团。
  return `M${from.x.toFixed(2)} ${from.y.toFixed(2)} L${to.x.toFixed(2)} ${to.y.toFixed(2)}`;
}

/** 确定性星位布局：x 按时间排序从左到右，y 用固定种子松弛 + critical 标签防撞。 */
export function buildStarLayout(
  events: readonly SemanticPeriodEvent[],
  relations: readonly SemanticEventRelation[],
  options: StarLayoutOptions = {},
): StarLayout {
  const width = options.width ?? STAR_VIEW_WIDTH;
  const height = options.height ?? STAR_VIEW_HEIGHT;
  const left = options.left ?? STAR_LAYOUT_LEFT;
  const right = options.right ?? STAR_LAYOUT_RIGHT;
  const top = options.top ?? STAR_LAYOUT_TOP;
  const bottom = options.bottom ?? STAR_LAYOUT_BOTTOM;
  const spanX = Math.max(1, right - left);
  const spanY = Math.max(1, bottom - top);

  const sortedEvents = [...events].sort(compareEvents);
  const total = sortedEvents.length;

  const nodes: StarNode[] = sortedEvents.map((event, rank) => {
    const x =
      total <= 1
        ? (left + right) / 2
        : left + (rank / (total - 1)) * spanX;
    const golden = ((rank + 0.5) * 0.6180339887498949) % 1;
    const jitter = (unitHash(`star-y:${event.id}`) - 0.5) * 0.1;
    const y = top + clamp(golden + jitter, 0.02, 0.98) * spanY;
    return {
      id: event.id,
      event,
      name: event.name_zh_cn,
      year: isFiniteYear(event.start_year) ? event.start_year : null,
      endYear: isFiniteYear(event.end_year) ? event.end_year : null,
      importance: normalizeImportance(event.importance),
      summary: (event.summary_zh_cn ?? "").replace(/\s+/g, " ").trim(),
      rank,
      x,
      y,
      isolated: true,
      labelBounds: null,
    };
  });

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edgeData = buildStarEdges(sortedEvents, relations);
  const adjacency = new Map<string, string[]>(
    nodes.map((node) => [node.id, []]),
  );
  for (const edge of edgeData) {
    adjacency.get(edge.fromId)?.push(edge.toId);
    adjacency.get(edge.toId)?.push(edge.fromId);
  }
  for (const node of nodes) {
    node.isolated = (adjacency.get(node.id)?.length ?? 0) === 0;
  }

  const centerY = (top + bottom) / 2;
  // 只在 y 方向松弛：保持时间 x 单调（左早右晚）。
  const iterations = nodes.length > 1 ? 150 : 0;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const displacement = new Float64Array(nodes.length);
    const fade = 1 - (iteration / iterations) * 0.45;
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j += 1) {
        const b = nodes[j];
        const dx = b.x - a.x;
        const minDistance = a.importance === "critical" || b.importance === "critical" ? 36 : 27;
        if (Math.abs(dx) >= minDistance) continue;
        const requiredY = Math.sqrt(Math.max(0, minDistance * minDistance - dx * dx));
        const dy = b.y - a.y;
        const absDy = Math.abs(dy);
        if (absDy >= requiredY) continue;
        const overlap = requiredY - absDy;
        const sign =
          dy === 0
            ? (hashString(`${a.id}|${b.id}|star-pair`) & 1) === 0
              ? 1
              : -1
            : Math.sign(dy);
        const push = overlap * 0.5 * fade;
        displacement[i] -= sign * push;
        displacement[j] += sign * push;
      }
    }
    for (const edge of edgeData) {
      const fromIndex = nodeById.get(edge.fromId)?.rank;
      const toIndex = nodeById.get(edge.toId)?.rank;
      if (fromIndex === undefined || toIndex === undefined) continue;
      const dy = nodes[toIndex].y - nodes[fromIndex].y;
      if (Math.abs(dy) <= 220) continue;
      const pull = dy * 0.0006 * fade;
      displacement[fromIndex] += pull;
      displacement[toIndex] -= pull;
    }
    for (let i = 0; i < nodes.length; i += 1) {
      // 极弱的中心回拉，只防止极端贴边；主要仍靠确定性初始散布填满舞台。
      displacement[i] += (centerY - nodes[i].y) * 0.00008;
      nodes[i].y = clamp(nodes[i].y + displacement[i] * 0.85, top, bottom);
    }
  }

  // critical 常显名 + 年份 防撞：按 x 顺序做确定性的垂直分离。
  const criticalNodes = nodes
    .filter((node) => node.importance === "critical")
    .sort((leftNode, rightNode) => {
      if (leftNode.x !== rightNode.x) return leftNode.x - rightNode.x;
      return compareCodePoints(leftNode.id, rightNode.id);
    });
  const requiredLabelStep =
    CRITICAL_LABEL_TOP + CRITICAL_LABEL_BOTTOM + CRITICAL_LABEL_GAP;
  for (let pass = 0; pass < 160; pass += 1) {
    let moved = false;
    for (let i = 0; i < criticalNodes.length; i += 1) {
      const a = criticalNodes[i];
      for (let j = i + 1; j < criticalNodes.length; j += 1) {
        const b = criticalNodes[j];
        const boxA = criticalLabelBox(a);
        const boxB = criticalLabelBox(b);
        if (!boxesOverlap(boxA, boxB, 0)) continue;
        const dy = b.y - a.y;
        if (Math.abs(dy) >= requiredLabelStep) continue;
        const need = requiredLabelStep - Math.abs(dy);
        const dir =
          dy === 0
            ? (hashString(`${a.id}|${b.id}|star-label`) & 1) === 0
              ? 1
              : -1
            : Math.sign(dy);
        let nextA = clamp(a.y - dir * (need * 0.5), top, bottom);
        let nextB = clamp(b.y + dir * (need * 0.5), top, bottom);
        const remaining = need - Math.abs(nextB - nextA);
        if (remaining > 0.01) {
          nextA = clamp(nextA - dir * remaining, top, bottom);
          nextB = clamp(nextB + dir * remaining, top, bottom);
        }
        if (nextA !== a.y || nextB !== b.y) {
          a.y = nextA;
          b.y = nextB;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  for (const node of criticalNodes) {
    node.labelBounds = criticalLabelBox(node);
  }

  const edges: StarEdge[] = edgeData.map((edge) => {
    const from = nodeById.get(edge.fromId)!;
    const to = nodeById.get(edge.toId)!;
    return {
      ...edge,
      path: buildEdgePath(from, to),
    };
  });

  return {
    width,
    height,
    center: { x: (left + right) / 2, y: centerY },
    nodes,
    edges,
    nodeById,
    adjacency,
    isolatedIds: nodes.filter((node) => node.isolated).map((node) => node.id),
  };
}

/** 聚焦链最多展示的节点数（含焦点自身）；超出时按图距离取最近。 */
export const STAR_CHAIN_MAX_LENGTH = 15;

/** 只有因果类边（导致 / 帮忙）参与聚焦链；时间在前与归属类边不算因果链。 */
function isCausalStarEdge(edge: Pick<StarEdge, "tier">): boolean {
  return edge.tier === "caused" || edge.tier === "helped";
}

export interface StarChainInfo {
  /** 链内节点 id，按时间顺序（rank，早 → 晚）排列。 */
  ids: string[];
  /** 焦点事件的完整因果祖先 + 因果后代总数（含自身，未截断前）。 */
  total: number;
  /** 是否因链过长按图距离截断到 STAR_CHAIN_MAX_LENGTH。 */
  truncated: boolean;
}

/**
 * 某事件的聚焦因果链：沿归一化方向只收集因果祖先（入边回溯）与因果后代（出边前进），
 * 排除 precedes/follows（时间在前）与 part_of（属于）。若总数超过上限，
 * 按到焦点的图距离取最近的至多 STAR_CHAIN_MAX_LENGTH 件（含焦点自身）；
 * 同距离按时间先、id 兜底保证确定性。返回结果始终按时间序排列。
 */
export function chainInfoForEvent(
  layout: StarLayout,
  eventId: string,
): StarChainInfo {
  if (!layout.nodeById.has(eventId)) {
    return { ids: [], total: 0, truncated: false };
  }
  const predecessors = new Map<string, string[]>();
  const successors = new Map<string, string[]>();
  for (const edge of layout.edges) {
    if (!isCausalStarEdge(edge)) continue;
    if (!layout.nodeById.has(edge.fromId) || !layout.nodeById.has(edge.toId)) {
      continue;
    }
    const incoming = predecessors.get(edge.toId);
    if (incoming) incoming.push(edge.fromId);
    else predecessors.set(edge.toId, [edge.fromId]);
    const outgoing = successors.get(edge.fromId);
    if (outgoing) outgoing.push(edge.toId);
    else successors.set(edge.fromId, [edge.toId]);
  }
  const bfs = (neighbors: ReadonlyMap<string, string[]>): Map<string, number> => {
    const distance = new Map<string, number>([[eventId, 0]]);
    const queue = [eventId];
    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head];
      const nextDistance = (distance.get(current) ?? 0) + 1;
      for (const next of neighbors.get(current) ?? []) {
        if (distance.has(next)) continue;
        distance.set(next, nextDistance);
        queue.push(next);
      }
    }
    return distance;
  };
  const upstream = bfs(predecessors);
  const downstream = bfs(successors);
  const distances = new Map<string, number>(upstream);
  for (const [id, distance] of downstream) {
    const current = distances.get(id);
    if (current === undefined || distance < current) {
      distances.set(id, distance);
    }
  }
  const entries = [...distances.entries()].map(([id, distance]) => {
    const node = layout.nodeById.get(id)!;
    return { id, distance, rank: node.rank };
  });
  const total = entries.length;
  const truncated = total > STAR_CHAIN_MAX_LENGTH;
  let selected = entries;
  if (truncated) {
    selected = [...entries]
      .sort(
        (left, right) =>
          left.distance - right.distance ||
          left.rank - right.rank ||
          compareCodePoints(left.id, right.id),
      )
      .slice(0, STAR_CHAIN_MAX_LENGTH);
  }
  selected = [...selected].sort(
    (left, right) =>
      left.rank - right.rank || compareCodePoints(left.id, right.id),
  );
  return { ids: selected.map((entry) => entry.id), total, truncated };
}

/** 某事件的聚焦因果链（按时间先后排序），孤点返回自身（或空）。 */
export function chainForEvent(layout: StarLayout, eventId: string): string[] {
  return chainInfoForEvent(layout, eventId).ids;
}

export function relationsForEvent(
  layout: StarLayout,
  eventId: string,
): StarEdge[] {
  const source = layout.nodeById.get(eventId);
  if (!source) return [];
  return layout.edges
    .filter((edge) => edge.fromId === eventId || edge.toId === eventId)
    .sort((left, right) => {
      const otherLeftId = left.fromId === eventId ? left.toId : left.fromId;
      const otherRightId = right.fromId === eventId ? right.toId : right.fromId;
      const leftNode = layout.nodeById.get(otherLeftId);
      const rightNode = layout.nodeById.get(otherRightId);
      const rankDiff = (leftNode?.rank ?? 0) - (rightNode?.rank ?? 0);
      if (rankDiff !== 0) return rankDiff;
      const tierDiff = TIER_RANK[left.tier] - TIER_RANK[right.tier];
      if (tierDiff !== 0) return tierDiff;
      return compareCodePoints(left.id, right.id);
    });
}

/* ------------------------------ 分层筛选 / 聚焦链 ------------------------------ */

/** 大事层：critical + major；手机等窄屏只渲染这层，minor 仍留在数据里但不占画面。 */
export function isStarImportantNode(
  node: Pick<StarNode, "importance">,
): boolean {
  return node.importance === "critical" || node.importance === "major";
}

/** 大事层节点 id（按布局的时间顺序，早 → 晚）。 */
export function importantStarNodeIds(layout: StarLayout): string[] {
  return layout.nodes
    .filter((node) => isStarImportantNode(node))
    .map((node) => node.id);
}

export interface StarConstellationSegment {
  id: string;
  fromId: string;
  toId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
}

function compareConstellationNodes(left: StarNode, right: StarNode): number {
  if (left.rank !== right.rank) return left.rank - right.rank;
  return compareCodePoints(left.id, right.id);
}

/** major 补位排序：关系数 > 证据数 > 人物数，最后按时间与 id 确定性兜底。 */
function compareMajorImportance(left: StarNode, right: StarNode): number {
  const score = (node: StarNode) => [
    node.event.relation_count ?? 0,
    node.event.evidence_count ?? 0,
    node.event.people_count ?? 0,
  ];
  const leftScore = score(left);
  const rightScore = score(right);
  for (let index = 0; index < leftScore.length; index += 1) {
    if (leftScore[index] !== rightScore[index]) {
      return rightScore[index] - leftScore[index];
    }
  }
  return compareConstellationNodes(left, right);
}

interface StarConstellationSelection {
  /** 主星座链节点（按时间序）。 */
  main: StarNode[];
  /** 未进入主链、需要画支脉的 major 节点（按时间序）。 */
  branches: StarNode[];
  /** 全部 critical 节点（按时间序），支脉连线目标。 */
  critical: StarNode[];
}

function selectConstellationNodes(layout: StarLayout): StarConstellationSelection {
  const ordered = [...layout.nodes].sort(compareConstellationNodes);
  const critical = ordered.filter((node) => node.importance === "critical");
  const majors = ordered.filter((node) => node.importance === "major");
  if (critical.length >= 3) {
    return { main: critical, branches: majors, critical };
  }
  // critical 不足 3 颗时，用最重要的 major 补到至多 5 颗（尽量凑满 3-5 颗）。
  const supplementCount = Math.max(
    0,
    Math.min(majors.length, 5 - critical.length),
  );
  const promoted = [...majors]
    .sort(compareMajorImportance)
    .slice(0, supplementCount);
  const promotedIds = new Set(promoted.map((node) => node.id));
  return {
    main: [...critical, ...promoted].sort(compareConstellationNodes),
    branches: majors.filter((node) => !promotedIds.has(node.id)),
    critical,
  };
}

function constellationSegment(
  prefix: string,
  from: StarNode,
  to: StarNode,
): StarConstellationSegment {
  return {
    id: `${prefix}:${from.id}->${to.id}`,
    fromId: from.id,
    toId: to.id,
    x1: from.x,
    y1: from.y,
    x2: to.x,
    y2: to.y,
    path: buildEdgePath(from, to),
  };
}

/**
 * 单朝代主星座链：只连 critical 大事星（按时间序），保持北斗式少量主星；
 * 若某朝代 critical 少于 3 颗，按关联度补入最重要的 major，凑到 3-5 颗。
 * major 支脉由 buildMajorConstellationBranches 生成，不串进主链。
 */
export function buildImportantConstellation(
  layout: StarLayout,
): StarConstellationSegment[] {
  const { main } = selectConstellationNodes(layout);
  const segments: StarConstellationSegment[] = [];
  for (let index = 1; index < main.length; index += 1) {
    segments.push(
      constellationSegment(
        "star-constellation",
        main[index - 1],
        main[index],
      ),
    );
  }
  return segments;
}

function compareCriticalDistance(
  major: StarNode,
  left: StarNode,
  right: StarNode,
): number {
  const yearDistance = (critical: StarNode): number =>
    major.year !== null && critical.year !== null
      ? Math.abs(major.year - critical.year)
      : Number.POSITIVE_INFINITY;
  const leftYear = yearDistance(left);
  const rightYear = yearDistance(right);
  if (leftYear !== rightYear) return leftYear < rightYear ? -1 : 1;
  const leftRank = Math.abs(major.rank - left.rank);
  const rightRank = Math.abs(major.rank - right.rank);
  if (leftRank !== rightRank) return leftRank - rightRank;
  return compareConstellationNodes(left, right);
}

function nearestCriticalNode(
  major: StarNode,
  criticals: readonly StarNode[],
): StarNode | null {
  if (!criticals.length) return null;
  let best = criticals[0];
  for (let index = 1; index < criticals.length; index += 1) {
    if (compareCriticalDistance(major, criticals[index], best) < 0) {
      best = criticals[index];
    }
  }
  return best;
}

const MAX_MAJOR_BRANCHES_PER_CRITICAL = 3;

function selectMajorBranchTargets(
  branches: readonly StarNode[],
  criticals: readonly StarNode[],
): Map<string, StarNode> {
  if (!criticals.length) return new Map();
  const candidatesByCritical = new Map<
    string,
    { critical: StarNode; majors: StarNode[] }
  >();
  for (const major of branches) {
    const target = nearestCriticalNode(major, criticals);
    if (!target) continue;
    const entry = candidatesByCritical.get(target.id);
    if (entry) entry.majors.push(major);
    else candidatesByCritical.set(target.id, { critical: target, majors: [major] });
  }
  const targets = new Map<string, StarNode>();
  for (const { critical, majors } of candidatesByCritical.values()) {
    const selected = [...majors]
      .sort(compareMajorImportance)
      .slice(0, MAX_MAJOR_BRANCHES_PER_CRITICAL);
    for (const major of selected) {
      targets.set(major.id, critical);
    }
  }
  return targets;
}

/**
 * major 支链：每颗未进入主链的 major 用一条短直线连到时间上最近的 critical；
 * 按年份差最近优先，缺年份或并列时按时间序号与 id 确定性兜底。
 * 每颗 critical 最多挂 3 条 major 支线，超出时按关联度/证据数/人物数取最重要者；
 * 未挂上的 major 保持星点不连线，minor 星不生成支链。
 */
export function buildMajorConstellationBranches(
  layout: StarLayout,
): StarConstellationSegment[] {
  const { branches, critical } = selectConstellationNodes(layout);
  if (!critical.length) return [];
  const targets = selectMajorBranchTargets(branches, critical);
  const segments: StarConstellationSegment[] = [];
  for (const major of branches) {
    const target = targets.get(major.id);
    if (!target) continue;
    segments.push(constellationSegment("star-branch", major, target));
  }
  return segments;
}

function visibleStarEdges(
  layout: StarLayout,
  visibleIds: ReadonlySet<string> | readonly string[] | null | undefined,
  predicate: (edge: StarEdge, from: StarNode, to: StarNode) => boolean,
): StarEdge[] {
  const visible = visibleIds ? new Set(visibleIds) : null;
  return layout.edges.filter((edge) => {
    const from = layout.nodeById.get(edge.fromId);
    const to = layout.nodeById.get(edge.toId);
    if (!from || !to) return false;
    if (visible && (!visible.has(from.id) || !visible.has(to.id))) {
      return false;
    }
    return predicate(edge, from, to);
  });
}

/**
 * 默认因果淡线筛选：只保留至少一端是 critical 的因果边（caused/helped）；
 * 两端都非 critical 的边默认不画，聚焦/悬停时由 focusStarEdges 恢复。
 * 传入 visibleIds 时，两端都必须可见（例如手机大事层），避免连线指向已隐藏的星。
 */
export function faintStarEdges(
  layout: StarLayout,
  visibleIds?: ReadonlySet<string> | readonly string[] | null,
): StarEdge[] {
  return visibleStarEdges(
    layout,
    visibleIds,
    (edge, from, to) =>
      isCausalStarEdge(edge) &&
      (from.importance === "critical" || to.importance === "critical"),
  );
}

/**
 * 聚焦/悬停时的背景淡线：保持原有口径（至少一端是 critical/major），
 * 让两端都非 critical 的因果边与时间/归属关系在聚焦/悬停时照常显示。
 */
export function focusStarEdges(
  layout: StarLayout,
  visibleIds?: ReadonlySet<string> | readonly string[] | null,
): StarEdge[] {
  return visibleStarEdges(
    layout,
    visibleIds,
    (_edge, from, to) => isStarImportantNode(from) || isStarImportantNode(to),
  );
}

/** 聚焦链路边：只保留两端都在链内的因果边（前驱/后继因果链），不画整图交叉弧线。 */
export function chainStarEdges(
  layout: StarLayout,
  chainIds: readonly string[],
): StarEdge[] {
  const chain = new Set(chainIds);
  return layout.edges.filter(
    (edge) =>
      isCausalStarEdge(edge) &&
      chain.has(edge.fromId) &&
      chain.has(edge.toId),
  );
}

/** 聚焦链序号：按节点时间顺序（rank，早 → 晚）从 1 编号。 */
export function numberStarChain(
  layout: StarLayout,
  ids: readonly string[],
): Map<string, number> {
  const unique = [...new Set(ids)]
    .map((id) => layout.nodeById.get(id))
    .filter((node): node is StarNode => Boolean(node))
    .sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      return compareCodePoints(left.id, right.id);
    });
  return new Map(unique.map((node, index) => [node.id, index + 1]));
}

/** 序号徽章贴在该星标签行的右侧，保证与名字/年份文字不重叠。 */
export function starBadgeOffset(
  node: Pick<StarNode, "importance" | "name" | "year">,
  labelOffsetY = 0,
): { x: number; y: number } {
  if (node.importance === "critical") {
    const width = Math.max(
      measureStarText(node.name, 15, 0.04),
      measureStarText(
        node.year === null ? "年代不详" : formatStarYear(node.year),
        11,
        0.14,
      ),
    );
    return { x: width / 2 + 18, y: -24 + labelOffsetY };
  }
  const width = measureStarText(
    `${node.name} · ${formatStarYear(node.year)}`,
    13,
  );
  return { x: width / 2 + 18, y: -16 + labelOffsetY };
}

/* ------------------------------ 背景星尘 ------------------------------ */

export interface StarDustPoint {
  cx: number;
  cy: number;
  r: number;
  opacity: number;
}

export function buildStarDust(count = 150): StarDustPoint[] {
  const random = seededRandom(42);
  const points: StarDustPoint[] = [];
  for (let index = 0; index < count; index += 1) {
    points.push({
      cx: random() * STAR_VIEW_WIDTH,
      cy: random() * STAR_VIEW_HEIGHT,
      r: 0.6 + random() * 1.1,
      opacity: 0.04 + random() * 0.13,
    });
  }
  return points;
}

/* ------------------------------ 31 朝代星团 ------------------------------ */

export interface StarClusterDots {
  cx: number;
  cy: number;
  r: number;
  opacity: number;
}

export interface StarClusterTick {
  year: number;
  x: number;
  label: string;
}

export interface StarClusterConstellationStar {
  x: number;
  y: number;
  r: number;
  glow: number;
  main: boolean;
}

export interface StarClusterConstellationSegment {
  from: number;
  to: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface StarClusterConstellation {
  stars: StarClusterConstellationStar[];
  segments: StarClusterConstellationSegment[];
  mainCount: number;
}

export interface StarClusterItem {
  period: SemanticPeriod;
  id: string;
  name: string;
  count: number;
  yearsLabel: string;
  meta: string;
  x: number;
  y: number;
  radius: number;
  dots: StarClusterDots[];
  constellation: StarClusterConstellation;
}

/** 北斗式主链模板：明显转折的折线（斗柄 + 斗身），按星数采样。 */
const CLUSTER_CONSTELLATION_TEMPLATE: ReadonlyArray<
  readonly [number, number]
> = [
  [-1, -0.1],
  [-0.74, -0.32],
  [-0.44, -0.16],
  [-0.2, 0.12],
  [0.08, 0.34],
  [0.4, 0.3],
  [0.6, 0.05],
  [0.32, -0.24],
];

function sampleConstellationChain(count: number): Array<[number, number]> {
  const last = CLUSTER_CONSTELLATION_TEMPLATE.length - 1;
  if (count <= 1) return [[...CLUSTER_CONSTELLATION_TEMPLATE[0]]];
  const points: Array<[number, number]> = [];
  for (let index = 0; index < count; index += 1) {
    const position = (index / (count - 1)) * last;
    const low = Math.floor(position);
    const high = Math.min(last, Math.ceil(position));
    const ratio = position - low;
    const a = CLUSTER_CONSTELLATION_TEMPLATE[low];
    const b = CLUSTER_CONSTELLATION_TEMPLATE[high];
    points.push([
      a[0] + (b[0] - a[0]) * ratio,
      a[1] + (b[1] - a[1]) * ratio,
    ]);
  }
  return points;
}

function clusterConstellationStarCount(eventCount: number): number {
  const count = Math.max(0, Math.round(eventCount));
  if (count <= 6) {
    // 事件少的朝代 3-5 颗亮星，仍随事件数缓慢增加。
    if (count <= 1) return 3;
    if (count <= 3) return 4;
    return 5;
  }
  const ratio = clamp(Math.log1p(count) / Math.log1p(60), 0, 1);
  return clamp(5 + Math.round(ratio * 4), 5, 9);
}

/** 由朝代 id 种子确定性生成一幅小星座：主链折线 + 可选短支链。 */
export function buildClusterConstellation(
  periodId: string,
  eventCount: number,
  radius: number,
): StarClusterConstellation {
  const seed = hashString(`star-constellation:${periodId}`);
  const random = seededRandom(seed);
  const starCount = clusterConstellationStarCount(eventCount);
  const branchCount = starCount >= 8 ? 2 : starCount >= 5 ? 1 : 0;
  const mainCount = starCount - branchCount;

  const mainPoints: Array<[number, number]> = sampleConstellationChain(
    mainCount,
  ).map(([x, y]) => [
    x + (random() - 0.5) * 0.16,
    y + (random() - 0.5) * 0.16,
  ]);

  const branchPoints: Array<[number, number]> = [];
  let branchAttachIndex = -1;
  if (branchCount > 0) {
    branchAttachIndex = Math.min(
      mainCount - 2,
      Math.max(1, 1 + Math.floor(random() * Math.max(1, mainCount - 2))),
    );
    const attach = mainPoints[branchAttachIndex];
    const prev = mainPoints[Math.max(0, branchAttachIndex - 1)];
    const next = mainPoints[Math.min(mainCount - 1, branchAttachIndex + 1)];
    const tx = next[0] - prev[0];
    const ty = next[1] - prev[1];
    const tLength = Math.max(0.0001, Math.hypot(tx, ty));
    const ux = tx / tLength;
    const uy = ty / tLength;
    const nx = -uy;
    const ny = ux;

    const steps = Array.from({ length: branchCount }, (_, step) => ({
      distance: 0.34 + step * 0.3 + (random() - 0.5) * 0.06,
      tangentShift: 0.1 + step * 0.16,
    }));
    const makeBranch = (sign: number): Array<[number, number]> => {
      const points: Array<[number, number]> = [];
      let anchor: [number, number] = attach;
      for (const step of steps) {
        const point: [number, number] = [
          anchor[0] + nx * sign * step.distance + ux * step.tangentShift,
          anchor[1] + ny * sign * step.distance + uy * step.tangentShift,
        ];
        points.push(point);
        anchor = point;
      }
      return points;
    };
    const positive = makeBranch(1);
    const negative = makeBranch(-1);
    const minClearance = (candidate: Array<[number, number]>): number => {
      let clearance = Number.POSITIVE_INFINITY;
      for (let index = 0; index < candidate.length; index += 1) {
        const point = candidate[index];
        for (const other of [...mainPoints, ...candidate.slice(0, index)]) {
          const distance = Math.hypot(point[0] - other[0], point[1] - other[1]);
          if (distance < clearance) clearance = distance;
        }
      }
      return clearance;
    };
    branchPoints.push(
      ...(minClearance(negative) > minClearance(positive)
        ? negative
        : positive),
    );
  }

  const rawPoints = [...mainPoints, ...branchPoints];
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of rawPoints) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const rotation = ((seed % 1000) / 1000 - 0.5) * 0.22;
  const flip = (seed & 1) === 0 ? 1 : -1;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const transformed: Array<[number, number]> = rawPoints.map(([x, y]) => {
    const px = (x - centerX) * flip;
    const py = y - centerY;
    return [px * cos - py * sin, px * sin + py * cos];
  });
  let extentX = 0.0001;
  let extentY = 0.0001;
  for (const [x, y] of transformed) {
    extentX = Math.max(extentX, Math.abs(x));
    extentY = Math.max(extentY, Math.abs(y));
  }
  const safeRadius = Math.max(10, radius);
  const scale = Math.min(
    (safeRadius * 0.9) / extentX,
    (safeRadius * 0.62) / extentY,
  );
  const points: Array<[number, number]> = transformed.map(([x, y]) => [
    x * scale,
    y * scale,
  ]);

  const stars: StarClusterConstellationStar[] = points.map(([x, y], index) => {
    const main = index < mainCount;
    const r = main
      ? 1.45 + random() * 1.15
      : 1.05 + random() * 0.75;
    const glow = r * (2.6 + random() * 0.9) + 1.2;
    return { x, y, r, glow, main };
  });

  const segments: StarClusterConstellationSegment[] = [];
  const pushSegment = (from: number, to: number) => {
    const a = points[from];
    const b = points[to];
    segments.push({
      from,
      to,
      x1: a[0],
      y1: a[1],
      x2: b[0],
      y2: b[1],
    });
  };
  for (let index = 1; index < mainCount; index += 1) {
    pushSegment(index - 1, index);
  }
  if (branchCount > 0) {
    pushSegment(branchAttachIndex, mainCount);
    for (let step = 1; step < branchCount; step += 1) {
      pushSegment(mainCount + step - 1, mainCount + step);
    }
  }

  return {
    stars,
    segments,
    mainCount,
  };
}

export interface StarClusterLayout {
  width: number;
  height: number;
  columns: number;
  items: StarClusterItem[];
  ticks: StarClusterTick[];
}

export const STAR_CLUSTER_LEFT = 70;
export const STAR_CLUSTER_RIGHT = 1370;
export const STAR_CLUSTER_TOP = 176;
export const STAR_CLUSTER_BOTTOM = 736;
export const STAR_CLUSTER_AXIS_Y = 752;
export const STAR_CLUSTER_LANES = 4;

/**
 * 时间轴分段压缩：先秦/上古压紧，唐—宋辽金与近现代展开。
 * 严格单调递增，保证所有星团横轴左早右晚。
 */
const STAR_TIME_ANCHORS: ReadonlyArray<{ year: number; t: number }> = [
  { year: -2300, t: 0 },
  { year: -2070, t: 0.015 },
  { year: -1600, t: 0.06 },
  { year: -1046, t: 0.113 },
  { year: -770, t: 0.139 },
  { year: -500, t: 0.165 },
  { year: -221, t: 0.205 },
  { year: 220, t: 0.375 },
  { year: 420, t: 0.495 },
  { year: 618, t: 0.53 },
  { year: 907, t: 0.585 },
  { year: 1279, t: 0.825 },
  { year: 1368, t: 0.84 },
  { year: 1911, t: 0.98 },
  { year: 2000, t: 1 },
];

const STAR_TIME_TICKS: ReadonlyArray<{ year: number; label: string }> = [
  { year: -2000, label: "前2000" },
  { year: -1000, label: "前1000" },
  { year: -500, label: "前500" },
  { year: 1, label: "公元1" },
  { year: 618, label: "618" },
  { year: 907, label: "907" },
  { year: 1279, label: "1279" },
  { year: 1644, label: "1644" },
  { year: 1840, label: "1840" },
  { year: 2000, label: "2000" },
];

export function starClusterTimeFraction(year: number): number {
  const anchors = STAR_TIME_ANCHORS;
  if (year <= anchors[0].year) return anchors[0].t;
  const last = anchors[anchors.length - 1];
  if (year >= last.year) return last.t;
  for (let index = 1; index < anchors.length; index += 1) {
    const right = anchors[index];
    if (year <= right.year) {
      const left = anchors[index - 1];
      const ratio = (year - left.year) / Math.max(1, right.year - left.year);
      return left.t + (right.t - left.t) * clamp(ratio, 0, 1);
    }
  }
  return last.t;
}

export function starClusterXForYear(year: number): number {
  const fraction = starClusterTimeFraction(year);
  return STAR_CLUSTER_LEFT + fraction * (STAR_CLUSTER_RIGHT - STAR_CLUSTER_LEFT);
}

function clusterYear(period: SemanticPeriod): number {
  if (isFiniteYear(period.start_year)) return period.start_year;
  if (isFiniteYear(period.end_year)) return period.end_year - 200;
  return -2300;
}

function comparePeriods(left: SemanticPeriod, right: SemanticPeriod): number {
  const startA = isFiniteYear(left.start_year)
    ? left.start_year
    : Number.NEGATIVE_INFINITY;
  const startB = isFiniteYear(right.start_year)
    ? right.start_year
    : Number.NEGATIVE_INFINITY;
  if (startA !== startB) return startA < startB ? -1 : 1;
  const endA = isFiniteYear(left.end_year) ? left.end_year : Number.POSITIVE_INFINITY;
  const endB = isFiniteYear(right.end_year)
    ? right.end_year
    : Number.POSITIVE_INFINITY;
  if (endA !== endB) return endA < endB ? -1 : 1;
  return compareCodePoints(left.id, right.id);
}

export function formatStarYear(year: number | null | undefined): string {
  if (!isFiniteYear(year)) return "年代不详";
  return year < 0 ? `前${Math.abs(year)}` : String(year);
}

export function formatStarYearRange(
  start: number | null | undefined,
  end: number | null | undefined,
): string {
  if (!isFiniteYear(start) && !isFiniteYear(end)) return "年代不详";
  if (!isFiniteYear(start)) return `至${formatStarYear(end)}`;
  const startText = formatStarYear(start);
  if (!isFiniteYear(end) || end === start) return startText;
  return `${startText}–${formatStarYear(end)}`;
}

export function formatPeriodCompactRange(period: SemanticPeriod): string {
  if (!isFiniteYear(period.start_year)) return "传说时代";
  return formatStarYearRange(period.start_year, period.end_year);
}

export function starClusterFootprintBox(
  item: Pick<
    StarClusterItem,
    "x" | "y" | "radius" | "name" | "meta" | "count" | "yearsLabel"
  >,
): StarLabelBounds {
  const nameWidth = measureStarText(item.name, 16, 0.02);
  const metaWidth =
    item.count > 0
      ? Math.max(
          measureStarText(`${item.count} 事件`, 11, 0.04),
          measureStarText(item.yearsLabel, 11, 0.04),
        )
      : measureStarText(item.meta, 11, 0.04);
  const halfWidth = Math.max(item.radius, nameWidth / 2, metaWidth / 2) + 6;
  return {
    x0: item.x - halfWidth,
    x1: item.x + halfWidth,
    y0: item.y - item.radius - 4,
    y1: item.y + item.radius + 52,
  };
}

export function buildStarClusterLayout(
  periods: readonly SemanticPeriod[],
): StarClusterLayout {
  const ordered = [...periods].sort(comparePeriods);
  const preliminary = ordered.map((period) => {
    const x = starClusterXForYear(clusterYear(period));
    const count = Math.max(0, Math.round(period.event_count ?? 0));
    const radius = 18 + Math.min(20, Math.sqrt(count) * 4.2);
    const random = seededRandom(hashString(period.id));
    const dotCount = Math.min(count, 20);
    const dots: StarClusterDots[] = [];
    for (let dot = 0; dot < dotCount; dot += 1) {
      const angle = random() * Math.PI * 2;
      const distance = Math.sqrt(random()) * (radius - 4);
      dots.push({
        cx: Math.cos(angle) * distance,
        cy: Math.sin(angle) * distance,
        r: 0.65 + random() * 0.9,
        // 暗星尘只做点缀，亮度明显低于星座亮星。
        opacity: 0.1 + random() * 0.2,
      });
    }
    const constellation = buildClusterConstellation(period.id, count, radius);
    const yearsLabel = formatPeriodCompactRange(period);
    const name = period.name_zh_cn;
    const meta = count > 0 ? `${count} 事件 · ${yearsLabel}` : yearsLabel;
    return {
      period,
      id: period.id,
      name,
      count,
      yearsLabel,
      meta,
      x,
      y: 0,
      radius,
      dots,
      constellation,
    };
  });

  const maxRadius = preliminary.reduce(
    (largest, item) => Math.max(largest, item.radius),
    38,
  );
  const laneTop = STAR_CLUSTER_TOP + maxRadius + 4;
  const laneBottom = STAR_CLUSTER_BOTTOM - maxRadius - 52;
  const laneY = (lane: number): number =>
    STAR_CLUSTER_LANES <= 1
      ? (laneTop + laneBottom) / 2
      : laneTop +
        ((laneBottom - laneTop) * lane) / (STAR_CLUSTER_LANES - 1);

  const placedBoxes: StarLabelBounds[] = [];
  const items: StarClusterItem[] = preliminary.map((item) => {
    const box = starClusterFootprintBox(item);
    const startLane = hashString(item.id) % STAR_CLUSTER_LANES;
    for (let step = 0; step < STAR_CLUSTER_LANES; step += 1) {
      const lane = (startLane + step) % STAR_CLUSTER_LANES;
      const candidateY = laneY(lane);
      const candidateBox: StarLabelBounds = {
        x0: box.x0,
        x1: box.x1,
        y0: candidateY - item.radius - 4,
        y1: candidateY + item.radius + 52,
      };
      if (
        !placedBoxes.some((other) =>
          boxesOverlap(other, candidateBox, 6),
        )
      ) {
        placedBoxes.push(candidateBox);
        return { ...item, y: candidateY };
      }
    }
    // 极端密集数据兜底：挑重叠最少的一层放下，仍保持时间 x 与纵向错落。
    let bestLane = 0;
    let bestOverlap = Number.POSITIVE_INFINITY;
    for (let lane = 0; lane < STAR_CLUSTER_LANES; lane += 1) {
      const candidateY = laneY(lane);
      const candidateBox: StarLabelBounds = {
        x0: box.x0,
        x1: box.x1,
        y0: candidateY - item.radius - 4,
        y1: candidateY + item.radius + 52,
      };
      const overlap = placedBoxes.filter((other) =>
        boxesOverlap(other, candidateBox, 6),
      ).length;
      if (overlap < bestOverlap) {
        bestOverlap = overlap;
        bestLane = lane;
      }
    }
    const fallbackY = laneY(bestLane);
    placedBoxes.push({
      x0: box.x0,
      x1: box.x1,
      y0: fallbackY - item.radius - 4,
      y1: fallbackY + item.radius + 52,
    });
    return { ...item, y: fallbackY };
  });

  const ticks: StarClusterTick[] = STAR_TIME_TICKS.map((tick) => ({
    year: tick.year,
    x: starClusterXForYear(tick.year),
    label: tick.label,
  })).sort((left, right) => left.x - right.x);

  return {
    width: STAR_VIEW_WIDTH,
    height: STAR_VIEW_HEIGHT,
    columns: STAR_CLUSTER_LANES,
    items,
    ticks,
  };
}

/** 供朝代选择器/单测复用的顺序（与星团总览一致，早 → 晚）。 */
export function orderedStarPeriods(
  periods: readonly SemanticPeriod[],
): SemanticPeriod[] {
  return [...periods].sort(comparePeriods);
}
