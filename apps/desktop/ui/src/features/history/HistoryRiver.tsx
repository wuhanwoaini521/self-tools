import {
  ArrowRight,
  Clock,
} from "@phosphor-icons/react";
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { historyClient } from "./historyClient";
import { eventTypeLabel, eventsForStage, stageDisplayTitle } from "./periodDetailHelpers";
import {
  PERIOD_ONE_LINERS,
  RIVER_OVERVIEW_CONTROL_POINTS,
  RIVER_ZOOM_CONTROL_POINTS,
  buildRiverBranchPath,
  buildRiverOverview,
  buildRiverStoryBranch,
  createRiverGeometry,
  createRiverZoom,
  formatYearRange,
  layoutRiverLabels,
  layoutRiverZoomCards,
  layoutRiverZoomEventLabels,
  normalizeRelationDirection,
  relationTier,
  splitDenseStage,
  type RelationTierName,
  type RiverBranchPath,
  type RiverGeometry,
  type RiverMainSegment,
  type RiverParallelBucket,
} from "./river";
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticPeriodEvent,
  SemanticStory,
  SemanticStoryDetail,
} from "./semanticTypes";
import "./river.css";

const SUMMARY_LIMIT = 36;
const REL_DESC_LIMIT = 30;
const DENSE_STAGE_THRESHOLD = 8;
const STAGE_CHUNK_SIZE = 12;

const RIVER_VIEW_WIDTH = 1440;
const RIVER_VIEW_HEIGHT = 560;
const RIVER_FULL_VIEWBOX: RiverViewBox = {
  x: -24,
  y: 150,
  width: 1488,
  height: 372,
};
const RIVER_ZOOM_VIEW_WIDTH = 1440;
const RIVER_ZOOM_VIEW_HEIGHT = 560;
const RIVER_ZOOM_NO_STORY_HEIGHT = 560;
const RIVER_ZOOM_STORY_DEPTH = 96;
const RIVER_ZOOM_CARD_OFFSET = 24;
const RIVER_ZOOM_CARD_STEP = 96;
const RIVER_ZOOM_CARD_HEIGHT = 88;
const RIVER_ZOOM_CARD_HALF_WIDTH = 82;
const RIVER_ZOOM_T_PADDING = 0.07;
const RIVER_ZOOM_MIN_WIDTH = 720;
const RIVER_ZOOM_MAX_WIDTH = 880;
const RIVER_ZOOM_PADDING = 420;
const RIVER_ZOOM_DURATION = 680;

const TIER_LEGEND: {
  tier: RelationTierName;
  label: string;
  text: string;
}[] = [
  { tier: "caused", label: relationTier("leads_to").label, text: "一件事直接引发另一件" },
  { tier: "helped", label: relationTier("contributes_to").label, text: "起了推动作用" },
  { tier: "before", label: relationTier("precedes").label, text: "只说明先后，不一定是因果" },
];

const TIER_RANK: Record<RelationTierName, number> = {
  caused: 0,
  helped: 1,
  before: 2,
  belongs: 3,
};

interface NormalizedPeriodRelation {
  relation: SemanticEventRelation;
  fromId: string;
  toId: string;
  tier: RelationTierName;
  label: string;
  description: string;
}

interface RiverViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface RiverBranchView {
  bucket: RiverParallelBucket<SemanticPeriod>;
  path: RiverBranchPath;
  labelX: number;
  labelY: number;
  textWidth: number;
  hitWidth: number;
}

interface StageGroup {
  key: string;
  title: string;
  range: string;
  events: SemanticPeriodEvent[];
  startYear: number | null;
  endYear: number | null;
}

interface RiverZoomEventItem {
  event: SemanticPeriodEvent;
  year: number;
  t: number;
  point: { x: number; y: number; w: number };
}

interface RiverZoomCardItem extends RiverZoomEventItem {
  cardX: number;
  side: "above" | "below";
  stack: number;
}

function isKnownYear(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value !== 0;
}

function eventYearBounds(events: readonly SemanticPeriodEvent[]): {
  min: number | null;
  max: number | null;
} {
  let min: number | null = null;
  let max: number | null = null;
  for (const event of events) {
    if (!isKnownYear(event.start_year)) continue;
    min = min === null ? event.start_year : Math.min(min, event.start_year);
    max = max === null ? event.start_year : Math.max(max, event.start_year);
  }
  return { min, max };
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function zoomNodeRadius(importance: string | null | undefined): number {
  if (importance === "critical") return 10.5;
  if (importance === "major") return 7.4;
  return 3.4;
}

/** 河面/岸边年份小字求紧凑（公元前 只保留一次），不改变纯函数输出。 */
function compactYearLabel(text: string): string {
  let seenBce = false;
  return text.replace(/公元前/g, (match) => {
    if (seenBce) return "前";
    seenBce = true;
    return match;
  });
}

function focusRiverViewBox(
  geometry: RiverGeometry,
  segment: Pick<RiverMainSegment<SemanticPeriod>, "t0" | "t1" | "tm">,
): RiverViewBox {
  const start = geometry.at(segment.t0);
  const end = geometry.at(segment.t1);
  const anchor = geometry.at(segment.tm);
  const width = clampNumber(
    Math.abs(end.x - start.x) + RIVER_ZOOM_PADDING,
    RIVER_ZOOM_MIN_WIDTH,
    RIVER_ZOOM_MAX_WIDTH,
  );
  const height = (width * RIVER_VIEW_HEIGHT) / RIVER_VIEW_WIDTH;
  const minX = RIVER_FULL_VIEWBOX.x;
  const maxX = RIVER_FULL_VIEWBOX.x + RIVER_FULL_VIEWBOX.width - width;
  const x = clampNumber(anchor.x - width / 2, minX, maxX);
  // 镜头略偏南岸，保证分汊支流和支流标签一起留在画面里。
  const minY = RIVER_FULL_VIEWBOX.y;
  const maxY = RIVER_FULL_VIEWBOX.y + RIVER_FULL_VIEWBOX.height - height;
  const centerY = clampNumber(
    anchor.y + 30,
    minY + height / 2,
    maxY + height / 2,
  );
  const y = clampNumber(centerY - height / 2, minY, maxY);
  return { x, y, width, height };
}

function truncateText(text: string | null | undefined, limit: number): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;
  return `${chars.slice(0, limit).join("")}…`;
}

