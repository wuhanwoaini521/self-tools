//! News 端口（ADR-010：**News 是独立 bounded context**）。
//!
//! 三件事：
//! 1. [`NewsRepositoryPort`] —— News 自己的持久化端口（`config/news.db`），
//!    **与 `RssRepositoryPort` 无任何关系**；
//! 2. [`NewsPort`] —— 同步读写面（News 页命令 + Personal AI `news.*` 工具共用）；
//! 3. [`NewsIngestPort`] —— 联网摄取（抓取骨架共享 `crate::feed::fetch_many`，
//!    落库语义是 News 自己的）。
//!
//! 类型契约在 `devtoolbox_core::news`；这里只做 re-export 便于组合根引用。

use devtoolbox_core::feed::FetchedEntry;
use devtoolbox_core::news::{NewsArticle, NewsCategory, NewsEnrichment, NewsSort, NewsSource};

use crate::news::analysis::NewsAnalysisResult;
pub use devtoolbox_core::news::{
    NewsAnalysisStatus, NewsArticle as Article, NewsCategory as Category, NewsSource as Source,
    NewsSourceType, RecommendedSource, recommended_sources,
};

/// News 源健康态总览（未配置任何源时的降级依据）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NewsSourceHealth {
    /// 至少一个新闻源最近一次抓取失败。
    Degraded,
    /// 全部新闻源正常（或无新闻源）。
    Healthy,
}

/// News 用例错误。
#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum NewsError {
    /// 新闻源不存在。
    #[error("news source not found: {0}")]
    SourceNotFound(i64),
    /// 新闻文章不存在。
    #[error("news article not found: {0}")]
    ArticleNotFound(i64),
    /// 存储失败（消息来自适配层，已是可读文本）。
    #[error("news store failed: {0}")]
    Store(String),
    /// 抓取失败（网络 / 解析）。
    #[error("news fetch failed: {0}")]
    Fetch(String),
    /// 请求日期非法（简报 `date` 必须是 YYYY-MM-DD）。
    #[error("invalid news brief date: {0}")]
    InvalidDate(String),
    /// 主题标识不存在或无法解析（增益块 `topic_key`）。
    #[error("news topic not found: {0}")]
    TopicNotFound(String),
}

impl NewsError {
    /// 稳定 reason 码（前端 / 工具层分支用，不做字符串匹配）。
    #[must_use]
    pub fn kind(&self) -> NewsErrorKind {
        match self {
            Self::SourceNotFound(_) => NewsErrorKind::SourceNotFound,
            Self::ArticleNotFound(_) => NewsErrorKind::ArticleNotFound,
            Self::Store(_) | Self::InvalidDate(_) | Self::TopicNotFound(_) => NewsErrorKind::Store,
            Self::Fetch(_) => NewsErrorKind::Fetch,
        }
    }
}

/// News 错误分类（稳定码）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NewsErrorKind {
    SourceNotFound,
    ArticleNotFound,
    Store,
    Fetch,
}

/// 新闻源列表 + 健康态（`news_sources` 命令与 ContextProvider 共用形状）。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsSourcesView {
    pub sources: Vec<NewsSource>,
    pub health: NewsSourceHealth,
}

/// 一次刷新的结果（**News 自己的报告**，不复用 `rss::workflows::RefreshReport`）。
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct NewsRefreshReport {
    /// 实际新增的新闻条数。
    pub new_articles: usize,
    /// 逐源失败（单源失败隔离，不影响其它源）。
    pub failures: Vec<NewsRefreshFailure>,
}

/// 单个新闻源的抓取失败。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsRefreshFailure {
    pub source: String,
    pub message: String,
}

// ---------------------------------------------------------------------------
// NewsRepositoryPort：News 自己的持久化端口
// ---------------------------------------------------------------------------

/// News 持久化端口（对应 `NewsRepository` 的真实使用面，非完整 API 复制）。
///
/// 实现在 infrastructure（`NewsRepository` → `config/news.db`）；
/// **不与 `RssRepositoryPort` 共享任何方法或类型**（ADR-010）。
pub trait NewsRepositoryPort: Send + Sync {
    fn list_sources(&self) -> Result<Vec<NewsSource>, String>;
    fn source_by_id(&self, source_id: i64) -> Result<Option<NewsSource>, String>;
    fn find_source_id_by_url(&self, url: &str) -> Result<Option<i64>, String>;
    fn insert_source(
        &self,
        name: &str,
        url: &str,
        category: NewsCategory,
        site_url: Option<&str>,
    ) -> Result<i64, String>;
    fn set_source_category(&self, source_id: i64, category: NewsCategory) -> Result<(), String>;
    fn set_source_health(&self, source_id: i64, error: Option<&str>) -> Result<(), String>;
    fn delete_source(&self, source_id: i64) -> Result<(), String>;
    fn has_failed_source(&self) -> Result<bool, String>;

