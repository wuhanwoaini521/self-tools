import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { historyClient } from "./historyClient";
import {
  DEFAULT_HISTORY_PERIOD_ID,
  resolveSelectedPeriodId,
} from "./historyViewState";
import {
  STAR_CLUSTER_AXIS_Y,
  STAR_VIEW_HEIGHT,
  STAR_VIEW_WIDTH,
  buildImportantConstellation,
  buildMajorConstellationBranches,
  buildStarClusterLayout,
  buildStarDust,
  buildStarLayout,
  chainForEvent,
  chainInfoForEvent,
  chainStarEdges,
  faintStarEdges,
  fitStarOverviewViewBox,
  focusStarEdges,
  formatStarYear,
  importantStarNodeIds,
  isStarImportantNode,
  layoutStarChainLabels,
  numberStarChain,
  orderedStarPeriods,
  relationsForEvent,
  starBadgeOffset,
  type StarEdge,
  type StarNode,
  type StarViewBox,
} from "./star";
import type {
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticStoryDetail,
} from "./semanticTypes";
import "./star.css";

const FULL_VIEWBOX: StarViewBox = {
  x: 0,
  y: 0,
  width: STAR_VIEW_WIDTH,
  height: STAR_VIEW_HEIGHT,
};
const CAMERA_DURATION = 850;
const DUST_POINTS = buildStarDust(150);
const COMPACT_STAR_QUERY = "(max-width: 480px)";
const COMPACT_VIEW_WIDTH = 420;
const COMPACT_VIEW_HEIGHT = 652;
const COMPACT_VIEW_Y = 128;

type StarMode = "dynasty" | "all" | "story";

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

function matchesCompactStarViewport(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(COMPACT_STAR_QUERY).matches
    );
  } catch {
    return false;
  }
}

function useCompactStarViewport(): boolean {
  const [compact, setCompact] = useState(matchesCompactStarViewport);
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const query = window.matchMedia(COMPACT_STAR_QUERY);
    const handleChange = () => setCompact(query.matches);
    handleChange();
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", handleChange);
      return () => query.removeEventListener("change", handleChange);
    }
    query.addListener(handleChange);
    return () => query.removeListener(handleChange);
  }, []);
  return compact;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function focusViewBox(node: StarNode, scale: number): StarViewBox {
  const width = STAR_VIEW_WIDTH / scale;
  const height = STAR_VIEW_HEIGHT / scale;
  // 目标点落在舞台左中，给右侧事件卡留出位置（与样张焦点镜头一致）。
  const anchorX = 500;
  const anchorY = STAR_VIEW_HEIGHT * 0.5;
  return {
    x: node.x - anchorX / scale,
    y: node.y - anchorY / scale,
    width,
    height,
  };
}

/** 手机窄屏镜头：保持可读比例，只露出一个横向窗口，靠拖动/平移探索。 */
function compactOverviewViewBox(panX: number): StarViewBox {
  const maxX = Math.max(0, STAR_VIEW_WIDTH - COMPACT_VIEW_WIDTH);
  return {
    x: clampNumber(panX, 0, maxX),
    y: COMPACT_VIEW_Y,
    width: COMPACT_VIEW_WIDTH,
    height: COMPACT_VIEW_HEIGHT,
  };
}

function compactFocusViewBox(node: StarNode): StarViewBox {
  const maxX = Math.max(0, STAR_VIEW_WIDTH - COMPACT_VIEW_WIDTH);
  return {
    x: clampNumber(node.x - COMPACT_VIEW_WIDTH / 2, 0, maxX),
    y: COMPACT_VIEW_Y,
    width: COMPACT_VIEW_WIDTH,
    height: COMPACT_VIEW_HEIGHT,
  };
}

