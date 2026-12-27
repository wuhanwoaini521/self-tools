//! News 用例服务（ADR-010：独立 bounded context）。
//!
//! 两个服务：
//! - [`NewsService`] —— 同步读写（News 页命令 + Personal AI `news.*` 工具），
//!   只依赖 [`NewsRepositoryPort`]，**零 `crate::rss` 引用**；
//! - [`NewsIngestService`] —— 联网摄取：抓取骨架走共享
//!   [`crate::feed::fetch_many`]，落库语义写 `news.db`。
//!
//! `recommended_sources()` 目录在 `devtoolbox_core::news`（seed 与推荐区
//! 的唯一来源）。

use std::sync::Arc;

use devtoolbox_core::feed::FetchedFeed;
use devtoolbox_core::news::{NewsArticle, NewsCategory, NewsSort, NewsSource, NewsTopic};

use crate::feed::FeedFetcherPort;
use crate::news::analysis::NewsAnalysisService;
use crate::news::brief::{BriefConfig, NewsBrief, resolve_brief_date, select_brief};
use crate::news::cluster::NewsClusteringService;
use crate::news::ports::{
    NewsError, NewsIngestPort, NewsPort, NewsRefreshFailure, NewsRefreshReport, NewsRepositoryPort,
    NewsSourceHealth, NewsSourcesView,
};
use crate::news::topic::{group_articles_by_topic, sort_topics};
use crate::time::now_unix;

/// 关键词 / 分类查询的 limit 上限（防模型或前端传 1e9）。
const MAX_LIMIT: i64 = 200;

fn clamp(limit: i64) -> i64 {
    if limit <= 0 {
        return 1;
    }
    limit.clamp(1, MAX_LIMIT)
}

fn store_failure(message: String) -> NewsError {
    NewsError::Store(message)
}

// ---------------------------------------------------------------------------
// NewsService：同步读写
// ---------------------------------------------------------------------------

/// News 读写服务（News 页 + `news.*` 工具共用）。
pub struct NewsService {
    repository: Arc<dyn NewsRepositoryPort>,
}

impl NewsService {
    #[must_use]
    pub fn new(repository: Arc<dyn NewsRepositoryPort>) -> Self {
        Self { repository }
    }

    fn ensure_source(&self, source_id: i64) -> Result<(), NewsError> {
        self.repository
            .source_by_id(source_id)
            .map_err(store_failure)?
            .map(|_| ())
            .ok_or(NewsError::SourceNotFound(source_id))
    }

    /// 按排序取最新（`sort=time|score`）。
    pub fn latest_sorted(&self, limit: i64, sort: NewsSort) -> Result<Vec<NewsArticle>, NewsError> {
        self.repository
            .latest_sorted(clamp(limit), sort)
            .map_err(store_failure)
    }