function periodYearLabel(period: SemanticPeriod): string {
  if (period.id === "period-antiquity") return "传说时代";
  return formatYearRange(
    period.start_year,
    period.end_year,
    period.date_precision === "approximate",
  );
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

function isBetterRelation(
  candidate: NormalizedPeriodRelation,
  current: NormalizedPeriodRelation | undefined,
): boolean {
  if (!current) return true;
  const tierDiff = TIER_RANK[candidate.tier] - TIER_RANK[current.tier];
  if (tierDiff !== 0) return tierDiff < 0;
  const confDiff =
    (candidate.relation.confidence ?? 0) - (current.relation.confidence ?? 0);
  if (confDiff !== 0) return confDiff > 0;
  return Boolean(candidate.description) && !current.description;
}

function sortRelations(
  left: NormalizedPeriodRelation,
  right: NormalizedPeriodRelation,
): number {
  const tierDiff = TIER_RANK[left.tier] - TIER_RANK[right.tier];
  if (tierDiff !== 0) return tierDiff;
  const confDiff =
    (right.relation.confidence ?? 0) - (left.relation.confidence ?? 0);
  if (confDiff !== 0) return confDiff;
  if (Boolean(left.description) !== Boolean(right.description)) {
    return left.description ? -1 : 1;
  }
  return 0;
}

export interface HistoryRiverProps {
  periods: SemanticPeriod[];
  stories: SemanticStory[];
  selectedPeriodId: string;
  selectedDetail: SemanticPeriodDetail | null;
  onSelectPeriod: (id: string) => void;
  onOpenEvent: (id: string) => void;
  onOpenStory: (id: string) => void;
}

export function HistoryRiver({
  periods,
  stories,
  selectedPeriodId,
  selectedDetail,
  onSelectPeriod,
  onOpenEvent,
  onOpenStory,
}: HistoryRiverProps) {
  const selectedPeriod =
    periods.find((period) => period.id === selectedPeriodId) ??
    periods.find((period) => period.id === selectedDetail?.period?.id) ??
    periods[0] ??
    null;
  const activePeriodId = selectedPeriod?.id ?? "";
  const detail =
    selectedDetail && selectedDetail.period?.id === activePeriodId
      ? selectedDetail
      : null;

  const [showAll, setShowAll] = useState(false);
  const [expandedChunks, setExpandedChunks] = useState<Record<string, number>>({});
  const [zoomPeriodId, setZoomPeriodId] = useState<string | null>(null);
  const [branchMenuId, setBranchMenuId] = useState<string | null>(null);
  const [viewBox, setViewBox] = useState<RiverViewBox>(RIVER_FULL_VIEWBOX);
  const [activeEventId, setActiveEventId] = useState<string | null>(null);
  const [storyStep, setStoryStep] = useState(0);
  const [storyDetail, setStoryDetail] = useState<SemanticStoryDetail | null>(
    null,
  );
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const viewBoxRef = useRef<RiverViewBox>(RIVER_FULL_VIEWBOX);
  const viewBoxFrameRef = useRef<number | null>(null);
  const centeredRef = useRef("");

  const overview = useMemo(() => buildRiverOverview(periods), [periods]);
  const geometry = useMemo(
    () => createRiverGeometry(RIVER_OVERVIEW_CONTROL_POINTS, overview.widthAt),
    [overview],
  );
  const labelLayouts = useMemo(
    () =>
      layoutRiverLabels(overview.main, geometry, {
        selectedId: activePeriodId || undefined,
      }),
    [overview, geometry, activePeriodId],
  );
  const labelById = useMemo(
    () => new Map(labelLayouts.map((layout) => [layout.id, layout])),
    [labelLayouts],
  );
  const branchViews = useMemo<RiverBranchView[]>(() => {
    const views: RiverBranchView[] = [];
    for (const bucket of overview.parallel) {
      const from = overview.findMain(bucket.fromPeriodId);
      const to = overview.findMain(bucket.toPeriodId);
      if (!from || !to) continue;
      const path = buildRiverBranchPath(geometry, from.tm, to.tm, bucket.depth);
      const chars = Array.from(bucket.label).length;
      const textWidth = Math.max(56, chars * 15.5);
      const hitWidth = textWidth + 24;
      const labelX = clampNumber(
        path.labelX,
        hitWidth / 2 + 46,
        RIVER_VIEW_WIDTH - hitWidth / 2 - 46,
      );
      const labelY = clampNumber(path.labelY, 196, 498);
      views.push({ bucket, path, labelX, labelY, textWidth, hitWidth });
    }
    return views;
  }, [overview, geometry]);

  const activeBranchId = useMemo(
    () =>
      branchViews.find((view) => view.bucket.periodIds.includes(activePeriodId))
        ?.bucket.id ?? null,
    [branchViews, activePeriodId],
  );
  const selectedMain = activePeriodId
    ? overview.main.find((segment) => segment.period.id === activePeriodId) ??
      null
    : null;
  const selectedMarker = selectedMain
    ? geometry.at(selectedMain.tm)
    : null;
  const zoomedMain = zoomPeriodId
    ? overview.main.find((segment) => segment.period.id === zoomPeriodId) ?? null
    : null;
  const branchMenu = branchMenuId
    ? branchViews.find((view) => view.bucket.id === branchMenuId) ?? null
    : null;

  const storyCards = useMemo(
    () => stories.filter((story) => story.usable !== false).slice(0, 3),
    [stories],
  );

  useEffect(() => {
    setExpandedChunks({});
    setShowAll(false);
    setActiveEventId(null);
  }, [activePeriodId]);

  useEffect(() => {
    if (zoomPeriodId && activePeriodId && zoomPeriodId !== activePeriodId) {
      setZoomPeriodId(null);
    }
  }, [activePeriodId, zoomPeriodId]);

  useEffect(() => {
    if (viewBoxFrameRef.current !== null) {
      cancelAnimationFrame(viewBoxFrameRef.current);
      viewBoxFrameRef.current = null;
    }
    const segment = zoomPeriodId
      ? overview.main.find((item) => item.period.id === zoomPeriodId) ?? null
      : null;
    const target = segment
      ? focusRiverViewBox(geometry, segment)
      : RIVER_FULL_VIEWBOX;
    const startBox = viewBoxRef.current;
    const same =
      Math.abs(startBox.x - target.x) < 0.5 &&
      Math.abs(startBox.y - target.y) < 0.5 &&
      Math.abs(startBox.width - target.width) < 0.5 &&
      Math.abs(startBox.height - target.height) < 0.5;
    if (
      same ||
      prefersReducedMotion() ||
      typeof requestAnimationFrame !== "function"
    ) {
      viewBoxRef.current = target;
      setViewBox(target);
      return;
    }
    const startedAt = performance.now();
    const step = (now: number) => {
      const progress = Math.min(
        1,
        Math.max(0, (now - startedAt) / RIVER_ZOOM_DURATION),
      );
      const eased = 1 - Math.pow(1 - progress, 3);
      const next: RiverViewBox = {
        x: startBox.x + (target.x - startBox.x) * eased,
        y: startBox.y + (target.y - startBox.y) * eased,
        width: startBox.width + (target.width - startBox.width) * eased,
        height: startBox.height + (target.height - startBox.height) * eased,
      };
      viewBoxRef.current = next;
      setViewBox(next);
      if (progress < 1) {
        viewBoxFrameRef.current = requestAnimationFrame(step);
      } else {
        viewBoxFrameRef.current = null;
        viewBoxRef.current = target;
        setViewBox(target);
      }
    };
    viewBoxFrameRef.current = requestAnimationFrame(step);
    return () => {
      if (viewBoxFrameRef.current !== null) {
        cancelAnimationFrame(viewBoxFrameRef.current);
        viewBoxFrameRef.current = null;
      }
    };
  }, [zoomPeriodId, overview, geometry]);

  useEffect(() => {
    if (!activePeriodId) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const mainSegment = overview.main.find(
      (segment) => segment.period.id === activePeriodId,
    );
    let anchorX: number | null = null;
    if (mainSegment) {
      anchorX = geometry.at(mainSegment.tm).x;
    } else {
      const branch = branchViews.find((view) =>
        view.bucket.periodIds.includes(activePeriodId),
      );
      if (branch) anchorX = branch.labelX;
    }
    if (anchorX === null) return;
    const firstCenter = !centeredRef.current;
    centeredRef.current = activePeriodId;
    const target = Math.max(
      0,
      (anchorX / RIVER_VIEW_WIDTH) * viewport.scrollWidth -
        viewport.clientWidth / 2,
    );
    const behavior: ScrollBehavior =
      firstCenter || prefersReducedMotion() ? "auto" : "smooth";
    if (typeof viewport.scrollTo === "function") {
      viewport.scrollTo({ left: target, behavior });
    }
  }, [activePeriodId, overview, geometry, branchViews]);

  useEffect(() => {
    if (!branchMenuId) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBranchMenuId(null);
    };
    const handlePointer = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(".river-branch-menu, .river-branch")
      ) {
        return;
      }
      setBranchMenuId(null);
    };
    document.addEventListener("keydown", handleKey);
    document.addEventListener("pointerdown", handlePointer);
    return () => {
      document.removeEventListener("keydown", handleKey);
      document.removeEventListener("pointerdown", handlePointer);
    };
  }, [branchMenuId]);

  const handleSelectMain = (periodId: string) => {
    if (zoomPeriodId === periodId) {
      setZoomPeriodId(null);
      return;
    }
    setBranchMenuId(null);
    setZoomPeriodId(periodId);
    onSelectPeriod(periodId);
  };

  const handleSelectBranch = (view: RiverBranchView) => {
    if (view.bucket.periods.length === 1) {
      setBranchMenuId(null);
      setZoomPeriodId(null);
      onSelectPeriod(view.bucket.periods[0].id);
      return;
    }
    setZoomPeriodId(null);
    setBranchMenuId((current) =>
      current === view.bucket.id ? null : view.bucket.id,
    );
  };

  const handleSelectParallelPeriod = (periodId: string) => {
    setBranchMenuId(null);
    setZoomPeriodId(null);
    onSelectPeriod(periodId);
  };

  const eventById = useMemo(() => {
    const map = new Map<string, SemanticPeriodEvent>();
    for (const event of detail?.events ?? []) map.set(event.id, event);
    return map;
  }, [detail]);

  const normalizedRelations = useMemo(() => {
    if (!detail) return [] as NormalizedPeriodRelation[];
    const years: Record<string, number | null> = {};
    const ids = new Set<string>();
    for (const event of detail.events) {
      years[event.id] = event.start_year;
      ids.add(event.id);
    }
    const list: NormalizedPeriodRelation[] = [];
    for (const relation of detail.relations ?? []) {
      const normalized = normalizeRelationDirection(relation, years);
      if (
        normalized.fromId === normalized.toId ||
        !ids.has(normalized.fromId) ||
        !ids.has(normalized.toId)
      ) {
        continue;
      }
      list.push({
        relation,
        fromId: normalized.fromId,
        toId: normalized.toId,
        tier: normalized.tier,
        label: normalized.label,
        description: (relation.description_zh_cn ?? "").trim(),
      });
    }
    return list;
  }, [detail]);

  const pairRelations = useMemo(() => {
    const map = new Map<string, NormalizedPeriodRelation>();
    for (const entry of normalizedRelations) {
      const key = pairKey(entry.fromId, entry.toId);
      if (isBetterRelation(entry, map.get(key))) map.set(key, entry);
    }
    return map;
  }, [normalizedRelations]);

  const relationsByEvent = useMemo(() => {
    const map = new Map<string, NormalizedPeriodRelation[]>();
    for (const entry of normalizedRelations) {
      for (const id of [entry.fromId, entry.toId]) {
        const bucket = map.get(id) ?? [];
        bucket.push(entry);
        map.set(id, bucket);
      }
    }
    for (const bucket of map.values()) bucket.sort(sortRelations);
    return map;
  }, [normalizedRelations]);

  const stageGroups = useMemo<StageGroup[]>(() => {
    if (!detail) return [];
    const sorted = detail.events
      .map((event, index) => ({ event, index }))
      .sort((left, right) => {
        const leftYear = left.event.start_year;
        const rightYear = right.event.start_year;
        if (leftYear === null || leftYear === undefined) {
          if (rightYear === null || rightYear === undefined) {
            return left.index - right.index;
          }
          return 1;
        }
        if (rightYear === null || rightYear === undefined) return -1;
        return leftYear - rightYear || left.index - right.index;
      })
      .map((item) => item.event);
    const stages = detail.stages ?? [];
    if (!stages.length) {
      if (!sorted.length) return [];
      const bounds = eventYearBounds(sorted);
      return [
        {
          key: "all",
          title: "事件时间线",
          range: "",
          events: sorted,
          startYear: bounds.min ?? detail.period.start_year ?? null,
          endYear: bounds.max ?? detail.period.end_year ?? null,
        },
      ];
    }
    const groups: StageGroup[] = [];
    for (const stage of stages) {
      const events = eventsForStage(sorted, stage);
      if (!events.length) continue;
      groups.push({
        key: `stage-${stage.index}`,
        title: stageDisplayTitle(stage, detail.period.name_zh_cn, stages),
        range: formatYearRange(stage.start_year, stage.end_year),
        events,
        startYear: stage.start_year,
        endYear: stage.end_year,
      });
    }
    const used = new Set(groups.flatMap((group) => group.events.map((event) => event.id)));
    const rest = sorted.filter((event) => !used.has(event.id));
    if (rest.length) {
      const bounds = eventYearBounds(rest);
      groups.push({
        key: "rest",
        title: "其他事件",
        range: "",
        events: rest,
        startYear:
          bounds.min ?? detail.period.start_year ?? groups.at(-1)?.endYear ?? null,
        endYear: bounds.max ?? detail.period.end_year ?? null,
      });
    }
    return groups;
  }, [detail]);

  const denseGroups = useMemo(
    () => stageGroups.filter((group) => group.events.length > DENSE_STAGE_THRESHOLD),
    [stageGroups],
  );
  const hasMinorHidden = useMemo(
    () =>
      denseGroups.some((group) =>
        group.events.some(
          (event) =>
            event.importance !== "critical" && event.importance !== "major",
        ),
      ),
    [denseGroups],
  );

  const toggleShowAll = () => {
    setShowAll((value) => !value);
    setExpandedChunks({});
    setActiveEventId(null);
  };

  const activeStorySummary = useMemo(() => {
    const pool = detail?.stories?.length
      ? detail.stories
      : stories.filter((story) => story.period_id === activePeriodId);
    return pool.find((story) => story.usable !== false) ?? null;
  }, [detail, stories, activePeriodId]);

  useEffect(() => {
    setStoryDetail(null);
    setStoryStep(0);
    const storyId = activeStorySummary?.id;
    if (!storyId) return;
    let cancelled = false;
    void historyClient
      .storyDetail(storyId)
      .then((loaded) => {
        if (cancelled || !loaded || loaded.story.id !== storyId) return;
        setStoryDetail(loaded);
        setStoryStep(0);
      })
      .catch(() => {
        if (!cancelled) setStoryDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activePeriodId, activeStorySummary?.id]);

  const activeStoryDetail = useMemo(
    () =>
      storyDetail &&
      activeStorySummary &&
      storyDetail.story.id === activeStorySummary.id
        ? storyDetail
        : null,
    [storyDetail, activeStorySummary],
  );

  const storyEvents = useMemo(() => {
    if (!activeStoryDetail) return [];
    return [...activeStoryDetail.events].sort((left, right) => {
      const leftSeq = left.sequence ?? Number.POSITIVE_INFINITY;
      const rightSeq = right.sequence ?? Number.POSITIVE_INFINITY;
      if (leftSeq !== rightSeq) return leftSeq - rightSeq;
      const leftYear = isKnownYear(left.start_year)
        ? left.start_year
        : Number.POSITIVE_INFINITY;
      const rightYear = isKnownYear(right.start_year)
        ? right.start_year
        : Number.POSITIVE_INFINITY;
      return leftYear - rightYear;
    });
  }, [activeStoryDetail]);

  const zoomData = useMemo(() => {
    if (!detail || !detail.events.length) return null;
    const eventBounds = eventYearBounds(detail.events);
    const periodStart = isKnownYear(detail.period.start_year)
      ? detail.period.start_year
      : null;
    const periodEnd = isKnownYear(detail.period.end_year)
      ? detail.period.end_year
      : null;
    const stageStart = stageGroups.find((group) =>
      isKnownYear(group.startYear),
    )?.startYear;
    const stageEnd = [...stageGroups]
      .reverse()
      .find((group) => isKnownYear(group.endYear))?.endYear;
    const startYear =
      periodStart ??
      (isKnownYear(stageStart) ? stageStart : null) ??
      eventBounds.min ??
      null;
    const endYear =
      periodEnd ??
      (isKnownYear(stageEnd) ? stageEnd : null) ??
      eventBounds.max ??
      null;
    if (startYear === null || endYear === null) return null;
    const safeEndYear = endYear > startYear ? endYear : startYear + 1;
    const zoomStages = stageGroups
      .map((group) => {
        const rawStart = isKnownYear(group.startYear)
          ? group.startYear
          : startYear;
        const rawEnd = isKnownYear(group.endYear) ? group.endYear : safeEndYear;
        return {
          start_year: clampNumber(
            Math.min(rawStart, rawEnd),
            startYear,
            safeEndYear,
          ),
          end_year: clampNumber(
            Math.max(rawStart, rawEnd),
            startYear,
            safeEndYear,
          ),
          event_count: group.events.length,
        };
      })
      .filter((stage) => stage.end_year >= stage.start_year);
    const stages =
      zoomStages.length > 0
        ? zoomStages
        : [
            {
              start_year: startYear,
              end_year: safeEndYear,
              event_count: detail.events.length,
            },
          ];
    const zoom = createRiverZoom({
      startYear,
      endYear: safeEndYear,
      stages,
    });
    const mapT = (rawT: number) =>
      RIVER_ZOOM_T_PADDING +
      (1 - 2 * RIVER_ZOOM_T_PADDING) * clampNumber(rawT, 0, 1);
    const tOfYear = (year: number) => {
      const clampedYear = clampNumber(year, startYear, safeEndYear);
      return mapT(zoom.tOf(clampedYear));
    };
    const widthAtDisplay = (t: number) => {
      const rawT =
        (t - RIVER_ZOOM_T_PADDING) / (1 - 2 * RIVER_ZOOM_T_PADDING);
      return zoom.widthAt(clampNumber(rawT, 0, 1));
    };
    const geometry = createRiverGeometry(
      RIVER_ZOOM_CONTROL_POINTS,
      widthAtDisplay,
    );
    return {
      zoom,
      geometry,
      startYear,
      endYear: safeEndYear,
      tOfYear,
    };
  }, [detail, stageGroups]);

  const storyBranchData = useMemo(() => {
    if (!zoomData || !activeStoryDetail || !storyEvents.length) return null;
    const knownYears = storyEvents
      .map((event) => event.start_year)
      .filter((year): year is number => isKnownYear(year));
    const storyBounds = eventYearBounds(
      storyEvents.map((event) => ({
        id: event.event_id,
        name_zh_cn: event.name_zh_cn,
        start_year: event.start_year,
        end_year: event.end_year,
        people_count: 0,
        relation_count: 0,
        evidence_count: 0,
      })),
    );
    const fallbackStart = isKnownYear(activeStoryDetail.story.start_year)
      ? activeStoryDetail.story.start_year
      : null;
    const fallbackEnd = isKnownYear(activeStoryDetail.story.end_year)
      ? activeStoryDetail.story.end_year
      : null;
    const firstYear = knownYears.length
      ? Math.min(...knownYears)
      : storyBounds.min ?? fallbackStart;
    const lastYear = knownYears.length
      ? Math.max(...knownYears)
      : storyBounds.max ?? fallbackEnd ?? firstYear;
    if (firstYear === null || lastYear === null) return null;
    const firstT = zoomData.tOfYear(firstYear);
    const lastT = zoomData.tOfYear(lastYear);
    const midT = (firstT + lastT) / 2;
    const halfSpan = Math.max(Math.abs(lastT - firstT) / 2, 0.15);
    const startT = clampNumber(midT - halfSpan, 0.02, 0.68);
    const endT = Math.min(0.98, startT + halfSpan * 2);
    const branch = buildRiverStoryBranch(
      zoomData.geometry,
      startT,
      endT,
      {
        depth: RIVER_ZOOM_STORY_DEPTH,
        nodeCount: storyEvents.length,
      },
    );
    const nodes = storyEvents.map((event, index) => ({
      event,
      node: branch.nodes[index] ?? branch.pointAtFraction(0.5),
    }));
    return {
      branch,
      nodes,
      title: activeStoryDetail.story.title_zh_cn,
    };
  }, [zoomData, activeStoryDetail, storyEvents]);

  const storyEventIds = useMemo(
    () => new Set(storyEvents.map((event) => event.event_id)),
    [storyEvents],
  );
  const zoomViewHeight = storyBranchData
    ? RIVER_ZOOM_VIEW_HEIGHT
    : RIVER_ZOOM_NO_STORY_HEIGHT;

  const riverEventData = useMemo<RiverZoomEventItem[]>(() => {
    if (!zoomData || !detail) return [];
    const visibleIds = new Set<string>();
    for (const group of stageGroups) {
      const dense = group.events.length > DENSE_STAGE_THRESHOLD;
      let visible: SemanticPeriodEvent[] = group.events;
      if (dense && !showAll) {
        const important = group.events.filter(
          (event) =>
            event.importance === "critical" ||
            event.importance === "major",
        );
        if (important.length) visible = important;
      }
      for (const event of visible) visibleIds.add(event.id);
    }
    const source = detail.events
      .map((event, index) => ({ event, index }))
      .filter(({ event }) => !storyEventIds.has(event.id))
      .filter(({ event }) => !visibleIds.size || visibleIds.has(event.id))
      .sort((left, right) => {
        const leftYear = isKnownYear(left.event.start_year)
          ? left.event.start_year
          : Number.POSITIVE_INFINITY;
        const rightYear = isKnownYear(right.event.start_year)
          ? right.event.start_year
          : Number.POSITIVE_INFINITY;
        if (leftYear !== rightYear) return leftYear - rightYear;
        return left.index - right.index;
      });
    const duplicateCount = new Map<number, number>();
    const midYear = (zoomData.startYear + zoomData.endYear) / 2;
    return source.map(({ event }) => {
      const rawYear = isKnownYear(event.start_year)
        ? event.start_year
        : midYear;
      const year = clampNumber(
        rawYear,
        zoomData.startYear,
        zoomData.endYear,
      );
      const seen = duplicateCount.get(year) ?? 0;
      duplicateCount.set(year, seen + 1);
      let t = zoomData.tOfYear(year);
      if (seen > 0) {
        const offset =
          (seen % 2 === 1 ? 1 : -1) * Math.ceil(seen / 2) * 0.006;
        t = clampNumber(
          t + offset,
          RIVER_ZOOM_T_PADDING,
          1 - RIVER_ZOOM_T_PADDING,
        );
      }
      const sample = zoomData.geometry.at(t);
      return {
        event,
        year,
        t,
        point: { x: sample.x, y: sample.y, w: sample.w },
      };
    });
  }, [detail, zoomData, stageGroups, showAll, storyEventIds]);

  const zoomCardEvents = useMemo<RiverZoomCardItem[]>(() => {
    if (!riverEventData.length) return [];
    const byX = (left: RiverZoomEventItem, right: RiverZoomEventItem) =>
      left.point.x - right.point.x || left.year - right.year;
    const criticals = riverEventData
      .filter((item) => item.event.importance === "critical")
      .sort(byX);
    const majors = riverEventData
      .filter((item) => item.event.importance === "major")
      .sort((left, right) => {
        const relationDiff =
          (right.event.relation_count ?? 0) -
          (left.event.relation_count ?? 0);
        if (relationDiff !== 0) return relationDiff;
        return left.year - right.year;
      });
    // 只把 critical 钉成卡片；major 降为河上节点 + 悬停提示，避免拥挤。
    const pool = criticals.length ? criticals : majors.slice(0, 3).sort(byX);
    const maxCards = showAll ? 12 : 8;
    const chosen = pool.slice(0, maxCards);
    const placed = layoutRiverZoomCards(
      chosen.map((item) => ({
        ...item,
        id: item.event.id,
        x: item.point.x,
        y: item.point.y,
      })),
      {
        viewWidth: RIVER_ZOOM_VIEW_WIDTH,
        viewHeight: zoomViewHeight,
        sideMargin: 150,
        cardHalfWidth: RIVER_ZOOM_CARD_HALF_WIDTH,
        cardHeight: RIVER_ZOOM_CARD_HEIGHT,
        cardOffset: RIVER_ZOOM_CARD_OFFSET,
        cardStep: RIVER_ZOOM_CARD_STEP,
        topMargin: 64,
        bottomMargin: 14,
      },
    );
    return placed.map((entry) => ({
      event: entry.event,
      year: entry.year,
      t: entry.t,
      point: entry.point,
      cardX: entry.cardX,
      side: entry.side,
      stack: entry.stack,
    }));
  }, [riverEventData, showAll, zoomViewHeight]);

  const zoomNodeLabels = useMemo(() => {
    if (!riverEventData.length) return [];
    const cardIds = new Set(zoomCardEvents.map((card) => card.event.id));
    const seeds = riverEventData
      .filter(
        (item) =>
          item.event.importance === "major" && !cardIds.has(item.event.id),
      )
      .map((item) => ({
        id: item.event.id,
        x: item.point.x,
        y: item.point.y,
        radius: zoomNodeRadius("major"),
        label: item.event.name_zh_cn,
        yearText: formatYearRange(
          item.event.start_year,
          item.event.end_year,
        ),
      }));
    if (!seeds.length) return [];
    const obstacles = zoomCardEvents.map((card) => {
      const edgeY =
        card.side === "above"
          ? card.point.y -
            RIVER_ZOOM_CARD_OFFSET -
            card.stack * RIVER_ZOOM_CARD_STEP
          : card.point.y +
            RIVER_ZOOM_CARD_OFFSET +
            card.stack * RIVER_ZOOM_CARD_STEP;
      return card.side === "above"
        ? {
            x0: card.cardX - RIVER_ZOOM_CARD_HALF_WIDTH,
            x1: card.cardX + RIVER_ZOOM_CARD_HALF_WIDTH,
            y0: edgeY - RIVER_ZOOM_CARD_HEIGHT,
            y1: edgeY,
          }
        : {
            x0: card.cardX - RIVER_ZOOM_CARD_HALF_WIDTH,
            x1: card.cardX + RIVER_ZOOM_CARD_HALF_WIDTH,
            y0: edgeY,
            y1: edgeY + RIVER_ZOOM_CARD_HEIGHT,
          };
    });
    return layoutRiverZoomEventLabels(seeds, {
      viewWidth: RIVER_ZOOM_VIEW_WIDTH,
      viewHeight: zoomViewHeight,
      sideMargin: 10,
      topMargin: 48,
      bottomMargin: 16,
      avoidBounds: obstacles,
    });
  }, [riverEventData, zoomCardEvents, zoomViewHeight]);
  const zoomNodeLabelById = useMemo(
    () => new Map(zoomNodeLabels.map((label) => [label.id, label])),
    [zoomNodeLabels],
  );

  const safeStoryStep = storyEvents.length
    ? clampNumber(storyStep, 0, storyEvents.length - 1)
    : 0;
  const currentStoryEvent =
    storyEvents.length > 0 ? storyEvents[safeStoryStep] ?? null : null;

  const handleOpenEvent = (eventId: string) => {
    setActiveEventId(eventId);
    onOpenEvent(eventId);
  };

  const selectedIsParallel =
    selectedPeriod != null &&
    overview.parallel.some((bucket) =>
      bucket.periodIds.includes(selectedPeriod.id),
    );
  const selectedDetailEventsCount =
    detail?.events.length ?? selectedPeriod?.event_count ?? null;

  return (
    <section className="history-river" aria-label="中国历史长河">
      <header className="river-hero">
        <span className="river-eyebrow">历史 · 一条长河</span>
        <h1>中国史 · 一条长河</h1>
        <div className="river-hero-meta">
          <p>
            一条河从四千年前流到今天：朝代是河段，事件是浪花。点一段河，近看那个朝代。
          </p>
          <ul className="river-encoding" aria-label="河道读法">
            <li>
              <i className="river-encoding-wide" aria-hidden="true" />
              <span>河越宽 = 那段历史越密、越热闹</span>
            </li>
            <li>
              <i className="river-encoding-bend" aria-hidden="true" />
              <span>弯越大 = 局势越动荡</span>
            </li>
            <li>
              <i className="river-encoding-branch" aria-hidden="true" />
              <span>南岸分汊 = 并立政权</span>
            </li>
          </ul>
        </div>
      </header>

      {storyCards.length ? (
        <section className="river-stories" aria-labelledby="river-stories-title">
          <div className="river-section-head">
            <h2 id="river-stories-title">先看这 {storyCards.length} 个故事</h2>
            <small>点开就能顺着事件一步步读完</small>
          </div>
          <div className="river-story-grid">
            {storyCards.map((story) => (
              <button
                type="button"
                key={story.id}
                className="river-story-card"
                onClick={() => onOpenStory(story.id)}
                aria-label={`打开故事：${story.title_zh_cn}，${formatYearRange(story.start_year, story.end_year)}`}
              >
                <span className="river-story-years">
                  <Clock size={13} aria-hidden="true" />
                  {formatYearRange(story.start_year, story.end_year)}
                </span>
                <strong>{story.title_zh_cn}</strong>
                <p>{story.summary_zh_cn || "这条历史故事正在整理中。"}</p>
                <span className="river-story-more">
                  走读这个故事
                  <ArrowRight size={14} aria-hidden="true" />
                </span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <section className="river-overview" aria-labelledby="river-overview-title">
        <div className="river-section-head">
          <h2 id="river-overview-title">朝代河段总览</h2>
          <div className="river-overview-tools">
            <small>点一段河放大看；支流标签是可点开的并立政权</small>
            {zoomPeriodId && zoomedMain ? (
              <button
                type="button"
                className="river-zoom-reset"
                onClick={() => setZoomPeriodId(null)}
              >
                看全程
              </button>
            ) : null}
          </div>
        </div>
        <div className="river-ends" aria-hidden="true">
          <span>← 四千年前</span>
          <span>今天 →</span>
        </div>
        <div
          ref={viewportRef}
          className="river-segments-viewport"
          role="group"
          aria-label="朝代长河河段，可横向滚动，点河段放大查看"
          tabIndex={0}
        >
          <div className="river-canvas">
            <svg
              className="river-svg"
              viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
              role="group"
              aria-label="中国历史长河弯曲河道总览"
            >
              <title>
                中国历史长河：河越宽事件越密，弯越大越动荡；南岸分汊是并立政权
              </title>
              <defs>
                <linearGradient
                  id="river-water-fill"
                  gradientUnits="objectBoundingBox"
                  x1="0"
                  y1="0"
                  x2="1"
                  y2="0"
                >
                  <stop offset="0%" style={{ stopColor: "#92ada2" }} />
                  <stop offset="35%" style={{ stopColor: "#63877b" }} />
                  <stop offset="70%" style={{ stopColor: "#486c61" }} />
                  <stop offset="100%" style={{ stopColor: "#35564d" }} />
                </linearGradient>
                <linearGradient
                  id="river-deep-fill"
                  gradientUnits="objectBoundingBox"
                  x1="0"
                  y1="0"
                  x2="1"
                  y2="0"
                >
                  <stop offset="0%" style={{ stopColor: "#466c60" }} />
                  <stop offset="100%" style={{ stopColor: "#2d4a42" }} />
                </linearGradient>
              </defs>

              <g className="river-water-group" aria-hidden="true">
                <path className="river-shoal" d={geometry.band(0, 1, 1.22)} />
                <path
                  className="river-water-band"
                  d={geometry.band(0, 1, 1)}
                  fill="url(#river-water-fill)"
                />
                <path className="river-sheen" d={geometry.band(0, 1, 0.58)} />
                <path
                  className="river-center-highlight"
                  d={geometry.line(0, 1, 0.04)}
                />
                <path
                  className="river-flow river-flow--first"
                  d={geometry.line(0, 1, 0.34)}
                />
                <path
                  className="river-flow river-flow--second"
                  d={geometry.line(0, 1, -0.4)}
                />
                <path className="river-bank" d={geometry.line(0, 1, 0.97)} />
                <path className="river-bank" d={geometry.line(0, 1, -0.97)} />
                {branchViews.map((view, index) => (
                  <g
                    key={view.bucket.id}
                    className={`river-branch-art${view.bucket.id === activeBranchId ? " is-selected" : ""}`}
                    style={{ animationDelay: `${0.45 + index * 0.15}s` }}
                  >
                    <path
                      className="river-branch-halo"
                      d={view.path.path}
                    />
                    <path
                      className="river-branch-water"
                      d={view.path.path}
                    />
                    <path
                      className="river-branch-flow"
                      d={view.path.path}
                    />
                  </g>
                ))}
              </g>

              {selectedMain && selectedMarker ? (
                <g aria-hidden="true">
                  <path
                    className="river-deep"
                    d={geometry.band(selectedMain.t0, selectedMain.t1, 1)}
                    fill="url(#river-deep-fill)"
                  />
                  <circle
                    className="river-marker-ring"
                    cx={selectedMarker.x}
                    cy={selectedMarker.y}
                    r={15}
                  />
                  <circle
                    className="river-marker"
                    cx={selectedMarker.x}
                    cy={selectedMarker.y}
                    r={9.5}
                  />
                </g>
              ) : null}

              {overview.main.map((segment) => {
                const layout = labelById.get(segment.period.id);
                if (!layout) return null;
                const period = segment.period;
                const selected = period.id === activePeriodId;
                const zoomed = zoomPeriodId === period.id;
                const years = periodYearLabel(period);
                const liner =
                  PERIOD_ONE_LINERS[period.id] ??
                  period.description_zh_cn ??
                  "点开看看这个时期";
                const compactYear = compactYearLabel(layout.yearText);
                const ariaLabel = `${period.name_zh_cn}，${years}，${liner}。${selected && zoomed ? "再次点击回到全程" : "点击放大这一段"}`;
                const rotate = `rotate(${layout.angle.toFixed(1)} ${layout.x} ${layout.y})`;
                return (
                  <g
                    key={period.id}
                    data-period-id={period.id}
                    className={`river-seg${selected ? " is-selected" : ""}${layout.inRiver ? " is-in-river" : " is-on-shore"}`}
                    role="button"
                    tabIndex={0}
                    aria-label={ariaLabel}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => handleSelectMain(period.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        handleSelectMain(period.id);
                      }
                    }}
                  >
                    <title>
                      {period.name_zh_cn} {years} · {liner}
                    </title>
                    <path
                      className="river-seg-hit"
                      d={geometry.band(segment.t0, segment.t1, 1.06)}
                    />
                    <path
                      className="river-seg-glow"
                      d={geometry.band(segment.t0, segment.t1, 1)}
                    />
                    {layout.inRiver ? (
                      <>
                        <text
                          className="river-label river-label--in"
                          x={layout.x}
                          y={layout.y + 2}
                          textAnchor="middle"
                          transform={rotate}
                          style={{ fontSize: `${layout.fontSize}px` }}
                        >
                          {layout.label}
                        </text>
                        {layout.showYear && compactYear ? (
                          <text
                            className="river-year river-year--in"
                            x={layout.x}
                            y={layout.y + 19}
                            textAnchor="middle"
                            transform={rotate}
                          >
                            {compactYear}
                          </text>
                        ) : null}
                      </>
                    ) : (
                      <>
                        {layout.leader ? (
                          <line
                            className="river-leader"
                            x1={layout.leader.x1}
                            y1={layout.leader.y1}
                            x2={layout.leader.x2}
                            y2={layout.leader.y2}
                          />
                        ) : null}
                        <circle
                          className="river-anchor-dot"
                          cx={layout.anchorX}
                          cy={layout.anchorY}
                          r={2.6}
                        />
                        <text
                          className="river-label river-label--shore"
                          x={layout.x}
                          y={layout.y}
                          textAnchor="middle"
                          style={{ fontSize: `${layout.fontSize}px` }}
                        >
                          {layout.label}
                        </text>
                        {layout.showYear && compactYear ? (
                          <text
                            className="river-year river-year--shore"
                            x={layout.x}
                            y={layout.y - 19}
                            textAnchor="middle"
                          >
                            {compactYear}
                          </text>
                        ) : null}
                      </>
                    )}
                  </g>
                );
              })}

              {branchViews.map((view) => {
                const active = view.bucket.id === activeBranchId;
                const menuOpen = branchMenuId === view.bucket.id;
                const periodNames = view.bucket.periods
                  .map((period) => period.name_zh_cn)
                  .join("、");
                const branchAria = `${view.bucket.label}，并立政权：${periodNames}。${view.bucket.periods.length > 1 ? "点击选择政权" : "点击选中"}`;
                return (
                  <g
                    key={view.bucket.id}
                    className={`river-branch${active ? " is-selected" : ""}${menuOpen ? " is-open" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-label={branchAria}
                    aria-haspopup={
                      view.bucket.periods.length > 1 ? "menu" : undefined
                    }
                    aria-expanded={menuOpen || undefined}
                    onClick={() => handleSelectBranch(view)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        handleSelectBranch(view);
                      }
                    }}
                  >
                    <rect
                      className="river-branch-label-hit"
                      x={view.labelX - view.hitWidth / 2}
                      y={view.labelY - 17}
                      width={view.hitWidth}
                      height={26}
                      rx={13}
                    />
                    {active || menuOpen ? (
                      <circle
                        className="river-branch-marker"
                        cx={view.labelX - view.textWidth / 2 - 10}
                        cy={view.labelY - 5}
                        r={4.5}
                      />
                    ) : null}
                    <text
                      className="river-branch-label"
                      x={view.labelX}
                      y={view.labelY}
                      textAnchor="middle"
                    >
                      {view.bucket.label}
                    </text>
                  </g>
                );
              })}
            </svg>

            {branchMenu ? (
              <div
                className={`river-branch-menu${branchMenu.labelX > RIVER_VIEW_WIDTH * 0.78 ? " is-align-right" : ""}`}
                role="menu"
                aria-label={`${branchMenu.bucket.label} 并立政权`}
                style={{
                  left: `${((branchMenu.labelX - viewBox.x) / viewBox.width) * 100}%`,
                  top: `${((branchMenu.labelY - viewBox.y) / viewBox.height) * 100}%`,
                }}
              >
                <span className="river-branch-menu-title">
                  {branchMenu.bucket.label}
                </span>
                {branchMenu.bucket.periods.map((period) => (
                  <button
                    key={period.id}
                    type="button"
                    role="menuitem"
                    className={`river-branch-menu-item${period.id === activePeriodId ? " is-selected" : ""}`}
                    onClick={() => handleSelectParallelPeriod(period.id)}
                    aria-current={
                      period.id === activePeriodId ? "true" : undefined
                    }
                  >
                    <strong>{period.name_zh_cn}</strong>
                    <small>{periodYearLabel(period)}</small>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <section
        className="river-period"
        aria-labelledby="river-period-title"
        aria-busy={!detail && Boolean(selectedPeriod)}
      >
        {selectedPeriod ? (
          <>
            <header className="river-period-hero">
              <div className="river-period-heading">
                <span className="river-eyebrow">
                  {selectedIsParallel ? "并立政权 · 放大看" : "朝代河段 · 放大看"}
                </span>
                <h2 id="river-period-title">{selectedPeriod.name_zh_cn}</h2>
                <p className="river-period-years">
                  {periodYearLabel(selectedPeriod)}
                  {selectedPeriod.date_precision === "approximate" &&
                  selectedPeriod.id !== "period-antiquity"
                    ? "（约略年代）"
                    : ""}
                </p>
                <p className="river-period-liner">
                  {PERIOD_ONE_LINERS[selectedPeriod.id] ??
                    selectedPeriod.description_zh_cn ??
                    "这个时期的故事正在整理中。"}
                </p>
              </div>
              <div className="river-period-stats" aria-label="事件数量">
                <strong>
                  {selectedDetailEventsCount === null
                    ? "…"
                    : selectedDetailEventsCount}
                </strong>
                <span>件大事</span>
              </div>
            </header>

            {detail ? (
              detail.events.length ? (
                <>
                  {denseGroups.length && hasMinorHidden ? (
                    <div className="river-stream-toolbar">
                      <p>
                        事件较多，默认先显示重要事件；也可以展开全部慢慢看。
                      </p>
                      <button
                        type="button"
                        className="river-toggle"
                        onClick={toggleShowAll}
                        aria-pressed={showAll}
                      >
                        {showAll ? "只看重要事件" : "显示全部事件"}
                        <small>
                          {showAll
                            ? `${detail.events.length} 件`
                            : `共 ${detail.events.length} 件`}
                        </small>
                      </button>
                    </div>
                  ) : null}

                  {zoomData ? (
                    <section
                      className="river-zoom"
                      aria-label={`${selectedPeriod.name_zh_cn}事件河`}
                    >
                      <div className="river-zoom-head">
                        <h3>{selectedPeriod.name_zh_cn} · 事件河</h3>
                        <small>
                          河宽随阶段密度涨落，点节点或卡片展开事件详情
                        </small>
                      </div>
                      <div
                        className="river-zoom-viewport"
                        role="group"
                        aria-label={`${selectedPeriod.name_zh_cn}弯曲事件河，可横向滚动`}
                        tabIndex={0}
                      >
                        <div
                          className="river-zoom-canvas"
                          style={
                            {
                              "--river-zoom-aspect": `${RIVER_ZOOM_VIEW_WIDTH} / ${zoomViewHeight}`,
                            } as CSSProperties
                          }
                        >
                          <svg
                            className="river-zoom-svg"
                            viewBox={`0 0 ${RIVER_ZOOM_VIEW_WIDTH} ${zoomViewHeight}`}
                            role="group"
                            aria-label={`${selectedPeriod.name_zh_cn}事件河，节点大小表示事件重要性`}
                          >
                            <title>
                              {selectedPeriod.name_zh_cn}
                              事件河：河宽随阶段事件密度涨落，赭色支流可走读故事
                            </title>
                            <g className="river-zoom-water-group" aria-hidden="true">
                              <path
                                className="river-zoom-shoal"
                                d={zoomData.geometry.band(0, 1, 1.22)}
                              />
                              <path
                                className="river-zoom-band"
                                d={zoomData.geometry.band(0, 1, 1)}
                              />
                              <path
                                className="river-zoom-channel"
                                d={zoomData.geometry.band(0, 1, 0.62)}
                              />
                              <path
                                className="river-zoom-sheen"
                                d={zoomData.geometry.band(0, 1, 0.36)}
                              />
                              <path
                                className="river-zoom-highlight"
                                d={zoomData.geometry.line(0, 1, 0.04)}
                              />
                              <path
                                className="river-zoom-current"
                                d={zoomData.geometry.line(0, 1, 0.34)}
                              />
                              <path
                                className="river-zoom-current"
                                d={zoomData.geometry.line(0, 1, -0.38)}
                              />
                              <path
                                className="river-zoom-bank"
                                d={zoomData.geometry.line(0, 1, 0.97)}
                              />
                              <path
                                className="river-zoom-bank"
                                d={zoomData.geometry.line(0, 1, -0.97)}
                              />
                            </g>

                            <g className="river-zoom-stages" aria-hidden="true">
                              {stageGroups.map((group, index) => {
                                const stageStartYear = isKnownYear(group.startYear)
                                  ? group.startYear
                                  : zoomData.startYear;
                                const stageEndYear = isKnownYear(group.endYear)
                                  ? group.endYear
                                  : zoomData.endYear;
                                const startT = zoomData.tOfYear(stageStartYear);
                                const endT = zoomData.tOfYear(stageEndYear);
                                const startPoint = zoomData.geometry.at(startT);
                                const midPoint = zoomData.geometry.at(
                                  (startT + endT) / 2,
                                );
                                const labelX = clampNumber(midPoint.x, 86, 1354);
                                const labelY = index % 2 === 0 ? 24 : 42;
                                const compactRange = group.range.replace(
                                  /年$/u,
                                  "",
                                );
                                const stageLabel = compactRange
                                  ? `${compactRange} · ${group.events.length}件`
                                  : `${truncateText(group.title, 10)} · ${group.events.length}件`;
                                return (
                                  <g key={`zoom-stage-${group.key}`}>
                                    <title>
                                      {group.title}
                                      {group.range ? ` · ${group.range}` : ""}
                                    </title>
                                    <line
                                      className="river-zoom-stage-guide"
                                      x1={startPoint.x}
                                      y1={44}
                                      x2={startPoint.x}
                                      y2={Math.max(58, startPoint.y - startPoint.w - 6)}
                                    />
                                    <line
                                      className="river-zoom-stage-tick"
                                      x1={startPoint.x}
                                      y1={startPoint.y - startPoint.w}
                                      x2={startPoint.x}
                                      y2={startPoint.y + startPoint.w}
                                    />
                                    <line
                                      className="river-zoom-stage-notch"
                                      x1={startPoint.x}
                                      y1={12}
                                      x2={startPoint.x}
                                      y2={30}
                                    />
                                    <text
                                      className="river-zoom-stage-label"
                                      x={labelX}
                                      y={labelY}
                                      textAnchor="middle"
                                    >
                                      {truncateText(stageLabel, 16)}
                                    </text>
                                  </g>
                                );
                              })}
                            </g>

                            {zoomCardEvents.map((card) => {
                              const nodeRadius = zoomNodeRadius(
                                card.event.importance,
                              );
                              const endpointOffset =
                                (card.side === "above" ? -1 : 1) *
                                (RIVER_ZOOM_CARD_OFFSET +
                                  card.stack * RIVER_ZOOM_CARD_STEP);
                              const attachX = clampNumber(
                                card.point.x,
                                card.cardX - RIVER_ZOOM_CARD_HALF_WIDTH,
                                card.cardX + RIVER_ZOOM_CARD_HALF_WIDTH,
                              );
                              return (
                                <line
                                  key={`zoom-leader-${card.event.id}`}
                                  className="river-zoom-leader"
                                  x1={card.point.x}
                                  y1={
                                    card.point.y +
                                    (card.side === "above"
                                      ? -nodeRadius
                                      : nodeRadius)
                                  }
                                  x2={attachX}
                                  y2={card.point.y + endpointOffset}
                                />
                              );
                            })}

                            {riverEventData.map((item) => {
                              const importance =
                                item.event.importance === "critical"
                                  ? "critical"
                                  : item.event.importance === "major"
                                    ? "major"
                                    : "minor";
                              const radius = zoomNodeRadius(importance);
                              const active = activeEventId === item.event.id;
                              const majorLabel =
                                importance === "major"
                                  ? zoomNodeLabelById.get(item.event.id)
                                  : undefined;
                              return (
                                <g
                                  key={`zoom-node-${item.event.id}`}
                                  className={`river-zoom-node is-${importance}${active ? " is-active" : ""}`}
                                  role="button"
                                  tabIndex={0}
                                  aria-label={`${item.event.name_zh_cn}，${formatYearRange(item.event.start_year, item.event.end_year)}，打开事件详情`}
                                  onClick={() => handleOpenEvent(item.event.id)}
                                  onKeyDown={(keyboardEvent) => {
                                    if (
                                      keyboardEvent.key === "Enter" ||
                                      keyboardEvent.key === " "
                                    ) {
                                      keyboardEvent.preventDefault();
                                      handleOpenEvent(item.event.id);
                                    }
                                  }}
                                >
                                  <title>
                                    {item.event.name_zh_cn} ·{" "}
                                    {formatYearRange(
                                      item.event.start_year,
                                      item.event.end_year,
                                    )}
                                    {item.event.summary_zh_cn
                                      ? ` · ${truncateText(item.event.summary_zh_cn, 28)}`
                                      : ""}
                                  </title>
                                  <circle
                                    className="river-zoom-node-hit"
                                    cx={item.point.x}
                                    cy={item.point.y}
                                    r={Math.max(14, radius + 6)}
                                  />
                                  <circle
                                    className="river-zoom-node-dot"
                                    cx={item.point.x}
                                    cy={item.point.y}
                                    r={radius}
                                  />
                                  {majorLabel?.visible ? (
                                    <g
                                      className={`river-zoom-node-label-group is-${majorLabel.side}`}
                                      aria-hidden="true"
                                    >
                                      <text
                                        className="river-zoom-node-label"
                                        x={majorLabel.x}
                                        y={majorLabel.y}
                                        textAnchor="middle"
                                        style={{
                                          fontSize: `${majorLabel.fontSize}px`,
                                        }}
                                      >
                                        {majorLabel.text}
                                      </text>
                                      {majorLabel.showYear &&
                                      majorLabel.yearText ? (
                                        <text
                                          className="river-zoom-node-year"
                                          x={majorLabel.yearX}
                                          y={majorLabel.yearY}
                                          textAnchor="middle"
                                          style={{
                                            fontSize: `${majorLabel.yearFontSize}px`,
                                          }}
                                        >
                                          {majorLabel.yearText}
                                        </text>
                                      ) : null}
                                    </g>
                                  ) : null}
                                  {importance === "minor" ? (
                                    <text
                                      className="river-zoom-node-hover-label"
                                      x={item.point.x}
                                      y={item.point.y - radius - 7}
                                      textAnchor="middle"
                                      aria-hidden="true"
                                    >
                                      {truncateText(item.event.name_zh_cn, 10)}
                                    </text>
                                  ) : null}
                                </g>
                              );
                            })}
                          </svg>

                          <div className="river-zoom-layer">
                            {zoomCardEvents.map((card) => (
                              <button
                                key={`zoom-card-${card.event.id}`}
                                type="button"
                                className={`river-zoom-card is-${card.side}${activeEventId === card.event.id ? " is-active" : ""}`}
                                style={
                                  {
                                    left: `${(card.cardX / RIVER_ZOOM_VIEW_WIDTH) * 100}%`,
                                    top: `${(card.point.y / zoomViewHeight) * 100}%`,
                                    "--river-card-stack": String(card.stack),
                                  } as CSSProperties
                                }
                                onClick={() => handleOpenEvent(card.event.id)}
                                aria-label={`${formatYearRange(card.event.start_year, card.event.end_year)}，${card.event.name_zh_cn}${card.event.summary_zh_cn ? `，${truncateText(card.event.summary_zh_cn, 24)}` : ""}，打开事件详情`}
                              >
                                <span className="river-zoom-year">
                                  {formatYearRange(
                                    card.event.start_year,
                                    card.event.end_year,
                                  )}
                                </span>
                                <strong>{card.event.name_zh_cn}</strong>
                                {card.event.summary_zh_cn ? (
                                  <small>
                                    {truncateText(card.event.summary_zh_cn, 26)}
                                  </small>
                                ) : null}
                              </button>
                            ))}
                          </div>

                          {storyBranchData ? (
                            <svg
                              className="river-zoom-story-svg"
                              viewBox={`0 0 ${RIVER_ZOOM_VIEW_WIDTH} ${zoomViewHeight}`}
                              role="group"
                              aria-label={`${selectedPeriod.name_zh_cn}故事支流，点击节点跳到对应步骤`}
                            >
                              <g className="river-story-branch">
                                <path
                                  className="river-story-branch-halo"
                                  d={storyBranchData.branch.path}
                                />
                                <path
                                  className="river-story-branch-water"
                                  d={storyBranchData.branch.path}
                                />
                                <text
                                  className="river-story-branch-label"
                                  x={clampNumber(
                                    storyBranchData.branch.labelX,
                                    140,
                                    1300,
                                  )}
                                  y={Math.min(
                                    zoomViewHeight - 22,
                                    storyBranchData.branch.labelY,
                                  )}
                                  textAnchor="middle"
                                >
                                  {storyBranchData.title} · 故事支流
                                </text>
                                {storyBranchData.nodes.map(({ event, node }, index) => {
                                  const state =
                                    index === safeStoryStep
                                      ? "current"
                                      : index < safeStoryStep
                                        ? "done"
                                        : "todo";
                                  const isCurrent = state === "current";
                                  return (
                                    <g
                                      key={`story-node-${event.event_id}`}
                                      className={`river-story-node is-${state}`}
                                      role="button"
                                      tabIndex={0}
                                      aria-label={`第 ${index + 1} 步：${event.name_zh_cn}，跳到此步`}
                                      aria-current={isCurrent ? "step" : undefined}
                                      onClick={() => setStoryStep(index)}
                                      onKeyDown={(keyboardEvent) => {
                                        if (
                                          keyboardEvent.key === "Enter" ||
                                          keyboardEvent.key === " "
                                        ) {
                                          keyboardEvent.preventDefault();
                                          setStoryStep(index);
                                        }
                                      }}
                                    >
                                      <title>
                                        第 {index + 1} 步：{event.name_zh_cn} ·{" "}
                                        {formatYearRange(
                                          event.start_year,
                                          event.end_year,
                                        )}
                                      </title>
                                      {isCurrent ? (
                                        <circle
                                          className="river-story-node-halo"
                                          cx={node.x}
                                          cy={node.y}
                                          r={22}
                                        />
                                      ) : null}
                                      <circle
                                        className="river-story-node-dot"
                                        cx={node.x}
                                        cy={node.y}
                                        r={isCurrent ? 11 : 8}
                                      />
                                    </g>
                                  );
                                })}
                                {storyBranchData.nodes[safeStoryStep] ? (
                                  <text
                                    className="river-story-node-label"
                                    x={clampNumber(
                                      storyBranchData.nodes[safeStoryStep].node.x,
                                      100,
                                      1340,
                                    )}
                                    y={
                                      storyBranchData.nodes[safeStoryStep].node.y -
                                      20
                                    }
                                    textAnchor="middle"
                                  >
                                    {truncateText(
                                      storyBranchData.nodes[safeStoryStep].event
                                        .name_zh_cn,
                                      12,
                                    )}
                                  </text>
                                ) : null}
                              </g>
                            </svg>
                          ) : null}
                        </div>
                      </div>

                      {storyBranchData &&
                      activeStoryDetail &&
                      currentStoryEvent ? (
                        <section
                          className="history-v2-walk river-story-walk"
                          aria-label="故事支流走读"
                        >
                          <div className="history-v2-walk-head">
                            <div className="history-v2-walk-heading">
                              <span className="history-v2-kicker">
                                故事支流走读 · {activeStoryDetail.story.title_zh_cn} · 第{" "}
                                {safeStoryStep + 1} / 共 {storyEvents.length} 步
                              </span>
                              <strong>{currentStoryEvent.name_zh_cn}</strong>
                              <small>
                                {formatYearRange(
                                  currentStoryEvent.start_year,
                                  currentStoryEvent.end_year,
                                )}
                              </small>
                            </div>
                            <div className="history-v2-walk-nav">
                              <button
                                type="button"
                                onClick={() =>
                                  setStoryStep((value) =>
                                    Math.max(0, Math.min(storyEvents.length - 1, value) - 1),
                                  )
                                }
                                disabled={safeStoryStep <= 0}
                                aria-label="上一步"
                              >
                                ← 上一步
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setStoryStep((value) =>
                                    Math.min(storyEvents.length - 1, Math.max(0, value) + 1),
                                  )
                                }
                                disabled={safeStoryStep >= storyEvents.length - 1}
                                aria-label="下一步"
                              >
                                下一步 →
                              </button>
                              <button
                                type="button"
                                className="river-story-walk-open"
                                onClick={() =>
                                  onOpenStory(activeStoryDetail.story.id)
                                }
                              >
                                完整故事
                              </button>
                            </div>
                          </div>
                          <p className="history-v2-walk-summary">
                            {currentStoryEvent.summary_zh_cn ||
                              currentStoryEvent.result_zh_cn ||
                              "事件叙述正在整理中。"}
                          </p>
                          <div
                            className="history-v2-walk-dots"
                            role="group"
                            aria-label="故事支流走读进度"
                          >
                            {storyEvents.map((event, index) => (
                              <button
                                key={`story-dot-${event.event_id}`}
                                type="button"
                                className={`history-v2-walk-dot${index === safeStoryStep ? " is-current" : index < safeStoryStep ? " is-done" : ""}`}
                                onClick={() => setStoryStep(index)}
                                aria-label={`第 ${index + 1} 步：${event.name_zh_cn}`}
                                aria-current={
                                  index === safeStoryStep ? "step" : undefined
                                }
                                title={`第 ${index + 1} 步 · ${event.name_zh_cn}`}
                              />
                            ))}
                          </div>
                          <small className="history-v2-walk-hint">
                            点河下赭色支流节点也能跳步；当前步与进度条保持同步
                          </small>
                        </section>
                      ) : null}
                    </section>
                  ) : null}

                  <div className="river-legend" aria-label="事件关系标签说明">
                    <strong>关系三档</strong>
                    {TIER_LEGEND.map((item) => (
                      <span key={item.tier} className={`river-legend-item is-${item.tier}`}>
                        <i aria-hidden="true" />
                        <em>{item.label}</em> = {item.text}
                      </span>
                    ))}
                  </div>

                  <div className="river-stages">
                    {stageGroups.map((group) => {
                      const dense = group.events.length > DENSE_STAGE_THRESHOLD;
                      let visibleEvents = group.events;
                      if (dense && !showAll) {
                        const important = group.events.filter(
                          (event) =>
                            event.importance === "critical" ||
                            event.importance === "major",
                        );
                        if (important.length) visibleEvents = important;
                      }
                      const chunks = splitDenseStage(
                        visibleEvents,
                        STAGE_CHUNK_SIZE,
                      );
                      const expanded = Math.min(
                        chunks.length,
                        Math.max(1, expandedChunks[group.key] ?? 1),
                      );
                      const shownEvents = chunks.slice(0, expanded).flat();
                      const remaining = chunks
                        .slice(expanded)
                        .reduce((total, chunk) => total + chunk.length, 0);
                      const adjacentKeys = new Set<string>();
                      for (let index = 1; index < shownEvents.length; index += 1) {
                        adjacentKeys.add(
                          pairKey(shownEvents[index - 1].id, shownEvents[index].id),
                        );
                      }
                      return (
                        <section
                          key={group.key}
                          className="river-stage"
                          aria-label={group.title}
                        >
                          <div className="river-stage-head">
                            <h3>{group.title}</h3>
                            <small>
                              {group.range ? `${group.range} · ` : ""}
                              {group.events.length} 件
                            </small>
                          </div>
                          <ol className="river-stream">
                            {shownEvents.map((event, index) => {
                              const previous =
                                index > 0 ? shownEvents[index - 1] : null;
                              const link = previous
                                ? pairRelations.get(
                                    pairKey(previous.id, event.id),
                                  )
                                : undefined;
                              const extra = pickExtraRelation(
                                event.id,
                                adjacentKeys,
                                relationsByEvent,
                                eventById,
                              );
                              const relationTitle = (entry: NormalizedPeriodRelation) => {
                                const fromName =
                                  eventById.get(entry.fromId)?.name_zh_cn ??
                                  "较早事件";
                                const toName =
                                  eventById.get(entry.toId)?.name_zh_cn ??
                                  "较晚事件";
                                return `${fromName} ${entry.label} ${toName}${
                                  entry.description
                                    ? ` · ${entry.description}`
                                    : ""
                                }`;
                              };
                              return (
                                <Fragment key={event.id}>
                                  {link ? (
                                    <li className="river-rel-link" aria-label={`关系：${relationTitle(link)}`}>
                                      <span className="river-rel-link-node" aria-hidden="true" />
                                      <span className={`river-rel-label is-${link.tier}`}>
                                        {link.label}
                                      </span>
                                      {link.description ? (
                                        <span className="river-rel-desc">
                                          {truncateText(link.description, REL_DESC_LIMIT)}
                                        </span>
                                      ) : null}
                                    </li>
                                  ) : null}
                                  <li
                                    className={`river-event-row${activeEventId === event.id ? " is-active" : ""}`}
                                  >
                                    <span className="river-event-node" aria-hidden="true" />
                                    <article
                                      className={`river-event-card${event.importance === "critical" ? " is-critical" : event.importance === "major" ? " is-major" : ""}${activeEventId === event.id ? " is-active" : ""}`}
                                    >
                                      <button
                                        type="button"
                                        className="river-event-main"
                                        onClick={() => handleOpenEvent(event.id)}
                                        aria-label={`${formatYearRange(event.start_year, event.end_year)}，${event.name_zh_cn}${event.summary_zh_cn ? `，${truncateText(event.summary_zh_cn, 24)}` : ""}，查看事件`}
                                      >
                                        <span className="river-event-year">
                                          {formatYearRange(event.start_year, event.end_year)}
                                          {event.event_type ? (
                                            <i>{eventTypeLabel(event.event_type)}</i>
                                          ) : null}
                                        </span>
                                        <span className="river-event-title-row">
                                          <strong>{event.name_zh_cn}</strong>
                                          {event.relation_count > 0 ? (
                                            <i
                                              className="river-event-badge"
                                              title={`收录了 ${event.relation_count} 条相关事件关系`}
                                            >
                                              连着 {event.relation_count} 件事
                                            </i>
                                          ) : null}
                                        </span>
                                        <p>
                                          {event.summary_zh_cn
                                            ? truncateText(event.summary_zh_cn, SUMMARY_LIMIT)
                                            : "事件摘要正在整理中。"}
                                        </p>
                                      </button>
                                      {extra ? (
                                        <button
                                          type="button"
                                          className="river-rel-chip"
                                          onClick={() => handleOpenEvent(extra.otherId)}
                                          title={relationTitle(extra.entry)}
                                          aria-label={`相关事件：${relationTitle(extra.entry)}，打开${eventById.get(extra.otherId)?.name_zh_cn ?? "相关事件"}`}
                                        >
                                          <span className={`river-rel-label is-${extra.entry.tier}`}>
                                            {extra.entry.label}
                                          </span>
                                          <em>
                                            {extra.entry.description
                                              ? truncateText(extra.entry.description, 22)
                                              : eventById.get(extra.otherId)?.name_zh_cn}
                                          </em>
                                        </button>
                                      ) : null}
                                    </article>
                                  </li>
                                </Fragment>
                              );
                            })}
                          </ol>
                          {remaining > 0 ? (
                            <div className="river-stage-more">
                              <button
                                type="button"
                                className="river-more-button"
                                onClick={() =>
                                  setExpandedChunks((current) => ({
                                    ...current,
                                    [group.key]: Math.min(
                                      chunks.length,
                                      (current[group.key] ?? 1) + 1,
                                    ),
                                  }))
                                }
                              >
                                继续看（还有 {remaining} 件）
                              </button>
                            </div>
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="river-period-empty">
                  {activePeriodId === "period-antiquity" ? (
                    <>
                      <strong>传说时代</strong>
                      <p>
                        这个时期还没有可靠年份和可点事件。往右点一段河，进入夏、商、周，或者先看上面的故事。
                      </p>
                    </>
                  ) : (
                    <>
                      <strong>这个时期暂无收录事件</strong>
                      <p>可以点其他朝代河段看看，或者先读上面的故事。</p>
                    </>
                  )}
                </div>
              )
            ) : (
              <div className="river-period-loading" role="status">
                <span className="river-loading-dot" aria-hidden="true" />
                正在展开{selectedPeriod.name_zh_cn}的事件…
              </div>
            )}
          </>
        ) : (
          <div className="river-period-empty">
            <strong>没有可展示的历史时期</strong>
            <p>请检查历史数据是否已就绪。</p>
          </div>
        )}
      </section>
    </section>
  );
}

function pickExtraRelation(
  eventId: string,
  adjacentKeys: Set<string>,
  relationsByEvent: Map<string, NormalizedPeriodRelation[]>,
  eventById: Map<string, SemanticPeriodEvent>,
): { entry: NormalizedPeriodRelation; otherId: string } | null {
  const bucket = relationsByEvent.get(eventId);
  if (!bucket?.length) return null;
  for (const entry of bucket) {
    if (entry.toId !== eventId) continue;
    const otherId = entry.fromId;
    if (otherId === eventId) continue;
    if (!eventById.has(otherId)) continue;
    if (adjacentKeys.has(pairKey(eventId, otherId))) continue;
    return { entry, otherId };
  }
  return null;
}
