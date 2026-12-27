/**
 * News 模块的前端命令客户端（V12 / ADR-010）。
 *
 * 契约与后端 `news_*` 冻结一致。**只操作 News 自己的命令** ——
 * 订阅源增删走 `news_add_source` / `news_remove_source`（写 `news.db`），
 * **不调用** `add_rss_feed` / `set_rss_feed_kind`（RSS 与 News 是两个
 * bounded context，不存在互相转换）。
 *
 * 唯一共享的是 HTML 正文抓取（`fetch_article_url`）—— 属于共享基础设施，
 * 不属于任一领域的用例。
 *
 * 新闻一期新增的排序 / AI 评分 / 每日简报直接走 `/api/v1/news/*` HTTP 契约
 * （桌面端旧命令没有 sort/analyze/brief 参数）：headlines 在 Tauri 下仍回退
 * 旧命令并在前端按同一规则排序，网页端走完整 HTTP 端点。
 */
import type { CommandTransport } from "../../transport";
import { defaultTransport } from "../../transport";
import type { NewsArticle, NewsOverview, NewsSource, RecommendedSource } from "../../types";
import { isTauriRuntime } from "../../utils";
import { NEWS_ENRICH_UNSUPPORTED_MESSAGE, type NewsSort } from "./newsView";

export type NewsAnalysisStatus = "pending" | "analyzed" | "failed";

/** 主题组内的单条报道（`news_api::topic_member_json`）。 */
export interface NewsTopicMember {
  id: number;
  source: string;
  source_id: number;
  title: string;
  url: string;
  score?: number | null;
  published_at?: number | null;
  one_liner?: string | null;
  is_representative?: boolean;
}

/**
 * 主题组附加字段（headlines / brief 每条均为组形态）。
 *
 * 全部可选：旧数据、桌面端旧命令或未聚类单条文章没有这些字段，
 * 前端按 `member_count = 1` 的单条组兼容处理。
 */
export interface NewsTopicFields {
  topic_id?: number | null;
  member_count?: number;
  source_count?: number;
  group_score?: number | null;
  score_note?: string | null;
  latest_at?: number | null;
  members?: NewsTopicMember[];
}

/** 列表文章：在既有 NewsArticle 上补 AI 评分字段与主题组字段（旧桌面命令缺省时按待评 / 单条处理）。 */
export interface NewsArticleWithAnalysis extends NewsArticle, NewsTopicFields {
  score?: number | null;
  reason?: string | null;
  one_liner?: string | null;
  tags?: string[];
  analyzed_at?: number | null;
  analysis_status?: NewsAnalysisStatus;
}

/** `POST /api/v1/news/analyze` 报告。 */
export interface NewsAnalyzeReport {
  status: "not_configured" | "idle" | "completed" | "busy" | string;
  configured: boolean;
  analyzed: number;
  failed: number;
  processed: number;
  batch_limit: number;
  message: string;
}

/** `POST /api/v1/news/cluster[?rebuild=1]` 报告。 */
export interface NewsClusterReport {
  processed: number;
  created_topics: number;
  joined_topics: number;
  ai_judged: number;
  ai_cache_hits: number;
  ai_degraded: number;
  degraded_reasons: Record<string, number>;
}

/** 简报条目（与 `news_api::brief` 的 items 字段逐项对齐，主题组形态）。 */
export interface NewsBriefItem extends NewsTopicFields {
  id: number;
  score: number | null;
  title: string;
  one_liner: string | null;
  reason: string | null;
  source: string;
  source_id: number;
  url: string;
  published_at: number | null;
  analyzed_at: number | null;
  tags: string[];
  image_url: string | null;
  relaxed: boolean;
}

/** 简报分类小节。 */
export interface NewsBriefSection {
  category: string;
  label: string;
  relaxed: boolean;
  count: number;
  items: NewsBriefItem[];
}

/** `GET /api/v1/news/brief?date=YYYY-MM-DD`。 */
export interface NewsBrief {
  date: string;
  generated_at: number;
  threshold: number;
  total_limit: number;
  per_category_limit: number;
  relaxed: boolean;
  total: number;
  sections: NewsBriefSection[];
}

/** 结构化增益块（背景 / 影响 / 各方讨论；按 topic_key 缓存）。 */
export interface NewsEnrichment {
  topic_key: string;
  background: string | null;
  impact: string | null;
  discussion: string | null;
  generated_at: number | null;
  status: "ready" | "pending" | "failed" | string;
  model: string | null;
}

/** `POST /api/v1/news/enrich` 单条生成结果。 */
export interface NewsEnrichOutcome {
  status: "ready" | "cached" | "failed" | "not_configured" | string;
  configured: boolean;
  cached: boolean;
  topic_key: string;
  enrichment: NewsEnrichment | null;
  message: string;
}

/** `GET /api/v1/news/enrich?topic_key=...` 缓存查询结果。 */
export interface NewsEnrichLookup {
  topic_key: string;
  found: boolean;
  enrichment: NewsEnrichment | null;
}