function firstSentence(text: string | null | undefined): string {
  const cleaned = (text ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const index = cleaned.indexOf("。");
  return index >= 0 ? cleaned.slice(0, index + 1) : cleaned;
}

function clipText(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit).join("")}…`;
}

function axisYear(year: number | null | undefined, fallback: string): string {
  if (typeof year !== "number" || !Number.isFinite(year)) return fallback;
  return formatStarYear(year);
}

function importanceLabel(node: StarNode): string {
  if (node.importance === "critical") return "大事";
  if (node.importance === "major") return "重要事件";
  return "事件";
}

function panelYearText(node: StarNode): string {
  if (node.year === null) return "年代不详";
  const start = formatStarYear(node.year);
  if (node.endYear !== null && node.endYear !== node.year) {
    return `${start} – ${formatStarYear(node.endYear)} 年`;
  }
  return `${start} 年`;
}

export interface HistoryStarProps {
  periods: SemanticPeriod[];
  details: Record<string, SemanticPeriodDetail>;
  /** 由树目录/长河携带的当前朝代；传入时同步到星图选中项。 */
  selectedPeriodId?: string;
  periodErrors?: Record<string, string>;
  onEnsurePeriod: (periodId: string) => void;
  onOpenEvent: (eventId: string) => void;
  onOpenRiverPeriod: (periodId: string) => void;
}

export function HistoryStar({
  periods,
  details,
  selectedPeriodId,
  periodErrors,
  onEnsurePeriod,
  onOpenEvent,
  onOpenRiverPeriod,
}: HistoryStarProps) {
  const [activePeriodId, setActivePeriodId] = useState(
    selectedPeriodId || DEFAULT_HISTORY_PERIOD_ID,
  );
  useEffect(() => {
    if (!selectedPeriodId) return;
    setActivePeriodId(selectedPeriodId);
  }, [selectedPeriodId]);
  const [mode, setMode] = useState<StarMode>("dynasty");
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [storyDetail, setStoryDetail] = useState<SemanticStoryDetail | null>(null);
  const [storyStep, setStoryStep] = useState(0);
  const [storyLoading, setStoryLoading] = useState(false);
  const [storyError, setStoryError] = useState("");
  const [viewBox, setViewBox] = useState<StarViewBox>(FULL_VIEWBOX);
  const viewBoxRef = useRef<StarViewBox>(FULL_VIEWBOX);
  const animationFrameRef = useRef<number | null>(null);
  const compact = useCompactStarViewport();
  const panXRef = useRef(0);
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startViewX: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const orderedPeriods = useMemo(() => orderedStarPeriods(periods), [periods]);
  const clusterLayout = useMemo(
    () => buildStarClusterLayout(periods),
    [periods],
  );
  const effectivePeriodId = periods.length
    ? resolveSelectedPeriodId(periods, activePeriodId)
    : activePeriodId;

  const activeIdRef = useRef(effectivePeriodId);
  useEffect(() => {
    activeIdRef.current = effectivePeriodId;
  }, [effectivePeriodId]);

  useEffect(() => {
    if (periods.length && effectivePeriodId !== activePeriodId) {
      setActivePeriodId(effectivePeriodId);
    }
  }, [periods.length, effectivePeriodId, activePeriodId]);

  useEffect(() => {
    if (effectivePeriodId) onEnsurePeriod(effectivePeriodId);
  }, [effectivePeriodId, onEnsurePeriod]);

  useEffect(() => {
    const pane = document.querySelector(".page-pane.history-pane");
    if (pane) pane.scrollTop = 0;
    window.scrollTo(0, 0);
    return () => {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, []);

  const activePeriod =
    orderedPeriods.find((period) => period.id === effectivePeriodId) ??
    periods[0] ??
    null;
  const detail = details[effectivePeriodId] ?? null;
  const layout = useMemo(
    () =>
      detail ? buildStarLayout(detail.events, detail.relations) : null,
    [detail],
  );
  const constellationSegments = useMemo(
    () => (layout ? buildImportantConstellation(layout) : []),
    [layout],
  );
  const constellationBranches = useMemo(
    () => (layout ? buildMajorConstellationBranches(layout) : []),
    [layout],
  );
  const overviewViewBox = useMemo(
    () => (layout ? fitStarOverviewViewBox(layout) : FULL_VIEWBOX),
    [layout],
  );

  const periodStory = useMemo(() => {
    const stories = (detail?.stories ?? []).filter(
      (story) => story.usable !== false,
    );
    return stories[0] ?? null;
  }, [detail]);

  const storyIds = useMemo(() => {
    if (!storyDetail || !layout) return [] as string[];
    return [...storyDetail.events]
      .map((event, index) => ({ event, index }))
      .sort((left, right) => {
        const leftSeq = left.event.sequence ?? Number.POSITIVE_INFINITY;
        const rightSeq = right.event.sequence ?? Number.POSITIVE_INFINITY;
        if (leftSeq !== rightSeq) return leftSeq - rightSeq;
        return left.index - right.index;
      })
      .map((entry) => entry.event.event_id)
      .filter((id) => layout.nodeById.has(id));
  }, [storyDetail, layout]);

  const safeStoryStep = storyIds.length
    ? clampNumber(storyStep, 0, storyIds.length - 1)
    : 0;
  const storyCurrentId =
    mode === "story" && storyIds.length
      ? storyIds[safeStoryStep] ?? null
      : null;
  const storyCurrentNode =
    storyCurrentId && layout ? layout.nodeById.get(storyCurrentId) ?? null : null;

  const visibleNodeIds = useMemo(() => {
    if (!layout) return [] as string[];
    return compact
      ? importantStarNodeIds(layout)
      : layout.nodes.map((node) => node.id);
  }, [layout, compact]);

  const visibleNodeIdSet = useMemo(
    () => new Set(visibleNodeIds),
    [visibleNodeIds],
  );

  const visibleNodes = useMemo(
    () =>
      layout
        ? layout.nodes.filter(
            (node) =>
              !compact || isStarImportantNode(node),
          )
        : [],
    [layout, compact],
  );

  const activeChain = useMemo(() => {
    if (!layout) return [] as string[];
    if (mode === "story") {
      return storyIds.slice(0, safeStoryStep + 1);
    }
    if (mode !== "dynasty") return [] as string[];
    const focus = focusedId ?? hoverId;
    if (!focus) return [] as string[];
    return chainForEvent(layout, focus);
  }, [layout, mode, storyIds, safeStoryStep, focusedId, hoverId]);

  const focusedChain = useMemo(
    () =>
      mode === "dynasty" && focusedId && layout
        ? chainInfoForEvent(layout, focusedId)
        : null,
    [mode, focusedId, layout],
  );

  const activeChainSet = useMemo(
    () => new Set(activeChain),
    [activeChain],
  );

  const activeChainEdgeIds = useMemo(() => {
    if (!layout) return new Set<string>();
    if (mode === "story") {
      return new Set(
        layout.edges
          .filter(
            (edge) =>
              activeChainSet.has(edge.fromId) &&
              activeChainSet.has(edge.toId),
          )
          .map((edge) => edge.id),
      );
    }
    if (mode !== "dynasty") return new Set<string>();
    return new Set(chainStarEdges(layout, activeChain).map((edge) => edge.id));
  }, [layout, mode, activeChain, activeChainSet]);

  const visibleChain = useMemo(
    () =>
      compact
        ? activeChain.filter((id) => visibleNodeIdSet.has(id))
        : activeChain,
    [activeChain, compact, visibleNodeIdSet],
  );

  const chainLabelOffsets = useMemo(() => {
    if (!layout || !visibleChain.length) return new Map<string, number>();
    const placements = layoutStarChainLabels(layout, visibleChain);
    return new Map(
      [...placements.values()].map((placement) => [
        placement.id,
        placement.offsetY,
      ]),
    );
  }, [layout, visibleChain]);

  const badgeOrder = useMemo(() => {
    if (mode === "story") {
      const storyVisible = storyIds
        .slice(0, safeStoryStep + 1)
        .filter((id) => !compact || visibleNodeIdSet.has(id));
      return new Map(storyVisible.map((id, index) => [id, index + 1]));
    }
    if (mode !== "dynasty" || !layout) return new Map<string, number>();
    return numberStarChain(layout, visibleChain);
  }, [
    mode,
    storyIds,
    safeStoryStep,
    layout,
    visibleChain,
    compact,
    visibleNodeIdSet,
  ]);

  const renderedEdges = useMemo(() => {
    if (!layout || mode === "all") return [] as StarEdge[];
    const visible = compact ? visibleNodeIdSet : null;
    const keepVisible = (edges: StarEdge[]) =>
      visible
        ? edges.filter(
            (edge) =>
              visible.has(edge.fromId) && visible.has(edge.toId),
          )
        : edges;
    if (mode === "story") {
      return keepVisible(layout.edges);
    }
    // 聚焦/悬停：链边因果高亮，其余仅保留淡关系线并明显压暗，避免整图交叉弧线。
    if (focusedId || hoverId) {
      const allowedEdgeIds = new Set(
        focusStarEdges(layout).map((edge) => edge.id),
      );
      for (const edge of chainStarEdges(layout, activeChain)) {
        allowedEdgeIds.add(edge.id);
      }
      return keepVisible(
        layout.edges.filter((edge) => allowedEdgeIds.has(edge.id)),
      );
    }
    return keepVisible(faintStarEdges(layout));
  }, [
    layout,
    mode,
    focusedId,
    hoverId,
    activeChain,
    compact,
    visibleNodeIdSet,
  ]);

  const panelNode =
    mode === "story"
      ? storyCurrentNode
      : mode === "dynasty" && focusedId
        ? layout?.nodeById.get(focusedId) ?? null
        : null;
  const panelEdges =
    panelNode && layout ? relationsForEvent(layout, panelNode.id) : [];
  const focusedChainLength = focusedChain?.ids.length ?? 0;

  const animateCamera = useCallback((target: StarViewBox) => {
    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    const apply = (next: StarViewBox) => {
      viewBoxRef.current = next;
      setViewBox(next);
    };
    if (
      prefersReducedMotion() ||
      typeof requestAnimationFrame !== "function"
    ) {
      apply(target);
      return;
    }
    const start = viewBoxRef.current;
    const startedAt = performance.now();
    const step = (now: number) => {
      const progress = clampNumber(
        (now - startedAt) / CAMERA_DURATION,
        0,
        1,
      );
      const eased = 1 - Math.pow(1 - progress, 3);
      const next: StarViewBox = {
        x: start.x + (target.x - start.x) * eased,
        y: start.y + (target.y - start.y) * eased,
        width: start.width + (target.width - start.width) * eased,
        height: start.height + (target.height - start.height) * eased,
      };
      apply(next);
      if (progress < 1) {
        animationFrameRef.current = requestAnimationFrame(step);
      } else {
        animationFrameRef.current = null;
      }
    };
    animationFrameRef.current = requestAnimationFrame(step);
  }, []);

  useEffect(() => {
    if (compact) {
      if (mode === "dynasty" && focusedId && layout) {
        const node = layout.nodeById.get(focusedId);
        if (node) {
          animateCamera(compactFocusViewBox(node));
          return;
        }
      }
      if (mode === "story" && storyCurrentNode) {
        animateCamera(compactFocusViewBox(storyCurrentNode));
        return;
      }
      animateCamera(compactOverviewViewBox(panXRef.current));
      return;
    }
    if (mode === "all") {
      animateCamera(FULL_VIEWBOX);
      return;
    }
    if (mode === "dynasty" && focusedId && layout) {
      const node = layout.nodeById.get(focusedId);
      if (node) {
        animateCamera(focusViewBox(node, 1.5));
        return;
      }
    }
    if (mode === "story" && storyCurrentNode) {
      animateCamera(focusViewBox(storyCurrentNode, 1.3));
      return;
    }
    animateCamera(overviewViewBox);
  }, [
    mode,
    focusedId,
    layout,
    storyCurrentNode,
    overviewViewBox,
    compact,
    animateCamera,
  ]);

  const changePeriod = useCallback((periodId: string) => {
    panXRef.current = 0;
    setActivePeriodId(periodId);
    setMode("dynasty");
    setFocusedId(null);
    setHoverId(null);
    setStoryDetail(null);
    setStoryStep(0);
    setStoryError("");
    setStoryLoading(false);
  }, []);

  const focusEvent = useCallback((eventId: string) => {
    if (mode !== "dynasty") return;
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setFocusedId(eventId);
    setHoverId(null);
  }, [mode]);

  const resetFocus = useCallback(() => {
    setFocusedId(null);
    setHoverId(null);
  }, []);

  const showAll = useCallback(() => {
    panXRef.current = 0;
    setMode("all");
    setFocusedId(null);
    setHoverId(null);
  }, []);

  const exitStory = useCallback(() => {
    panXRef.current = 0;
    setMode("dynasty");
    setStoryStep(0);
    setStoryError("");
    setFocusedId(null);
    setHoverId(null);
  }, []);

  const startStory = useCallback(async () => {
    if (!periodStory) return;
    setStoryError("");
    setFocusedId(null);
    setHoverId(null);
    if (storyDetail?.story.id === periodStory.id) {
      setMode("story");
      setStoryStep(0);
      return;
    }
    const requestedPeriodId = effectivePeriodId;
    setStoryLoading(true);
    try {
      const loaded = await historyClient.storyDetail(periodStory.id);
      if (activeIdRef.current !== requestedPeriodId) return;
      if (!loaded) {
        setStoryError("未找到该故事走读的数据。");
        return;
      }
      const availableEventIds = new Set(layout?.nodeById.keys() ?? []);
      if (
        loaded.events.length === 0 ||
        loaded.events.some((event) => !availableEventIds.has(event.event_id))
      ) {
        setStoryError("这个故事跨越多个时期，请到长河视图走读。");
        return;
      }
      setStoryDetail(loaded);
      setMode("story");
      setStoryStep(0);
    } catch (cause) {
      if (activeIdRef.current !== requestedPeriodId) return;
      setStoryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStoryLoading(false);
    }
  }, [periodStory, storyDetail, effectivePeriodId, layout]);

  const storyGo = useCallback(
    (step: number) => {
      if (!storyIds.length) return;
      setStoryStep(clampNumber(step, 0, storyIds.length - 1));
    },
    [storyIds.length],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (mode === "story") {
          exitStory();
        } else if (focusedId) {
          resetFocus();
        } else if (mode === "all") {
          setMode("dynasty");
        }
        return;
      }
      if (mode === "story" && storyIds.length) {
        if (event.key === "ArrowRight") {
          event.preventDefault();
          storyGo(safeStoryStep + 1);
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          storyGo(safeStoryStep - 1);
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    mode,
    focusedId,
    storyIds.length,
    safeStoryStep,
    exitStory,
    resetFocus,
    storyGo,
  ]);

  const subtitle =
    mode === "all"
      ? `全朝代星座 · ${periods.length} 个时期，亮星相连成星座 · 点星座进长河`
      : mode === "story"
        ? `${storyDetail?.story.title_zh_cn ?? periodStory?.title_zh_cn ?? "故事"}走读 · ${storyIds.length} 步逐步点亮，镜头跟随`
        : `${
            effectivePeriodId === DEFAULT_HISTORY_PERIOD_ID
              ? "唐朝星座"
              : `${activePeriod?.name_zh_cn ?? ""}星座`
          } · 冷白主链连大事、支线牵要事，其余悬停看名 · 点一颗星看它的因果链`;

  const axisText = activePeriod
    ? `${axisYear(activePeriod.start_year, "传说")} ——— ${axisYear(
        activePeriod.end_year,
        "今",
      )}`
    : "";

  const stageClassName = [
    "star-stage",
    compact ? "is-compact" : "",
    mode === "story" ? "is-storying" : "",
    mode === "dynasty" && focusedId ? "is-focusing" : "",
    mode === "dynasty" && !focusedId && hoverId ? "is-hovering" : "",
    mode === "all" ? "is-all" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const panelSummary = panelNode
    ? firstSentence(
        panelNode.summary ||
          panelNode.event.result_zh_cn ||
          "暂无事件摘要。",
      )
    : "";
  const panelNote =
    mode === "story"
      ? safeStoryStep >= storyIds.length - 1
        ? storyDetail?.story.result_zh_cn ||
          "故事走读完成。"
        : "下一步 → 看它引向哪里。"
      : focusedId
        ? focusedChainLength > 1
          ? `金色链共 ${focusedChainLength} 件事${
              focusedChain?.truncated ? "（取最近）" : ""
            }，序号按时间先后。点空白处回总览。`
          : "这颗星暂时没有因果相连的事件（数据里可能只有时间/归属关系或孤点）。点空白处回总览。"
        : "";

  const handleSvgClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (mode === "dynasty" && focusedId) resetFocus();
  };

  const handlePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!compact) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startViewX: viewBoxRef.current.x,
      moved: false,
    };
    suppressClickRef.current = false;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 某些浏览器/合成事件不支持 pointer capture，不影响拖动。
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!compact) return;
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaPx = event.clientX - drag.startClientX;
    if (Math.abs(deltaPx) > 4) drag.moved = true;
    if (!drag.moved) return;
    suppressClickRef.current = true;
    const rect = event.currentTarget.getBoundingClientRect();
    const unitsPerPx = viewBoxRef.current.width / Math.max(1, rect.width);
    const maxX = Math.max(0, STAR_VIEW_WIDTH - viewBoxRef.current.width);
    const nextX = clampNumber(
      drag.startViewX - deltaPx * unitsPerPx,
      0,
      maxX,
    );
    panXRef.current = nextX;
    const next: StarViewBox = { ...viewBoxRef.current, x: nextX };
    viewBoxRef.current = next;
    setViewBox(next);
  };

  const handlePointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.moved) {
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略未捕获的 pointerId。
    }
  };

  const panelRelationContent = (edge: StarEdge, node: StarNode) => {
    const outgoing = edge.fromId === node.id;
    const otherId = outgoing ? edge.toId : edge.fromId;
    const other = layout?.nodeById.get(otherId);
    if (!other) return null;
    const otherYear =
      other.year === null ? "" : `（${formatStarYear(other.year)}）`;
    return (
      <>
        <span className="star-rel-dir" aria-hidden="true">
          {outgoing ? "→" : "←"}
        </span>{" "}
        <span className="star-rel-verb">{edge.verb}</span>{" "}
        {other.name}
        {otherYear}
        {edge.description ? (
          <span className="star-rel-desc">
            {clipText(edge.description, 86)}
          </span>
        ) : null}
      </>
    );
  };

  return (
    <section className="history-star" aria-label="历史星图">
      <div className={stageClassName}>
        <header className="star-header">
          <div className="star-title">
            <h1>
              历史星图
              <small>HISTORY CONSTELLATION · V2</small>
            </h1>
            <div className="star-subtitle">{subtitle}</div>
          </div>
          <div className="star-tabs" role="group" aria-label="星图模式">
            <label className="star-period-select">
              <span className="star-sr-only">切换朝代星图</span>
              <select
                value={mode === "dynasty" ? effectivePeriodId : ""}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (nextId) changePeriod(nextId);
                }}
                aria-label="切换朝代星图"
              >
                {mode !== "dynasty" ? (
                  <option value="">选择朝代 · 星团</option>
                ) : null}
                {orderedPeriods.map((period) => (
                  <option key={period.id} value={period.id}>
                    {period.name_zh_cn} · 星团
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className={`star-tab${mode === "all" ? " is-active" : ""}`}
              aria-pressed={mode === "all"}
              onClick={showAll}
            >
              全朝代星团
            </button>
            {periodStory ? (
              <button
                type="button"
                className={`star-tab star-story-btn${
                  mode === "story" ? " is-active" : ""
                }`}
                aria-pressed={mode === "story"}
                disabled={storyLoading}
                onClick={() => void startStory()}
              >
                {storyLoading
                  ? "载入走读…"
                  : `▶ ${periodStory.title_zh_cn}走读`}
              </button>
            ) : null}
          </div>
        </header>

        {mode === "dynasty" && focusedId ? (
          <button
            type="button"
            className="star-back-btn"
            onClick={resetFocus}
          >
            ← 回总览
          </button>
        ) : null}

        <svg
          className="star-svg"
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={
            mode === "all"
              ? "全朝代星团总览"
              : `${activePeriod?.name_zh_cn ?? ""}朝事件星图`
          }
          onClick={handleSvgClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          <defs>
            <radialGradient id="star-glow-cool" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#f4f8ff" stopOpacity="0.62" />
              <stop offset="24%" stopColor="#dbe7ff" stopOpacity="0.28" />
              <stop offset="58%" stopColor="#dbe7ff" stopOpacity="0.1" />
              <stop offset="100%" stopColor="#dbe7ff" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="star-glow-gold" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#f6e3ba" stopOpacity="0.66" />
              <stop offset="24%" stopColor="#e8c37a" stopOpacity="0.3" />
              <stop offset="58%" stopColor="#e8c37a" stopOpacity="0.11" />
              <stop offset="100%" stopColor="#e8c37a" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="star-nebula" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#dbe7ff" stopOpacity="0.085" />
              <stop offset="55%" stopColor="#dbe7ff" stopOpacity="0.035" />
              <stop offset="100%" stopColor="#dbe7ff" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g className="star-dust-layer" aria-hidden="true">
            {DUST_POINTS.map((point, index) => (
              <circle
                key={index}
                className="star-dust"
                cx={point.cx}
                cy={point.cy}
                r={point.r}
                opacity={point.opacity}
              />
            ))}
          </g>

          {mode === "all" ? (
            <>
              <g className="star-clusters">
                {clusterLayout.items.map((item, index) => (
                  <g
                    key={item.id}
                    className={`star-cluster${
                      item.id === DEFAULT_HISTORY_PERIOD_ID ? " is-tang" : ""
                    }`}
                    transform={`translate(${item.x},${item.y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${item.name}，${item.meta}，点击进入长河`}
                    style={{ animationDelay: `${Math.min(index * 0.025, 0.8)}s` }}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenRiverPeriod(item.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onOpenRiverPeriod(item.id);
                      }
                    }}
                  >
                    <circle className="star-cring" r={item.radius * 1.08} />
                    {item.dots.map((dot, dotIndex) => (
                      <circle
                        key={dotIndex}
                        className="star-cdot"
                        cx={dot.cx}
                        cy={dot.cy}
                        r={dot.r}
                        opacity={dot.opacity}
                      />
                    ))}
                    <g className="star-ccluster" aria-hidden="true">
                      {item.constellation.segments.map((segment, segmentIndex) => (
                        <g key={segmentIndex}>
                          <line
                            className="star-cseg-halo"
                            x1={segment.x1}
                            y1={segment.y1}
                            x2={segment.x2}
                            y2={segment.y2}
                          />
                          <line
                            className="star-cseg-core"
                            x1={segment.x1}
                            y1={segment.y1}
                            x2={segment.x2}
                            y2={segment.y2}
                          />
                        </g>
                      ))}
                      {item.constellation.stars.map((star, starIndex) => (
                        <g
                          key={starIndex}
                          className={`star-cstar${star.main ? " is-main" : ""}`}
                        >
                          <circle
                            className="star-cstar-glow"
                            cx={star.x}
                            cy={star.y}
                            r={star.glow}
                          />
                          <circle
                            className="star-cstar-core"
                            cx={star.x}
                            cy={star.y}
                            r={star.r}
                          />
                        </g>
                      ))}
                    </g>
                    <text className="star-cname" y={item.radius + 19}>
                      {item.name}
                    </text>
                    {item.count > 0 ? (
                      <>
                        <text className="star-cmeta" y={item.radius + 34}>
                          {item.count} 事件
                        </text>
                        <text
                          className="star-cmeta star-cyears"
                          y={item.radius + 48}
                        >
                          {item.yearsLabel}
                        </text>
                      </>
                    ) : (
                      <text className="star-cmeta" y={item.radius + 34}>
                        {item.yearsLabel}
                      </text>
                    )}
                  </g>
                ))}
              </g>
              <g className="star-time-axis" aria-hidden="true">
                <line
                  className="star-time-axis-line"
                  x1={clusterLayout.ticks[0]?.x ?? 0}
                  y1={STAR_CLUSTER_AXIS_Y}
                  x2={
                    clusterLayout.ticks[clusterLayout.ticks.length - 1]?.x ??
                    STAR_VIEW_WIDTH
                  }
                  y2={STAR_CLUSTER_AXIS_Y}
                />
                {clusterLayout.ticks.map((tick) => (
                  <g
                    key={tick.year}
                    className="star-time-tick"
                    transform={`translate(${tick.x},${STAR_CLUSTER_AXIS_Y})`}
                  >
                    <line y1={-4} y2={4} />
                    <text y={18}>{tick.label}</text>
                  </g>
                ))}
                <text
                  className="star-time-direction"
                  x={STAR_VIEW_WIDTH - 28}
                  y={STAR_CLUSTER_AXIS_Y - 12}
                  textAnchor="end"
                >
                  早 → 晚
                </text>
              </g>
            </>
          ) : layout ? (
            <>
              {(() => {
                const visibleIsolated = layout.isolatedIds.filter((id) =>
                  visibleNodeIdSet.has(id),
                );
                if (!visibleIsolated.length) return null;
                return (
                  <g className="star-isolated-layer" aria-hidden="true">
                    {visibleIsolated.map((id) => {
                      const node = layout.nodeById.get(id);
                      if (!node) return null;
                      return (
                        <line
                          key={id}
                          className="star-attribution-link"
                          x1={node.x}
                          y1={node.y}
                          x2={layout.center.x}
                          y2={layout.center.y}
                        />
                      );
                    })}
                    <g
                      className="star-center-star"
                      transform={`translate(${layout.center.x},${layout.center.y})`}
                    >
                      <circle className="star-center-halo" r={22} />
                      <circle className="star-center-core" r={5} />
                    </g>
                  </g>
                );
              })()}

              <g className="star-constellation-layer" aria-hidden="true">
                {constellationBranches.map((segment) => (
                  <g
                    key={segment.id}
                    className="star-constellation-segment star-constellation-branch"
                  >
                    <path
                      className="star-cseg-halo"
                      d={segment.path}
                      pathLength={1}
                    />
                    <path
                      className="star-cseg-core"
                      d={segment.path}
                      pathLength={1}
                    />
                  </g>
                ))}
                {constellationSegments.map((segment) => (
                  <g key={segment.id} className="star-constellation-segment">
                    <path
                      className="star-cseg-halo"
                      d={segment.path}
                      pathLength={1}
                    />
                    <path
                      className="star-cseg-core"
                      d={segment.path}
                      pathLength={1}
                    />
                  </g>
                ))}
              </g>

              <g className="star-links" aria-hidden="true">
                {renderedEdges.map((edge, index) => {
                  const inChain = activeChainEdgeIds.has(edge.id);
                  const edgeClass = `star-link${
                    edge.tier === "belongs" ? " is-partof" : ""
                  }${inChain ? " in-chain" : ""}`;
                  const delay = `${0.35 + Math.min(index * 0.02, 0.8)}s`;
                  return (
                    <g key={edge.id} className="star-link-pair">
                      <path
                        className={`star-link-halo${inChain ? " in-chain" : ""}`}
                        d={edge.path}
                        pathLength={1}
                        style={{ animationDelay: delay }}
                      />
                      <path
                        className={edgeClass}
                        d={edge.path}
                        pathLength={1}
                        style={{ animationDelay: delay }}
                      />
                    </g>
                  );
                })}
              </g>

              <g className="star-nodes">
                {visibleNodes.map((node) => {
                  const isCritical = node.importance === "critical";
                  const inChain = activeChainSet.has(node.id);
                  const isSelected =
                    mode === "dynasty" && focusedId === node.id;
                  const isCurrent =
                    mode === "story" && storyCurrentId === node.id;
                  const badge = badgeOrder.get(node.id);
                  const labelOffset = chainLabelOffsets.get(node.id) ?? 0;
                  const badgeOffset = starBadgeOffset(node, labelOffset);
                  return (
                    <g
                      key={node.id}
                      className={[
                        "star-node",
                        `is-${node.importance}`,
                        inChain ? "in-chain" : "",
                        isSelected ? "is-selected" : "",
                        isCurrent ? "is-current" : "",
                        node.isolated ? "is-isolated" : "",
                        node.id === hoverId ? "is-hovered" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      transform={`translate(${node.x.toFixed(2)},${node.y.toFixed(2)})`}
                      data-event-id={node.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`${node.name}，${formatStarYear(node.year)}${
                        isCritical ? "，大事" : ""
                      }`}
                      onMouseEnter={() => {
                        if (mode === "dynasty") setHoverId(node.id);
                      }}
                      onMouseLeave={() => {
                        if (mode === "dynasty") {
                          setHoverId((current) =>
                            current === node.id ? null : current,
                          );
                        }
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        focusEvent(node.id);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          focusEvent(node.id);
                        }
                      }}
                    >
                      <circle
                        className="star-halo"
                        r={isCritical ? 17 : 11}
                      />
                      <circle
                        className="star-core"
                        r={
                          isCritical
                            ? 4.6
                            : node.importance === "major"
                              ? 3.1
                              : 2.6
                        }
                      />
                      {isCritical ? (
                        <>
                          <text
                            className="star-name"
                            textAnchor="middle"
                            y={-24 + labelOffset}
                          >
                            {node.name}
                          </text>
                          <text
                            className="star-year"
                            textAnchor="middle"
                            y={30 + labelOffset}
                          >
                            {formatStarYear(node.year)}
                          </text>
                        </>
                      ) : (
                        <text
                          className="star-name-dark"
                          textAnchor="middle"
                          y={-16 + labelOffset}
                        >
                          {node.name} · {formatStarYear(node.year)}
                        </text>
                      )}
                      <g
                        className="star-badge"
                        transform={`translate(${badgeOffset.x.toFixed(2)},${badgeOffset.y.toFixed(2)})`}
                      >
                        <circle r={9} />
                        <text y={4}>{badge ?? ""}</text>
                      </g>
                    </g>
                  );
                })}
              </g>
            </>
          ) : null}
        </svg>

        {mode !== "all" && (!layout || mode === "story" && storyLoading) ? (
          <div
            className={`star-state${
              !layout && periodErrors?.[effectivePeriodId] ? " is-error" : ""
            }`}
            role="status"
            aria-live="polite"
          >
            {!layout && periodErrors?.[effectivePeriodId] ? (
              <>
                <div className="star-state-title">星图载入失败</div>
                <div className="star-state-detail">
                  {periodErrors[effectivePeriodId]}
                </div>
                <button
                  type="button"
                  className="star-state-retry"
                  onClick={() => onEnsurePeriod(effectivePeriodId)}
                >
                  重新载入
                </button>
              </>
            ) : (
              <>
                <span className="star-spinner" aria-hidden="true" />
                <div className="star-state-title">
                  {mode === "story"
                    ? "正在载入故事走读…"
                    : `正在载入${activePeriod?.name_zh_cn ?? ""}星图…`}
                </div>
                <div className="star-state-detail">
                  {mode === "story"
                    ? "读取故事步骤与事件关系"
                    : "读取编年事件 · 计算星位与因果链"}
                </div>
                <div className="star-state-progress" aria-hidden="true">
                  <i />
                </div>
              </>
            )}
          </div>
        ) : null}

        {mode !== "all" && layout && layout.nodes.length === 0 ? (
          <div className="star-empty">该时期暂无编年事件</div>
        ) : null}

        {storyError ? (
          <div className="star-toast" role="alert">
            {storyError}
          </div>
        ) : null}

        {mode !== "all" ? (
          <>
            <div className="star-legend">
              <div>
                <b>✦</b> 冷白主链 = 大事星座 · 每颗大事 ≤3 条支线 · 金线 = 因果链
              </div>
              <div>
                带名大事 · 淡线 = 大事因果 · 其余悬停看名 · 虚线 = 属于 · 左早右晚
              </div>
            </div>
            {activePeriod ? <div className="star-axis">{axisText}</div> : null}
          </>
        ) : null}

        <aside
          className={`star-panel${panelNode ? " is-open" : ""}`}
          aria-label="事件卡片"
          aria-hidden={!panelNode}
        >
          {panelNode ? (
            <>
              <div className="star-panel-year">
                {panelYearText(panelNode)} · {importanceLabel(panelNode)}
              </div>
              <h2>{panelNode.name}</h2>
              <p>{panelSummary}</p>
              {panelEdges.length > 0 ? (
                <div className="star-panel-rels">
                  <h3>它连着的事</h3>
                  {panelEdges.map((edge) => {
                    const outgoing = edge.fromId === panelNode.id;
                    const otherId = outgoing ? edge.toId : edge.fromId;
                    const other = layout?.nodeById.get(otherId);
                    if (!other) return null;
                    return mode === "dynasty" ? (
                      <button
                        key={edge.id}
                        type="button"
                        className="star-rel"
                        onClick={() => focusEvent(other.id)}
                      >
                        {panelRelationContent(edge, panelNode)}
                      </button>
                    ) : (
                      <div key={edge.id} className="star-rel">
                        {panelRelationContent(edge, panelNode)}
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {panelNote ? <div className="star-panel-chain">{panelNote}</div> : null}
              <button
                type="button"
                className="star-open-event"
                onClick={() => onOpenEvent(panelNode.id)}
              >
                查看完整事件详情 →
              </button>
            </>
          ) : null}
        </aside>

        {mode === "story" && storyIds.length > 0 ? (
          <div className="star-story-bar" role="group" aria-label="故事走读控制">
            <button
              type="button"
              onClick={() => storyGo(safeStoryStep - 1)}
              disabled={safeStoryStep <= 0}
              aria-label="上一步"
            >
              ‹
            </button>
            <div className="star-story-step" aria-live="polite">
              {storyDetail?.story.title_zh_cn ?? "故事"} · 第{" "}
              {safeStoryStep + 1} / {storyIds.length} 步
            </div>
            <div className="star-story-dots" aria-hidden="true">
              {storyIds.map((id, index) => (
                <i
                  key={id}
                  className={index <= safeStoryStep ? "is-on" : ""}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={() => storyGo(safeStoryStep + 1)}
              disabled={safeStoryStep >= storyIds.length - 1}
              aria-label="下一步"
            >
              ›
            </button>
            <button
              type="button"
              className="star-story-exit"
              onClick={exitStory}
              aria-label="退出走读"
            >
              ✕
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