    /// 按分类 + 排序取最新。
    pub fn by_category_sorted(
        &self,
        category: NewsCategory,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, NewsError> {
        self.repository
            .latest_by_category_sorted(category, clamp(limit), sort)
            .map_err(store_failure)
    }

    /// 按源 + 排序取最新（未知源受控失败）。
    pub fn by_source_sorted(
        &self,
        source_id: i64,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, NewsError> {
        self.ensure_source(source_id)?;
        self.repository
            .latest_by_source_sorted(source_id, clamp(limit), sort)
            .map_err(store_failure)
    }

    /// 收藏列表 + 排序。
    pub fn starred_sorted(
        &self,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, NewsError> {
        self.repository
            .starred_articles_sorted(clamp(limit), sort)
            .map_err(store_failure)
    }

    /// 主题组头条（scope=all）：组内代表文章最高分/最新，sort=time 按组内最新时间。
    pub fn latest_topics(&self, limit: i64, sort: NewsSort) -> Result<Vec<NewsTopic>, NewsError> {
        let articles = self
            .repository
            .query_articles(None, None, i64::MAX)
            .map_err(store_failure)?;
        let mut topics = group_articles_by_topic(articles);
        sort_topics(&mut topics, sort);
        topics.truncate(clamp(limit) as usize);
        Ok(topics)
    }

    /// 主题组头条（按分类）。
    pub fn by_category_topics(
        &self,
        category: NewsCategory,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsTopic>, NewsError> {
        let source_ids: Vec<i64> = self
            .repository
            .list_sources()
            .map_err(store_failure)?
            .into_iter()
            .filter(|source| source.category == category)
            .map(|source| source.id)
            .collect();
        let articles: Vec<NewsArticle> = self
            .repository
            .query_articles(None, None, i64::MAX)
            .map_err(store_failure)?
            .into_iter()
            .filter(|article| source_ids.contains(&article.source_id))
            .collect();
        let mut topics = group_articles_by_topic(articles);
        sort_topics(&mut topics, sort);
        topics.truncate(clamp(limit) as usize);
        Ok(topics)
    }

    /// 主题组头条（按源；未知源受控失败）。
    pub fn by_source_topics(
        &self,
        source_id: i64,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsTopic>, NewsError> {
        self.ensure_source(source_id)?;
        let articles: Vec<NewsArticle> = self
            .repository
            .query_articles(None, None, i64::MAX)
            .map_err(store_failure)?
            .into_iter()
            .filter(|article| article.source_id == source_id)
            .collect();
        let mut topics = group_articles_by_topic(articles);
        sort_topics(&mut topics, sort);
        topics.truncate(clamp(limit) as usize);
        Ok(topics)
    }

    /// 主题组头条（收藏范围）。
    pub fn starred_topics(&self, limit: i64, sort: NewsSort) -> Result<Vec<NewsTopic>, NewsError> {
        let articles: Vec<NewsArticle> = self
            .repository
            .query_articles(None, None, i64::MAX)
            .map_err(store_failure)?
            .into_iter()
            .filter(|article| article.starred)
            .collect();
        let mut topics = group_articles_by_topic(articles);
        sort_topics(&mut topics, sort);
        topics.truncate(clamp(limit) as usize);
        Ok(topics)
    }

    /// 每日简报：按 UTC 日期选分类 Top（默认今天；支持回看历史日期）。
    ///
    /// 日期口径见 `news::brief`：`published_at` 为主，缺失回退 `analyzed_at`。
    pub fn brief(&self, date: Option<&str>) -> Result<NewsBrief, NewsError> {
        let now = now_unix();
        let (date, start, end) = resolve_brief_date(date, now).map_err(NewsError::InvalidDate)?;
        let articles = self
            .repository
            .articles_for_brief(start, end, crate::news::brief::BRIEF_CANDIDATE_LIMIT)
            .map_err(store_failure)?;
        let sources = self.repository.list_sources().map_err(store_failure)?;
        let categories: std::collections::HashMap<i64, NewsCategory> = sources
            .into_iter()
            .map(|source| (source.id, source.category))
            .collect();
        let candidates: Vec<(NewsCategory, NewsTopic)> = group_articles_by_topic(articles)
            .into_iter()
            .filter_map(|topic| {
                // 分类取代表文章所属新闻源的分类；同事件只占一席。
                categories
                    .get(&topic.representative.source_id)
                    .copied()
                    .map(|category| (category, topic))
            })
            .collect();
        let config = BriefConfig::default();
        let selection = select_brief(candidates, &config);
        Ok(NewsBrief {
            date,
            generated_at: now,
            threshold: config.threshold,
            total_limit: config.total_limit,
            per_category_limit: config.per_category_limit,
            relaxed: selection.relaxed,
            total: selection.total,
            sections: selection.sections,
        })
    }
}

impl NewsPort for NewsService {
    fn sources(&self) -> Result<NewsSourcesView, NewsError> {
        let sources = self.repository.list_sources().map_err(store_failure)?;
        // 「降级」的口径扩大了：过去只看有没有 `last_error`，于是人民网这种
        // **不报错但半年没更新**的源会被算成「一切正常」，用户只看到
        // 「今日新闻怎么都是旧闻」。现在把停更 / 已停用都算进来。
        let health = if sources.iter().any(|source| source.health.needs_attention()) {
            NewsSourceHealth::Degraded
        } else {
            NewsSourceHealth::Healthy
        };
        Ok(NewsSourcesView { sources, health })
    }

    /// 今日最新（跨源，发布时间倒序）。
    fn latest(&self, limit: i64) -> Result<Vec<NewsArticle>, NewsError> {
        self.repository.latest(clamp(limit)).map_err(store_failure)
    }

    /// 关键词检索（空关键词是参数错误，不是空结果）。
    fn search(&self, keyword: &str, limit: i64) -> Result<Vec<NewsArticle>, NewsError> {
        let keyword = keyword.trim();
        if keyword.is_empty() {
            return Err(NewsError::Store("news search keyword is empty".into()));
        }
        self.repository
            .query_articles(Some(keyword), None, clamp(limit))
            .map_err(store_failure)
    }

    /// 按分类取最新（`news.by_category`）。
    fn by_category(
        &self,
        category: NewsCategory,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, NewsError> {
        self.repository
            .latest_by_category(category, clamp(limit))
            .map_err(store_failure)
    }

    /// 按源取最新（`news.by_source`；未知源受控失败）。
    fn by_source(&self, source_id: i64, limit: i64) -> Result<Vec<NewsArticle>, NewsError> {
        self.ensure_source(source_id)?;
        self.repository
            .latest_by_source(source_id, clamp(limit))
            .map_err(store_failure)
    }

    /// 单条新闻（`news.get_article`）。
    fn get_article(&self, article_id: i64) -> Result<NewsArticle, NewsError> {
        self.repository
            .article_by_id(article_id)
            .map_err(store_failure)?
            .ok_or(NewsError::ArticleNotFound(article_id))
    }

    /// 稍后读列表。
    fn starred(&self, limit: i64) -> Result<Vec<NewsArticle>, NewsError> {
        self.repository
            .starred_articles(clamp(limit))
            .map_err(store_failure)
    }

    fn toggle_star(&self, article_id: i64) -> Result<bool, NewsError> {
        self.repository
            .toggle_star(article_id)
            .map_err(store_failure)
    }

    fn mark_read(&self, article_id: i64) -> Result<(), NewsError> {
        self.repository.mark_read(article_id).map_err(store_failure)
    }

    fn remove_source(&self, source_id: i64) -> Result<(), NewsError> {
        self.ensure_source(source_id)?;
        self.repository
            .delete_source(source_id)
            .map_err(store_failure)
    }

    fn set_category(&self, source_id: i64, category: NewsCategory) -> Result<(), NewsError> {
        self.ensure_source(source_id)?;
        self.repository
            .set_source_category(source_id, category)
            .map_err(store_failure)
    }
}

// ---------------------------------------------------------------------------
// NewsIngestService：联网摄取
// ---------------------------------------------------------------------------

/// News 摄取服务：`NewsService` + 抓取能力（抓取共享，落库是 News 的）。
///
/// `F` 为具体抓取实现（`FeedFetcherPort` 是 RPITIT，非 dyn-compatible）。
pub struct NewsIngestService<F: FeedFetcherPort> {
    service: Arc<NewsService>,
    fetcher: F,
    /// 抓取入库后的异步 AI 评分触发（未装配时保持纯抓取，不阻塞刷新）。
    analysis: Option<Arc<NewsAnalysisService>>,
    /// 抓取入库后串在评分之后的主题聚类触发。
    cluster: Option<Arc<NewsClusteringService>>,
}

impl<F: FeedFetcherPort> NewsIngestService<F> {
    #[must_use]
    pub fn new(service: Arc<NewsService>, fetcher: F) -> Self {
        Self {
            service,
            fetcher,
            analysis: None,
            cluster: None,
        }
    }

    /// 装配 ingest 后的后台评分（AppCore 组合根使用）。
    #[must_use]
    pub fn with_analysis(mut self, analysis: Arc<NewsAnalysisService>) -> Self {
        self.analysis = Some(analysis);
        self
    }

    /// 装配 ingest 后的主题聚类（评分完成之后自动触发）。
    #[must_use]
    pub fn with_cluster(mut self, cluster: Arc<NewsClusteringService>) -> Self {
        self.cluster = Some(cluster);
        self
    }

    /// 有新增文章时，异步触发增量评分（若已配置）并在其后自动触发主题聚类
    /// （不阻塞/不影响抓取结果）。
    fn trigger_background_analysis(&self, new_articles: usize) {
        if new_articles == 0 {
            return;
        }
        let analysis = self
            .analysis
            .as_ref()
            .filter(|analysis| analysis.is_configured())
            .map(Arc::clone);
        let cluster = self.cluster.as_ref().map(Arc::clone);
        if analysis.is_none() && cluster.is_none() {
            return;
        }
        tokio::spawn(async move {
            if let Some(analysis) = analysis {
                match analysis.analyze_pending(None).await {
                    Ok(report) if report.failed > 0 => {
                        eprintln!(
                            "[news] background analysis: analyzed={} failed={}",
                            report.analyzed, report.failed
                        );
                    }
                    Ok(_) => {}
                    Err(error) => eprintln!("[news] background analysis failed: {error}"),
                }
            }
            if let Some(cluster) = cluster {
                match cluster.cluster_pending(false).await {
                    Ok(report) if report.processed > 0 => {
                        eprintln!(
                            "[news] background clustering: processed={} new_topics={} joined={} ai={} degraded={}",
                            report.processed,
                            report.created_topics,
                            report.joined_topics,
                            report.ai_judged,
                            report.ai_degraded
                        );
                    }
                    Ok(_) => {}
                    Err(error) => eprintln!("[news] background clustering failed: {error}"),
                }
            }
        });
    }

    /// 按 URL 归一化判断（`validate` 交给调用方；这里只做 scheme 检查，
    /// 与 `rss::validate_feed_url` 同一规则但属于 News 自己的校验）。
    ///
    /// 结构化源按 URL 约定识别（见 `NewsSourceType::detect_from_url`）：
    /// GitHub Release 用 `https://github.com/<owner>/<repo>/releases`；
    /// HN canonical 是 `https://news.ycombinator.com/`，同时兼容 `hn://top` 别名。
    /// `add_source` 无需额外参数，存储层按该 URL 约定写入 `source_type`。
    fn normalize_url(url: &str) -> Result<String, NewsError> {
        let trimmed = url.trim();
        if trimmed.starts_with("http://")
            || trimmed.starts_with("https://")
            || trimmed.eq_ignore_ascii_case("hn://top")
        {
            Ok(trimmed.to_string())
        } else {
            Err(NewsError::Store(format!(
                "news source url is invalid: {trimmed}"
            )))
        }
    }
}

#[async_trait::async_trait]
impl<F: FeedFetcherPort> NewsIngestPort for NewsIngestService<F> {
    async fn refresh(&self) -> Result<NewsRefreshReport, NewsError> {
        let sources = self
            .service
            .repository
            .list_sources()
            .map_err(store_failure)?;
        if sources.is_empty() {
            return Ok(NewsRefreshReport::default());
        }

        // 抓取阶段：共享并发骨架（ADR-010：抓取是基础设施）。
        let urls: Vec<String> = sources.iter().map(|source| source.url.clone()).collect();
        let results = crate::feed::fetch_many(&urls, &self.fetcher).await;

        // 落库阶段：逐源写 news.db，单源失败只记 `last_error`，不中断其它源。
        let mut report = NewsRefreshReport::default();
        for (source, (_url, result)) in sources.into_iter().zip(results) {
            match result {
                Ok(fetched) => {
                    let inserted = self
                        .service
                        .repository
                        .insert_articles(source.id, &fetched.entries)
                        .map_err(store_failure)?;
                    report.new_articles += inserted;
                    self.service
                        .repository
                        .set_source_health(source.id, None)
                        .map_err(store_failure)?;
                }
                Err(error) => {
                    report.failures.push(NewsRefreshFailure {
                        source: source.name,
                        message: error.message.clone(),
                    });
                    self.service
                        .repository
                        .set_source_health(source.id, Some(&error.message))
                        .map_err(store_failure)?;
                }
            }
        }
        self.trigger_background_analysis(report.new_articles);
        Ok(report)
    }

    async fn add_source(&self, url: &str, category: NewsCategory) -> Result<NewsSource, NewsError> {
        let normalized = Self::normalize_url(url)?;
        if self
            .service
            .repository
            .find_source_id_by_url(&normalized)
            .map_err(store_failure)?
            .is_some()
        {
            return Err(NewsError::Store(format!(
                "news source already added: {normalized}"
            )));
        }

        // 抓取阶段（可跨 await）→ 落库阶段（同步短锁），与 rss 用例同构。
        let fetched: FetchedFeed = self
            .fetcher
            .fetch_feed(&normalized)
            .await
            .map_err(|error| NewsError::Fetch(format!("{}: {error}", error.kind_label())))?;
        let source_id = self
            .service
            .repository
            .insert_source(
                &fetched.title,
                &normalized,
                category,
                fetched.site_url.as_deref(),
            )
            .map_err(store_failure)?;
        let inserted = self
            .service
            .repository
            .insert_articles(source_id, &fetched.entries)
            .map_err(store_failure)?;
        self.service
            .repository
            .set_source_health(source_id, None)
            .map_err(store_failure)?;

        let source = self
            .service
            .repository
            .source_by_id(source_id)
            .map_err(store_failure)?
            .ok_or_else(|| NewsError::Store("news source missing after insert".into()))?;
        self.trigger_background_analysis(inserted);
        Ok(source)
    }
}
