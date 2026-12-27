/**
 * News（V12 / ADR-010：独立 bounded context 的新闻发现与阅读模块）。
 *
 * 数据流：newsClient（news_* 命令，读 + 用户状态 + 添加/删除新闻源）
 *         ← NewsService / NewsIngestService（application）
 *         ← NewsRepositoryPort → config/news.db（系统 seed + 抓取落地）
 * 摄取骨架（并发抓取）与 RSS 共享 `feed_fetcher`，但**领域与存储完全独立**：
 * 本页不调用任何 `add_rss_feed` / `set_rss_feed_kind` —— 不存在 RSS↔News 转换。
 *
 * AI 接入走统一出口 `onAskAi(prompt, context)`（与 StudyBoard / Knowledge 同模式）：
 * 组件不自己调 LLM、不持有 provider；Personal 侧由 App 的 AIPanel 承接。
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  BookmarkSimple,
  CaretDown,
  Check,
  Sparkle,
  TextT,
  Warning,
} from "@phosphor-icons/react";
import { openExternalUrl } from "../../platform";
import type { AppContextPayload } from "../ai/aiTypes";
import type {
  NewsOverview,
  NewsSource,
  NewsSourceHealth,
  RecommendedSource,
} from "../../types";
import { errorMessage, formatDateTime, formatRelativeTime } from "../../utils";
import { newsClient } from "./newsClient";
import type {
  NewsAnalyzeReport,
  NewsArticleWithAnalysis,
  NewsBrief,
  NewsClusterReport,
  NewsEnrichBriefReport,
  NewsEnrichment,
  NewsTopicFields,
} from "./newsClient";
import { learningClient } from "../learning/learningClient";
import { prepareRssContent, stripRssHtml, summarySnippet } from "./newsContent";
import {
  briefDateShortLabel,
  formatNewsClusterSummary,
  formatNewsEnrichBriefSummary,
  formatNewsScore,
  isNewsEnrichUnsupportedMessage,
  isNewsTopicGroup,
  NEWS_ENRICH_PROGRESS_LABEL,
  NEWS_ENRICH_UNSUPPORTED_MESSAGE,
  newsEnrichmentBlocks,
  newsScoreTone,
  newsSourceTypeLabel,
  newsTopicBadgeLabel,
  newsTopicKey,
  recentUtcDates,
  resolveNewsGroupScore,
  sortNewsTopicMembers,
  type NewsSort,
} from "./newsView";

/** 源健康度标签（与后端 `SourceHealth` 的 snake_case 对齐）。 */
const HEALTH_LABELS: Record<NewsSourceHealth, string> = {
  ok: "正常",
  failing: "抓取失败",
  stale: "已停更",
  disabled: "已停用",
};

/** 停更源的原因（后端没给 `disabled_reason` 时自己说明，别只丢一个标签）。 */
function describeStale(source: NewsSource): string {
  if (source.latest_article_at) {
    return `最新内容停在 ${formatRelativeTime(source.latest_article_at)}（超过 10 天没更新）`;
  }
  return "从未抓到过内容";
}

/** 栏目：今日 / 每日简报 / 稍后读 / 订阅源。 */
type NewsTab = "today" | "brief" | "starred" | "sources";

type NewsEnrichmentPhase =
  | "loading"
  | "generating"
  | "ready"
  | "failed"
  | "not_configured";

interface NewsEnrichmentEntry {
  phase: NewsEnrichmentPhase;
  enrichment?: NewsEnrichment | null;
  message?: string;
  fromCache?: boolean;
}

/** 分数锚点：大号等宽数字 + 语义色（>=8 绿 / 5–7 中性 / <5 弱化 / 未评分占位）。 */
function ScoreAnchor({
  score,
  analysisStatus,
  large = false,
}: {
  score: number | null | undefined;
  analysisStatus?: string;
  large?: boolean;
}) {
  const tone = newsScoreTone(score);
  const label =
    tone === "pending"
      ? analysisStatus === "failed"
        ? "AI 评分失败，暂无评分"
        : "待 AI 评分"
      : `AI 评分 ${formatNewsScore(score)} 分`;
  return (
    <span
      className={`news-score score-${tone}${large ? " is-large" : ""}`}
      data-tone={tone}
      title={label}
      aria-label={label}
    >
      {tone === "pending" ? (
        <span className="news-score-pending">待评</span>
      ) : (
        <>
          <span className="news-score-value">{formatNewsScore(score)}</span>
          <span className="news-score-unit">分</span>
        </>
      )}
    </span>
  );
}

