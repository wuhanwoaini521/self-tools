import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CalendarBlank,
  CaretRight,
  Clock,
  Funnel,
  MagnifyingGlass,
  MapPin,
  Scroll,
  SealCheck,
  UsersThree,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AppContextPayload } from "../ai/aiTypes";
import { errorMessage } from "../../utils";
import { historyClient } from "./historyClient";
import { explorationClient } from "../exploration/explorationClient";
import { learningClient } from "../learning/learningClient";
import { SaveToCollection } from "../learning/SaveToCollection";
import { EnrichmentPanel } from "./EnrichmentPanel";
import { HistoryLineage } from "./HistoryLineage";
import { HistoryRiver } from "./HistoryRiver";
import { HistoryStar } from "./HistoryStar";
import { LINEAGE_LOAD_CONCURRENCY, mapWithConcurrency } from "./lineageLoad";
import { parseEvidenceNote } from "./evidenceText";
import {
  HISTORY_VIEWS,
  parseHistoryHash,
  persistPeriod,
  persistStarIntroSeen,
  persistView,
  resolveInitialHistoryState,
  resolveSelectedPeriodId,
  type HistoryView,
} from "./historyViewState";
import {
  formatYearRange,
  normalizeRelationDirection,
  relationTier,
} from "./river";
import { storyTypeLabel } from "./periodDetailHelpers";
import type {
  SemanticEventDetail,
  SemanticEventEvidence,
  SemanticEventPlace,
  SemanticEventRelation,
  SemanticHistoricalText,
  SemanticHome,
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticPersonDetail,
  SemanticSearchGroup,
  SemanticSearchHit,
  SemanticSource,
  SemanticStory,
  SemanticStoryDetail,
  SemanticWorkDetail,
} from "./semanticTypes";

/** 跨 Feature 的「在地图中查看」请求（低耦合 adapter，不硬编码 Geography 内部）。 */
export interface HistoryGeoNavigationRequest {
  mode: "history";
  entityType: "place" | "war" | "route" | "territory" | "city" | "person";
  entityId: string;
  entityName: string;
  /** 可选经纬度，便于将来直接定位 */
  longitude?: number | null;
  latitude?: number | null;
}

type DrawerState =
  | { kind: "event"; data: SemanticEventDetail }
  | { kind: "person"; data: SemanticPersonDetail }
  | { kind: "place"; data: SemanticEventPlace; eventName: string }
  | { kind: "text"; data: SemanticHistoricalText; eventName: string }
  | { kind: "work"; data: SemanticWorkDetail }
  | null;

const EMPTY_HOME: SemanticHome = { periods: [], stories: [], stats: null };

function normalizeHome(value: SemanticHome | null | undefined): SemanticHome {
  return {
    periods: Array.isArray(value?.periods) ? value.periods : [],
    stories: Array.isArray(value?.stories) ? value.stories : [],
    stats: value?.stats ?? null,
  };
}

function normalizePeriodDetail(
  value: SemanticPeriodDetail | null | undefined,
): SemanticPeriodDetail | null {
  if (!value?.period) return null;
  return {
    ...value,
    regimes: Array.isArray(value.regimes) ? value.regimes : [],
    stories: Array.isArray(value.stories) ? value.stories : [],
    events: Array.isArray(value.events) ? value.events : [],
    people: Array.isArray(value.people) ? value.people : [],
    stages: Array.isArray(value.stages) ? value.stages : [],
    relations: Array.isArray(value.relations) ? value.relations : [],
  };
}

function normalizeWorkDetail(
  value: SemanticWorkDetail | null | undefined,
): SemanticWorkDetail | null {
  if (!value?.work) return null;
  return {
    ...value,
    texts: Array.isArray(value.texts) ? value.texts : [],
    sources: Array.isArray(value.sources) ? value.sources : [],
  };
}

function rangeText(
  start: number | null | undefined,
  end: number | null | undefined,
  approximate = false,
): string {
  return formatYearRange(start, end, approximate);
}
function clipText(text: string | null | undefined, limit: number): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  return chars.length <= limit
    ? normalized
    : `${chars.slice(0, limit).join("")}…`;
}
const GENERIC_TRANSITION_TEXT = "时间线中的下一个节点";
function meaningfulTransitionText(text: string | null | undefined): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const core = normalized.replace(/[。.!！]+$/u, "");
  return core === GENERIC_TRANSITION_TEXT ? "" : normalized;
}
function kindLabel(kind: SemanticSearchHit["kind"]): string {
  return { person: "人物", story: "Story", event: "事件", work: "作品" }[kind];
}
function qualityLabel(value: string | null | undefined): string | null {
  if (
    !value ||
    value === "verified" ||
    value === "reviewed" ||
    value === "curated"
  )
    return null;
  return (
    (
      {
        unverified: "译文未人工复核",
        needs_review: "待校验",
        needs_linking: "地点待考",
        candidate: "候选",
      } as Record<string, string>
    )[value] ?? value
  );
}

