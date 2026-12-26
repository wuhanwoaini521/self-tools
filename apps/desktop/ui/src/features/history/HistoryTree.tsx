import {
  CaretDown,
  CaretRight,
  MagnifyingGlass,
  Star,
  X,
} from "@phosphor-icons/react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { formatYearRange } from "./river";
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticPeriodEvent,
} from "./semanticTypes";
import {
  buildEventRelationFlow,
  buildHistoryTree,
  groupTreeByEra,
  locateInHistoryTree,
  searchHistoryTree,
  splitHighlight,
  type HighlightSegment,
  type TreePeriodNode,
  type TreeRelationLookup,
  type TreeStageNode,
} from "./tree";
import "./tree.css";

const EMPTY_RELATIONS: readonly SemanticEventRelation[] = [];
const EMPTY_LOADING: ReadonlySet<string> = new Set();
const EMPTY_ERRORS: Record<string, string> = {};

export interface HistoryTreeProps {
  periods: SemanticPeriod[];
  selectedPeriodId: string;
  details: Record<string, SemanticPeriodDetail>;
  loadingPeriods?: ReadonlySet<string>;
  periodErrors?: Record<string, string>;
  currentEventId?: string | null;
  onEnsurePeriod: (periodId: string) => void;
  onSelectPeriod: (periodId: string) => void;
  onOpenStar: (periodId: string) => void;
  onOpenEvent: (periodId: string, eventId: string) => void;
}

function renderHighlight(segments: readonly HighlightSegment[]): ReactNode {
  return segments.map((segment, index) =>
    segment.match ? (
      <mark key={index}>{segment.text}</mark>
    ) : (
      <span key={index}>{segment.text}</span>
    ),
  );
}

function eventImportanceClass(event: SemanticPeriodEvent): string {
  if (event.importance === "critical") return " is-critical";
  if (event.importance === "major") return " is-major";
  return " is-normal";
}