    fn insert_articles(&self, source_id: i64, entries: &[FetchedEntry]) -> Result<usize, String>;
    fn latest(&self, limit: i64) -> Result<Vec<NewsArticle>, String>;
    fn latest_by_category(
        &self,
        category: NewsCategory,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String>;
    fn latest_by_source(&self, source_id: i64, limit: i64) -> Result<Vec<NewsArticle>, String>;
    fn article_by_id(&self, article_id: i64) -> Result<Option<NewsArticle>, String>;
    fn query_articles(
        &self,
        keyword: Option<&str>,
        source_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String>;
    fn starred_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String>;
    fn toggle_star(&self, article_id: i64) -> Result<bool, String>;
    fn mark_read(&self, article_id: i64) -> Result<(), String>;
    fn unread_total(&self) -> Result<i64, String>;

    // ---- AI 评分 / 每日简报（新能力；默认实现让纯读适配器继续编译） ----

    /// 按排序（time/score）取最新；默认实现退化到内存排序，真实存储用 SQL 优化。
    fn latest_sorted(&self, limit: i64, sort: NewsSort) -> Result<Vec<NewsArticle>, String> {
        if sort == NewsSort::Time {
            return self.latest(limit);
        }
        let mut rows = self.query_articles(None, None, i64::MAX)?;
        crate::news::sort::sort_articles(&mut rows, sort);
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn latest_by_category_sorted(
        &self,
        category: NewsCategory,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, String> {
        if sort == NewsSort::Time {
            return self.latest_by_category(category, limit);
        }
        let source_ids: Vec<i64> = self
            .list_sources()?
            .into_iter()
            .filter(|source| source.category == category)
            .map(|source| source.id)
            .collect();
        let mut rows: Vec<NewsArticle> = self
            .query_articles(None, None, i64::MAX)?
            .into_iter()
            .filter(|article| source_ids.contains(&article.source_id))
            .collect();
        crate::news::sort::sort_articles(&mut rows, sort);
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn latest_by_source_sorted(
        &self,
        source_id: i64,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, String> {
        if sort == NewsSort::Time {
            return self.latest_by_source(source_id, limit);
        }
        let mut rows = self.query_articles(None, Some(source_id), i64::MAX)?;
        crate::news::sort::sort_articles(&mut rows, sort);
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn starred_articles_sorted(
        &self,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, String> {
        if sort == NewsSort::Time {
            return self.starred_articles(limit);
        }
        let mut rows = self.starred_articles(i64::MAX)?;
        crate::news::sort::sort_articles(&mut rows, sort);
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    /// 待 AI 分析的增量文章（只取 `analysis_status = pending`）。
    fn pending_analysis_articles(&self, _limit: i64) -> Result<Vec<NewsArticle>, String> {
        Err("news analysis is not supported by this repository".to_string())
    }

    /// 写入成功分析结果。
    fn save_article_analysis(
        &self,
        _article_id: i64,
        _result: &NewsAnalysisResult,
        _analyzed_at: i64,
    ) -> Result<(), String> {
        Err("news analysis is not supported by this repository".to_string())
    }

    /// 标记分析失败（评分字段清空、状态 failed）。
    fn mark_article_analysis_failed(
        &self,
        _article_id: i64,
        _analyzed_at: i64,
    ) -> Result<(), String> {
        Err("news analysis is not supported by this repository".to_string())
    }

    /// 简报候选：`COALESCE(published_at, analyzed_at)` 落在 `[start, end)`。
    fn articles_for_brief(
        &self,
        _start: i64,
        _end: i64,
        _limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        Err("news brief is not supported by this repository".to_string())
    }

    // ---- 主题去重聚合（NewsTopic；默认实现让纯读适配器继续编译） ----

    /// 尚未聚类（`topic_id IS NULL`）的文章，增量聚类用。
    fn unclustered_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        let mut rows: Vec<NewsArticle> = self
            .query_articles(None, None, i64::MAX)?
            .into_iter()
            .filter(|article| article.topic_id.is_none())
            .collect();
        rows.sort_by(|left, right| {
            left.published_at
                .unwrap_or(i64::MIN)
                .cmp(&right.published_at.unwrap_or(i64::MIN))
                .then_with(|| left.id.cmp(&right.id))
        });
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    /// 已有 `topic_id` 的文章（聚类时重建主题成员）。
    fn articles_with_topic(&self) -> Result<Vec<NewsArticle>, String> {
        Ok(self
            .query_articles(None, None, i64::MAX)?
            .into_iter()
            .filter(|article| article.topic_id.is_some())
            .collect())
    }

    /// 创建主题行，返回新 id。
    fn create_topic(&self, _topic: &devtoolbox_core::news::NewsTopic) -> Result<i64, String> {
        Err("news topic clustering is not supported by this repository".to_string())
    }

    /// 更新主题聚合缓存（代表文章 / 组分数 / 成员数 / 来源数 / 最新时间）。
    fn update_topic(&self, _topic: &devtoolbox_core::news::NewsTopic) -> Result<(), String> {
        Err("news topic clustering is not supported by this repository".to_string())
    }

    /// 把文章归入主题（写 `news_articles.topic_id`）。
    fn assign_article_topic(&self, _article_id: i64, _topic_id: i64) -> Result<(), String> {
        Err("news topic clustering is not supported by this repository".to_string())
    }

    /// 全量重聚类前清空主题与文章 `topic_id`。
    fn clear_topics(&self) -> Result<(), String> {
        Err("news topic clustering is not supported by this repository".to_string())
    }

    /// 读取 AI 主题判定缓存（按文章对，结果随主题落库）。
    fn cached_topic_verdict(
        &self,
        _article_id: i64,
        _candidate_id: i64,
    ) -> Result<Option<bool>, String> {
        Ok(None)
    }

    /// 写入 AI 主题判定缓存。
    fn save_topic_verdict(
        &self,
        _topic_id: i64,
        _article_id: i64,
        _candidate_id: i64,
        _same_event: bool,
        _judged_at: i64,
    ) -> Result<(), String> {
        Ok(())
    }

    // ---- 结构化增益块（news_enrichments；默认实现让纯读适配器继续编译） ----

    /// 读取已缓存增益块（按主题键；不存在返回 `None`）。
    fn cached_enrichment(&self, _topic_key: &str) -> Result<Option<NewsEnrichment>, String> {
        Ok(None)
    }

    /// 写入 / 覆盖增益块（`ready` 内容或 `failed` 状态）。
    fn save_enrichment(&self, _enrichment: &NewsEnrichment) -> Result<(), String> {
        Err("news enrichment is not supported by this repository".to_string())
    }
}

// ---------------------------------------------------------------------------
// NewsPort：同步读写面（News 页命令 + Personal AI news.* 工具）
// ---------------------------------------------------------------------------

/// News 能力端口：读 + 本地用户状态往返。**全部同步**（存储短锁语义）。
///
/// 与 `NewsIngestPort` 分离 —— 联网摄取是另一条 async 边界。
pub trait NewsPort: Send + Sync {
    fn sources(&self) -> Result<NewsSourcesView, NewsError>;
    fn latest(&self, limit: i64) -> Result<Vec<NewsArticle>, NewsError>;
    fn search(&self, keyword: &str, limit: i64) -> Result<Vec<NewsArticle>, NewsError>;
    fn by_category(
        &self,
        category: NewsCategory,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, NewsError>;
    fn by_source(&self, source_id: i64, limit: i64) -> Result<Vec<NewsArticle>, NewsError>;
    fn get_article(&self, article_id: i64) -> Result<NewsArticle, NewsError>;
    fn starred(&self, limit: i64) -> Result<Vec<NewsArticle>, NewsError>;
    fn toggle_star(&self, article_id: i64) -> Result<bool, NewsError>;
    fn mark_read(&self, article_id: i64) -> Result<(), NewsError>;
    fn remove_source(&self, source_id: i64) -> Result<(), NewsError>;
    fn set_category(&self, source_id: i64, category: NewsCategory) -> Result<(), NewsError>;
}

// ---------------------------------------------------------------------------
// NewsIngestPort：联网摄取（抓取共享，落库是 News 的）
// ---------------------------------------------------------------------------

/// News 摄取端口（async）。
///
/// `Send`：底层 `FeedFetcherPort::fetch_feed` 显式 `+ Send`，
/// 因此可被 Tauri 命令与 `ToolExecutor::execute` 消费。
#[async_trait::async_trait]
pub trait NewsIngestPort: Send + Sync {
    /// 立即刷新全部新闻源（并发抓取 + 逐源落库 + 单源失败隔离）。
    async fn refresh(&self) -> Result<NewsRefreshReport, NewsError>;

    /// 添加新闻源：抓取取标题 → 落 `news_sources`（URL 冲突报错）。
    ///
    /// 这是 **News 侧的添加**，与 `rss::commit_new_feed` 各走各的存储。
    async fn add_source(&self, url: &str, category: NewsCategory) -> Result<NewsSource, NewsError>;
}