/** `POST /api/v1/news/enrich/brief?date=YYYY-MM-DD&limit=N` 预生成报告。 */
export interface NewsEnrichBriefReport {
  status: "completed" | "not_configured" | string;
  configured: boolean;
  date: string;
  requested: number;
  generated: number;
  cached: number;
  failed: number;
  concurrency: number;
  message: string;
}

function enrichUnsupportedOutcome(topicKey: string): NewsEnrichOutcome {
  return {
    status: "not_configured",
    configured: false,
    cached: false,
    topic_key: topicKey,
    enrichment: null,
    message: NEWS_ENRICH_UNSUPPORTED_MESSAGE,
  };
}

function enrichUnsupportedBrief(date: string): NewsEnrichBriefReport {
  return {
    status: "not_configured",
    configured: false,
    date,
    requested: 0,
    generated: 0,
    cached: 0,
    failed: 0,
    concurrency: 0,
    message: NEWS_ENRICH_UNSUPPORTED_MESSAGE,
  };
}

async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (init.body) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (error) {
    throw new Error(
      `无法连接本地数据服务（${url}）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!response.ok) {
    let message = `本地数据服务返回 ${response.status}`;
    try {
      const payload = (await response.json()) as Record<string, unknown>;
      if (payload && typeof payload.message === "string" && payload.message.trim()) {
        message = payload.message;
      }
    } catch {
      /* 非 JSON 错误体保留状态码说明 */
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

function compareTime(left: NewsArticle, right: NewsArticle): number {
  const leftTime = left.published_at;
  const rightTime = right.published_at;
  if (leftTime !== null && rightTime !== null && leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  if (leftTime === null && rightTime !== null) return 1;
  if (leftTime !== null && rightTime === null) return -1;
  return right.id - left.id;
}

/** 与后端 `news::sort` 同语义：评分降序在前、未评分排后并按时间倒序。 */
function sortArticlesLocal(
  articles: NewsArticleWithAnalysis[],
  sort: NewsSort,
): NewsArticleWithAnalysis[] {
  if (sort === "time") return [...articles].sort(compareTime);
  return [...articles].sort((left, right) => {
    const leftScore =
      typeof left.score === "number" && Number.isFinite(left.score) ? left.score : null;
    const rightScore =
      typeof right.score === "number" && Number.isFinite(right.score) ? right.score : null;
    if (leftScore !== null && rightScore !== null && leftScore !== rightScore) {
      return rightScore - leftScore;
    }
    if (leftScore !== null && rightScore === null) return -1;
    if (leftScore === null && rightScore !== null) return 1;
    return compareTime(left, right);
  });
}

export interface NewsClient {
  /** 新闻源清单 + 健康态（含系统 seed 源）。 */
  sources(): Promise<NewsOverview>;
  /** 推荐源目录（**候选**，不在 news_sources 里的那些）。 */
  recommended(): Promise<RecommendedSource[]>;
  /**
   * 新闻流。
   * `scope` = all | starred | by_category | by_source；
   * `category` / `sourceId` 按 scope 取用；`sort` 默认时间。
   */
  headlines(
    scope: string | null,
    sourceId: number | null,
    category: string | null,
    limit: number,
    sort?: NewsSort,
  ): Promise<NewsArticleWithAnalysis[]>;
  /** 关键词检索（读本地 news.db）。 */
  search(query: string, limit: number): Promise<NewsArticleWithAnalysis[]>;
  /** 稍后读。 */
  starred(limit: number): Promise<NewsArticleWithAnalysis[]>;
  /** 收藏 / 取消收藏（幂等开关）。 */
  toggleStar(articleId: number): Promise<boolean>;
  /** 标已读（幂等）。 */
  markRead(articleId: number): Promise<void>;
  /** 立即刷新全部新闻源（共享抓取骨架，落库写 news.db）。 */
  refreshNow(): Promise<{
    new_articles: number;
    failures: { source: string; message: string }[];
  }>;
  /** 添加新闻源（**写 news.db，不写 RSS 的 feeds**）。 */
  addSource(url: string, category: string): Promise<NewsSource>;
  /** 删除新闻源（文章级联删除）。 */
  removeSource(sourceId: number): Promise<void>;
  /** 改新闻源分类。 */
  setCategory(sourceId: number, category: string): Promise<void>;
  /** 抓文章页 HTML（共享基础设施；正文抽取在前端 `newsContent`）。 */
  fetchArticle(url: string): Promise<string>;
  /** 触发一批 AI 增量评分（未配置返回 not_configured 报告而非报错）。 */
  analyze(limit?: number): Promise<NewsAnalyzeReport>;
  /** 触发主题聚类（缺省增量；`rebuild=true` 全量重聚类）。 */
  cluster(rebuild?: boolean): Promise<NewsClusterReport>;
  /** 每日简报（缺省 = 当前 UTC 日）。 */
  brief(date?: string): Promise<NewsBrief>;
  /** 按需生成单个主题 / 单条新闻的结构化增益块（fail/未配置返回状态报告而非抛错）。 */
  enrichTopic(topicKey: string, force?: boolean): Promise<NewsEnrichOutcome>;
  /** 查询已缓存的增益块（未缓存 found=false）。 */
  getEnrichment(topicKey: string): Promise<NewsEnrichLookup>;
  /** 预生成简报 Top 条目的增益块（缺省日期 = 当前 UTC 日）。 */
  enrichBrief(date?: string, limit?: number): Promise<NewsEnrichBriefReport>;
}

export function createNewsClient(
  transport: CommandTransport = defaultTransport,
): NewsClient {
  return {
    sources: () => transport.invoke<NewsOverview>("news_sources"),
    recommended: () =>
      transport.invoke<RecommendedSource[]>("news_recommended"),
    headlines: async (scope, sourceId, category, limit, sort = "time") => {
      if (isTauriRuntime()) {
        const list = await transport.invoke<NewsArticleWithAnalysis[]>("news_headlines", {
          scope,
          sourceId,
          category,
          limit,
        });
        return sortArticlesLocal(list, sort);
      }
      const parts = [`scope=${encodeURIComponent(scope ?? "all")}`];
      if (sourceId !== null && sourceId !== undefined) {
        parts.push(`source_id=${encodeURIComponent(String(sourceId))}`);
      }
      if (category !== null && category !== undefined && category !== "") {
        parts.push(`category=${encodeURIComponent(category)}`);
      }
      parts.push(`limit=${encodeURIComponent(String(limit))}`);
      parts.push(`sort=${encodeURIComponent(sort)}`);
      return fetchJson<NewsArticleWithAnalysis[]>(
        `/api/v1/news/headlines?${parts.join("&")}`,
      );
    },
    search: (query, limit) =>
      transport.invoke<NewsArticleWithAnalysis[]>("news_search", { query, limit }),
    starred: (limit) =>
      transport.invoke<NewsArticleWithAnalysis[]>("news_starred", { limit }),
    toggleStar: (articleId) =>
      transport.invoke<boolean>("news_toggle_star", { storyId: articleId }),
    markRead: (articleId) =>
      transport.invoke<void>("news_mark_read", { storyId: articleId }),
    refreshNow: () =>
      transport.invoke<{
        new_articles: number;
        failures: { source: string; message: string }[];
      }>("news_refresh_now"),
    addSource: async (url, category) => {
      const result = await transport.invoke<NewsSource | { source: NewsSource }>(
        "news_add_source",
        { url, category },
      );
      if (result && typeof result === "object" && "source" in result) {
        return result.source;
      }
      return result;
    },
    removeSource: (sourceId) =>
      transport.invoke<void>("news_remove_source", { sourceId }),
    setCategory: (sourceId, category) =>
      transport.invoke<void>("news_set_category", { sourceId, category }),
    fetchArticle: (url) =>
      transport.invoke<string>("fetch_article_url", { url }),
    analyze: (limit) =>
      fetchJson<NewsAnalyzeReport>("/api/v1/news/analyze", {
        method: "POST",
        body: JSON.stringify(limit && limit > 0 ? { limit } : {}),
      }),
    cluster: (rebuild) =>
      fetchJson<NewsClusterReport>(
        `/api/v1/news/cluster${rebuild ? "?rebuild=1" : ""}`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      ),
    brief: (date) =>
      fetchJson<NewsBrief>(
        `/api/v1/news/brief${date ? `?date=${encodeURIComponent(date)}` : ""}`,
      ),
    enrichTopic: async (topicKey, force = false) => {
      if (transport.isTauriRuntime()) return enrichUnsupportedOutcome(topicKey);
      return fetchJson<NewsEnrichOutcome>("/api/v1/news/enrich", {
        method: "POST",
        body: JSON.stringify({ topic_key: topicKey, force: Boolean(force) }),
      });
    },
    getEnrichment: async (topicKey) => {
      if (transport.isTauriRuntime()) {
        return { topic_key: topicKey, found: false, enrichment: null };
      }
      return fetchJson<NewsEnrichLookup>(
        `/api/v1/news/enrich?topic_key=${encodeURIComponent(topicKey)}`,
      );
    },
    enrichBrief: async (date, limit) => {
      if (transport.isTauriRuntime()) {
        return enrichUnsupportedBrief(date ?? "");
      }
      const parts: string[] = [];
      if (date) parts.push(`date=${encodeURIComponent(date)}`);
      if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
        parts.push(`limit=${Math.floor(limit)}`);
      }
      const query = parts.length > 0 ? `?${parts.join("&")}` : "";
      return fetchJson<NewsEnrichBriefReport>(
        `/api/v1/news/enrich/brief${query}`,
        { method: "POST", body: JSON.stringify({}) },
      );
    },
  };
}

export const newsClient = createNewsClient();