export function HistoryTree({
  periods,
  selectedPeriodId,
  details,
  loadingPeriods = EMPTY_LOADING,
  periodErrors = EMPTY_ERRORS,
  currentEventId = null,
  onEnsurePeriod,
  onSelectPeriod,
  onOpenStar,
  onOpenEvent,
}: HistoryTreeProps) {
  const [treeQuery, setTreeQuery] = useState("");
  const [expandedPeriods, setExpandedPeriods] = useState<Set<string>>(
    () => new Set(selectedPeriodId ? [selectedPeriodId] : []),
  );
  const [expandedStages, setExpandedStages] = useState<Set<string>>(
    () => new Set(),
  );
  const [openRelations, setOpenRelations] = useState<Set<string>>(
    () => new Set(),
  );

  const nodes = useMemo(
    () => buildHistoryTree(periods, details),
    [periods, details],
  );
  const nodeById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );
  const periodNameById = useMemo(
    () => new Map(periods.map((period) => [period.id, period.name_zh_cn])),
    [periods],
  );
  const eventsByIdRef = useRef<Map<string, SemanticPeriodEvent>>(new Map());
  const eventsById = useMemo(() => {
    const events = new Map<string, SemanticPeriodEvent>();
    for (const detail of Object.values(details)) {
      for (const event of detail.events ?? []) events.set(event.id, event);
    }
    return events;
  }, [details]);
  eventsByIdRef.current = eventsById;
  // 回调保持稳定引用，避免加载新朝代详情时让全部已挂载事件行失去 memo 命中。
  const relationLookup = useMemo<TreeRelationLookup>(
    () => ({
      nameOf: (id) => eventsByIdRef.current.get(id)?.name_zh_cn ?? null,
      yearOf: (id) => eventsByIdRef.current.get(id)?.start_year ?? null,
    }),
    [],
  );
  const eventsWithRelations = useMemo(() => {
    const ids = new Set<string>();
    for (const detail of Object.values(details)) {
      for (const relation of detail.relations ?? []) {
        ids.add(relation.source_event_id);
        ids.add(relation.target_event_id);
      }
    }
    return ids;
  }, [details]);
  const loadedCount = useMemo(
    () => nodes.filter((node) => node.loaded).length,
    [nodes],
  );

  const searchResult = useMemo(
    () => searchHistoryTree(nodes, treeQuery),
    [nodes, treeQuery],
  );
  const eraGroups = useMemo(
    () => groupTreeByEra(searchResult.nodes),
    [searchResult.nodes],
  );
  const location = useMemo(
    () => locateInHistoryTree(nodes, selectedPeriodId, currentEventId),
    [nodes, selectedPeriodId, currentEventId],
  );

  const periodRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const eventRefs = useRef<Record<string, HTMLElement | null>>({});
  const registerPeriodRef = useCallback(
    (id: string, node: HTMLDivElement | null) => {
      if (node) periodRefs.current[id] = node;
      else delete periodRefs.current[id];
    },
    [],
  );
  const registerEventRef = useCallback(
    (id: string, node: HTMLElement | null) => {
      if (node) eventRefs.current[id] = node;
      else delete eventRefs.current[id];
    },
    [],
  );

  /**
   * 搜索时自动展开祖先链；清空搜索时恢复搜索前的展开状态。
   * 只有搜索结果给出的自动展开集合变化时才重置，保留用户在结果内手动折叠的能力。
   */
  const searchSnapshotRef = useRef<{
    periods: Set<string>;
    stages: Set<string>;
  } | null>(null);
  const wasSearchingRef = useRef(false);
  const searchExpandKey = searchResult.active
    ? `${searchResult.expandPeriodIds.join(",")}|${searchResult.expandStageKeys.join(",")}`
    : "";
  useEffect(() => {
    const searching = searchResult.active;
    if (searching && !wasSearchingRef.current) {
      searchSnapshotRef.current = {
        periods: new Set(expandedPeriods),
        stages: new Set(expandedStages),
      };
    }
    if (!searching && wasSearchingRef.current) {
      const snapshot = searchSnapshotRef.current;
      searchSnapshotRef.current = null;
      wasSearchingRef.current = false;
      const restored = snapshot ? new Set(snapshot.periods) : new Set<string>();
      if (selectedPeriodId) restored.add(selectedPeriodId);
      setExpandedPeriods(restored);
      setExpandedStages(snapshot ? new Set(snapshot.stages) : new Set());
      return;
    }
    if (searching) {
      setExpandedPeriods(new Set(searchResult.expandPeriodIds));
      setExpandedStages(new Set(searchResult.expandStageKeys));
    }
    wasSearchingRef.current = searching;
    // expandedPeriods / expandedStages 只在开始搜索时做快照，故意不放入依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchResult.active, searchExpandKey]);

  /**
   * 树视图挂载或选中朝代变化时，自动加载当前选中朝代的阶段与事件。
   * 复用父级 ensurePeriod 的去重与 loading 状态；同一选中只自动触发一次，失败后仍可手动重试。
   */
  const autoEnsuredPeriodRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedPeriodId) return;
    if (autoEnsuredPeriodRef.current === selectedPeriodId) return;
    const node = nodeById.get(selectedPeriodId);
    if (!node) return;
    autoEnsuredPeriodRef.current = selectedPeriodId;
    if (!node.loaded) {
      onEnsurePeriod(selectedPeriodId);
    }
  }, [selectedPeriodId, nodeById, onEnsurePeriod]);

  /** 当前阅读位置（选中朝代 / 抽屉事件）自动展开祖先链；搜索期间让位给搜索展开。 */
  const locationExpandKey = `${location.periodId}|${location.eventId ?? ""}|${location.expandPeriodIds.join(",")}|${location.expandStageKeys.join(",")}`;
  useEffect(() => {
    if (searchResult.active) return;
    if (!location.periodFound && !location.eventFound) return;
    setExpandedPeriods((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of location.expandPeriodIds) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setExpandedStages((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const key of location.expandStageKeys) {
        if (!next.has(key)) {
          next.add(key);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // locationExpandKey 捕获了定位相关字段的变化，避免依赖对象引用导致重复展开。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationExpandKey, searchResult.active]);

  const expandedKey = useMemo(
    () =>
      `${Array.from(expandedPeriods).sort().join(",")}|${Array.from(expandedStages).sort().join(",")}`,
    [expandedPeriods, expandedStages],
  );
  const lastScrollTargetRef = useRef("");
  useEffect(() => {
    if (!searchResult.active) return;
    lastScrollTargetRef.current = "";
  }, [searchResult.active]);

  useEffect(() => {
    if (searchResult.active) return;
    const targetKey =
      location.eventFound && location.eventId
        ? `event:${location.eventId}`
        : location.periodFound
          ? `period:${location.periodId}`
          : "";
    if (!targetKey) return;
    const element =
      location.eventFound && location.eventId
        ? eventRefs.current[location.eventId]
        : periodRefs.current[location.periodId];
    if (!element) return;
    if (lastScrollTargetRef.current === targetKey) return;
    lastScrollTargetRef.current = targetKey;
    const reduce =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView({
      behavior: reduce ? "auto" : "smooth",
      block: location.eventFound ? "center" : "nearest",
    });
  }, [
    location.eventFound,
    location.eventId,
    location.periodId,
    location.periodFound,
    expandedKey,
    searchResult.active,
  ]);

  const togglePeriod = useCallback(
    (node: TreePeriodNode) => {
      const nextOpen = !expandedPeriods.has(node.id);
      setExpandedPeriods((prev) => {
        const next = new Set(prev);
        if (nextOpen) next.add(node.id);
        else next.delete(node.id);
        return next;
      });
      if (nextOpen && !node.loaded && !loadingPeriods.has(node.id)) {
        onEnsurePeriod(node.id);
      }
    },
    [expandedPeriods, loadingPeriods, onEnsurePeriod],
  );

  const toggleStage = useCallback((stage: TreeStageNode) => {
    setExpandedStages((prev) => {
      const next = new Set(prev);
      if (next.has(stage.key)) next.delete(stage.key);
      else next.add(stage.key);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    const visible = searchResult.nodes;
    setExpandedPeriods(new Set(visible.map((node) => node.id)));
    setExpandedStages(
      new Set(
        visible.flatMap((node) => node.stages.map((stage) => stage.key)),
      ),
    );
    for (const node of visible) {
      if (!node.loaded && !loadingPeriods.has(node.id)) {
        onEnsurePeriod(node.id);
      }
    }
  }, [searchResult.nodes, loadingPeriods, onEnsurePeriod]);

  const collapseAll = useCallback(() => {
    setExpandedPeriods(new Set());
    setExpandedStages(new Set());
  }, []);

  const loadFromHint = useCallback(
    (periodId: string) => {
      setExpandedPeriods((prev) => {
        if (prev.has(periodId)) return prev;
        const next = new Set(prev);
        next.add(periodId);
        return next;
      });
      const node = nodeById.get(periodId);
      if (node && !node.loaded && !loadingPeriods.has(periodId)) {
        onEnsurePeriod(periodId);
      }
    },
    [loadingPeriods, nodeById, onEnsurePeriod],
  );

  const toggleRelations = useCallback((eventId: string) => {
    setOpenRelations((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  }, []);

  return (
    <section className="history-tree" aria-label="历史朝代树目录">
      <div className="history-tree-toolbar">
        <div className="history-tree-search">
          <MagnifyingGlass size={16} aria-hidden="true" />
          <input
            value={treeQuery}
            onChange={(event) => setTreeQuery(event.target.value)}
            placeholder="搜索朝代、阶段、事件"
            aria-label="在树目录中搜索朝代、阶段、事件"
          />
          {treeQuery ? (
            <button
              type="button"
              onClick={() => setTreeQuery("")}
              aria-label="清空树目录搜索"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
        <div className="history-tree-actions">
          <button
            type="button"
            className="history-tree-action"
            onClick={expandAll}
          >
            全部展开
          </button>
          <button
            type="button"
            className="history-tree-action"
            onClick={collapseAll}
          >
            全部收起
          </button>
        </div>
        <div className="history-tree-summary">
          <span>
            {periods.length} 个朝代 · 已加载 {loadedCount}
          </span>
          {searchResult.active ? (
            <span className="history-tree-search-status" role="status">
              {searchResult.totalMatches > 0
                ? `找到 ${searchResult.totalMatches} 处匹配`
                : "未找到匹配"}
              {searchResult.unloadedPeriodIds.length
                ? " · 部分朝代详情未加载"
                : ""}
            </span>
          ) : (
            <span>
              点朝代名跳长河，点「星图」看星团；展开朝代按需加载阶段与事件。
            </span>
          )}
        </div>
      </div>

      {searchResult.active && searchResult.unloadedPeriodIds.length ? (
        <div className="history-tree-hint">
          <span>
            以下朝代详情尚未加载，其阶段与事件暂未参与搜索（点击加载）：
          </span>
          <div className="history-tree-hint-chips">
            {searchResult.unloadedPeriodIds.map((id) => {
              const node = nodeById.get(id);
              if (!node) return null;
              const loading = loadingPeriods.has(id);
              const error = periodErrors[id];
              return (
                <button
                  key={id}
                  type="button"
                  className="history-tree-hint-chip"
                  onClick={() => loadFromHint(id)}
                  disabled={loading}
                  title={
                    error
                      ? `${error}（点击重试）`
                      : `加载${node.period.name_zh_cn}详情并搜索其阶段与事件`
                  }
                >
                  {loading
                    ? `${node.period.name_zh_cn} 加载中…`
                    : error
                      ? `${node.period.name_zh_cn} 重试`
                      : node.period.name_zh_cn}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {searchResult.active && searchResult.nodes.length === 0 ? (
        <div className="history-tree-empty">
          <strong>
            没有找到与「{searchResult.query}」匹配的朝代、阶段或事件。
          </strong>
          <p>
            {searchResult.unloadedPeriodIds.length
              ? "还有朝代详情尚未加载，加载后可搜索其阶段与事件。"
              : "可尝试更短的关键词，或清空搜索回到完整目录。"}
          </p>
          <button
            type="button"
            className="history-tree-action"
            onClick={() => setTreeQuery("")}
          >
            清空搜索
          </button>
        </div>
      ) : (
        <div className="history-tree-eras">
          {eraGroups.map((group) => (
            <section
              key={group.label}
              className="history-tree-era"
              aria-label={group.label}
            >
              <h3 className="history-tree-era-label">{group.label}</h3>
              <div className="history-tree-era-periods">
                {group.periods.map((node) => (
                  <PeriodNode
                    key={node.id}
                    node={node}
                    query={searchResult.active ? searchResult.query : ""}
                    selected={node.id === selectedPeriodId}
                    expanded={expandedPeriods.has(node.id)}
                    expandedStages={expandedStages}
                    openRelations={openRelations}
                    loading={loadingPeriods.has(node.id)}
                    error={periodErrors[node.id]}
                    concurrentNames={node.concurrentIds.map(
                      (id) => periodNameById.get(id) ?? id,
                    )}
                    currentEventId={currentEventId}
                    relations={details[node.id]?.relations ?? EMPTY_RELATIONS}
                    eventsWithRelations={eventsWithRelations}
                    relationLookup={relationLookup}
                    onTogglePeriod={togglePeriod}
                    onToggleStage={toggleStage}
                    onSelectPeriod={onSelectPeriod}
                    onOpenStar={onOpenStar}
                    onOpenEvent={onOpenEvent}
                    onEnsurePeriod={onEnsurePeriod}
                    onToggleRelations={toggleRelations}
                    registerPeriodRef={registerPeriodRef}
                    registerEventRef={registerEventRef}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

function PeriodNode({
  node,
  query,
  selected,
  expanded,
  expandedStages,
  openRelations,
  loading,
  error,
  concurrentNames,
  currentEventId,
  relations,
  eventsWithRelations,
  relationLookup,
  onTogglePeriod,
  onToggleStage,
  onSelectPeriod,
  onOpenStar,
  onOpenEvent,
  onEnsurePeriod,
  onToggleRelations,
  registerPeriodRef,
  registerEventRef,
}: {
  node: TreePeriodNode;
  query: string;
  selected: boolean;
  expanded: boolean;
  expandedStages: ReadonlySet<string>;
  openRelations: ReadonlySet<string>;
  loading: boolean;
  error?: string;
  concurrentNames: string[];
  currentEventId: string | null;
  relations: readonly SemanticEventRelation[];
  eventsWithRelations: ReadonlySet<string>;
  relationLookup: TreeRelationLookup;
  onTogglePeriod: (node: TreePeriodNode) => void;
  onToggleStage: (stage: TreeStageNode) => void;
  onSelectPeriod: (periodId: string) => void;
  onOpenStar: (periodId: string) => void;
  onOpenEvent: (periodId: string, eventId: string) => void;
  onEnsurePeriod: (periodId: string) => void;
  onToggleRelations: (eventId: string) => void;
  registerPeriodRef: (id: string, node: HTMLDivElement | null) => void;
  registerEventRef: (id: string, node: HTMLElement | null) => void;
}) {
  const titleSegments = splitHighlight(node.period.name_zh_cn, query);
  return (
    <div
      className={`history-tree-period${selected ? " is-selected" : ""}${node.matched ? " is-matched" : ""}`}
      ref={(element) => registerPeriodRef(node.id, element)}
    >
      <div className="history-tree-period-row">
        <button
          type="button"
          className="history-tree-expand"
          onClick={() => onTogglePeriod(node)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"}${node.period.name_zh_cn}`}
        >
          {expanded ? <CaretDown size={14} /> : <CaretRight size={14} />}
        </button>
        <button
          type="button"
          className="history-tree-period-main"
          onClick={() => onSelectPeriod(node.id)}
          aria-current={selected ? "true" : undefined}
          title={`在长河中查看${node.period.name_zh_cn}`}
        >
          <strong className="history-tree-period-title">
            {renderHighlight(titleSegments)}
          </strong>
          <span className="history-tree-period-years">{node.rangeLabel}</span>
          {concurrentNames.length ? (
            <>
              <span
                className="history-tree-concurrent"
                title={`与 ${concurrentNames.join("、")} 并存`}
              >
                并存
              </span>
              <span className="history-tree-concurrent-note">
                并存：{concurrentNames.join(" · ")}
              </span>
            </>
          ) : null}
          {node.period.event_count ? (
            <span className="history-tree-period-count">
              {node.period.event_count} 件
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="history-tree-star"
          onClick={() => onOpenStar(node.id)}
          title={`在星图中查看${node.period.name_zh_cn}`}
          aria-label={`在星图中查看${node.period.name_zh_cn}`}
        >
          <Star size={13} aria-hidden="true" />
          星图
        </button>
      </div>
      {expanded ? (
        !node.loaded ? (
          <div
            className="history-tree-period-loading"
            aria-busy={loading || undefined}
          >
            {loading ? (
              <>
                <span className="history-tree-spinner" aria-hidden="true" />
                <span>正在加载该朝代的阶段与事件…</span>
              </>
            ) : error ? (
              <>
                <span>加载失败：{error}</span>
                <button
                  type="button"
                  className="history-tree-inline-action"
                  onClick={() => onEnsurePeriod(node.id)}
                >
                  重试
                </button>
              </>
            ) : (
              <>
                <span>展开后按需加载该朝代的阶段与事件。</span>
                <button
                  type="button"
                  className="history-tree-inline-action"
                  onClick={() => onEnsurePeriod(node.id)}
                >
                  加载详情
                </button>
              </>
            )}
          </div>
        ) : node.stages.length ? (
          <div className="history-tree-period-body">
            {node.stages.map((stage) => (
              <StageNode
                key={stage.key}
                periodId={node.id}
                stage={stage}
                expanded={expandedStages.has(stage.key)}
                query={query}
                currentEventId={currentEventId}
                openRelations={openRelations}
                relations={relations}
                eventsWithRelations={eventsWithRelations}
                relationLookup={relationLookup}
                onToggleStage={onToggleStage}
                onOpenEvent={onOpenEvent}
                onToggleRelations={onToggleRelations}
                registerEventRef={registerEventRef}
              />
            ))}
          </div>
        ) : (
          <div className="history-tree-period-empty">
            该朝代暂无阶段与事件数据。
          </div>
        )
      ) : null}
    </div>
  );
}

function StageNode({
  periodId,
  stage,
  expanded,
  query,
  currentEventId,
  openRelations,
  relations,
  eventsWithRelations,
  relationLookup,
  onToggleStage,
  onOpenEvent,
  onToggleRelations,
  registerEventRef,
}: {
  periodId: string;
  stage: TreeStageNode;
  expanded: boolean;
  query: string;
  currentEventId: string | null;
  openRelations: ReadonlySet<string>;
  relations: readonly SemanticEventRelation[];
  eventsWithRelations: ReadonlySet<string>;
  relationLookup: TreeRelationLookup;
  onToggleStage: (stage: TreeStageNode) => void;
  onOpenEvent: (periodId: string, eventId: string) => void;
  onToggleRelations: (eventId: string) => void;
  registerEventRef: (id: string, node: HTMLElement | null) => void;
}) {
  const titleSegments = splitHighlight(stage.title, query);
  const count = query
    ? stage.events.length
    : (stage.stage.event_count ?? stage.events.length);
  return (
    <div
      className={`history-tree-stage${stage.matched ? " is-matched" : ""}${stage.synthetic ? " is-synthetic" : ""}`}
    >
      <div className="history-tree-stage-row">
        <button
          type="button"
          className="history-tree-stage-toggle"
          onClick={() => onToggleStage(stage)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"}阶段 ${stage.title}`}
        >
          {expanded ? <CaretDown size={12} /> : <CaretRight size={12} />}
        </button>
        <button
          type="button"
          className="history-tree-stage-title"
          onClick={() => onToggleStage(stage)}
          aria-expanded={expanded}
        >
          <strong>{renderHighlight(titleSegments)}</strong>
          <span className="history-tree-stage-meta">
            <span className="history-tree-year">
              {formatYearRange(stage.stage.start_year, stage.stage.end_year)}
            </span>
            {count ? ` · ${count} 件` : ""}
          </span>
        </button>
      </div>
      {expanded ? (
        stage.events.length ? (
          <div className="history-tree-events">
            {stage.events.map((item) => (
              <EventRow
                key={item.event.id}
                periodId={periodId}
                event={item.event}
                matched={item.matched}
                query={query}
                isCurrent={item.event.id === currentEventId}
                isRelationOpen={openRelations.has(item.event.id)}
                hasRelations={
                  item.event.relation_count > 0 ||
                  eventsWithRelations.has(item.event.id)
                }
                relations={relations}
                relationLookup={relationLookup}
                onOpenEvent={onOpenEvent}
                onToggleRelations={onToggleRelations}
                registerEventRef={registerEventRef}
              />
            ))}
          </div>
        ) : (
          <div className="history-tree-stage-empty">该阶段暂无事件数据</div>
        )
      ) : null}
    </div>
  );
}

const EventRow = memo(function EventRow({
  periodId,
  event,
  matched,
  query,
  isCurrent,
  isRelationOpen,
  hasRelations,
  relations,
  relationLookup,
  onOpenEvent,
  onToggleRelations,
  registerEventRef,
}: {
  periodId: string;
  event: SemanticPeriodEvent;
  matched: boolean;
  query: string;
  isCurrent: boolean;
  isRelationOpen: boolean;
  hasRelations: boolean;
  relations: readonly SemanticEventRelation[];
  relationLookup: TreeRelationLookup;
  onOpenEvent: (periodId: string, eventId: string) => void;
  onToggleRelations: (eventId: string) => void;
  registerEventRef: (id: string, node: HTMLElement | null) => void;
}) {
  const nameSegments = splitHighlight(event.name_zh_cn, query);
  const flow = useMemo(
    () =>
      isRelationOpen
        ? buildEventRelationFlow(event.id, relations, relationLookup)
        : null,
    [isRelationOpen, event.id, relations, relationLookup],
  );
  return (
    <div
      className={`history-tree-event-wrap${isCurrent ? " is-current" : ""}`}
    >
      <div
        className="history-tree-event-row"
        ref={(element) => registerEventRef(event.id, element)}
      >
        <button
          type="button"
          className={`history-tree-event${eventImportanceClass(event)}${matched ? " is-matched" : ""}${isCurrent ? " is-current" : ""}`}
          onClick={() => onOpenEvent(periodId, event.id)}
          aria-current={isCurrent ? "true" : undefined}
          title={`在长河中查看${event.name_zh_cn}`}
        >
          <span className="history-tree-event-year">
            {formatYearRange(event.start_year, event.end_year)}
          </span>
          <span className="history-tree-event-name">
            {renderHighlight(nameSegments)}
          </span>
          {event.relation_count > 0 ? (
            <span className="history-tree-event-relcount">
              关联 {event.relation_count}
            </span>
          ) : null}
        </button>
        {hasRelations ? (
          <button
            type="button"
            className="history-tree-rel-toggle"
            onClick={() => onToggleRelations(event.id)}
            aria-expanded={isRelationOpen}
            aria-label={`${isRelationOpen ? "收起" : "查看"}${event.name_zh_cn}的事件关系`}
          >
            {isRelationOpen ? "收起关系" : "关系"}
          </button>
        ) : null}
      </div>
      {isRelationOpen ? (
        <div
          className="history-tree-relations"
          role="group"
          aria-label={`${event.name_zh_cn} 的关系动线`}
        >
          {flow && (flow.incoming.length || flow.outgoing.length) ? (
            <div className="history-tree-rel-flow">
              {flow.incoming.map((step) => (
                <span
                  className="history-tree-rel-step is-incoming"
                  key={`in-${step.eventId}-${step.verb}`}
                >
                  <button
                    type="button"
                    className="history-tree-rel-node"
                    onClick={() => onOpenEvent(periodId, step.eventId)}
                  >
                    {step.name}
                  </button>
                  <em className="history-tree-rel-verb">{step.verb}</em>
                </span>
              ))}
              <strong className="history-tree-rel-current">
                {event.name_zh_cn}
              </strong>
              {flow.outgoing.map((step) => (
                <span
                  className="history-tree-rel-step is-outgoing"
                  key={`out-${step.eventId}-${step.verb}`}
                >
                  <em className="history-tree-rel-verb">{step.verb}</em>
                  <button
                    type="button"
                    className="history-tree-rel-node"
                    onClick={() => onOpenEvent(periodId, step.eventId)}
                  >
                    {step.name}
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <small className="history-tree-rel-empty">
              暂无已收录的事件关系。
            </small>
          )}
        </div>
      ) : null}
    </div>
  );
});