export function HistoryPage({
  active,
  setNotice,
  intent,
  onContextChange,
  onNavigateToGeography,
  onReturnToGeography,
  returnGeographyName,
}: {
  active: boolean;
  setNotice: (message: string) => void;
  intent?: {
    id?: string;
    query?: string;
    kind?: "event" | "person" | "story";
    nonce: number;
  } | null;
  onContextChange?: (ctx: AppContextPayload | null) => void;
  onNavigateToGeography?: (request: HistoryGeoNavigationRequest) => void;
  onReturnToGeography?: () => void;
  returnGeographyName?: string | null;
}) {
  const [home, setHome] = useState<SemanticHome>(EMPTY_HOME);
  const [homeLoaded, setHomeLoaded] = useState(false);
  const initialHistoryRef = useRef<{
    view: HistoryView;
    periodId: string;
    starIntroPending: boolean;
  } | null>(null);
  if (!initialHistoryRef.current) {
    initialHistoryRef.current = resolveInitialHistoryState(
      typeof window !== "undefined" ? window.location.hash : "",
    );
  }
  useEffect(() => {
    if (initialHistoryRef.current?.starIntroPending) {
      persistStarIntroSeen();
    }
  }, []);
  const [periodDetail, setPeriodDetail] = useState<SemanticPeriodDetail | null>(
    null,
  );
  const [selectedPeriodId, setSelectedPeriodId] = useState(
    () => initialHistoryRef.current?.periodId ?? "",
  );
  const [view, setView] = useState<HistoryView>(
    () => initialHistoryRef.current?.view ?? "river",
  );
  const [periodCache, setPeriodCache] = useState<
    Record<string, SemanticPeriodDetail>
  >({});
  const [lineageOpen, setLineageOpen] = useState(false);
  const [lineageLoading, setLineageLoading] = useState(false);
  const [openStageIndex, setOpenStageIndex] = useState<number | null>(null);
  const [selectedStory, setSelectedStory] =
    useState<SemanticStoryDetail | null>(null);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [loading, setLoading] = useState(true);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [searchGroups, setSearchGroups] = useState<SemanticSearchGroup[]>([]);
  const [searching, setSearching] = useState(false);
  const periodIdsRef = useRef<Set<string>>(new Set());
  const selectedPeriodIdRef = useRef(selectedPeriodId);
  const starPeriodRequestsRef = useRef<Set<string>>(new Set());
  const [starPeriodErrors, setStarPeriodErrors] = useState<Record<string, string>>(
    {},
  );

  useEffect(() => {
    periodIdsRef.current = new Set(home.periods.map((period) => period.id));
  }, [home.periods]);
  useEffect(() => {
    selectedPeriodIdRef.current = selectedPeriodId;
  }, [selectedPeriodId]);

  const loadHome = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setHome(normalizeHome(await historyClient.home()));
    } catch (cause) {
      const message = errorMessage(cause);
      setError(message);
      setNotice(message);
    } finally {
      setHomeLoaded(true);
      setLoading(false);
    }
  }, [setNotice]);
  const loadPeriod = useCallback(
    async (periodId: string) => {
      setPeriodDetail(null);
      try {
        const detail = normalizePeriodDetail(
          await historyClient.periodDetail(periodId),
        );
        setPeriodDetail(detail);
        if (detail?.period?.id) {
          setPeriodCache((current) => ({ ...current, [detail.period.id]: detail }));
        }
      } catch (cause) {
        setNotice(errorMessage(cause));
      }
    },
    [setNotice],
  );
  const ensureStarPeriod = useCallback(
    (periodId: string) => {
      if (
        !periodId ||
        periodCache[periodId] ||
        starPeriodRequestsRef.current.has(periodId)
      ) {
        return;
      }
      starPeriodRequestsRef.current.add(periodId);
      setStarPeriodErrors((current) => {
        if (!(periodId in current)) return current;
        const next = { ...current };
        delete next[periodId];
        return next;
      });
      void historyClient
        .periodDetail(periodId)
        .then((raw) => {
          const detail = normalizePeriodDetail(raw);
          if (!detail?.period?.id) {
            setStarPeriodErrors((current) => ({
              ...current,
              [periodId]: "未找到该朝代的星图数据。",
            }));
            return;
          }
          setPeriodCache((current) =>
            current[detail.period.id]
              ? current
              : { ...current, [detail.period.id]: detail },
          );
        })
        .catch((cause) => {
          const message = errorMessage(cause);
          setStarPeriodErrors((current) => ({ ...current, [periodId]: message }));
          setNotice(message);
        })
        .finally(() => {
          starPeriodRequestsRef.current.delete(periodId);
        });
    },
    [periodCache, setNotice],
  );
  const loadStory = useCallback(
    async (storyId: string) => {
      try {
        const story = await historyClient.storyDetail(storyId);
        if (story) {
          setSelectedStory(story);
          setDrawer(null);
          const pane = document.querySelector(".page-pane.history-pane");
          if (pane) pane.scrollTop = 0;
          window.scrollTo(0, 0);
          void learningClient.recordEvent({
            module: "history",
            entity_type: "story",
            entity_id: story.story.id,
            entity_title: story.story.title_zh_cn,
            action: "study",
          });
        }
      } catch (cause) {
        setNotice(errorMessage(cause));
      }
    },
    [setNotice],
  );
  const loadEvent = useCallback(
    async (eventId: string) => {
      setDrawerLoading(true);
      try {
        const event = await historyClient.eventDetail(eventId);
        if (event) {
          setDrawer({ kind: "event", data: event });
          const eventPeriodId = event.event.period_id;
          if (
            eventPeriodId &&
            periodIdsRef.current.has(eventPeriodId) &&
            selectedPeriodIdRef.current !== eventPeriodId
          ) {
            setSelectedPeriodId(eventPeriodId);
            setOpenStageIndex(null);
          }
          void learningClient.recordEvent({
            module: "history",
            entity_type: "event",
            entity_id: event.event.id,
            entity_title: event.event.name_zh_cn,
            action: "study",
          });
        }
      } catch (cause) {
        setNotice(errorMessage(cause));
      } finally {
        setDrawerLoading(false);
      }
    },
    [setNotice],
  );
  const navigateToGeographyPlace = useCallback(
    async (historyPlaceId: string) => {
      try {
        const detail = await explorationClient.geographyForHistoryPlace(historyPlaceId);
        if (!detail) {
          setNotice("该历史地点没有已审核的 Geography 稳定标识关联。");
          return;
        }
        onNavigateToGeography?.({
          mode: "history",
          entityType: "place",
          entityId: detail.entity.id,
          entityName: detail.entity.name,
        });
      } catch (error) {
        setNotice(errorMessage(error));
      }
    },
    [onNavigateToGeography, setNotice],
  );

  const loadPerson = useCallback(
    async (personId: string) => {
      setDrawerLoading(true);
      try {
        const person = await historyClient.personDetail(personId);
        if (person) {
          setDrawer({ kind: "person", data: person });
          void learningClient.recordEvent({
            module: "history",
            entity_type: "person",
            entity_id: person.person.id,
            entity_title: person.person.canonical_name_zh_cn,
            action: "study",
          });
        } else {
          setNotice("未找到该人物的详情资料。");
        }
      } catch (cause) {
        setNotice(errorMessage(cause));
      } finally {
        setDrawerLoading(false);
      }
    },
    [setNotice],
  );
  const loadWork = useCallback(
    async (workId: string) => {
      setDrawerLoading(true);
      try {
        const work = await historyClient.workDetail(workId);
        const detail = normalizeWorkDetail(work);
        if (detail) {
          setDrawer({ kind: "work", data: detail });
          void learningClient.recordEvent({
            module: "history",
            entity_type: "work",
            entity_id: detail.work.id,
            entity_title: detail.work.title_zh_cn ?? detail.work.title,
            action: "study",
          });
        } else {
          setNotice("未找到该作品的详情资料。");
        }
      } catch (cause) {
        setNotice(errorMessage(cause));
      } finally {
        setDrawerLoading(false);
      }
    },
    [setNotice],
  );

  useEffect(() => {
    if (active && !homeLoaded) void loadHome();
  }, [active, homeLoaded, loadHome]);
  const periods = home.periods;
  const homeStories = home.stories;
  const effectivePeriodId = periods.length
    ? resolveSelectedPeriodId(periods, selectedPeriodId)
    : selectedPeriodId;
  const selectedPeriod =
    periods.find((period) => period.id === effectivePeriodId) ??
    periods[0] ??
    null;
  const selectedDetail = selectedPeriod
    ? periodDetail?.period?.id === selectedPeriod.id
      ? periodDetail
      : (periodCache[selectedPeriod.id] ?? null)
    : null;
  const stories =
    selectedPeriod && periodDetail?.period?.id === selectedPeriod.id
      ? periodDetail.stories
      : homeStories.filter((story) => story.period_id === selectedPeriod?.id);
  useEffect(() => {
    if (!periods.length) return;
    if (effectivePeriodId && effectivePeriodId !== selectedPeriodId) {
      setSelectedPeriodId(effectivePeriodId);
    }
  }, [periods, effectivePeriodId, selectedPeriodId]);
  useEffect(() => {
    if (!selectedPeriodId || !periods.length) return;
    if (periods.some((period) => period.id === selectedPeriodId)) {
      persistPeriod(selectedPeriodId);
    }
  }, [selectedPeriodId, periods]);
  useEffect(() => {
    const applyHistoryHash = () => {
      const parsed = parseHistoryHash(window.location.hash);
      if (parsed.view) setView(parsed.view);
      if (parsed.period) setSelectedPeriodId(parsed.period);
    };
    window.addEventListener("hashchange", applyHistoryHash);
    return () => window.removeEventListener("hashchange", applyHistoryHash);
  }, []);
  const changeView = useCallback((next: HistoryView) => {
    setView(next);
    persistView(next);
    setDrawer(null);
  }, []);
  const eventYears = useMemo(() => {
    const map: Record<string, number | null | undefined> = {};
    for (const detail of Object.values(periodCache)) {
      for (const event of detail.events) map[event.id] = event.start_year;
    }
    if (periodDetail) {
      for (const event of periodDetail.events) {
        map[event.id] = event.start_year;
      }
    }
    return map;
  }, [periodCache, periodDetail]);
  useEffect(() => {
    if (selectedPeriod) void loadPeriod(selectedPeriod.id);
  }, [selectedPeriod?.id, loadPeriod]);
  useEffect(() => {
    const searchQuery = intent?.query?.trim();
    if (!active || !searchQuery) return;
    setSelectedStory(null);
    setDrawer(null);
    setQuery(searchQuery);
  }, [active, intent?.nonce, intent?.query]);
  useEffect(() => {
    if (!intent?.id || !active) return;
    if (intent.kind === "person") {
      void loadPerson(intent.id);
      return;
    }
    if (intent.kind === "story") {
      void loadStory(intent.id);
      return;
    }
    if (intent.kind === "event") {
      void loadEvent(intent.id);
      return;
    }
    if (homeStories.some((story) => story.id === intent.id) || intent.id.startsWith("story-"))
      void loadStory(intent.id);
    else void loadEvent(intent.id);
  }, [
    active,
    homeStories,
    intent?.id,
    intent?.kind,
    intent?.nonce,
    loadEvent,
    loadPerson,
    loadStory,
  ]);
  /** AI AppContext 桥（V4 §24/§40）：Frontend 报告“我在哪”，实体由 History 页维护。 */
  useEffect(() => {
    if (!onContextChange || !active) return;
    if (drawer?.kind === "event") {
      onContextChange({
        module: "history",
        page: "event-detail",
        entity: {
          kind: "event",
          id: drawer.data.event.id,
          label: drawer.data.event.name_zh_cn,
        },
      });
    } else if (drawer?.kind === "person") {
      onContextChange({
        module: "history",
        page: "person-detail",
        entity: {
          kind: "person",
          id: drawer.data.person.id,
          label: drawer.data.person.canonical_name_zh_cn,
        },
      });
    } else if (drawer?.kind === "work") {
      onContextChange({
        module: "history",
        page: "work-detail",
        entity: {
          kind: "work",
          id: drawer.data.work.id,
          label: drawer.data.work.title_zh_cn ?? drawer.data.work.title,
        },
      });
    } else if (selectedStory) {
      onContextChange({
        module: "history",
        page: "story-detail",
        entity: {
          kind: "story",
          id: selectedStory.story.id,
          label: selectedStory.story.title_zh_cn,
        },
      });
    } else {
      onContextChange({ module: "history" });
    }
  }, [active, drawer, selectedStory, onContextChange]);
  useEffect(() => {
    const text = query.trim();
    if (!text) {
      setSearchGroups([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSearching(true);
      void historyClient
        .search(text)
        .then((groups) => {
          if (!cancelled) setSearchGroups(groups);
        })
        .catch((cause) => {
          if (!cancelled) setNotice(errorMessage(cause));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, setNotice]);
  const entityRouteMap: Record<
    SemanticSearchHit["kind"],
    (id: string) => void
  > = {
    story: (id) => void loadStory(id),
    event: (id) => void loadEvent(id),
    person: (id) => void loadPerson(id),
    work: (id) => void loadWork(id),
  };
  const openHit = useCallback(
    (hit: SemanticSearchHit) => {
      setQuery("");
      entityRouteMap[hit.kind](hit.id);
    },
    [entityRouteMap],
  );
  /** 同一时期内的 Story 顺序导航：只在当前 Story 属于该时期列表时提供。 */
  const storyNav = (() => {
    if (!selectedStory) return { index: -1, total: 0, prev: null as null | { id: string; title: string }, next: null as null | { id: string; title: string } };
    // 优先用首页精选 Story 作为导航池（跨时期），否则退回当前时期的 Story。
    const pool = homeStories.some((story) => story.id === selectedStory.story.id)
      ? homeStories
      : stories;
    const usable = pool.filter((story) => story.usable !== false);
    const index = usable.findIndex((story) => story.id === selectedStory.story.id);
    if (index < 0) return { index: -1, total: usable.length, prev: null, next: null };
    const toNav = (story: (typeof usable)[number]) => ({ id: story.id, title: story.title_zh_cn });
    return {
      index,
      total: usable.length,
      prev: index > 0 ? toNav(usable[index - 1]) : null,
      next: index < usable.length - 1 ? toNav(usable[index + 1]) : null,
    };
  })();

  const expandLineage = useCallback(async () => {
    if (lineageOpen) {
      setLineageOpen(false);
      setOpenStageIndex(null);
      return;
    }
    const missing = periods.filter((period) => !periodCache[period.id]);
    // 先展开骨架/占位，保持朝代顺序稳定；各朝代返回后逐个写入缓存渐进渲染。
    setLineageOpen(true);
    if (!missing.length) return;
    setLineageLoading(true);
    let firstError = "";
    try {
      await mapWithConcurrency(
        missing,
        LINEAGE_LOAD_CONCURRENCY,
        async (period) => {
          try {
            return {
              periodId: period.id,
              detail: normalizePeriodDetail(
                await historyClient.periodDetail(period.id),
              ),
            };
          } catch (cause) {
            if (!firstError) firstError = errorMessage(cause);
            return { periodId: period.id, detail: null };
          }
        },
        (result) => {
          if (!result.detail) return;
          const key = result.detail.period?.id ?? result.periodId;
          setPeriodCache((current) => ({
            ...current,
            [key]: result.detail as SemanticPeriodDetail,
          }));
        },
      );
    } finally {
      setLineageLoading(false);
    }
    if (firstError) setNotice(firstError);
  }, [lineageOpen, periods, periodCache, setNotice]);

  const geographyReturnAction = onReturnToGeography ? (
    <button type="button" className="history-v2-return-map" onClick={onReturnToGeography}>
      <MapPin size={15} /> 返回 {returnGeographyName ? `${returnGeographyName}地图` : "地理探索"}
    </button>
  ) : null;

  if (loading)
    return (
      <div className="history-v2-state">
        {geographyReturnAction}
        <div className="history-v2-spinner" />
        <span>正在载入中国历史全览…</span>
      </div>
    );
  if (error && !homeStories.length && !periods.length)
    return (
      <div className="history-v2-state history-v2-error-diagnostic">
        {geographyReturnAction}
        <WarningCircle size={32} />
        <strong style={{ fontSize: "16px", color: "inherit" }}>
          历史数据知识库未就绪
        </strong>
        <p style={{ maxWidth: "480px", margin: "4px 0", fontSize: "13px", lineHeight: "1.6" }}>
          {error}
        </p>
        <div
          style={{
            padding: "10px 14px",
            background: "rgba(125, 125, 125, 0.08)",
            borderRadius: "6px",
            fontSize: "12px",
            textAlign: "left",
            maxWidth: "480px",
          }}
        >
          <div>💡 <strong>排查与引导：</strong></div>
          <div style={{ marginTop: "4px" }}>
            1. 确认 <code>history-data-pipeline/dist/history.duckdb</code> 产物存在。
          </div>
          <div>
            2. 可在 <code>history-data-pipeline</code> 目录运行数据管线生成数据库文件。
          </div>
        </div>
        <button type="button" onClick={() => void loadHome()}>
          重新连接
        </button>
      </div>
    );
  return (
    <div className={`history-v2${selectedStory ? " is-reading" : " is-lineage"}`}>
      <header className="history-v2-header">
        <div className="history-v2-brand">
          <span className="history-v2-mark">
            <Scroll size={17} />
          </span>
          <div>
            <span>历史</span>
            <strong>中国史</strong>
          </div>
        </div>
        {geographyReturnAction}
        <div className="history-v2-search-wrap">
          <MagnifyingGlass size={17} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索人物、事件、故事、作品"
            aria-label="搜索人物、事件、故事、作品"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清除搜索"
            >
              <X size={15} />
            </button>
          ) : null}
          {query ? (
            <SearchPanel
              groups={searchGroups}
              searching={searching}
              onOpen={openHit}
            />
          ) : null}
        </div>
      </header>
      {selectedStory ? (
        <StoryReader
          story={selectedStory}
          storyIndex={storyNav.index}
          storyTotal={storyNav.total}
          prevStory={storyNav.prev}
          nextStory={storyNav.next}
          onOpenStory={(id) => void loadStory(id)}
          drawer={drawer}
          drawerLoading={drawerLoading}
          onBack={() => {
            setSelectedStory(null);
            setDrawer(null);
          }}
          onOpenEvent={(id) => void loadEvent(id)}
          onOpenPerson={(id) => void loadPerson(id)}
          onOpenPlace={(place, eventName) =>
            setDrawer({ kind: "place", data: place, eventName })
          }
          onOpenText={(text, eventName) =>
            setDrawer({ kind: "text", data: text, eventName })
          }
          onCloseDrawer={() => setDrawer(null)}
          onNavigateToGeographyPlace={navigateToGeographyPlace}
          onBackToEvent={(data) => setDrawer({ kind: "event", data })}
        />
      ) : (
        <>
          <nav className="history-viewbar" aria-label="历史视图切换">
            <div
              className="history-view-switcher"
              role="group"
              aria-label="选择历史视图"
            >
              {HISTORY_VIEWS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={view === item.id ? "is-active" : ""}
                  aria-pressed={view === item.id}
                  onClick={() => changeView(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </nav>
          {view === "river" ? (
            <HistoryRiver
              periods={periods}
              stories={homeStories}
              selectedPeriodId={selectedPeriod?.id ?? ""}
              selectedDetail={selectedDetail}
              onSelectPeriod={(id) => {
                setSelectedPeriodId(id);
                setOpenStageIndex(null);
                setDrawer(null);
              }}
              onOpenEvent={(id) => void loadEvent(id)}
              onOpenStory={(id) => void loadStory(id)}
            />
          ) : view === "star" ? (
            <HistoryStar
              periods={periods}
              details={periodCache}
              periodErrors={starPeriodErrors}
              onEnsurePeriod={ensureStarPeriod}
              onOpenEvent={(id) => void loadEvent(id)}
              onOpenRiverPeriod={(id) => {
                setSelectedPeriodId(id);
                setOpenStageIndex(null);
                persistPeriod(id);
                changeView("river");
              }}
            />
          ) : (
            <>
              {selectedPeriod ? (
                <HistoryLineage
                  periods={periods}
                  selectedId={selectedPeriod.id}
                  openStageIndex={openStageIndex}
                  lineageOpen={lineageOpen}
                  lineageLoading={lineageLoading}
                  details={periodCache}
                  onSelectPeriod={(id) => {
                    setSelectedPeriodId(id);
                    setOpenStageIndex(null);
                    setDrawer(null);
                  }}
                  onSelectStage={(periodId, stageIndex) => {
                    setSelectedPeriodId(periodId);
                    setOpenStageIndex((current) =>
                      current === stageIndex && selectedPeriodId === periodId
                        ? null
                        : stageIndex,
                    );
                  }}
                  onOpenEvent={(id) => void loadEvent(id)}
                  onToggleLineage={() => void expandLineage()}
                  onOpenPerson={(id) => void loadPerson(id)}
                />
              ) : (
                <div className="history-v2-state">没有可展示的历史时期。</div>
              )}
              {stories.some((story) => story.usable !== false) ? (
                <section className="history-v2-stories">
                  <div className="history-v2-section-label">
                    <span className="history-v2-section-title">精选典故</span>
                    <small>
                      {stories.filter((story) => story.usable !== false).length} 条可阅读
                    </small>
                  </div>
                  <div className="history-v2-story-list">
                    {stories
                      .filter((story) => story.usable !== false)
                      .map((story, index) => (
                        <StoryCard
                          key={story.id}
                          story={story}
                          index={index}
                          onOpen={() => void loadStory(story.id)}
                        />
                      ))}
                  </div>
                </section>
              ) : null}
            </>
          )}
          {drawer ? (
            <DetailDrawer
              drawer={drawer}
              loading={drawerLoading}
              story={null}
              eventYears={eventYears}
              onClose={() => setDrawer(null)}
              onOpenPerson={(id) => void loadPerson(id)}
              onOpenEvent={(id) => void loadEvent(id)}
              onOpenPlace={(place, eventName) =>
                setDrawer({ kind: "place", data: place, eventName })
              }
              onOpenText={(text, eventName) =>
                setDrawer({ kind: "text", data: text, eventName })
              }
              onBackToEvent={() => setDrawer(null)}
              onNavigateToGeographyPlace={navigateToGeographyPlace}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

function StoryCard({
  story,
  index,
  onOpen,
}: {
  story: SemanticStory;
  index: number;
  onOpen: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      className="history-v2-story-card"
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <span className="history-v2-story-index">0{index + 1}</span>
      <div className="history-v2-story-card-main">
        <span className="history-v2-kicker">{storyTypeLabel(story.story_type)}</span>
        <h3>{story.title_zh_cn}</h3>
        <p>{story.summary_zh_cn || "这条历史故事正在整理中。"}</p>
        <div className="history-v2-story-meta">
          <span>
            <Clock size={14} />
            {rangeText(story.start_year, story.end_year)}
          </span>
        </div>
      </div>
      <ArrowRight size={18} className="history-v2-story-arrow" />
    </div>
  );
}

function StoryReader({
  story,
  storyIndex = -1,
  storyTotal = 0,
  prevStory = null,
  nextStory = null,
  onOpenStory,
  drawer,
  drawerLoading,
  onBack,
  onOpenEvent,
  onOpenPerson,
  onOpenPlace,
  onOpenText,
  onCloseDrawer,
  onBackToEvent,
  onNavigateToGeographyPlace,
}: {
  story: SemanticStoryDetail;
  storyIndex?: number;
  storyTotal?: number;
  prevStory?: { id: string; title: string } | null;
  nextStory?: { id: string; title: string } | null;
  onOpenStory?: (id: string) => void;
  drawer: DrawerState;
  drawerLoading: boolean;
  onBack: () => void;
  onOpenEvent: (id: string) => void;
  onOpenPerson: (id: string) => void;
  onOpenPlace: (place: SemanticEventPlace, eventName: string) => void;
  onOpenText: (text: SemanticHistoricalText, eventName: string) => void;
  onCloseDrawer: () => void;
  onBackToEvent: (data: SemanticEventDetail) => void;
  onNavigateToGeographyPlace: (historyPlaceId: string) => void;
}) {
  const people = new Set(story.people.map((person) => person.person_id));
  const places = new Set(
    story.places.map(
      (place) => place.place_name || place.place_name_raw || place.event_id,
    ),
  );
  const steps = story.events;
  const stepCount = steps.length;
  const [currentStep, setCurrentStep] = useState(0);
  const flowRefs = useRef<Record<string, HTMLLIElement | null>>({});
  const stepMountedRef = useRef(false);
  const storyId = story.story.id;
  const safeStep = stepCount
    ? Math.min(Math.max(currentStep, 0), stepCount - 1)
    : 0;
  const currentStepEvent = steps[safeStep] ?? null;
  const currentTransition = meaningfulTransitionText(
    currentStepEvent?.transition_text_zh_cn,
  );
  const storyEventYears = useMemo(() => {
    const map: Record<string, number | null | undefined> = {};
    for (const event of story.events) map[event.event_id] = event.start_year;
    return map;
  }, [story]);

  useEffect(() => {
    setCurrentStep(0);
    stepMountedRef.current = false;
  }, [storyId]);

  useEffect(() => {
    if (!stepMountedRef.current) {
      stepMountedRef.current = true;
      return;
    }
    if (!stepCount) return;
    const current = steps[safeStep];
    if (!current) return;
    const node = flowRefs.current[current.event_id];
    if (!node) return;
    const reduce =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView({
      behavior: reduce ? "auto" : "smooth",
      block: "center",
    });
  }, [safeStep, stepCount, steps]);

  useEffect(() => {
    if (!stepCount || drawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
        return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setCurrentStep((value) =>
          Math.max(0, Math.min(stepCount - 1, value) - 1),
        );
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setCurrentStep((value) =>
          Math.min(stepCount - 1, Math.max(0, value) + 1),
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepCount, drawer]);

  const goStep = (target: number) => {
    if (!stepCount) return;
    setCurrentStep(Math.max(0, Math.min(stepCount - 1, target)));
  };

  return (
    <div className="history-v2-reader">
      <button type="button" className="history-v2-back" onClick={onBack}>
        <ArrowLeft size={16} />
        返回全览
      </button>
      <header className="history-v2-story-hero">
        <div>
          <span className="history-v2-kicker">
            典故 · {storyTypeLabel(story.story.story_type)}
          </span>
          <h1>{story.story.title_zh_cn}</h1>
          <p>{story.story.summary_zh_cn}</p>
        </div>
        <div className="history-v2-story-range">
          <span>{rangeText(story.story.start_year, story.story.end_year)}</span>
          <small>
            {story.events.length} 个关键事件 · {people.size} 位核心人物
          </small>
        </div>
      </header>
      {story.story.background_zh_cn ? (
        <p className="history-v2-story-background">
          {story.story.background_zh_cn}
        </p>
      ) : null}
      <div className="history-v2-reader-layout">
        <main>
          {stepCount && currentStepEvent ? (
            <section className="history-v2-walk" aria-label="故事支流走读">
              <div className="history-v2-walk-head">
                <div className="history-v2-walk-heading">
                  <span className="history-v2-kicker">
                    故事支流走读 · 第 {safeStep + 1} / 共 {stepCount} 步
                  </span>
                  <strong>{currentStepEvent.name_zh_cn}</strong>
                  <small>
                    {rangeText(
                      currentStepEvent.start_year,
                      currentStepEvent.end_year,
                    )}
                  </small>
                </div>
                <div className="history-v2-walk-nav">
                  <button
                    type="button"
                    onClick={() => goStep(safeStep - 1)}
                    disabled={safeStep <= 0}
                    aria-label="上一步"
                  >
                    ← 上一步
                  </button>
                  <button
                    type="button"
                    onClick={() => goStep(safeStep + 1)}
                    disabled={safeStep >= stepCount - 1}
                    aria-label="下一步"
                  >
                    下一步 →
                  </button>
                </div>
              </div>
              <p className="history-v2-walk-summary">
                {currentStepEvent.summary_zh_cn ||
                  currentStepEvent.result_zh_cn ||
                  "事件叙述正在整理中。"}
              </p>
              {currentTransition ? (
                <p className="history-v2-walk-transition">
                  下一步线索：{currentTransition}
                </p>
              ) : null}
              <div
                className="history-v2-walk-dots"
                role="group"
                aria-label="走读进度"
              >
                {steps.map((event, index) => (
                  <button
                    key={event.event_id}
                    type="button"
                    className={`history-v2-walk-dot${index === safeStep ? " is-current" : index < safeStep ? " is-done" : ""}`}
                    onClick={() => goStep(index)}
                    aria-label={`第 ${index + 1} 步：${event.name_zh_cn}`}
                    aria-current={index === safeStep ? "step" : undefined}
                    title={`第 ${index + 1} 步 · ${event.name_zh_cn}`}
                  />
                ))}
              </div>
              <small className="history-v2-walk-hint">
                也可以用键盘 ← / → 上一步、下一步
              </small>
            </section>
          ) : null}
          <div className="history-v2-section-label">
            <span>事件脉络</span>
            <small>{story.events.length} 个事件</small>
          </div>
          <ol className="history-v2-flow">
            {story.events.map((event, index) => {
              const transitionText = meaningfulTransitionText(
                event.transition_text_zh_cn,
              );
              return (
                <li
                  key={event.event_id}
                  ref={(node) => {
                    flowRefs.current[event.event_id] = node;
                  }}
                  className={index === safeStep ? "is-active" : ""}
                  aria-current={index === safeStep ? "step" : undefined}
                >
                  <div className="history-v2-flow-marker">
                    <span>
                      {String(event.sequence ?? index + 1).padStart(2, "0")}
                    </span>
                    <i />
                  </div>
                  <div
                    role="button"
                    tabIndex={0}
                    className="history-v2-flow-event"
                    onClick={() => {
                      goStep(index);
                      onOpenEvent(event.event_id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        goStep(index);
                        onOpenEvent(event.event_id);
                      }
                    }}
                  >
                    <div className="history-v2-flow-date">
                      {rangeText(event.start_year, event.end_year)}
                    </div>
                    <h3>
                      <span>{event.name_zh_cn}</span>
                      <CaretRight size={16} />
                    </h3>
                    <p>
                      {event.summary_zh_cn ||
                        event.result_zh_cn ||
                        "事件叙述正在整理中。"}
                    </p>
                    {transitionText ? <small>{transitionText}</small> : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </main>
        <aside className="history-v2-story-aside">
          <StatLine
            icon={<UsersThree size={17} />}
            label="核心人物"
            value={`${people.size} 位`}
          />
          <StatLine
            icon={<MapPin size={17} />}
            label="关联地点"
            value={`${places.size} 处`}
          />
          {Math.max(story.evidences.length, story.historical_texts.length) ? (
            <StatLine
              icon={<BookOpen size={17} />}
              label="史料证据"
              value={`${Math.max(story.evidences.length, story.historical_texts.length)} 条`}
            />
          ) : null}
          <SourceSection sources={story.sources} compact />
        </aside>
      </div>
      {storyIndex >= 0 && (prevStory || nextStory) ? (
        <nav className="history-v2-story-nav" aria-label="同一时期的其他 Story">
          {prevStory && onOpenStory ? (
            <button
              type="button"
              className="history-v2-story-nav-item is-prev"
              onClick={() => onOpenStory(prevStory.id)}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span>
                <small>
                  上一篇 · 第 {storyIndex} / {storyTotal} 篇
                </small>
                <strong>{prevStory.title}</strong>
              </span>
            </button>
          ) : (
            <span className="history-v2-story-nav-spacer" aria-hidden="true" />
          )}
          {nextStory && onOpenStory ? (
            <button
              type="button"
              className="history-v2-story-nav-item is-next"
              onClick={() => onOpenStory(nextStory.id)}
            >
              <span>
                <small>
                  下一篇 · 第 {storyIndex + 2} / {storyTotal} 篇
                </small>
                <strong>{nextStory.title}</strong>
              </span>
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          ) : null}
        </nav>
      ) : null}
      {drawer ? (
        <DetailDrawer
          drawer={drawer}
          loading={drawerLoading}
          story={story}
          eventYears={storyEventYears}
          onClose={onCloseDrawer}
          onOpenPerson={onOpenPerson}
          onOpenEvent={onOpenEvent}
          onOpenPlace={onOpenPlace}
          onOpenText={onOpenText}
          onBackToEvent={onBackToEvent}
          onNavigateToGeographyPlace={onNavigateToGeographyPlace}
        />
      ) : null}
    </div>
  );
}
function StatLine({
  icon,
  label,
  value,
}: {
  icon: ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="history-v2-stat">
      <span>{icon}</span>
      <small>{label}</small>
      <strong>{value}</strong>
    </div>
  );
}

function DetailDrawer({
  drawer,
  loading,
  story,
  eventYears,
  onClose,
  onOpenPerson,
  onOpenEvent,
  onOpenPlace,
  onOpenText,
  onBackToEvent,
  onNavigateToGeographyPlace,
}: {
  drawer: Exclude<DrawerState, null>;
  loading: boolean;
  story: SemanticStoryDetail | null;
  eventYears?: Readonly<Record<string, number | null | undefined>>;
  onClose: () => void;
  onOpenPerson: (id: string) => void;
  onOpenEvent: (id: string) => void;
  onOpenPlace: (place: SemanticEventPlace, eventName: string) => void;
  onOpenText: (text: SemanticHistoricalText, eventName: string) => void;
  onBackToEvent: (data: SemanticEventDetail) => void;
  onNavigateToGeographyPlace: (historyPlaceId: string) => void;
}) {
  const title =
    drawer.kind === "event"
      ? drawer.data.event.name_zh_cn
      : drawer.kind === "person"
        ? drawer.data.person.canonical_name_zh_cn
        : drawer.kind === "place"
          ? drawer.data.place_name || drawer.data.place_name_raw || "历史地点"
          : drawer.kind === "work"
            ? drawer.data.work.title_zh_cn || drawer.data.work.title
            : drawer.data.title_zh_cn || "史料阅读";
  return (
    <aside className="history-v2-drawer">
      <header>
        <div>
          <span className="history-v2-kicker">
            {drawer.kind === "event"
              ? "事件"
              : drawer.kind === "person"
                ? "人物"
                : drawer.kind === "place"
                  ? "地点"
                  : drawer.kind === "work"
                    ? "作品"
                    : "史料"}
          </span>
          {drawer.kind === "event" ? null : <strong>{title}</strong>}
        </div>
        <button type="button" onClick={onClose} aria-label="关闭详情">
          <X size={18} />
        </button>
      </header>
      {loading ? (
        <div className="history-v2-drawer-loading">
          <div className="history-v2-spinner" />
          正在读取关联资料…
        </div>
      ) : drawer.kind === "event" ? (
        <EventPanel
          data={drawer.data}
          eventYears={eventYears}
          onOpenPerson={onOpenPerson}
          onOpenEvent={onOpenEvent}
          onOpenPlace={onOpenPlace}
          onOpenText={onOpenText}
          onNavigateToGeographyPlace={onNavigateToGeographyPlace}
        />
      ) : drawer.kind === "person" ? (
        <PersonPanel data={drawer.data} onOpenEvent={onOpenEvent} />
      ) : drawer.kind === "place" ? (
        <PlacePanel place={drawer.data} eventName={drawer.eventName} />
      ) : drawer.kind === "work" ? (
        <WorkPanel data={drawer.data} onOpenText={onOpenText} />
      ) : (
        <TextReader
          text={drawer.data}
          eventName={drawer.eventName}
          onBack={() => {
            const event = story?.events?.find(
              (item) => item.name_zh_cn === drawer.eventName,
            );
            if (event && story)
              onBackToEvent({
                event: {
                  id: event.event_id,
                  name_zh_cn: event.name_zh_cn,
                  start_year: event.start_year,
                  end_year: event.end_year,
                  summary_zh_cn: event.summary_zh_cn,
                  result_zh_cn: event.result_zh_cn,
                  quality_status: event.event_quality_status,
                },
                related_stories: [],
                people: story.people.filter(
                  (item) => item.event_id === event.event_id,
                ),
                places: story.places.filter(
                  (item) => item.event_id === event.event_id,
                ),
                relations: [],
                historical_texts: story.historical_texts.filter(
                  (item) => item.event_id === event.event_id,
                ),
                evidences: story.evidences.filter(
                  (item) => item.event_id === event.event_id,
                ),
                sources: story.sources,
              });
            else onClose();
          }}
        />
      )}
    </aside>
  );
}

/** 将作品下的章节全文（HistoricalTextResult）转成阅读器需要的 scoped text。 */
function toReaderText(
  text: SemanticWorkDetail["texts"][number],
): SemanticHistoricalText {
  return {
    event_id: "",
    historical_text_id: text.id,
    title_zh_cn: text.title_zh_cn,
    work_title: text.work_title,
    chapter: text.chapter,
    original_text: text.original_text,
    original_simplified: text.original_simplified,
    translation_zh_cn: text.translation_zh_cn,
    translation_source: text.translation_source,
    alignment_quality: text.alignment_quality,
    source_quality_status: text.quality_status,
    quality_status: text.quality_status,
  };
}
function WorkPanel({
  data,
  onOpenText,
}: {
  data: SemanticWorkDetail;
  onOpenText: (text: SemanticHistoricalText, eventName: string) => void;
}) {
  const work = data.work;
  const name = work.title_zh_cn || work.title;
  return (
    <div className="history-v2-drawer-body">
      <div className="history-v2-drawer-hero">
        <span>史籍</span>
        <h2>{name}</h2>
        <p>
          {work.title_zh_cn
            ? `原题：${work.title}`
            : "史籍作品；点击下方章节进入原文与译文阅读。"}
        </p>
      </div>
      <DrawerSection
        title={`章节文本 · ${data.texts.length}`}
        icon={<BookOpen size={16} />}
      >
        {data.texts.length ? (
          <div className="history-v2-text-list">
            {data.texts.map((text) => (
              <button
                type="button"
                key={text.id}
                onClick={() => onOpenText(toReaderText(text), name)}
              >
                <span>{text.work_title || name}</span>
                <strong>
                  {text.chapter || text.title_zh_cn || "未命名章节"}
                </strong>
                <small>
                  {qualityLabel(text.quality_status)}
                  <ArrowRight size={14} />
                </small>
              </button>
            ))}
          </div>
        ) : (
          <EmptyInline text="这部作品暂无已收录的章节全文。" />
        )}
      </DrawerSection>
      <SourceSection sources={data.sources} />
    </div>
  );
}

function EventPanel({
  data,
  eventYears,
  onOpenPerson,
  onOpenEvent,
  onOpenPlace,
  onOpenText,
  onNavigateToGeographyPlace,
}: {
  data: SemanticEventDetail;
  eventYears?: Readonly<Record<string, number | null | undefined>>;
  onOpenPerson: (id: string) => void;
  onOpenEvent: (id: string) => void;
  onOpenPlace: (place: SemanticEventPlace, eventName: string) => void;
  onOpenText: (text: SemanticHistoricalText, eventName: string) => void;
  onNavigateToGeographyPlace: (historyPlaceId: string) => void;
}) {
  const event = data.event;
  const relationYears = {
    ...(eventYears ?? {}),
    [event.id]: event.start_year,
  };
  const related = buildRelatedEvents(event.id, data.relations, relationYears);
  const beforeEvents = related.filter((item) => item.direction === "before");
  const afterEvents = related.filter((item) => item.direction === "after");
  const relatedEvents = related.filter((item) => item.direction === "related");
  const narrative: [string, string | null | undefined][] = [
    ["过程", event.process_zh_cn],
    ["结果", event.result_zh_cn],
    ["影响", event.impact_zh_cn],
  ];
  return (
    <div className="history-v2-drawer-body">
      <div className="history-v2-drawer-hero">
        <span>{rangeText(event.start_year, event.end_year)}</span>
        <h2>{event.name_zh_cn}</h2>
        <p>{event.summary_zh_cn || "事件叙述正在整理中。"}</p>
      </div>
      <SaveToCollection
        module="history"
        entityType="event"
        entityId={event.id}
        title={event.name_zh_cn}
      />
      <details className="history-v2-basis-details">
        <summary>年代与依据</summary>
        <div>
          <p>
            <strong>年代：</strong>
            {rangeText(event.start_year, event.end_year)}
          </p>
          {event.background_zh_cn ? (
            <p>
              <strong>背景：</strong>
              {event.background_zh_cn}
            </p>
          ) : null}
        </div>
      </details>
      {narrative.some(([, text]) => text) ? (
        <DrawerSection title="事件始末" icon={<Clock size={16} />}>
          <div className="history-v2-narrative">
            {narrative.map(([label, text]) =>
              text ? (
                <span key={label}>
                  <strong>{label}</strong>
                  <p>{text}</p>
                </span>
              ) : null,
            )}
          </div>
        </DrawerSection>
      ) : null}
      {data.people.length ? (
        <DrawerSection title="参与人物" icon={<UsersThree size={16} />}>
          <div className="history-v2-entity-list">
            {data.people.map((person) => (
              <button
                type="button"
                key={`${person.event_id}-${person.person_id}`}
                onClick={() => onOpenPerson(person.person_id)}
              >
                <span>{person.person_name || "人物待考"}</span>
                <small>{person.role_zh_cn || person.role}</small>
              </button>
            ))}
          </div>
        </DrawerSection>
      ) : null}
      {data.places.length ? (
        <DrawerSection title="地点" icon={<MapPin size={16} />}>
          <>
            {data.places.some(isLinkedPlace) ? (
              <div className="history-v2-place-list">
                {data.places
                  .map((place, index) => ({ place, index }))
                  .filter(({ place }) => isLinkedPlace(place))
                  .map(({ place, index }) => (
                    <div
                      className="history-v2-place-wrap"
                      key={`${place.event_id}-${index}`}
                    >
                      <PlaceRow
                        place={place}
                        eventName={event.name_zh_cn}
                        onOpen={onOpenPlace}
                      />
                      <button
                        type="button"
                        className="history-v2-place-explore"
                        onClick={() => onNavigateToGeographyPlace(place.place_id!)}
                      >
                        在地图中查看
                      </button>
                    </div>
                  ))}
              </div>
            ) : null}
            {data.places.some((place) => !isLinkedPlace(place)) ? (
              <p className="history-v2-place-pending">
                地名：
                {data.places
                  .filter((place) => !isLinkedPlace(place))
                  .map((place) => place.place_name || place.place_name_raw)
                  .filter(Boolean)
                  .join("、")}
              </p>
            ) : null}
          </>
        </DrawerSection>
      ) : null}
      {related.length ? (
        <DrawerSection title="前后发生了什么事" icon={<ArrowRight size={16} />}>
          <ol className="history-v2-relation-chain" aria-label="事件关系脉络链">
            {beforeEvents.map((item) => (
              <li
                key={item.other_id}
                className="history-v2-relation-node is-before"
              >
                <span className="history-v2-relation-dot" aria-hidden="true" />
                <button
                  type="button"
                  className="history-v2-relation-card"
                  onClick={() => onOpenEvent(item.other_id)}
                >
                  <small>{item.tag}</small>
                  <span>{item.other_name || "关联事件"}</span>
                  {item.description ? (
                    <em title={item.description}>
                      {clipText(item.description, 44)}
                    </em>
                  ) : null}
                </button>
              </li>
            ))}
            <li
              className="history-v2-relation-node is-current"
              aria-current="true"
            >
              <span className="history-v2-relation-dot" aria-hidden="true" />
              <div className="history-v2-relation-current">
                <small>{rangeText(event.start_year, event.end_year)}</small>
                <strong>{event.name_zh_cn}</strong>
              </div>
            </li>
            {afterEvents.map((item) => (
              <li
                key={item.other_id}
                className="history-v2-relation-node is-after"
              >
                <span className="history-v2-relation-dot" aria-hidden="true" />
                <button
                  type="button"
                  className="history-v2-relation-card"
                  onClick={() => onOpenEvent(item.other_id)}
                >
                  <small>{item.tag}</small>
                  <span>{item.other_name || "关联事件"}</span>
                  {item.description ? (
                    <em title={item.description}>
                      {clipText(item.description, 44)}
                    </em>
                  ) : null}
                </button>
              </li>
            ))}
          </ol>
          {relatedEvents.length ? (
            <div className="history-v2-relation-related">
              <span className="history-v2-relation-related-label">相关事件</span>
              {relatedEvents.map((item) => (
                <button
                  type="button"
                  key={item.other_id}
                  onClick={() => onOpenEvent(item.other_id)}
                >
                  <span>{item.other_name || "关联事件"}</span>
                  <small>
                    {item.tag}
                    {item.description
                      ? ` · ${clipText(item.description, 36)}`
                      : ""}
                  </small>
                </button>
              ))}
            </div>
          ) : null}
        </DrawerSection>
      ) : null}
      <EnrichmentPanel eventId={event.id} />
      {data.evidences.length ? (
        <DrawerSection title="史料证据" icon={<Scroll size={16} />}>
          <div className="history-v2-evidence-list">
            {data.evidences.map((evidence) => (
              <EvidenceRow key={evidence.id} evidence={evidence} />
            ))}
          </div>
        </DrawerSection>
      ) : null}
      {data.historical_texts.length ? (
        <DrawerSection title="史料全文" icon={<BookOpen size={16} />}>
          <div className="history-v2-text-list">
            {data.historical_texts.map((text) => (
              <button
                type="button"
                key={text.historical_text_id}
                onClick={() => onOpenText(text, event.name_zh_cn)}
              >
                <span>{text.work_title || "历史文献"}</span>
                <strong>
                  {text.chapter || text.title_zh_cn || "进入阅读"}
                </strong>
                <small>
                  {qualityLabel(text.source_quality_status)}
                  <ArrowRight size={14} />
                </small>
              </button>
            ))}
          </div>
        </DrawerSection>
      ) : null}
      <SourceSection sources={data.sources} />
    </div>
  );
}
type RelatedEventDirection = "before" | "after" | "related";

const KNOWN_RELATION_TYPES = new Set([
  "leads_to",
  "causes",
  "contributes_to",
  "precedes",
  "follows",
  "part_of",
]);

const RELATION_TIER_RANK: Record<string, number> = {
  caused: 0,
  helped: 1,
  before: 2,
  belongs: 3,
};

function buildRelatedEvents(
  eventId: string,
  relations: SemanticEventRelation[],
  eventYears?: Readonly<Record<string, number | null | undefined>>,
): {
  other_id: string;
  other_name: string | null;
  tag: string;
  description: string;
  direction: RelatedEventDirection;
}[] {
  const years: Record<string, number | null | undefined> = {
    ...(eventYears ?? {}),
  };
  const rows = new Map<
    string,
    {
      other_id: string;
      other_name: string | null;
      tag: string;
      description: string;
      direction: RelatedEventDirection;
      tierRank: number;
      confidence: number;
      otherYear: number | null;
      order: number;
    }
  >();
  relations.forEach((relation, index) => {
    const isSource = relation.source_event_id === eventId;
    if (!isSource && relation.target_event_id !== eventId) return;
    const other_id = isSource
      ? relation.target_event_id
      : relation.source_event_id;
    if (!other_id || other_id === eventId) return;
    const other_name =
      (isSource ? relation.target_event_name : relation.source_event_name) ??
      null;
    const type = (relation.relation_type ?? "").trim().toLowerCase();
    const tierInfo = relationTier(type);
    const normalized = normalizeRelationDirection(relation, years);
    let direction: RelatedEventDirection = "related";
    if (KNOWN_RELATION_TYPES.has(type) && tierInfo.tier !== "belongs") {
      if (normalized.fromId === eventId) direction = "after";
      else if (normalized.toId === eventId) direction = "before";
    }
    const description = (relation.description_zh_cn ?? "").trim();
    const tierRank = RELATION_TIER_RANK[tierInfo.tier] ?? 2;
    const confidence = relation.confidence ?? 0;
    const rawYear = years[other_id];
    const otherYear =
      typeof rawYear === "number" && Number.isFinite(rawYear) && rawYear !== 0
        ? rawYear
        : null;
    const existing = rows.get(other_id);
    if (!existing) {
      rows.set(other_id, {
        other_id,
        other_name,
        tag: tierInfo.label,
        description,
        direction,
        tierRank,
        confidence,
        otherYear,
        order: index,
      });
      return;
    }
    const better =
      tierRank < existing.tierRank ||
      (tierRank === existing.tierRank && confidence > existing.confidence);
    if (better) {
      existing.tag = tierInfo.label;
      existing.direction = direction;
      existing.tierRank = tierRank;
      existing.confidence = confidence;
      if (description) existing.description = description;
    } else if (description && !existing.description) {
      existing.description = description;
    }
  });
  const rank = (direction: RelatedEventDirection) =>
    direction === "before" ? 0 : direction === "related" ? 1 : 2;
  return Array.from(rows.values())
    .sort((a, b) => {
      const byDirection = rank(a.direction) - rank(b.direction);
      if (byDirection !== 0) return byDirection;
      if (a.otherYear !== null && b.otherYear !== null) {
        if (a.otherYear !== b.otherYear) return a.otherYear - b.otherYear;
      } else if (a.otherYear !== null) {
        return -1;
      } else if (b.otherYear !== null) {
        return 1;
      }
      return a.order - b.order;
    })
    .map(({ other_id, other_name, tag, description, direction }) => ({
      other_id,
      other_name,
      tag,
      description,
      direction,
    }));
}
function evidenceRoleLabel(value: string | null | undefined): string {
  return (
    ({ primary: "主要证据", supporting: "佐证" } as Record<string, string>)[
      value || ""
    ] ??
    (value || "相关文献")
  );
}
function EvidenceRow({ evidence }: { evidence: SemanticEventEvidence }) {
  const { quote, note } = parseEvidenceNote(evidence.review_note);
  const sourceLabel =
    [evidence.work, evidence.term || evidence.chapter_hint].filter(Boolean).join(" · ") ||
    "史籍";
  return (
    <article className="history-v2-evidence">
      <strong>{sourceLabel}</strong>
      {quote ? (
        <blockquote className="history-v2-evidence-quote">{quote}</blockquote>
      ) : null}
      {note ? <p className="history-v2-evidence-note">{note}</p> : null}
      {evidence.chapter_hint && evidence.chapter_hint !== evidence.term ? (
        <small className="history-v2-evidence-chapter">
          篇章：{evidence.chapter_hint}
        </small>
      ) : null}
      <div className="history-v2-evidence-meta">
        <span>{evidenceRoleLabel(evidence.evidence_role)}</span>
      </div>
    </article>
  );
}
function isLinkedPlace(place: SemanticEventPlace): boolean {
  return Boolean(place.place_id) && place.link_status === "linked";
}
function PlaceRow({
  place,
  eventName,
  onOpen,
}: {
  place: SemanticEventPlace;
  eventName: string;
  onOpen: (place: SemanticEventPlace, eventName: string) => void;
}) {
  const name = place.place_name || place.place_name_raw || "历史地点";
  return (
    <button
      type="button"
      className="history-v2-place-row"
      onClick={() => onOpen(place, eventName)}
    >
      <MapPin size={16} />
      <div>
        <strong>{name}</strong>
        <small>
          {place.modern_name ||
            place.historical_name ||
            (place.latitude !== null && place.latitude !== undefined
              ? `${place.latitude.toFixed(2)}°, ${place.longitude?.toFixed(2)}°`
              : "")}
        </small>
      </div>
      <CaretRight size={14} />
    </button>
  );
}
function PlacePanel({
  place,
  eventName,
}: {
  place: SemanticEventPlace;
  eventName: string;
}) {
  const name = place.place_name || place.place_name_raw || "历史地点";
  const pending = !place.place_id || place.link_status === "needs_linking";
  return (
    <div className="history-v2-drawer-body">
      <div className="history-v2-drawer-hero">
        <span>{eventName}</span>
        <h2>{name}</h2>
        <p>
          {pending
            ? "位置待考 / 尚未完成地理关联"
            : place.description_zh_cn || "历史地点"}
        </p>
      </div>
      <div className="history-v2-place-detail">
        <span>历史名称</span>
        <strong>{place.historical_name || name}</strong>
        {place.modern_name ? (
          <>
            <span>现代名称</span>
            <strong>{place.modern_name}</strong>
          </>
        ) : null}
        {place.latitude !== null &&
        place.latitude !== undefined &&
        place.longitude !== null &&
        place.longitude !== undefined ? (
          <>
            <span>坐标</span>
            <strong>
              {place.latitude.toFixed(3)}° N · {place.longitude.toFixed(3)}° E
            </strong>
          </>
        ) : null}
      </div>
      <div className={`history-v2-quality-note${pending ? "" : " is-ok"}`}>
        <WarningCircle size={15} />
        {pending
          ? "此地点没有可靠 canonical Place 关联，不会展示到现代地图。"
          : "地点已通过时间与名称关联校验。"}
      </div>
    </div>
  );
}

function PersonPanel({
  data,
  onOpenEvent,
}: {
  data: SemanticPersonDetail;
  onOpenEvent: (id: string) => void;
}) {
  const person = data.person;
  const relatedPeople = new Map<
    string,
    { id: string; name: string; labels: Set<string>; records: number }
  >();
  data.relations
    .filter((relation) => relation.person_a_id !== relation.person_b_id)
    .forEach((relation) => {
      const isSource = relation.person_a_id === person.id;
      const id = isSource ? relation.person_b_id : relation.person_a_id;
      const name =
        (isSource ? relation.person_b_name : relation.person_a_name) ||
        "人物待考";
      const label =
        relation.relation_name_zh_cn ||
        `CBDB 关系代码 ${relation.relation_type}`;
      const existing = relatedPeople.get(id) || {
        id,
        name,
        labels: new Set<string>(),
        records: 0,
      };
      existing.labels.add(label);
      existing.records += 1;
      relatedPeople.set(id, existing);
    });
  const people = Array.from(relatedPeople.values())
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"))
    .slice(0, 20);
  return (
    <div className="history-v2-drawer-body">
      <div className="history-v2-drawer-hero">
        <span>{rangeText(person.birth_year, person.death_year)}</span>
        <h2>{person.canonical_name_zh_cn}</h2>
        <p>{person.intro_zh_cn || "人物概览正在整理中。"}</p>
      </div>
      {person.name_raw && person.name_raw !== person.canonical_name_zh_cn ? (
        <div className="history-v2-alias">原始名称：{person.name_raw}</div>
      ) : null}
      <DrawerSection title="参与 Event" icon={<CalendarBlank size={16} />}>
        {data.events.length ? (
          <div className="history-v2-entity-list">
            {data.events.slice(0, 20).map((event) => (
              <button
                type="button"
                key={event.event_id}
                onClick={() => onOpenEvent(event.event_id)}
              >
                <span>{event.event_name}</span>
                <small>
                  {rangeText(event.start_year, event.end_year)} ·{" "}
                  {event.role_zh_cn || "参与人物"}
                </small>
              </button>
            ))}
          </div>
        ) : (
          <EmptyInline text="暂无结构化 Event 参与记录。" />
        )}
      </DrawerSection>
      <DrawerSection
        title={`人物关系${relatedPeople.size ? ` · ${relatedPeople.size} 人` : ""}`}
        icon={<Funnel size={16} />}
      >
        {people.length ? (
          <div className="history-v2-relation-groups">
            <div>
              {people.map((related) => (
                <div key={related.id}>
                  <span>{related.name}</span>
                  <em>
                    {Array.from(related.labels).join(" / ")}
                    {related.records > 1
                      ? ` · 合并 ${related.records} 条来源记录`
                      : ""}
                  </em>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <EmptyInline text="暂无可展示的人物关系。" />
        )}
      </DrawerSection>
      <SourceSection sources={data.sources} />
    </div>
  );
}

function TextReader({
  text,
  eventName,
  onBack,
}: {
  text: SemanticHistoricalText;
  eventName: string;
  onBack: () => void;
}) {
  const [mode, setMode] = useState<
    "original" | "simplified" | "translation" | "parallel"
  >("parallel");
  const quality = qualityLabel(text.source_quality_status);
  const content = (
    key: "original_text" | "original_simplified" | "translation_zh_cn",
  ) => text[key] || "这层文本暂无内容。";
  return (
    <div className="history-v2-drawer-body history-v2-text-reader">
      <button type="button" className="history-v2-reader-back" onClick={onBack}>
        <ArrowLeft size={15} />
        返回 {eventName}
      </button>
      <div className="history-v2-text-heading">
        <span>{text.work_title || "历史文献"}</span>
        <h2>{text.chapter || text.title_zh_cn || "史料阅读"}</h2>
      </div>
      <div className="history-v2-text-tabs">
        {(
          [
            ["parallel", "对照"],
            ["original", "原文"],
            ["simplified", "简体"],
            ["translation", "译文"],
          ] as const
        ).map(([value, label]) => (
          <button
            type="button"
            key={value}
            className={mode === value ? "is-active" : ""}
            onClick={() => setMode(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {quality ? (
        <div className="history-v2-quality-note">
          <WarningCircle size={15} />
          {quality}
        </div>
      ) : null}
      <div className={`history-v2-text-content is-${mode}`}>
        {mode === "parallel" ? (
          <>
            <TextBlock label="原文" text={content("original_text")} />
            <TextBlock label="简体" text={content("original_simplified")} />
            <TextBlock label="译文" text={content("translation_zh_cn")} />
          </>
        ) : (
          <TextBlock
            label={
              mode === "original"
                ? "原文"
                : mode === "simplified"
                  ? "简体"
                  : "译文"
            }
            text={content(
              mode === "original"
                ? "original_text"
                : mode === "simplified"
                  ? "original_simplified"
                  : "translation_zh_cn",
            )}
          />
        )}
      </div>
      <div className="history-v2-text-provenance">
        <span>来源与数据说明</span>
        <p>
          原文、简体古文与现代译文分别来自 HistoricalText 的真实字段；关联状态由
          Semantic Layer QA 提供。
        </p>
        {text.translation_source ? (
          <small>译文来源：{text.translation_source}</small>
        ) : null}
      </div>
    </div>
  );
}
function TextBlock({ label, text }: { label: string; text: string }) {
  return (
    <section>
      <span>{label}</span>
      <p>{text}</p>
    </section>
  );
}
function DrawerSection({
  title,
  icon,
  children,
}: {
  title: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="history-v2-drawer-section">
      <h3>
        {icon}
        {title}
      </h3>
      {children}
    </section>
  );
}
function EmptyInline({ text }: { text: string }) {
  return <p className="history-v2-empty-inline">{text}</p>;
}
function SourceSection({
  sources,
  compact = false,
}: {
  sources: SemanticSource[];
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (!sources.length) return null;
  return (
    <section className={`history-v2-sources${compact ? " is-compact" : ""}`}>
      <button type="button" onClick={() => setOpen((value) => !value)}>
        <span>
          <SealCheck size={15} />
          来源与数据说明
        </span>
        <small>{open ? "收起" : `${sources.length} 个来源`}</small>
      </button>
      {open ? (
        <div>
          {sources.map((source) => (
            <article key={source.id}>
              <strong>
                {source.dataset || source.source_type || "数据来源"}
              </strong>
              {source.dataset_version || source.snapshot_version ? (
                <span>{source.dataset_version || source.snapshot_version}</span>
              ) : null}
              {source.license || source.quality || source.quality_status ? (
                <small>
                  {[source.license, source.quality || source.quality_status]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              ) : null}
            </article>
          ))}
        </div>
      ) : null}
    </section>
  );
}
function SearchPanel({
  groups,
  searching,
  onOpen,
}: {
  groups: SemanticSearchGroup[];
  searching: boolean;
  onOpen: (hit: SemanticSearchHit) => void;
}) {
  return (
    <div className="history-v2-search-panel">
      {searching ? (
        <p>正在搜索…</p>
      ) : groups.length ? (
        groups.map((group) => (
          <section key={group.kind}>
            <h3>
              {kindLabel(group.kind)}
              <small>{group.items.length}</small>
            </h3>
            {group.items.map((hit) => (
              <button
                type="button"
                key={`${hit.kind}-${hit.id}`}
                onClick={() => onOpen(hit)}
              >
                <span>{hit.title}</span>
                <small>
                  {hit.subtitle || rangeText(hit.start_year, hit.end_year)}
                </small>
                <em>打开</em>
              </button>
            ))}
          </section>
        ))
      ) : (
        <p>没有匹配资料，换个关键词试试。</p>
      )}
    </div>
  );
}
