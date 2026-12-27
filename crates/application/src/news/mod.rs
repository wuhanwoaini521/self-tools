//! News 领域用例层（V12 / ADR-010：**News 是独立 bounded context**）。
//!
//! ```text
//! NewsService（同步读写）── NewsRepositoryPort ──→ NewsRepository(config/news.db)
//!        │
//! NewsIngestService（联网）─ crate::feed::fetch_many（共享抓取骨架）
//! ```
//!
//! - **不依赖 `crate::rss`**：不读 `RssRepositoryPort`、不复用
//!   `rss::workflows` 的 DTO/报告；
//! - **共享基础设施**：抓取骨架 `crate::feed::fetch_many` +
//!   `core::feed::{FetchedFeed, FetchedEntry}` 归一契约 + `feed_fetcher`；
//! - 消费面：桌面 `news_*` 命令、Personal AI `news.*` 工具、MCP。

pub mod analysis;
pub mod brief;
pub mod cluster;
pub mod enrichment;
pub mod ports;
pub mod rubric;
pub mod service;
pub mod sort;
pub mod topic;

pub use analysis::{
    NewsAnalysisConfig, NewsAnalysisLlmPort, NewsAnalysisReport, NewsAnalysisResult,
    NewsAnalysisRunStatus, NewsAnalysisService, parse_analysis_response,
};
pub use brief::{BriefConfig, BriefItem, BriefSection, NewsBrief, select_brief};
pub use cluster::{NewsClusterConfig, NewsClusterReport, NewsClusteringService};
pub use devtoolbox_core::news::{
    NewsAnalysisStatus, NewsArticle, NewsCategory, NewsEnrichment, NewsEnrichmentStatus, NewsSort,
    NewsSource, NewsSourceType, NewsTopic, RecommendedSource, recommended_sources,
};
pub use enrichment::{
    NewsEnrichBriefReport, NewsEnrichBriefStatus, NewsEnrichmentConfig, NewsEnrichmentContent,
    NewsEnrichmentOutcome, NewsEnrichmentRunStatus, NewsEnrichmentService, topic_enrichment_key,
};
pub use ports::{
    NewsError, NewsErrorKind, NewsIngestPort, NewsPort, NewsRefreshFailure, NewsRefreshReport,
    NewsRepositoryPort, NewsSourceHealth, NewsSourcesView,
};
pub use rubric::{NewsRubricStore, default_rubric};
pub use service::{NewsIngestService, NewsService};
pub use topic::{
    TopicPairMatch, TopicSimilarityTier, article_similarity, build_topic, group_articles_by_topic,
    match_articles, normalize_title, normalize_url, sort_topics, title_similarity,
    within_time_window,
};

#[cfg(test)]
mod tests;