/** 主题组徽标：单条组不渲染（一期外观零噪音），多条组显示「N 家在报」。 */
function NewsTopicBadge({ topic }: { topic: NewsTopicFields }) {
  const label = newsTopicBadgeLabel(topic);
  if (!label) return null;
  return (
    <span className="news-topic-badge" title={topic.score_note ?? "同一事件的多家报道"}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * 主题组成员展开区：卡片正文是外层 <button>，本区为其兄弟节点，
 * 展开/收起与原文链接都不会冒泡触发「打开文章」的卡片点击行为。
 */
function NewsTopicMembers({
  topic,
  onOpenUrl,
}: {
  topic: NewsTopicFields;
  onOpenUrl: (url: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const members = useMemo(() => sortNewsTopicMembers(topic.members), [topic.members]);
  if (!isNewsTopicGroup(topic) || members.length === 0) return null;
  return (
    <div className="news-topic-panel">
      <button
        type="button"
        className="news-topic-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
      >
        <CaretDown
          size={12}
          weight="bold"
          className={expanded ? "is-open" : undefined}
          aria-hidden="true"
        />
        <span>{expanded ? "收起成员" : `查看 ${members.length} 条报道`}</span>
      </button>
      <div
        id={panelId}
        className={`news-topic-members${expanded ? " is-open" : ""}`}
        aria-hidden={!expanded}
      >
        <div className="news-topic-members-inner">
          <ul className="news-topic-member-list">
            {members.map((member) => (
              <li
                key={member.id}
                className={`news-topic-member${member.is_representative ? " is-representative" : ""}`}
              >
                <div className="news-topic-member-meta">
                  <span className="news-topic-member-source">{member.source}</span>
                  {member.is_representative ? (
                    <span className="news-topic-rep-tag">代表</span>
                  ) : null}
                  <span
                    className={`news-topic-member-score score-${newsScoreTone(member.score)}`}
                    title={`AI 评分 ${formatNewsScore(member.score)} 分`}
                  >
                    {formatNewsScore(member.score)}
                  </span>
                  {member.published_at ? (
                    <time
                      className="news-topic-member-time"
                      dateTime={new Date(member.published_at * 1000).toISOString()}
                      title={formatDateTime(member.published_at)}
                    >
                      {formatRelativeTime(member.published_at)}
                    </time>
                  ) : null}
                </div>
                {member.url ? (
                  <button
                    type="button"
                    className="news-topic-member-title"
                    title="打开原文"
                    tabIndex={expanded ? 0 : -1}
                    onClick={() => onOpenUrl(member.url)}
                  >
                    {member.title}
                  </button>
                ) : (
                  <span className="news-topic-member-title">{member.title}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

/**
 * 单条新闻 / 主题组的「背景 · 影响 · 讨论」增益入口。
 *
 * 默认收起为克制的行内小按钮；展开区按状态呈现加载、生成进度、三块结构化内容、
 * 失败重试、AI 未配置提示或桌面端降级说明。展开动画与主题组员列表同构。
 */
function NewsEnrichmentPanel({
  entry,
  expanded,
  onToggle,
  onGenerate,
}: {
  entry?: NewsEnrichmentEntry;
  expanded: boolean;
  onToggle: () => void;
  onGenerate: (force: boolean) => void;
}) {
  const panelId = useId();
  const phase = entry?.phase;
  const enrichment = phase === "ready" ? entry?.enrichment ?? null : null;
  const blocks = enrichment ? newsEnrichmentBlocks(enrichment) : [];
  const unsupported =
    phase === "not_configured" && isNewsEnrichUnsupportedMessage(entry?.message);
  return (
    <div className="news-enrich">
      <button
        type="button"
        className={`news-enrich-toggle${expanded ? " is-open" : ""}`}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={onToggle}
      >
        <Sparkle size={12} weight="duotone" aria-hidden="true" />
        <span>背景 · 影响 · 讨论</span>
        {enrichment ? (
          <i className="news-enrich-ready-dot" role="img" aria-label="增益已生成" />
        ) : null}
        <CaretDown
          size={12}
          weight="bold"
          className={expanded ? "is-open" : undefined}
          aria-hidden="true"
        />
      </button>
      <div
        id={panelId}
        className={`news-enrich-panel${expanded ? " is-open" : ""}`}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <div className="news-enrich-panel-inner">
          <div className="news-enrich-body">
            {!entry || phase === "loading" ? (
              <p className="news-enrich-status" role="status">
                <Sparkle size={13} className="spin" aria-hidden="true" />
                <span>正在读取增益缓存…</span>
              </p>
            ) : phase === "generating" ? (
              <div
                className="news-enrich-status is-generating"
                role="status"
                aria-live="polite"
              >
                <span className="news-enrich-status-line">
                  <Sparkle size={13} className="spin" aria-hidden="true" />
                  <span>{NEWS_ENRICH_PROGRESS_LABEL}</span>
                </span>
                <span className="news-enrich-progress" aria-hidden="true">
                  <i />
                </span>
              </div>
            ) : phase === "failed" ? (
              <div className="news-enrich-state is-error" role="status">
                <span className="news-enrich-state-line">
                  <Warning size={14} aria-hidden="true" />
                  <strong>增益生成失败</strong>
                </span>
                <p className="news-enrich-hint">
                  {entry.message || "AI 生成失败，可稍后重试。"}
                </p>
                <button
                  type="button"
                  className="news-enrich-action"
                  onClick={() => onGenerate(true)}
                >
                  重试
                </button>
              </div>
            ) : phase === "not_configured" ? (
              <div className="news-enrich-state is-muted" role="status">
                <span className="news-enrich-state-line">
                  <Warning size={14} aria-hidden="true" />
                  <strong>
                    {unsupported ? NEWS_ENRICH_UNSUPPORTED_MESSAGE : "AI 未配置"}
                  </strong>
                </span>
                <p className="news-enrich-hint">
                  {unsupported
                    ? "请在网页端或已连接本地数据服务的界面使用增益块。"
                    : "请前往「设置 → AI」填写 base_url 与 model 后重试。"}
                </p>
                {entry.message && !unsupported ? (
                  <p className="news-enrich-hint">{entry.message}</p>
                ) : null}
                {!unsupported ? (
                  <button
                    type="button"
                    className="news-enrich-action"
                    onClick={() => onGenerate(false)}
                  >
                    重新检查
                  </button>
                ) : null}
              </div>
            ) : enrichment ? (
              <>
                <div className="news-enrich-head">
                  <span className="news-enrich-meta">
                    {entry?.fromCache ? "缓存命中" : "AI 生成"}
                    {enrichment.generated_at
                      ? ` · ${formatDateTime(enrichment.generated_at)}`
                      : ""}
                    {enrichment.model ? ` · ${enrichment.model}` : ""}
                  </span>
                  <button
                    type="button"
                    className="news-enrich-action"
                    onClick={() => onGenerate(true)}
                  >
                    重新生成
                  </button>
                </div>
                <div className="news-enrich-blocks">
                  {blocks.map((block) => (
                    <section
                      key={block.key}
                      className={`news-enrich-block tone-${block.tone}`}
                    >
                      <span className="news-enrich-chip">{block.label}</span>
                      <p>{block.content}</p>
                    </section>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 分类（与后端 `NewsCategory` 对齐；添加新闻源时写入 `news_sources.category`）。 */
const CATEGORY_LABELS: Record<string, string> = {
  general: "综合",
  tech: "科技",
  finance: "财经",
  world: "国际",
  china: "中国",
};

export interface NewsPageProps {
  active: boolean;
  /** 当前 AppContext（前端负责「我在哪」）。 */
  onContextChange?: (context: AppContextPayload | null) => void;
  /** 统一 AI 出口：把问题 + 上下文交给 PersonalAgent。 */
  onAskAi?: (prompt: string, context: AppContextPayload | null) => void;
  /** 订阅源变化后通知外壳（RSS 未读徽标）。 */
  onUnreadChanged?: (unreadTotal: number) => void;
  setNotice: (message: string) => void;
}

/** 封面图加载上限：超时按失败处理（源站图床挂起时 onError 永不触发）。 */
const IMAGE_LOAD_TIMEOUT_MS = 6000;

export function NewsPage({
  active,
  onContextChange,
  onAskAi,
  onUnreadChanged,
  setNotice,
}: NewsPageProps) {
  const [tab, setTab] = useState<NewsTab>("today");
  const [overview, setOverview] = useState<NewsOverview | null>(null);
  const [stories, setStories] = useState<NewsArticleWithAnalysis[]>([]);
  const [selected, setSelected] = useState<NewsArticleWithAnalysis | null>(null);
  const [sort, setSort] = useState<NewsSort>("score");
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeReport, setAnalyzeReport] = useState<NewsAnalyzeReport | null>(null);
  const [clusterReport, setClusterReport] = useState<NewsClusterReport | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [recentDates] = useState<string[]>(() => recentUtcDates(7));
  const [briefDate, setBriefDate] = useState<string>(() => recentUtcDates(1)[0]);
  const [brief, setBrief] = useState<NewsBrief | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefEnriching, setBriefEnriching] = useState(false);
  const [briefEnrichReport, setBriefEnrichReport] = useState<NewsEnrichBriefReport | null>(null);
  const [briefEnrichError, setBriefEnrichError] = useState<string | null>(null);
  const briefRequestRef = useRef(0);
  const briefEnrichInFlightRef = useRef(false);
  const analyzeInFlightRef = useRef(false);
  const [sourceFilter, setSourceFilter] = useState<number | null>(null);
  const [confirmingRemoveId, setConfirmingRemoveId] = useState<number | null>(null);
  const [removingSourceId, setRemovingSourceId] = useState<number | null>(null);
  /** 增益块状态按 topic_key 缓存，切换栏/切换日期不重复加载已加载条目。 */
  const [enrichments, setEnrichments] = useState<Record<string, NewsEnrichmentEntry>>({});
  const [expandedEnrich, setExpandedEnrich] = useState<Record<string, boolean>>({});
  const enrichmentsRef = useRef<Record<string, NewsEnrichmentEntry>>({});
  const expandedEnrichRef = useRef<Record<string, boolean>>({});
  const enrichInFlightRef = useRef<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [fetchedHtml, setFetchedHtml] = useState<string | null>(null);
  const [fetchingArticle, setFetchingArticle] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [recommendations, setRecommendations] = useState<RecommendedSource[]>([]);
  /** 添加新闻源（自定义 URL）—— 订阅第一个源后也必须能继续加。 */
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [addingSource, setAddingSource] = useState(false);
  /** 封面图加载上限（毫秒）：超时按失败处理，避免 <img> 永久 pending。 */
  /** 加载失败的图片 id 集合：源站图床常用防盗链，失败即隐藏而非留破图。 */
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<number>>(new Set());
  /**
   * 已经开始加载、但还没成功/失败的图片 id。
   *
   * `onError` 只在请求**失败**时触发；源站图床被墙/连接挂起时请求会一直 pending，
   * 既不 success 也不 error —— `<img>` 就永远卡在 DOM 里（既占资源，又随时可能在
   * 样式变化后露出破图）。这里给每张图一个上限时间，超时即按「失败」处理。
   */
  const [loadedImages, setLoadedImages] = useState<ReadonlySet<number>>(new Set());
  const markImageBroken = useCallback((id: number) => {
    setBrokenImages((current) => {
      if (current.has(id)) return current;
      const next = new Set(current);
      next.add(id);
      return next;
    });
  }, []);
  const refreshNonce = useRef(0);

  const sources = overview?.sources ?? [];
  const hasSubscriptions = sources.length > 0;

  // --- 封面图加载超时 -----------------------------------------------------
  //
  // `onError` 只在请求**失败**时触发；源站图床被墙 / 连接挂起时请求会一直 pending，
  // 既不 success 也不 error —— `<img>` 就永久卡在 DOM 里（占资源，且样式一变就露破图）。
  // 这里给每张图一个上限时间，超时按「失败」处理，与 onError 走同一条路径。
  const visibleCovers = useMemo(
    () =>
      stories
        .map((story) => ({ id: story.id, url: story.image_url }))
        .filter((item): item is { id: number; url: string } => Boolean(item.url))
        .map((item) => item.id),
    [stories],
  );
  const selectedCoverId = selected?.image_url ? selected.id : null;

  useEffect(() => {
    const watched = [...visibleCovers, ...(selectedCoverId !== null ? [selectedCoverId] : [])];
    const pending = watched.filter(
      (id) => !brokenImages.has(id) && !loadedImages.has(id),
    );
    if (pending.length === 0) return;
    const timer = window.setTimeout(() => {
      setBrokenImages((current) => {
        const next = new Set(current);
        pending.forEach((id) => next.add(id));
        return next;
      });
    }, IMAGE_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [visibleCovers, selectedCoverId, brokenImages, loadedImages]);

  const markImageLoaded = useCallback((id: number) => {
    setLoadedImages((current) => {
      if (current.has(id)) return current;
      const next = new Set(current);
      next.add(id);
      return next;
    });
  }, []);

  // --- 数据加载 -----------------------------------------------------------

  const loadOverview = useCallback(async () => {
    try {
      const next = await newsClient.sources();
      setOverview(next);
      onUnreadChanged?.(
        next.sources.reduce((total, source) => total + source.unread_count, 0),
      );
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }, [onUnreadChanged, setNotice]);

  const loadRecommendations = useCallback(async () => {
    try {
      const list = await newsClient.recommended();
      setRecommendations(list);
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }, [setNotice]);

  const setEnrichEntry = useCallback(
    (topicKey: string, entry: NewsEnrichmentEntry) => {
      enrichmentsRef.current = { ...enrichmentsRef.current, [topicKey]: entry };
      setEnrichments((current) => ({ ...current, [topicKey]: entry }));
    },
    [],
  );

  /**
   * 打开增益入口：先 GET 查缓存，未命中（或缓存非 ready）再 POST 生成；
   * force=true 用于「重新生成」/ 失败重试，跳过缓存直接 POST。
   */
  const loadEnrichment = useCallback(
    async (topicKey: string, force = false) => {
      if (enrichInFlightRef.current.has(topicKey)) return;
      enrichInFlightRef.current.add(topicKey);
      try {
        if (!force) {
          setEnrichEntry(topicKey, { phase: "loading" });
          const lookup = await newsClient.getEnrichment(topicKey);
          const cached = lookup.found ? lookup.enrichment : null;
          if (cached && cached.status === "ready") {
            setEnrichEntry(topicKey, {
              phase: "ready",
              enrichment: cached,
              fromCache: true,
            });
            return;
          }
        }
        setEnrichEntry(topicKey, {
          phase: "generating",
          message: NEWS_ENRICH_PROGRESS_LABEL,
        });
        const outcome = await newsClient.enrichTopic(topicKey, force);
        if (outcome.status === "ready" || outcome.status === "cached") {
          if (outcome.enrichment) {
            setEnrichEntry(topicKey, {
              phase: "ready",
              enrichment: outcome.enrichment,
              fromCache: outcome.status === "cached" || outcome.cached,
            });
          } else {
            setEnrichEntry(topicKey, {
              phase: "failed",
              message: outcome.message || "增益生成失败，可稍后重试。",
            });
          }
        } else if (outcome.status === "not_configured") {
          setEnrichEntry(topicKey, {
            phase: "not_configured",
            message:
              outcome.message ||
              "AI 未配置：请在设置 → AI 中填写 base_url 与 model",
          });
        } else {
          setEnrichEntry(topicKey, {
            phase: "failed",
            message: outcome.message || `增益生成失败（${outcome.status}），可重试。`,
          });
        }
      } catch (error) {
        const message = errorMessage(error);
        setEnrichEntry(topicKey, {
          phase: isNewsEnrichUnsupportedMessage(message)
            ? "not_configured"
            : "failed",
          message,
        });
      } finally {
        enrichInFlightRef.current.delete(topicKey);
      }
    },
    [setEnrichEntry],
  );

  const toggleEnrich = useCallback(
    (topicKey: string) => {
      const nextOpen = !expandedEnrichRef.current[topicKey];
      const nextExpanded = { ...expandedEnrichRef.current, [topicKey]: nextOpen };
      expandedEnrichRef.current = nextExpanded;
      setExpandedEnrich(nextExpanded);
      if (nextOpen && !enrichmentsRef.current[topicKey]) {
        void loadEnrichment(topicKey, false);
      }
    },
    [loadEnrichment],
  );

  /** 预生成完成后刷新所有已展开项的缓存（只 GET，不重复触发生成）。 */
  const refreshExpandedEnrichments = useCallback(async () => {
    const keys = Object.keys(expandedEnrichRef.current).filter(
      (key) => expandedEnrichRef.current[key],
    );
    await Promise.all(
      keys.map(async (key) => {
        if (enrichInFlightRef.current.has(key)) return;
        try {
          const lookup = await newsClient.getEnrichment(key);
          const cached = lookup.found ? lookup.enrichment : null;
          if (!cached || cached.status !== "ready") return;
          const existing = enrichmentsRef.current[key];
          if (
            existing?.phase === "ready" &&
            existing.enrichment?.generated_at === cached.generated_at
          ) {
            return;
          }
          setEnrichEntry(key, {
            phase: "ready",
            enrichment: cached,
            fromCache: true,
          });
        } catch {
          /* 预生成后的缓存刷新失败不打扰用户，保留当前展示 */
        }
      }),
    );
  }, [setEnrichEntry]);

  const loadStories = useCallback(async () => {
    if (tab === "brief") return;
    try {
      if (tab === "starred") {
        setStories(await newsClient.starred(100));
      } else if (searchQuery.trim()) {
        setStories(await newsClient.search(searchQuery.trim(), 100));
      } else if (tab === "sources") {
        setStories([]);
      } else {
        setStories(
          await newsClient.headlines(
            sourceFilter !== null ? "by_source" : null,
            sourceFilter,
            null,
            100,
            sort,
          ),
        );
      }
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }, [tab, sourceFilter, searchQuery, sort, setNotice]);

  const loadBrief = useCallback(
    async (date: string) => {
      const requestId = briefRequestRef.current + 1;
      briefRequestRef.current = requestId;
      setBriefLoading(true);
      try {
        const result = await newsClient.brief(date);
        if (briefRequestRef.current === requestId) setBrief(result);
      } catch (error) {
        if (briefRequestRef.current === requestId) {
          setBrief(null);
          setNotice(errorMessage(error));
        }
      } finally {
        if (briefRequestRef.current === requestId) setBriefLoading(false);
      }
    },
    [setNotice],
  );

  useEffect(() => {
    if (!active || tab !== "brief") return;
    void loadBrief(briefDate);
  }, [active, tab, briefDate, loadBrief]);

  useEffect(() => {
    setBriefEnrichReport(null);
    setBriefEnrichError(null);
  }, [briefDate]);

  /** 为当前简报日期的 Top 条目预生成增益块；完成后刷新已展开项的缓存。 */
  const pregenerateBriefEnrichment = useCallback(async () => {
    if (briefEnrichInFlightRef.current) return;
    briefEnrichInFlightRef.current = true;
    setBriefEnriching(true);
    setBriefEnrichReport(null);
    setBriefEnrichError(null);
    try {
      const report = await newsClient.enrichBrief(briefDate);
      setBriefEnrichReport(report);
      const summary = formatNewsEnrichBriefSummary(report);
      if (report.status === "not_configured") {
        setNotice(
          isNewsEnrichUnsupportedMessage(report.message)
            ? NEWS_ENRICH_UNSUPPORTED_MESSAGE
            : report.message || summary,
        );
      } else {
        setNotice(summary);
      }
      if (report.status === "completed") {
        await refreshExpandedEnrichments();
      }
    } catch (error) {
      const message = errorMessage(error);
      setBriefEnrichError(message);
      setNotice(message);
    } finally {
      briefEnrichInFlightRef.current = false;
      setBriefEnriching(false);
    }
  }, [briefDate, refreshExpandedEnrichments, setNotice]);

  /**
   * 触发一批 AI 评分：评分中禁用按钮防重复；评分结束后顺带触发主题聚类
   * （失败静默不阻塞，独立按钮会打扰主流程，因此采用自动串联），
   * 再刷新列表与当前简报。
   */
  const analyzeNews = useCallback(async () => {
    if (analyzing || analyzeInFlightRef.current) return;
    analyzeInFlightRef.current = true;
    setAnalyzing(true);
    setAnalyzeError(null);
    setAnalyzeReport(null);
    setClusterReport(null);
    try {
      const report = await newsClient.analyze();
      setAnalyzeReport(report);
      let cluster: NewsClusterReport | null = null;
      if (report.status === "completed" || report.status === "idle") {
        try {
          cluster = await newsClient.cluster();
          setClusterReport(cluster);
        } catch {
          /* 聚类失败静默降级，不阻塞评分结果与列表刷新 */
        }
      }
      const clusterText = cluster ? formatNewsClusterSummary(cluster) : "";
      const clusterSuffix = clusterText ? ` · ${clusterText}` : "";
      if (report.status === "not_configured") {
        setNotice(report.message || "AI 未配置：请在设置 → AI 中填写 base_url 与 model");
      } else if (report.status === "busy") {
        setNotice(report.message || "已有 AI 评分批次正在运行");
      } else if (report.status === "idle") {
        setNotice((report.message || "没有待分析的新闻") + clusterSuffix);
      } else if (report.failed > 0) {
        setNotice(
          `AI 评分完成：已评 ${report.analyzed} 条，失败 ${report.failed} 条${clusterSuffix}`,
        );
      } else {
        setNotice(`AI 评分完成：已评 ${report.analyzed} 条${clusterSuffix}`);
      }
      await loadStories();
      if (tab === "brief") await loadBrief(briefDate);
    } catch (error) {
      const message = errorMessage(error);
      setAnalyzeError(message);
      setNotice(message);
    } finally {
      analyzeInFlightRef.current = false;
      setAnalyzing(false);
    }
  }, [analyzing, briefDate, loadBrief, loadStories, setNotice, tab]);

  const autoRefreshedRef = useRef(false);

  /** 触发一次抓取（news_refresh_now → RSS 摄取管道；本页不复制刷新逻辑）。 */
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const report = await newsClient.refreshNow();
      if (report.failures.length > 0) {
        setNotice(`刷新完成，${report.failures.length} 个源失败`);
      }
      refreshNonce.current += 1;
      await Promise.all([
        loadOverview(),
        loadStories(),
        tab === "brief" ? loadBrief(briefDate) : Promise.resolve(),
      ]);
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setRefreshing(false);
    }
  }, [briefDate, loadBrief, loadOverview, loadStories, setNotice, tab]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!active) return;
    void loadStories();
  }, [active, loadStories, refreshNonce.current]);

  /** 首次进入新闻页面时，若已有配置好的新闻源但本地尚无文章缓存，自动发起一次静默抓取。 */
  useEffect(() => {
    if (!active || autoRefreshedRef.current) return;
    if (sources.length > 0 && stories.length === 0 && !refreshing) {
      autoRefreshedRef.current = true;
      void refresh();
    }
  }, [active, sources.length, stories.length, refreshing, refresh]);

  /** 切文章时重置抓取结果。 */
  useEffect(() => {
    setFetchedHtml(null);
    setFetchingArticle(false);
  }, [selected?.id]);

  // --- 交互 ---------------------------------------------------------------

  const openStory = useCallback(
    async (story: NewsArticleWithAnalysis) => {
      setSelected(story);
      void learningClient.recordEvent({
        module: "news",
        entity_type: "article",
        entity_id: String(story.id),
        entity_title: story.title,
        action: "read",
      });
      if (story.is_read) return;
      try {
        await newsClient.markRead(story.id);
        const read = { ...story, is_read: true };
        setStories((previous) => previous.map((item) => (item.id === story.id ? read : item)));
        setSelected(read);
        // 未读计数只在前端递减，等下次 sources 拉取时与后端对齐。
        setOverview((current) =>
          current
            ? {
                ...current,
                sources: current.sources.map((source) =>
                  source.id === story.source_id
                    ? { ...source, unread_count: Math.max(0, source.unread_count - 1) }
                    : source,
                ),
              }
            : current,
        );
      } catch (error) {
        setNotice(errorMessage(error));
      }
    },
    [setNotice],
  );

  const toggleStar = useCallback(
    async (story: NewsArticleWithAnalysis) => {
      try {
        const starred = await newsClient.toggleStar(story.id);
        const next = { ...story, starred };
        setStories((previous) => previous.map((item) => (item.id === story.id ? next : item)));
        if (selected?.id === story.id) setSelected(next);
        setNotice(starred ? "已加入稍后读" : "已取消收藏");
      } catch (error) {
        setNotice(errorMessage(error));
      }
    },
    [selected, setNotice],
  );

  /** 按需抓取文章页正文（仅 RSS 只有摘要时手动触发）。 */
  const fetchFullText = useCallback(
    async (story: NewsArticleWithAnalysis) => {
      if (!story.url) return;
      setFetchingArticle(true);
      try {
        const html = await newsClient.fetchArticle(story.url);
        if (!html.trim()) {
          setNotice("未能提取正文，页面可能需要登录或依赖脚本渲染。");
          return;
        }
        setFetchedHtml(html);
      } catch (error) {
        setNotice(errorMessage(error));
      } finally {
        setFetchingArticle(false);
      }
    },
    [setNotice],
  );

  const openInBrowser = useCallback(
    (url: string) => {
      if (!url) return;
      // 两端都能开：桌面交系统浏览器，网页新标签（带 noopener）；
      // 之前直接调插件，网页端会抛 `__TAURI_INTERNALS__` 不存在。
      void openExternalUrl(url).catch(() => {
        /* 弹窗被拦时链接仍然可见，用户可手动复制 */
      });
    },
    [],
  );

  /** 统一 AI 出口：单篇新闻 + 用户问题。 */
  const askAbout = useCallback(
    (story: NewsArticleWithAnalysis, prompt?: string) => {
      const context: AppContextPayload = {
        module: "news",
        page: selected?.id === story.id ? "reader" : "list",
        entity: {
          kind: "article",
          id: String(story.id),
          label: story.title,
        },
        view_state: {
          article: {
            id: story.id,
            source: story.source,
            source_id: story.source_id,
            title: story.title,
            url: story.url,
            author: story.author,
            published_at: story.published_at,
            summary: stripRssHtml(story.summary ?? "", story.url).slice(0, 600),
          },
        },
      };
      onAskAi?.(
        prompt ?? `请用简单的话解释这条新闻：${story.title}`,
        context,
      );
    },
    [onAskAi, selected],
  );

  /** AppContext：页面级（当前栏目/文章）。 */
  useEffect(() => {
    if (!onContextChange) return;
    if (!selected) {
      onContextChange({
        module: "news",
        page:
          tab === "brief"
            ? "brief"
            : tab === "starred"
              ? "starred"
              : tab === "sources"
                ? "sources"
                : "home",
        view_state: { sources: sources.length, tab },
      });
      return;
    }
    onContextChange({
      module: "news",
      page: "reader",
      entity: { kind: "article", id: String(selected.id), label: selected.title },
      view_state: {
        article: {
          id: selected.id,
          source: selected.source,
          title: selected.title,
          url: selected.url,
          published_at: selected.published_at,
        },
      },
    });
  }, [onContextChange, selected, tab, sources.length]);

  // --- 渲染 ---------------------------------------------------------------

  const degraded = overview?.health === "degraded";

  // 不正常的源逐个列出：抓取失败 / 已停更 / 被系统停用要分开说。
  const unhealthy = sources.filter((source) => source.health !== "ok");
  const healthy = sources.length - unhealthy.length;

  /** 推荐源只从后端目录取（URL 单一来源；不订阅 = 不抓取）。 */
  useEffect(() => {
    if (!active) return;
    void loadRecommendations();
  }, [active, loadRecommendations]);

  /** 订阅一个推荐源（走统一抓取层；用户显式动作才写库）。 */
  const subscribe = useCallback(
    async (recommendation: RecommendedSource) => {
      try {
        await newsClient.addSource(recommendation.url, recommendation.category);
        setNotice(`已订阅 ${recommendation.name}`);
        setRecommendations((current) =>
          current.filter((item) => item.url !== recommendation.url),
        );
        await refresh();
      } catch (error) {
        setNotice(errorMessage(error));
      }
    },
    [refresh, setNotice],
  );

  /** 添加自定义新闻源 URL（RSS / Hacker News / GitHub Releases，由后端自动识别类型）。 */
  const addCustomSource = useCallback(async () => {
    const url = newSourceUrl.trim();
    if (!url) return;
    setAddingSource(true);
    try {
      const source = await newsClient.addSource(url, "general");
      setNewSourceUrl("");
      setNotice(`已添加 ${source.name}`);
      await refresh();
      await loadRecommendations();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setAddingSource(false);
    }
  }, [loadRecommendations, newSourceUrl, refresh, setNotice]);

  /** 移除订阅源（新源的「开关」：移除后文章级联删除，并刷新列表/概览/推荐源）。 */
  const removeSource = useCallback(
    async (source: NewsSource) => {
      if (removingSourceId !== null) return;
      setRemovingSourceId(source.id);
      try {
        await newsClient.removeSource(source.id);
        setConfirmingRemoveId(null);
        if (sourceFilter === source.id) setSourceFilter(null);
        setNotice(`已移除 ${source.name}`);
        await Promise.all([loadOverview(), loadStories(), loadRecommendations()]);
      } catch (error) {
        setNotice(errorMessage(error));
      } finally {
        setRemovingSourceId(null);
      }
    },
    [
      loadOverview,
      loadRecommendations,
      loadStories,
      removingSourceId,
      setNotice,
      sourceFilter,
    ],
  );

  const briefSections = brief?.sections.filter((section) => section.items.length > 0) ?? [];
  const inBriefTab = tab === "brief";
  const analyzeClusterSummary = clusterReport ? formatNewsClusterSummary(clusterReport) : "";
  const briefEnrichSummary = briefEnrichReport
    ? formatNewsEnrichBriefSummary(briefEnrichReport)
    : "";
  const briefEnrichUnsupported =
    briefEnrichReport?.status === "not_configured" &&
    isNewsEnrichUnsupportedMessage(briefEnrichReport.message);

  return (
    <div className="news-page news-page-shell">
      {/* 统一页面骨架：位置感（模块名 + 标题 + 说明）+ 操作位（栏目切换 / 搜索 / 刷新）。
          此前本页完全没有页面级标题，切换过来时视觉锚点会「断掉」。 */}
      <header className="page-shell-head news-shell-head">
        <div className="page-shell-title">
          <span className="page-shell-eyebrow">news</span>
          <h1>今日新闻</h1>
          <p className="page-shell-desc">
            AI 评分排序的新闻流与每日简报；点开任意条目进入阅读与 AI 追问。
          </p>
        </div>
        <div className="page-shell-actions news-shell-actions">
          <nav className="news-tabs" aria-label="新闻栏目">
            {(
              [
                ["today", "今日"],
                ["brief", "每日简报"],
                ["starred", "稍后读"],
                ["sources", "订阅源"],
              ] as [NewsTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={tab === key ? "selected" : ""}
                aria-current={tab === key ? "page" : undefined}
                onClick={() => setTab(key)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div className="news-header-actions">
            <input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void loadStories();
              }}
              placeholder="搜索已缓存的新闻"
              aria-label="搜索新闻"
            />
            <button
              type="button"
              className="news-analyze-button"
              title="调用 AI 为待分析新闻批量评分（本批完成后刷新列表）"
              onClick={() => void analyzeNews()}
              disabled={analyzing}
              aria-busy={analyzing}
            >
              <Sparkle size={14} className={analyzing ? "spin" : undefined} />
              <span>{analyzing ? "评分中…" : "AI 评分"}</span>
            </button>
            <button
              type="button"
              title="立即刷新全部订阅"
              onClick={() => void refresh()}
              disabled={refreshing || !hasSubscriptions}
            >
              <ArrowsClockwise size={15} className={refreshing ? "spin" : undefined} />
            </button>
          </div>
        </div>
      </header>

      {analyzing || analyzeReport || analyzeError ? (
        <div
          className={`news-analyze-bar${analyzing ? " is-running" : ""}${
            analyzeError || analyzeReport?.status === "not_configured" ? " is-warn" : ""
          }`}
          role="status"
          aria-live="polite"
        >
          {analyzing ? (
            <>
              <div className="news-analyze-line">
                <Sparkle size={15} className="spin" />
                <strong>AI 正在评分</strong>
                <span>正在分析待评分新闻，完成后自动刷新列表…</span>
              </div>
              <div className="news-analyze-progress" aria-hidden="true">
                <i />
              </div>
            </>
          ) : analyzeError ? (
            <div className="news-analyze-line">
              <Warning size={15} />
              <strong>AI 评分失败</strong>
              <span>{analyzeError}</span>
            </div>
          ) : analyzeReport ? (
            <div className="news-analyze-line">
              <Sparkle size={15} />
              <strong>AI 评分结果</strong>
              {analyzeReport.status === "not_configured" ? (
                <span>AI 未配置 · {analyzeReport.message}</span>
              ) : analyzeReport.status === "busy" ? (
                <span>{analyzeReport.message}</span>
              ) : analyzeReport.status === "idle" ? (
                <span>{analyzeReport.message || "没有待分析的新闻"}</span>
              ) : (
                <span>
                  已评 <b>{analyzeReport.analyzed}</b> 条
                  {analyzeReport.failed > 0 ? (
                    <>
                      {" "}· 失败 <b>{analyzeReport.failed}</b> 条
                    </>
                  ) : null}
                  {analyzeReport.batch_limit > 0
                    ? `（本批 ${analyzeReport.processed}/${analyzeReport.batch_limit}）`
                    : null}
                  {analyzeClusterSummary ? ` · ${analyzeClusterSummary}` : null}
                </span>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 健康面板：过去这里只显示「某一个源报了什么错」，而 2026-10-05 实测发现
          真正的问题是「11 个源里 6 个已死、1 个不报错但停更」。所以逐个列出来，
          区分「抓取失败」与「已停更」，并给出可执行的下一步。 */}
      {unhealthy.length > 0 ? (
        <div className="news-degraded" role="status">
          <p>
            <Warning size={14} />
            {unhealthy.length} 个订阅源不正常
            <span className="news-degraded-hint">
              （这会直接影响「今日新闻」的数量：{healthy} 个源在正常供稿）
            </span>
          </p>
          <ul className="news-degraded-list">
            {unhealthy.map((source) => (
              <li key={source.id}>
                <b>{source.name}</b>
                <span className="news-health-tag" data-health={source.health}>
                  {HEALTH_LABELS[source.health]}
                </span>
                <span className="news-degraded-reason">
                  {source.disabled_reason ?? source.last_error ?? describeStale(source)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {inBriefTab ? (
        <section className="news-brief-view" aria-label="每日简报">
          <header className="news-brief-head">
            <div className="news-brief-heading">
              <span className="news-brief-kicker">每日简报</span>
              <h2 className="news-brief-date">{briefDate}</h2>
              <p className="news-brief-desc">
                按分类精选当日高分新闻；分数、一句话摘要与 AI 理由集中呈现，可回看近 7 日。
              </p>
            </div>
            <div className="news-brief-head-actions">
              <button
                type="button"
                className="news-brief-enrich-btn"
                onClick={() => void pregenerateBriefEnrichment()}
                disabled={
                  briefEnriching ||
                  briefLoading ||
                  !brief ||
                  brief.total === 0 ||
                  briefSections.length === 0
                }
                aria-busy={briefEnriching}
                title="为当前日期的简报 Top 条目预生成「背景 · 影响 · 讨论」增益"
              >
                <Sparkle
                  size={14}
                  className={briefEnriching ? "spin" : undefined}
                  aria-hidden="true"
                />
                <span>{briefEnriching ? "预生成增益中…" : "预生成增益"}</span>
              </button>
              <div className="news-brief-dates" role="group" aria-label="选择简报日期">
                {recentDates.map((date) => (
                  <button
                    key={date}
                    type="button"
                    className={date === briefDate ? "selected" : ""}
                    aria-pressed={date === briefDate}
                    title={date}
                    onClick={() => setBriefDate(date)}
                  >
                    {briefDateShortLabel(date, recentDates[0])}
                  </button>
                ))}
              </div>
            </div>
          </header>

          {briefEnriching || briefEnrichReport || briefEnrichError ? (
            <div
              className={`news-brief-enrich-bar${briefEnriching ? " is-running" : ""}${
                briefEnrichError || briefEnrichReport?.status === "not_configured"
                  ? " is-warn"
                  : ""
              }`}
              role="status"
              aria-live="polite"
            >
              {briefEnriching ? (
                <>
                  <div className="news-analyze-line">
                    <Sparkle size={15} className="spin" aria-hidden="true" />
                    <strong>正在预生成增益</strong>
                    <span>
                      正在为 {briefDate} 的 Top 条目整理背景、影响与各方讨论…
                    </span>
                  </div>
                  <div className="news-analyze-progress" aria-hidden="true">
                    <i />
                  </div>
                </>
              ) : briefEnrichError ? (
                <div className="news-analyze-line">
                  <Warning size={15} aria-hidden="true" />
                  <strong>增益预生成失败</strong>
                  <span>{briefEnrichError}</span>
                </div>
              ) : briefEnrichReport ? (
                <div className="news-analyze-line">
                  <Sparkle size={15} aria-hidden="true" />
                  <strong>增益预生成</strong>
                  <span>
                    {briefEnrichUnsupported
                      ? NEWS_ENRICH_UNSUPPORTED_MESSAGE
                      : briefEnrichSummary}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {briefLoading ? (
            <div className="news-brief-state" role="status">
              <Sparkle size={18} className="spin" />
              <p>正在生成 {briefDate} 的每日简报…</p>
            </div>
          ) : !brief ? (
            <div className="news-brief-state">
              <p>暂时无法读取这一天的简报。</p>
              <button
                type="button"
                className="news-ai-btn"
                onClick={() => void loadBrief(briefDate)}
              >
                重新加载
              </button>
            </div>
          ) : brief.total === 0 || briefSections.length === 0 ? (
            <div className="news-brief-state is-empty">
              <Sparkle size={22} />
              <strong>这一天还没有简报</strong>
              <p>
                没有达到阈值的已评分条目。如果新闻尚未评分，先点「AI 评分」，完成后会自动刷新本页。
              </p>
              <button
                type="button"
                className="news-ai-btn"
                onClick={() => void analyzeNews()}
                disabled={analyzing}
              >
                <Sparkle size={14} className={analyzing ? "spin" : undefined} />
                {analyzing ? "AI 评分中…" : "AI 评分"}
              </button>
            </div>
          ) : (
            <>
              <div className="news-brief-stats">
                <span>
                  <b>{brief.total}</b> 条入选
                </span>
                <span>阈值 ≥ {brief.threshold.toFixed(1)} 分</span>
                <span>每类 ≤ {brief.per_category_limit} 条</span>
                <span>生成于 {formatDateTime(brief.generated_at)}</span>
              </div>
              {brief.relaxed ? (
                <div className="news-brief-relaxed" role="status">
                  <Warning size={14} />
                  <span>高分条目不足，已放宽阈值补齐；补位条目已标注「已放宽阈值」。</span>
                </div>
              ) : null}
              <div className="news-brief-sections">
                {briefSections.map((section) => (
                  <section className="news-brief-section" key={section.category}>
                    <header className="news-brief-section-head">
                      <h3>{section.label}</h3>
                      <span className="news-brief-section-count">{section.count} 条</span>
                      {section.relaxed ? (
                        <span className="news-brief-relaxed-tag">含放宽阈值</span>
                      ) : null}
                    </header>
                    <ul className="news-brief-list">
                      {section.items.map((item) => {
                        const topicKey = newsTopicKey(item);
                        return (
                        <li key={item.id}>
                          <article
                            className={`news-brief-entry${item.relaxed ? " is-relaxed" : ""}`}
                          >
                            <ScoreAnchor score={resolveNewsGroupScore(item)} large />
                            <div className="news-brief-entry-main">
                              <button
                                type="button"
                                className="news-brief-title"
                                onClick={() => openInBrowser(item.url)}
                                title="打开原文"
                              >
                                {item.title}
                              </button>
                              {item.one_liner ? (
                                <p className="news-brief-oneliner">{item.one_liner}</p>
                              ) : null}
                              {item.reason ? (
                                <p className="news-brief-reason">AI 理由：{item.reason}</p>
                              ) : null}
                              <div className="news-brief-meta">
                                <button
                                  type="button"
                                  className="news-brief-source"
                                  onClick={() => openInBrowser(item.url)}
                                >
                                  {item.source} <ArrowSquareOut size={12} />
                                </button>
                                <NewsTopicBadge topic={item} />
                                {item.published_at ? (
                                  <span>{formatRelativeTime(item.published_at)}</span>
                                ) : null}
                                {item.relaxed ? (
                                  <span className="news-brief-relaxed-tag">已放宽阈值</span>
                                ) : null}
                                {(item.tags ?? []).slice(0, 4).map((tag) => (
                                  <span className="news-tag" key={tag}>
                                    #{tag}
                                  </span>
                                ))}
                              </div>
                              <NewsTopicMembers topic={item} onOpenUrl={openInBrowser} />
                              <NewsEnrichmentPanel
                                entry={enrichments[topicKey]}
                                expanded={Boolean(expandedEnrich[topicKey])}
                                onToggle={() => toggleEnrich(topicKey)}
                                onGenerate={(force) => void loadEnrichment(topicKey, force)}
                              />
                            </div>
                          </article>
                        </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            </>
          )}
        </section>
      ) : (
      <div className="news-body">
        <section className="news-list">
          {tab === "today" && hasSubscriptions && !searchQuery.trim() ? (
            <div className="news-list-toolbar">
              <div className="news-list-toolbar-title">
                <strong>
                  {sourceFilter !== null
                    ? sources.find((source) => source.id === sourceFilter)?.name ?? "来源筛选"
                    : "今日榜单"}
                </strong>
                <small>
                  {sort === "score" ? "按 AI 分数从高到低" : "按发布时间从新到旧"}
                </small>
              </div>
              <div className="news-sort-switch" role="group" aria-label="排序方式">
                <button
                  type="button"
                  className={sort === "score" ? "selected" : ""}
                  aria-pressed={sort === "score"}
                  onClick={() => setSort("score")}
                >
                  按分数
                </button>
                <button
                  type="button"
                  className={sort === "time" ? "selected" : ""}
                  aria-pressed={sort === "time"}
                  onClick={() => setSort("time")}
                >
                  按时间
                </button>
              </div>
            </div>
          ) : null}
          {!hasSubscriptions && tab === "today" ? (
            <div className="news-onboarding">
              <h3>选择你感兴趣的内容</h3>
              <p>推荐源只是候选 —— 确认订阅后才会抓取并存入本地数据库。</p>
              <ul>
                {recommendations.map((item) => (
                  <li key={item.url}>
                    <div>
                      <b>{item.name}</b>
                      <small>
                        {CATEGORY_LABELS[item.category] ?? item.category} · {item.note}
                        {item.verified_on ? ` · ${item.verified_on} 实测可用` : ""}
                      </small>
                    </div>
                    <button onClick={() => void subscribe(item)}>订阅</button>
                  </li>
                ))}
              </ul>
            </div>
          ) : tab === "sources" ? (
            <div className="news-sources">
              <h3>已订阅 {sources.length} 个新闻源</h3>
              {sources.map((source: NewsSource) => (
                <div className="news-source-row" key={source.id}>
                  <button onClick={() => { setSourceFilter(source.id); setTab("today"); }}>
                    <b>
                      <span className="news-source-name">{source.name}</span>
                      <span
                        className="news-source-type-tag"
                        data-source-type={source.source_type}
                      >
                        {newsSourceTypeLabel(source.source_type)}
                      </span>
                      {source.health !== "ok" ? (
                        <span className="news-health-tag" data-health={source.health}>
                          {HEALTH_LABELS[source.health]}
                        </span>
                      ) : null}
                    </b>
                    <small>
                      未读 {source.unread_count}
                      {source.latest_article_at
                        ? ` · 最新内容 ${formatRelativeTime(source.latest_article_at)}`
                        : ""}
                      {source.last_error ? ` · ${source.last_error}` : ""}
                      {source.disabled_reason ? ` · ${source.disabled_reason}` : ""}
                    </small>
                  </button>
                  {confirmingRemoveId === source.id ? (
                    <span
                      className="news-source-confirm"
                      role="group"
                      aria-label={`移除 ${source.name}`}
                    >
                      <button
                        type="button"
                        className="news-source-confirm-remove"
                        onClick={() => void removeSource(source)}
                        disabled={removingSourceId === source.id}
                      >
                        {removingSourceId === source.id ? "移除中…" : "确认移除"}
                      </button>
                      <button
                        type="button"
                        className="news-source-cancel"
                        onClick={() => setConfirmingRemoveId(null)}
                        disabled={removingSourceId === source.id}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="news-source-remove"
                      onClick={() => setConfirmingRemoveId(source.id)}
                      title={`移除 ${source.name}`}
                      aria-label={`移除 ${source.name}`}
                    >
                      移除
                    </button>
                  )}
                </div>
              ))}
              {sourceFilter !== null ? (
                <button className="news-clear-filter" onClick={() => setSourceFilter(null)}>
                  清除筛选：{sources.find((s) => s.id === sourceFilter)?.name}
                </button>
              ) : null}

              {/* 常驻添加入口：订阅第一个源后也必须能继续加。 */}
              <h3 className="news-sources-add-title">添加新闻源</h3>
              <div className="news-add-source">
                <input
                  value={newSourceUrl}
                  onChange={(event) => setNewSourceUrl(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void addCustomSource();
                  }}
                  placeholder="RSS / HN / GitHub Releases URL"
                  aria-label="新闻源 URL（支持 RSS、Hacker News、GitHub Releases）"
                />
                <button
                  onClick={() => void addCustomSource()}
                  disabled={addingSource || !newSourceUrl.trim()}
                >
                  {addingSource ? "添加中…" : "添加"}
                </button>
              </div>
              <p className="news-add-source-hint">
                支持 RSS 地址（<code>https://example.com/feed.xml</code>）、Hacker News（
                <code>https://news.ycombinator.com/</code> 或 <code>hn://top</code>）、
                GitHub Releases（<code>https://github.com/&lt;owner&gt;/&lt;repo&gt;/releases</code>
                ）；源类型由后端按 URL 自动识别。
              </p>

              <h3 className="news-sources-add-title">推荐源</h3>
              {recommendations.length === 0 ? (
                <p className="news-empty">推荐源都已订阅。</p>
              ) : (
                <ul className="news-recommend-list">
                  {recommendations.map((item) => (
                    <li key={item.url}>
                      <div>
                        <b>{item.name}</b>
                        <small>
                          {CATEGORY_LABELS[item.category] ?? item.category} · {item.note}
                        </small>
                      </div>
                      <button onClick={() => void subscribe(item)}>订阅</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : stories.length === 0 ? (
            <div className="news-empty" style={{ textAlign: "center", padding: "48px 24px" }}>
              <p style={{ color: "var(--text-secondary, #6b7280)", fontSize: 14, marginBottom: 16 }}>
                {tab === "starred"
                  ? "还没有收藏。阅读时点 ☆ 加入稍后读。"
                  : searchQuery.trim()
                    ? "本地缓存的新闻里没有命中该关键词。"
                    : "已配置内置新闻源，暂无本地抓取缓存。"}
              </p>
              {tab === "today" && !searchQuery.trim() && (
                <button
                  type="button"
                  onClick={() => void refresh()}
                  disabled={refreshing}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "8px 18px",
                    borderRadius: 8,
                    background: "var(--accent-primary, #2563eb)",
                    color: "#ffffff",
                    border: "none",
                    fontWeight: 600,
                    fontSize: 13,
                    cursor: "pointer",
                    boxShadow: "0 2px 8px rgba(37, 99, 235, 0.2)",
                  }}
                >
                  <ArrowsClockwise size={15} className={refreshing ? "spin" : undefined} />
                  {refreshing ? "正在抓取最新新闻..." : "立即抓取最新新闻"}
                </button>
              )}
            </div>
          ) : (
            <ul className="news-story-list">
              {stories.map((story) => {
                // 无封面（或封面已加载失败）时列表项不渲染 <img>，列模板必须同步收掉缩略图列，
                // 否则 grid auto-placement 会把正文挤进那 72px 里。
                const cover = story.image_url && !brokenImages.has(story.id) ? story.image_url : null;
                // 摘要只算一次：stripRssHtml 走 DOM 解析，重复调用是白花钱。
                const snippet = summarySnippet(story.summary);
                const topicKey = newsTopicKey(story);
                return (
                  <li key={story.id}>
                    <article
                      className={
                        "news-story-card" +
                        (story.is_read ? " read" : "") +
                        (selected?.id === story.id ? " selected" : "")
                      }
                    >
                      <button
                        type="button"
                        className={"news-story-item" + (cover ? "" : " no-media")}
                        onClick={() => void openStory(story)}
                      >
                        {!story.is_read && <i className="news-unread-dot" />}
                        {cover ? (
                          <img
                            src={cover}
                            alt=""
                            loading="lazy"
                            onLoad={() => markImageLoaded(story.id)}
                            onError={() => markImageBroken(story.id)}
                          />
                        ) : null}
                        <span className="news-story-main">
                          <span className="news-story-head">
                            <ScoreAnchor
                              score={resolveNewsGroupScore(story)}
                              analysisStatus={story.analysis_status}
                            />
                            <span className="news-story-heading">
                              <span className="news-story-title">{story.title}</span>
                              <small className="news-story-meta">
                                <span>
                                  {story.source}
                                  {story.author ? ` · ${story.author}` : ""}
                                  {story.published_at
                                    ? ` · ${formatRelativeTime(story.published_at)}`
                                    : ""}
                                </span>
                                <NewsTopicBadge topic={story} />
                              </small>
                            </span>
                          </span>
                          {story.one_liner ? (
                            <p className="news-story-oneliner">{story.one_liner}</p>
                          ) : snippet ? (
                            <p className="news-story-snippet">{snippet}</p>
                          ) : story.summary ? (
                            <p className="news-story-snippet is-missing">源站未提供摘要</p>
                          ) : null}
                          {story.reason ? (
                            <p className="news-story-reason">AI 理由：{story.reason}</p>
                          ) : null}
                          {story.analysis_status === "failed" ? (
                            <p className="news-story-reason is-failed">AI 评分失败，暂无评分</p>
                          ) : null}
                          {story.tags && story.tags.length > 0 ? (
                            <span className="news-story-tags">
                              {story.tags.slice(0, 5).map((tag) => (
                                <span className="news-tag" key={tag}>
                                  #{tag}
                                </span>
                              ))}
                            </span>
                          ) : null}
                        </span>
                        {story.starred && <BookmarkSimple size={14} weight="fill" />}
                      </button>
                      <NewsTopicMembers topic={story} onOpenUrl={openInBrowser} />
                      <NewsEnrichmentPanel
                        entry={enrichments[topicKey]}
                        expanded={Boolean(expandedEnrich[topicKey])}
                        onToggle={() => toggleEnrich(topicKey)}
                        onGenerate={(force) => void loadEnrichment(topicKey, force)}
                      />
                    </article>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="news-reader">
          {selected === null ? (
            <p className="news-empty-pane">选择一条新闻开始阅读。</p>
          ) : (
            <article className="news-reading">
              <button type="button" className="news-reader-back" onClick={() => setSelected(null)}>
                <ArrowLeft size={15} /> 返回列表
              </button>
              <h2>{selected.title}</h2>
              <p className="news-reading-meta">
                {selected.source}
                {selected.author ? ` · ${selected.author}` : ""}
                {selected.published_at ? ` · ${formatDateTime(selected.published_at)}` : ""}
              </p>
              {selected.image_url && !brokenImages.has(selected.id) ? (
                <img
                  className="news-hero"
                  src={selected.image_url}
                  alt=""
                  loading="lazy"
                  onLoad={() => markImageLoaded(selected.id)}
                  onError={() => markImageBroken(selected.id)}
                />
              ) : null}
              <div className="news-reading-actions">
                <button onClick={() => askAbout(selected)} title="让 AI 用简单的话解释这条新闻">
                  <Sparkle size={15} /> 解释这条
                </button>
                <button onClick={() => askAbout(selected, "总结这条新闻的要点")}>总结要点</button>
                <button onClick={() => void toggleStar(selected)}>
                  <BookmarkSimple size={15} weight={selected.starred ? "fill" : "regular"} />
                  {selected.starred ? "已收藏" : "稍后读"}
                </button>
                {selected.url ? (
                  <button onClick={() => openInBrowser(selected.url)}>
                    <ArrowSquareOut size={15} /> 原文
                  </button>
                ) : null}
                {selected.url ? (
                  <button
                    onClick={() => void fetchFullText(selected)}
                    disabled={fetchingArticle}
                    title="RSS 只有摘要时，抓取文章页正文"
                  >
                    <TextT size={15} />
                    {fetchingArticle ? "抓取中…" : fetchedHtml ? "重新抓取" : "抓全文"}
                  </button>
                ) : null}
                <span className="news-read-tag">
                  <Check size={13} /> {selected.is_read ? "已读" : "未读"}
                </span>
              </div>
              {fetchedHtml ? <p className="news-fetch-note">已加载网页全文</p> : null}
              {!fetchedHtml && !selected.summary?.trim() ? (
                <p className="news-reading-empty">该新闻没有摘要，可打开原文阅读。</p>
              ) : (
                <div
                  className="news-reading-content"
                  onClick={(event) => {
                    const anchor = (event.target as HTMLElement).closest("a");
                    const href = anchor?.getAttribute("href");
                    if (href) {
                      event.preventDefault();
                      try {
                        openInBrowser(new URL(href, selected.url || undefined).toString());
                      } catch {
                        openInBrowser(href);
                      }
                    }
                  }}
                  dangerouslySetInnerHTML={{
                    __html: prepareRssContent(
                      fetchedHtml ?? selected.summary ?? "",
                      selected.url || undefined,
                    ),
                  }}
                />
              )}
            </article>
          )}
        </section>
      </div>
      )}
    </div>
  );
}
