//! News 用例测试（ADR-010：Fake repository + 脚本化抓取器，无 SQLite / 无网络）。
//!
//! 覆盖：空库降级 / latest 排序与限量 / 搜索命中与空关键词 / 分类与源过滤 /
//! 未知源受控失败 / 收藏与已读 / 未知源删除与改分类 / refresh 单源失败隔离 /
//! add_source 判重 / 推荐源目录质量 + **不自动订阅**。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use devtoolbox_core::feed::{FetchedEntry, FetchedFeed};
use devtoolbox_core::news::{NewsArticle, NewsCategory, NewsSort, NewsSource, NewsSourceType};

use crate::feed::{FeedFetchError, FeedFetchErrorKind, FeedFetcherPort};
use crate::news::ports::{
    NewsError, NewsIngestPort, NewsPort, NewsRepositoryPort, NewsSourceHealth,
};
use crate::news::{NewsIngestService, NewsService};

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/// 内存版 News 持久化端口（行为对齐 `NewsRepository`：URL 唯一、guid 去重）。
#[derive(Default)]
struct FakeNewsStore {
    sources: Vec<NewsSource>,
    articles: Vec<NewsArticle>,
    topics: HashMap<i64, devtoolbox_core::news::NewsTopic>,
    verdicts: HashMap<(i64, i64), bool>,
    enrichments: HashMap<String, devtoolbox_core::news::NewsEnrichment>,
    next_source_id: i64,
    next_article_id: i64,
    next_topic_id: i64,
}

impl FakeNewsStore {
    fn new() -> Self {
        Self {
            next_source_id: 1,
            next_article_id: 1,
            next_topic_id: 1,
            ..Self::default()
        }
    }
}

impl NewsRepositoryPort for FakeNewsStore {
    fn list_sources(&self) -> Result<Vec<NewsSource>, String> {
        let mut sources = self.sources.clone();
        for source in sources.iter_mut() {
            source.unread_count = self
                .articles
                .iter()
                .filter(|article| article.source_id == source.id && !article.is_read)
                .count() as i64;
        }
        Ok(sources)
    }

    fn source_by_id(&self, source_id: i64) -> Result<Option<NewsSource>, String> {
        Ok(self
            .sources
            .iter()
            .find(|source| source.id == source_id)
            .cloned())
    }

    fn find_source_id_by_url(&self, url: &str) -> Result<Option<i64>, String> {
        Ok(self
            .sources
            .iter()
            .find(|source| source.url == url)
            .map(|source| source.id))
    }

    fn insert_source(
        &self,
        _name: &str,
        _url: &str,
        _category: NewsCategory,
        _site_url: Option<&str>,
    ) -> Result<i64, String> {
        unreachable!("insert_source 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn set_source_category(&self, _source_id: i64, _category: NewsCategory) -> Result<(), String> {
        unreachable!("set_source_category 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn set_source_health(&self, _source_id: i64, _error: Option<&str>) -> Result<(), String> {
        unreachable!("set_source_health 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn delete_source(&self, _source_id: i64) -> Result<(), String> {
        unreachable!("delete_source 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn has_failed_source(&self) -> Result<bool, String> {
        Ok(self
            .sources
            .iter()
            .any(|source| source.last_error.is_some()))
    }

    fn insert_articles(&self, _source_id: i64, _entries: &[FetchedEntry]) -> Result<usize, String> {
        unreachable!("insert_articles 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn latest(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        let mut rows = self.articles.clone();
        rows.sort_by(|a, b| {
            b.published_at
                .unwrap_or(i64::MIN)
                .cmp(&a.published_at.unwrap_or(i64::MIN))
                .then(b.id.cmp(&a.id))
        });
        Ok(rows.into_iter().take(limit as usize).collect())
    }

    fn latest_by_category(
        &self,
        category: NewsCategory,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        let ids: Vec<i64> = self
            .sources
            .iter()
            .filter(|source| source.category == category)
            .map(|source| source.id)
            .collect();
        let mut rows: Vec<NewsArticle> = self
            .latest(i64::MAX)?
            .into_iter()
            .filter(|article| ids.contains(&article.source_id))
            .collect();
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn latest_by_source(&self, source_id: i64, limit: i64) -> Result<Vec<NewsArticle>, String> {
        let mut rows: Vec<NewsArticle> = self
            .latest(i64::MAX)?
            .into_iter()
            .filter(|article| article.source_id == source_id)
            .collect();
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn article_by_id(&self, article_id: i64) -> Result<Option<NewsArticle>, String> {
        Ok(self
            .articles
            .iter()
            .find(|article| article.id == article_id)
            .cloned())
    }

    fn query_articles(
        &self,
        keyword: Option<&str>,
        source_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        let needle = keyword.map(|value| value.trim().to_lowercase());
        let mut rows: Vec<NewsArticle> = self
            .latest(i64::MAX)?
            .into_iter()
            .filter(|article| source_id.is_none_or(|id| article.source_id == id))
            .filter(|article| {
                let Some(needle) = needle.as_ref() else {
                    return true;
                };
                if needle.is_empty() {
                    return true;
                }
                let haystack = format!(
                    "{} {} {}",
                    article.title,
                    article.author.as_deref().unwrap_or_default(),
                    article.summary.as_deref().unwrap_or_default()
                )
                .to_lowercase();
                haystack.contains(needle)
            })
            .collect();
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn starred_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        let mut rows: Vec<NewsArticle> = self
            .latest(i64::MAX)?
            .into_iter()
            .filter(|article| article.starred)
            .collect();
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn toggle_star(&self, _article_id: i64) -> Result<bool, String> {
        unreachable!("toggle_star 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn mark_read(&self, _article_id: i64) -> Result<(), String> {
        unreachable!("mark_read 只经 &mut 路径；见 FakeNewsStoreMut")
    }

    fn unread_total(&self) -> Result<i64, String> {
        Ok(self
            .articles
            .iter()
            .filter(|article| !article.is_read)
            .count() as i64)
    }
}

// `RssRepositoryPort` 的 Fake 模式（`Arc<Mutex<State>>`）：写方法也走同一状态，
// 这里统一为 Mutex 包装的结构体，读写共用。
struct FakeNewsRepository(std::sync::Mutex<FakeNewsStore>);

impl FakeNewsRepository {
    fn new() -> Self {
        Self(std::sync::Mutex::new(FakeNewsStore::new()))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, FakeNewsStore> {
        self.0.lock().expect("fake news store poisoned")
    }

    /// 种一个新闻源（测试用）。
    fn seed_source(&self, name: &str, url: &str, category: NewsCategory) -> i64 {
        let mut state = self.lock();
        let id = state.next_source_id;
        state.next_source_id += 1;
        state.sources.push(NewsSource {
            id,
            name: name.to_string(),
            url: url.to_string(),
            source_type: NewsSourceType::Rss,
            category,
            site_url: None,
            last_updated: None,
            last_error: None,
            unread_count: 0,
            health: devtoolbox_core::news::SourceHealth::Ok,
            latest_article_at: None,
            disabled_reason: None,
        });
        id
    }

    /// 种几篇文章（测试用）。
    fn seed_articles(&self, source_id: i64, entries: &[FetchedEntry]) -> usize {
        let mut state = self.lock();
        let source_name = state
            .sources
            .iter()
            .find(|source| source.id == source_id)
            .map(|source| source.name.clone())
            .unwrap_or_default();
        let mut inserted = 0;
        for entry in entries {
            if state
                .articles
                .iter()
                .any(|article| article.source_id == source_id && article.guid == entry.guid)
            {
                continue;
            }
            let id = state.next_article_id;
            state.next_article_id += 1;
            state.articles.push(NewsArticle {
                id,
                source_id,
                source_name: source_name.clone(),
                guid: entry.guid.clone(),
                url: entry.url.clone(),
                title: entry.title.clone(),
                author: entry.author.clone(),
                image_url: entry.image_url.clone(),
                published_at: entry.published_at,
                summary: entry.summary.clone(),
                is_read: false,
                starred: false,
                score: None,
                reason: None,
                one_liner: None,
                tags: Vec::new(),
                analyzed_at: None,
                analysis_status: devtoolbox_core::news::NewsAnalysisStatus::Pending,
                topic_id: None,
            });
            inserted += 1;
        }
        inserted
    }
}

impl NewsRepositoryPort for FakeNewsRepository {
    fn list_sources(&self) -> Result<Vec<NewsSource>, String> {
        self.lock().list_sources()
    }
    fn source_by_id(&self, source_id: i64) -> Result<Option<NewsSource>, String> {
        self.lock().source_by_id(source_id)
    }
    fn find_source_id_by_url(&self, url: &str) -> Result<Option<i64>, String> {
        self.lock().find_source_id_by_url(url)
    }
    fn insert_source(
        &self,
        name: &str,
        url: &str,
        category: NewsCategory,
        site_url: Option<&str>,
    ) -> Result<i64, String> {
        let mut state = self.lock();
        if state.sources.iter().any(|source| source.url == url) {
            return Err(format!("news source already exists: {url}"));
        }
        let id = state.next_source_id;
        state.next_source_id += 1;
        state.sources.push(NewsSource {
            id,
            name: name.to_string(),
            url: url.to_string(),
            source_type: NewsSourceType::Rss,
            category,
            site_url: site_url.map(str::to_string),
            last_updated: None,
            last_error: None,
            unread_count: 0,
            health: devtoolbox_core::news::SourceHealth::Ok,
            latest_article_at: None,
            disabled_reason: None,
        });
        Ok(id)
    }
    fn set_source_category(&self, source_id: i64, category: NewsCategory) -> Result<(), String> {
        let mut state = self.lock();
        let source = state
            .sources
            .iter_mut()
            .find(|source| source.id == source_id)
            .ok_or_else(|| format!("news source {source_id} not found"))?;
        source.category = category;
        Ok(())
    }
    fn set_source_health(&self, source_id: i64, error: Option<&str>) -> Result<(), String> {
        let mut state = self.lock();
        let source = state
            .sources
            .iter_mut()
            .find(|source| source.id == source_id)
            .ok_or_else(|| format!("news source {source_id} not found"))?;
        source.last_error = error.map(str::to_string);
        source.last_updated = Some(1_800_000_000);
        Ok(())
    }
    fn delete_source(&self, source_id: i64) -> Result<(), String> {
        let mut state = self.lock();
        if !state.sources.iter().any(|source| source.id == source_id) {
            return Err(format!("news source {source_id} not found"));
        }
        state.sources.retain(|source| source.id != source_id);
        state
            .articles
            .retain(|article| article.source_id != source_id);
        Ok(())
    }
    fn has_failed_source(&self) -> Result<bool, String> {
        self.lock().has_failed_source()
    }
    fn insert_articles(&self, source_id: i64, entries: &[FetchedEntry]) -> Result<usize, String> {
        Ok(self.seed_articles(source_id, entries))
    }
    fn latest(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock().latest(limit)
    }
    fn latest_by_category(
        &self,
        category: NewsCategory,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock().latest_by_category(category, limit)
    }
    fn latest_by_source(&self, source_id: i64, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock().latest_by_source(source_id, limit)
    }
    fn article_by_id(&self, article_id: i64) -> Result<Option<NewsArticle>, String> {
        self.lock().article_by_id(article_id)
    }
    fn query_articles(
        &self,
        keyword: Option<&str>,
        source_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock().query_articles(keyword, source_id, limit)
    }
    fn starred_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock().starred_articles(limit)
    }
    fn toggle_star(&self, article_id: i64) -> Result<bool, String> {
        let mut state = self.lock();
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.id == article_id)
            .ok_or_else(|| format!("news article {article_id} not found"))?;
        article.starred = !article.starred;
        Ok(article.starred)
    }
    fn mark_read(&self, article_id: i64) -> Result<(), String> {
        let mut state = self.lock();
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.id == article_id)
            .ok_or_else(|| format!("news article {article_id} not found"))?;
        article.is_read = true;
        Ok(())
    }
    fn unread_total(&self) -> Result<i64, String> {
        self.lock().unread_total()
    }

    fn pending_analysis_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        let state = self.lock();
        let mut rows: Vec<NewsArticle> = state
            .articles
            .iter()
            .filter(|article| {
                article.analysis_status == devtoolbox_core::news::NewsAnalysisStatus::Pending
            })
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            b.published_at
                .unwrap_or(i64::MIN)
                .cmp(&a.published_at.unwrap_or(i64::MIN))
                .then(b.id.cmp(&a.id))
        });
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn save_article_analysis(
        &self,
        article_id: i64,
        result: &crate::news::analysis::NewsAnalysisResult,
        analyzed_at: i64,
    ) -> Result<(), String> {
        let mut state = self.lock();
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.id == article_id)
            .ok_or_else(|| format!("news article {article_id} not found"))?;
        article.score = Some(result.score);
        article.reason = Some(result.reason.clone());
        article.one_liner = Some(result.one_liner.clone());
        article.tags = result.tags.clone();
        article.analyzed_at = Some(analyzed_at);
        article.analysis_status = devtoolbox_core::news::NewsAnalysisStatus::Analyzed;
        Ok(())
    }

    fn mark_article_analysis_failed(
        &self,
        article_id: i64,
        analyzed_at: i64,
    ) -> Result<(), String> {
        let mut state = self.lock();
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.id == article_id)
            .ok_or_else(|| format!("news article {article_id} not found"))?;
        article.score = None;
        article.reason = None;
        article.one_liner = None;
        article.tags.clear();
        article.analyzed_at = Some(analyzed_at);
        article.analysis_status = devtoolbox_core::news::NewsAnalysisStatus::Failed;
        Ok(())
    }

    fn articles_for_brief(
        &self,
        start: i64,
        end: i64,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        let state = self.lock();
        let mut rows: Vec<NewsArticle> = state
            .articles
            .iter()
            .filter(|article| {
                article
                    .published_at
                    .or(article.analyzed_at)
                    .is_some_and(|at| at >= start && at < end)
            })
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            b.published_at
                .unwrap_or(i64::MIN)
                .cmp(&a.published_at.unwrap_or(i64::MIN))
                .then(b.id.cmp(&a.id))
        });
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    fn unclustered_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        let state = self.lock();
        let mut rows: Vec<NewsArticle> = state
            .articles
            .iter()
            .filter(|article| article.topic_id.is_none())
            .cloned()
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

    fn articles_with_topic(&self) -> Result<Vec<NewsArticle>, String> {
        Ok(self
            .lock()
            .articles
            .iter()
            .filter(|article| article.topic_id.is_some())
            .cloned()
            .collect())
    }

    fn create_topic(&self, topic: &devtoolbox_core::news::NewsTopic) -> Result<i64, String> {
        let mut state = self.lock();
        let id = state.next_topic_id;
        state.next_topic_id += 1;
        let mut stored = topic.clone();
        stored.id = id;
        state.topics.insert(id, stored);
        Ok(id)
    }

    fn update_topic(&self, topic: &devtoolbox_core::news::NewsTopic) -> Result<(), String> {
        self.lock().topics.insert(topic.id, topic.clone());
        Ok(())
    }

    fn assign_article_topic(&self, article_id: i64, topic_id: i64) -> Result<(), String> {
        let mut state = self.lock();
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.id == article_id)
            .ok_or_else(|| format!("news article {article_id} not found"))?;
        article.topic_id = Some(topic_id);
        Ok(())
    }

    fn clear_topics(&self) -> Result<(), String> {
        let mut state = self.lock();
        for article in &mut state.articles {
            article.topic_id = None;
        }
        state.topics.clear();
        Ok(())
    }

    fn cached_topic_verdict(
        &self,
        article_id: i64,
        candidate_id: i64,
    ) -> Result<Option<bool>, String> {
        let key = if article_id <= candidate_id {
            (article_id, candidate_id)
        } else {
            (candidate_id, article_id)
        };
        Ok(self.lock().verdicts.get(&key).copied())
    }

    fn save_topic_verdict(
        &self,
        _topic_id: i64,
        article_id: i64,
        candidate_id: i64,
        same_event: bool,
        _judged_at: i64,
    ) -> Result<(), String> {
        let key = if article_id <= candidate_id {
            (article_id, candidate_id)
        } else {
            (candidate_id, article_id)
        };
        self.lock().verdicts.insert(key, same_event);
        Ok(())
    }

    fn cached_enrichment(
        &self,
        topic_key: &str,
    ) -> Result<Option<devtoolbox_core::news::NewsEnrichment>, String> {
        Ok(self.lock().enrichments.get(topic_key).cloned())
    }

    fn save_enrichment(
        &self,
        enrichment: &devtoolbox_core::news::NewsEnrichment,
    ) -> Result<(), String> {
        self.lock()
            .enrichments
            .insert(enrichment.topic_key.clone(), enrichment.clone());
        Ok(())
    }
}

/// 脚本化抓取器：按 URL 返回预设结果；未配置的 URL 默认失败。
struct ScriptedFetcher {
    results: Mutex<HashMap<String, Result<FetchedFeed, FeedFetchError>>>,
}

impl ScriptedFetcher {
    fn new(results: Vec<(&str, Result<FetchedFeed, FeedFetchError>)>) -> Self {
        Self {
            results: Mutex::new(
                results
                    .into_iter()
                    .map(|(url, result)| (url.to_string(), result))
                    .collect(),
            ),
        }
    }
}

impl FeedFetcherPort for ScriptedFetcher {
    #[allow(clippy::manual_async_fn)]
    fn fetch_feed(
        &self,
        url: &str,
    ) -> impl Future<Output = Result<FetchedFeed, FeedFetchError>> + Send {
        async move {
            let results = self.results.lock().expect("scripted fetcher poisoned");
            results.get(url).cloned().unwrap_or_else(|| {
                Err(FeedFetchError {
                    kind: FeedFetchErrorKind::Fetch,
                    message: format!("no scripted result for {url}"),
                })
            })
        }
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

fn feed(title: &str, guids: &[(&str, &str, i64)]) -> FetchedFeed {
    FetchedFeed {
        title: title.to_string(),
        site_url: Some("https://example.com".to_string()),
        entries: guids
            .iter()
            .map(|(guid, title, published_at)| FetchedEntry {
                guid: (*guid).to_string(),
                url: format!("https://example.com/{guid}"),
                title: (*title).to_string(),
                author: Some("Desk".to_string()),
                image_url: None,
                published_at: Some(*published_at),
                summary: Some("summary".to_string()),
            })
            .collect(),
    }
}

fn entry(guid: &str, title: &str, published_at: i64) -> FetchedEntry {
    FetchedEntry {
        guid: guid.to_string(),
        url: format!("https://example.com/{guid}"),
        title: title.to_string(),
        author: Some("Desk".to_string()),
        image_url: None,
        published_at: Some(published_at),
        summary: Some("summary".to_string()),
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
        .block_on(future)
}

fn service(store: &Arc<FakeNewsRepository>) -> Arc<NewsService> {
    Arc::new(NewsService::new(Arc::clone(
        &(Arc::clone(store) as Arc<dyn NewsRepositoryPort>),
    )))
}

fn seeded() -> (Arc<FakeNewsRepository>, Arc<NewsService>, i64) {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::General);
    store.seed_articles(
        source,
        &[
            entry("a", "Old story", 1_600_000_000),
            entry("b", "New story", 1_800_000_000),
            entry("c", "Mid story", 1_700_000_000),
        ],
    );
    let service = service(&store);
    (store, service, source)
}

// ---------------------------------------------------------------------------
// NewsService tests
// ---------------------------------------------------------------------------

#[test]
fn empty_store_degrades_to_empty_healthy_view() {
    let store = Arc::new(FakeNewsRepository::new());
    let service = service(&store);

    let view = service.sources().expect("sources");
    assert!(view.sources.is_empty());
    assert_eq!(
        view.health,
        NewsSourceHealth::Healthy,
        "空库不是降级，是未配置"
    );
    assert!(service.latest(10).expect("latest").is_empty());
    assert!(service.starred(10).expect("starred").is_empty());
}

#[test]
fn latest_is_newest_first_and_bounded() {
    let (_store, service, _source) = seeded();
    let rows = service.latest(2).expect("latest");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].title, "New story");
    assert_eq!(rows[1].title, "Mid story");
    assert_eq!(rows[0].source_name, "Wire");
    assert_eq!(rows[0].author.as_deref(), Some("Desk"));
}

#[test]
fn search_is_case_insensitive_and_rejects_blank() {
    let (_store, service, _source) = seeded();
    assert_eq!(service.search("new story", 10).expect("lower").len(), 1);
    assert_eq!(service.search("NEW STORY", 10).expect("upper").len(), 1);
    assert!(
        service.search("earthquake", 10).expect("no hit").is_empty(),
        "无命中是空结果，不是错误"
    );

    let error = service.search("   ", 10).expect_err("blank keyword");
    assert!(
        matches!(error, NewsError::Store(_)) && error.to_string().contains("empty"),
        "空关键词必须是参数错误"
    );
}

#[test]
fn by_category_and_by_source_filter_correctly() {
    let store = Arc::new(FakeNewsRepository::new());
    let tech = store.seed_source("HN", "https://hnrss.org/frontpage", NewsCategory::Tech);
    store.seed_source("Xinhua", "https://news.cn/rss.xml", NewsCategory::China);
    store.seed_articles(tech, &[entry("t", "Rust 2.0 released", 1_800_000_000)]);
    let service = service(&store);

    let tech_rows = service.by_category(NewsCategory::Tech, 10).expect("tech");
    assert_eq!(tech_rows.len(), 1);
    assert_eq!(tech_rows[0].title, "Rust 2.0 released");

    let china_rows = service.by_category(NewsCategory::China, 10).expect("china");
    assert!(china_rows.is_empty(), "没文章的分类返回空，不是错误");

    let by_source = service.by_source(tech, 10).expect("by source");
    assert_eq!(by_source.len(), 1);
}

#[test]
fn unknown_source_is_a_controlled_failure() {
    let (_store, service, _source) = seeded();
    let error = service.by_source(9999, 10).expect_err("unknown source");
    assert_eq!(error, NewsError::SourceNotFound(9999));
    assert_eq!(
        service.remove_source(9999).expect_err("unknown source"),
        NewsError::SourceNotFound(9999),
        "删除未知源同样受控失败"
    );
}

#[test]
fn star_and_read_round_trip() {
    let (_store, service, _source) = seeded();
    let target = service.latest(1).expect("latest")[0].id;

    assert!(service.toggle_star(target).expect("star"));
    assert_eq!(service.starred(10).expect("starred").len(), 1);
    assert!(!service.toggle_star(target).expect("unstar"));
    assert!(service.starred(10).expect("starred").is_empty());

    service.mark_read(target).expect("read");
    assert!(service.get_article(target).expect("article").is_read);
}

#[test]
fn get_article_reports_missing_as_controlled_failure() {
    let (_store, service, _source) = seeded();
    assert_eq!(
        service.get_article(9999).expect_err("missing"),
        NewsError::ArticleNotFound(9999)
    );
}

#[test]
fn remove_source_deletes_its_articles() {
    let (store, service, source) = seeded();
    assert!(!store.lock().articles.is_empty());
    service.remove_source(source).expect("remove");
    assert!(store.lock().articles.is_empty(), "删除源必须级联删文章");
    assert!(service.latest(10).expect("latest").is_empty());
}

#[test]
fn set_category_only_touches_news_source() {
    let (store, service, source) = seeded();
    service
        .set_category(source, NewsCategory::World)
        .expect("set category");
    assert_eq!(
        store.lock().sources[0].category,
        NewsCategory::World,
        "改分类只动 news_sources"
    );
    assert_eq!(store.lock().articles.len(), 3, "改分类不得改动任何新闻条目");
}

// ---------------------------------------------------------------------------
// NewsIngestService tests
// ---------------------------------------------------------------------------

#[test]
fn refresh_ingests_new_articles_and_isolates_failures() {
    let store = Arc::new(FakeNewsRepository::new());
    let good = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::General);
    let bad = store.seed_source("Down", "https://down.example/rss", NewsCategory::General);

    let fetcher = ScriptedFetcher::new(vec![
        (
            "https://wire.example/rss",
            Ok(feed("Wire", &[("n1", "Fresh one", 1_900_000_000)])),
        ),
        (
            "https://down.example/rss",
            Err(FeedFetchError {
                kind: FeedFetchErrorKind::Fetch,
                message: "server returned 500".into(),
            }),
        ),
    ]);
    let ingest = NewsIngestService::new(service(&store), fetcher);

    let report = block_on(ingest.refresh()).expect("refresh");
    assert_eq!(report.new_articles, 1, "只统计实际新增");
    assert_eq!(report.failures.len(), 1, "单源失败被隔离记录");
    assert_eq!(report.failures[0].source, "Down");

    // 成功源补写健康态，失败源记录 last_error。
    assert_eq!(store.lock().sources[0].last_error, None);
    assert_eq!(
        store.lock().sources[1].last_error.as_deref(),
        Some("server returned 500")
    );

    // 读面看到新文章，且失败源不污染读结果。
    let rows = service(&store).latest(10).expect("latest");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].title, "Fresh one");
    assert_eq!(rows[0].source_id, good);
    assert_ne!(rows[0].source_id, bad);
}

#[test]
fn refresh_on_empty_store_is_a_no_op() {
    let store = Arc::new(FakeNewsRepository::new());
    let fetcher = ScriptedFetcher::new(vec![]);
    let ingest = NewsIngestService::new(service(&store), fetcher);
    let report = block_on(ingest.refresh()).expect("refresh");
    assert_eq!(report.new_articles, 0);
    assert!(report.failures.is_empty());
}

#[test]
fn add_source_fetches_then_persists_and_rejects_duplicates() {
    let store = Arc::new(FakeNewsRepository::new());
    let fetcher = ScriptedFetcher::new(vec![(
        "https://thepaper.cn/rss.xml",
        Ok(feed("澎湃", &[("p1", "Summit opens", 1_800_000_000)])),
    )]);
    let ingest = NewsIngestService::new(service(&store), fetcher);

    let source =
        block_on(ingest.add_source("  https://thepaper.cn/rss.xml  ", NewsCategory::General))
            .expect("add source");
    assert_eq!(source.name, "澎湃", "标题来自抓取结果");
    assert_eq!(source.category, NewsCategory::General);
    assert_eq!(store.lock().articles.len(), 1, "添加时顺带落地首批文章");

    // 同 URL 再加 → 受控失败（不是静默重复）。
    let error = block_on(ingest.add_source("https://thepaper.cn/rss.xml", NewsCategory::General))
        .expect_err("duplicate");
    assert!(error.to_string().contains("already added"));
    assert_eq!(store.lock().sources.len(), 1);

    // 非 http(s) 被拒。
    let error = block_on(ingest.add_source("ftp://example.com/rss", NewsCategory::General))
        .expect_err("scheme");
    assert!(error.to_string().contains("invalid"));

    // 抓取失败 → Fetch 错误，且不落库。
    let error = block_on(ingest.add_source("https://unconfigured.example/rss", NewsCategory::Tech))
        .expect_err("fetch failure");
    assert!(matches!(error, NewsError::Fetch(_)));
    assert_eq!(store.lock().sources.len(), 1, "抓取失败不得留半条记录");
}

// ---------------------------------------------------------------------------
// 推荐源目录
// ---------------------------------------------------------------------------

#[test]
fn recommended_sources_are_well_formed_and_cover_every_category() {
    let sources = devtoolbox_core::news::recommended_sources();
    assert!(!sources.is_empty());
    for category in NewsCategory::ALL {
        assert!(
            sources.iter().any(|source| source.category == category),
            "推荐目录必须覆盖分类 {category:?}"
        );
    }
    for source in &sources {
        assert!(
            source.url.starts_with("https://") || source.url.starts_with("http://"),
            "非法 feed url: {}",
            source.url
        );
        assert!(!source.name.trim().is_empty(), "name 不能为空");
        assert!(!source.note.trim().is_empty(), "note 不能为空");
    }
    // URL 唯一。
    let mut urls: Vec<&str> = sources.iter().map(|source| source.url.as_str()).collect();
    urls.sort_unstable();
    let before = urls.len();
    urls.dedup();
    assert_eq!(before, urls.len(), "推荐目录里有重复 URL");
}

#[test]
fn news_source_type_ids_round_trip_including_new_sources() {
    for source_type in [
        NewsSourceType::Rss,
        NewsSourceType::Atom,
        NewsSourceType::JsonFeed,
        NewsSourceType::Api,
        NewsSourceType::HackerNews,
        NewsSourceType::GitHubRelease,
    ] {
        assert_eq!(
            NewsSourceType::from_id(source_type.id()),
            Some(source_type),
            "id/from_id 必须往返稳定：{}",
            source_type.id()
        );
    }
    assert_eq!(NewsSourceType::HackerNews.id(), "hacker_news");
    assert_eq!(NewsSourceType::GitHubRelease.id(), "github_release");
    // 旧库/未知值不 panic，由存储层回退默认 Rss。
    assert_eq!(NewsSourceType::from_id("unknown_legacy_type"), None);
}

#[test]
fn recommendations_never_subscribe_automatically() {
    // 推荐是候选：NewsService 不认识目录 —— 空库必须保持空。
    let store = Arc::new(FakeNewsRepository::new());
    let service = service(&store);
    let view = service.sources().expect("sources");
    assert!(view.sources.is_empty(), "推荐目录不得自动变成新闻源");
    assert!(service.latest(10).expect("latest").is_empty());
}

// ---------------------------------------------------------------------------
// AI 评分管线 / 每日简报（Fake LLM + 真实纯逻辑）
// ---------------------------------------------------------------------------

struct ScriptedNewsLlm {
    configured: bool,
    responses: Mutex<std::collections::VecDeque<Result<String, String>>>,
    calls: std::sync::atomic::AtomicUsize,
}

impl ScriptedNewsLlm {
    fn new(configured: bool, responses: Vec<Result<String, String>>) -> Self {
        Self {
            configured,
            responses: Mutex::new(responses.into_iter().collect()),
            calls: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[async_trait::async_trait]
impl crate::news::analysis::NewsAnalysisLlmPort for ScriptedNewsLlm {
    fn configured(&self) -> bool {
        self.configured
    }

    async fn complete(&self, _system_prompt: &str, _user_prompt: &str) -> Result<String, String> {
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.responses
            .lock()
            .expect("responses lock")
            .pop_front()
            .unwrap_or_else(|| Err("no scripted response".to_string()))
    }
}

fn analysis_service(
    store: &Arc<FakeNewsRepository>,
    llm: Arc<ScriptedNewsLlm>,
    dir: &std::path::Path,
) -> crate::news::analysis::NewsAnalysisService {
    crate::news::analysis::NewsAnalysisService::new(
        Arc::clone(store) as Arc<dyn NewsRepositoryPort>,
        llm,
        crate::news::rubric::NewsRubricStore::new(dir.join("news/rubrics")),
        crate::news::analysis::NewsAnalysisConfig::default(),
    )
}

#[test]
fn analysis_repairs_once_on_invalid_json_then_persists() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    store.seed_articles(source, &[entry("a", "AI story", 1_800_000_000)]);
    let dir = tempfile::tempdir().expect("tempdir");
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok("这不是 JSON".to_string()),
            Ok(r#"{"score": 8.5, "reason": "重要发布", "one_liner": "一句话摘要", "tags": ["AI"]}"#.to_string()),
        ],
    ));
    let analysis = analysis_service(&store, Arc::clone(&llm), dir.path());
    let report = block_on(analysis.analyze_pending(None)).expect("analyze");
    assert_eq!(
        report.status,
        crate::news::analysis::NewsAnalysisRunStatus::Completed
    );
    assert_eq!(report.analyzed, 1);
    assert_eq!(report.failed, 0);
    assert_eq!(llm.calls(), 2, "解析失败必须修复重试一次");
    let article = store.lock().articles[0].clone();
    assert_eq!(article.score, Some(8.5));
    assert_eq!(article.reason.as_deref(), Some("重要发布"));
    assert_eq!(article.one_liner.as_deref(), Some("一句话摘要"));
    assert_eq!(article.tags, vec!["AI".to_string()]);
    assert_eq!(
        article.analysis_status,
        devtoolbox_core::news::NewsAnalysisStatus::Analyzed
    );
    assert!(article.analyzed_at.is_some());

    // 增量：已分析的文章不再重复评分。
    let second = block_on(analysis.analyze_pending(None)).expect("second");
    assert_eq!(
        second.status,
        crate::news::analysis::NewsAnalysisRunStatus::NoPending
    );
    assert_eq!(llm.calls(), 2);
}

#[test]
fn analysis_failure_after_repair_stores_null_and_does_not_block() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    store.seed_articles(source, &[entry("a", "AI story", 1_800_000_000)]);
    let dir = tempfile::tempdir().expect("tempdir");
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok("仍不是 JSON".to_string()),
            Ok("还是不是 JSON".to_string()),
        ],
    ));
    let analysis = analysis_service(&store, Arc::clone(&llm), dir.path());
    let report = block_on(analysis.analyze_pending(None)).expect("analyze");
    assert_eq!(
        report.status,
        crate::news::analysis::NewsAnalysisRunStatus::Completed
    );
    assert_eq!(report.analyzed, 0);
    assert_eq!(report.failed, 1);
    assert_eq!(llm.calls(), 2);
    let article = store.lock().articles[0].clone();
    assert_eq!(article.score, None);
    assert_eq!(article.reason, None);
    assert_eq!(article.one_liner, None);
    assert!(article.tags.is_empty());
    assert_eq!(
        article.analysis_status,
        devtoolbox_core::news::NewsAnalysisStatus::Failed
    );
}

#[test]
fn analysis_unconfigured_reports_status_without_touching_articles() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    store.seed_articles(source, &[entry("a", "AI story", 1_800_000_000)]);
    let dir = tempfile::tempdir().expect("tempdir");
    let llm = Arc::new(ScriptedNewsLlm::new(false, vec![]));
    let analysis = analysis_service(&store, Arc::clone(&llm), dir.path());
    let report = block_on(analysis.analyze_pending(None)).expect("analyze");
    assert_eq!(
        report.status,
        crate::news::analysis::NewsAnalysisRunStatus::NotConfigured
    );
    assert!(!report.configured);
    assert_eq!(llm.calls(), 0);
    assert_eq!(
        store.lock().articles[0].analysis_status,
        devtoolbox_core::news::NewsAnalysisStatus::Pending
    );
}

#[test]
fn brief_service_filters_by_date_marks_relaxed_and_rejects_invalid_date() {
    let store = Arc::new(FakeNewsRepository::new());
    let tech = store.seed_source("IT之家", "https://ithome.example/rss", NewsCategory::Tech);
    let china = store.seed_source("中新网", "https://china.example/rss", NewsCategory::China);
    // 2024-02-29 00:00 UTC = 1_709_164_800.
    let day = 1_709_164_800;
    store.seed_articles(
        tech,
        &[
            entry("a", "高分科技", day + 3_600),
            entry("b", "低分科技", day + 7_200),
            entry("c", "前一天", day - 60),
        ],
    );
    store.seed_articles(china, &[entry("d", "高分中国", day + 10_000)]);
    {
        let mut state = store.lock();
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.title == "高分科技")
            .unwrap();
        article.score = Some(9.0);
        article.analysis_status = devtoolbox_core::news::NewsAnalysisStatus::Analyzed;
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.title == "低分科技")
            .unwrap();
        article.score = Some(2.0);
        article.analysis_status = devtoolbox_core::news::NewsAnalysisStatus::Analyzed;
        let article = state
            .articles
            .iter_mut()
            .find(|article| article.title == "高分中国")
            .unwrap();
        article.score = Some(7.0);
        article.analysis_status = devtoolbox_core::news::NewsAnalysisStatus::Analyzed;
    }
    let service = service(&store);
    let brief = service.brief(Some("2024-02-29")).expect("brief");
    assert_eq!(brief.date, "2024-02-29");
    assert_eq!(brief.total, 3, "前一天的文章不进入当天简报");
    assert!(brief.relaxed, "低分补位必须标注放宽");
    let tech_section = brief
        .sections
        .iter()
        .find(|section| section.category == NewsCategory::Tech)
        .expect("tech section");
    assert!(tech_section.relaxed);
    assert_eq!(tech_section.items.len(), 2);
    assert!(!tech_section.items[0].relaxed);
    assert_eq!(tech_section.items[0].topic.representative.title, "高分科技");
    assert!(tech_section.items[1].relaxed);
    assert_eq!(
        service.brief(Some("2024-02-30")).expect_err("invalid date"),
        NewsError::InvalidDate("invalid date (expected YYYY-MM-DD): 2024-02-30".to_string())
    );
}

// ---------------------------------------------------------------------------
// 主题去重聚合（聚类 + 缓存 + AI 降级 + brief 按组配额）
// ---------------------------------------------------------------------------

fn seed_scored(
    store: &FakeNewsRepository,
    source_id: i64,
    entries: &[(&str, &str, Option<i64>, Option<f64>)],
) -> Vec<i64> {
    let fetched: Vec<FetchedEntry> = entries
        .iter()
        .map(|(guid, title, published_at, _)| FetchedEntry {
            guid: (*guid).to_string(),
            url: format!("https://example.com/{guid}"),
            title: (*title).to_string(),
            author: Some("Desk".to_string()),
            image_url: None,
            published_at: *published_at,
            summary: Some("summary".to_string()),
        })
        .collect();
    store.seed_articles(source_id, &fetched);
    let mut ids = Vec::new();
    let mut state = store.lock();
    for (guid, _, _, score) in entries {
        if let Some(article) = state
            .articles
            .iter_mut()
            .find(|article| article.guid == *guid)
        {
            article.score = *score;
            if score.is_some() {
                article.analysis_status = devtoolbox_core::news::NewsAnalysisStatus::Analyzed;
            }
            ids.push(article.id);
        }
    }
    ids
}

fn cluster_service(
    store: &Arc<FakeNewsRepository>,
    llm: Arc<ScriptedNewsLlm>,
) -> crate::news::cluster::NewsClusteringService {
    crate::news::cluster::NewsClusteringService::new(
        Arc::clone(store) as Arc<dyn NewsRepositoryPort>,
        llm,
        crate::news::cluster::NewsClusterConfig::default(),
    )
}

#[test]
fn clustering_groups_same_event_incrementally_and_brief_counts_groups() {
    let store = Arc::new(FakeNewsRepository::new());
    let tech = store.seed_source("IT之家", "https://ithome.example/rss", NewsCategory::Tech);
    let wire = store.seed_source("中新网", "https://wire.example/rss", NewsCategory::Tech);
    let day = 1_709_164_800;
    let ids = seed_scored(
        &store,
        tech,
        &[("a", "最高法发布未来五年规划", Some(day + 3_600), Some(7.0))],
    );
    let ids_b = seed_scored(
        &store,
        wire,
        &[(
            "b",
            "最高法发布未来五年规划纲要",
            Some(day + 7_200),
            Some(8.0),
        )],
    );
    let llm = Arc::new(ScriptedNewsLlm::new(false, vec![]));
    let cluster = cluster_service(&store, Arc::clone(&llm));
    let report = block_on(cluster.cluster_pending(false)).expect("cluster");
    assert_eq!(report.processed, 2);
    assert_eq!(report.created_topics, 1);
    assert_eq!(report.joined_topics, 1);
    assert_eq!(llm.calls(), 0, "高相似不需要 AI");

    let articles = store.lock().articles.clone();
    assert_eq!(articles[0].topic_id, articles[1].topic_id);
    assert!(articles[0].topic_id.is_some());

    // 增量：已聚类不再处理。
    let second = block_on(cluster.cluster_pending(false)).expect("second");
    assert_eq!(second.processed, 0);

    // 查询聚合：同事件一组，代表取最高分 8.0，来源数 2。
    let service = service(&store);
    let topics = service
        .latest_topics(10, NewsSort::Score)
        .expect("latest topics");
    assert_eq!(topics.len(), 1);
    let topic = &topics[0];
    assert_eq!(topic.representative.id, ids_b[0]);
    assert_eq!(topic.score, Some(8.0));
    assert_eq!(topic.member_count, 2);
    assert_eq!(topic.source_count, 2);
    assert_eq!(topic.members.len(), 2);
    assert!(topic.members.iter().any(|m| m.id == ids[0]));

    // brief 配额按组计：同事件只占一席。
    let brief = service.brief(Some("2024-02-29")).expect("brief");
    assert_eq!(brief.total, 1, "同事件多源只占一席");
    let section = brief
        .sections
        .iter()
        .find(|section| section.category == NewsCategory::Tech)
        .expect("tech section");
    assert_eq!(section.items.len(), 1);
    assert_eq!(section.items[0].topic.member_count, 2);
    assert_eq!(section.items[0].topic.representative.id, ids_b[0]);
}

#[test]
fn clustering_uses_ai_candidate_cache_without_repeating_tokens() {
    let store = Arc::new(FakeNewsRepository::new());
    let first = store.seed_source("A", "https://a.example/rss", NewsCategory::General);
    let second = store.seed_source("B", "https://b.example/rss", NewsCategory::General);
    seed_scored(
        &store,
        first,
        &[(
            "a",
            "最高法发布未来五年规划",
            Some(1_800_000_000),
            Some(6.0),
        )],
    );
    seed_scored(
        &store,
        second,
        &[(
            "b",
            "最高法：司法改革五年规划纲要发布",
            Some(1_800_003_600),
            Some(6.0),
        )],
    );
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![Ok(
            r#"{"results":[{"pair":1,"same_event":true}]}"#.to_string()
        )],
    ));
    let cluster = cluster_service(&store, Arc::clone(&llm));
    let report = block_on(cluster.cluster_pending(false)).expect("cluster");
    assert_eq!(report.created_topics, 1);
    assert_eq!(report.joined_topics, 1);
    assert_eq!(report.ai_judged, 1);
    assert_eq!(llm.calls(), 1);
    let topic_ids: Vec<Option<i64>> = store
        .lock()
        .articles
        .iter()
        .map(|article| article.topic_id)
        .collect();
    assert_eq!(topic_ids[0], topic_ids[1], "AI 判定同一事件应归组");

    // 全量重聚类：AI 判定结果缓存在库，不再调用模型。
    let rebuild = block_on(cluster.cluster_pending(true)).expect("rebuild");
    assert_eq!(rebuild.processed, 2);
    assert_eq!(rebuild.created_topics, 1);
    assert_eq!(rebuild.joined_topics, 1);
    assert_eq!(rebuild.ai_judged, 0);
    assert!(rebuild.ai_cache_hits >= 1);
    assert_eq!(llm.calls(), 1, "缓存命中不得重复烧 token");
}

#[test]
fn clustering_degrades_when_ai_unconfigured_or_response_invalid() {
    for (configured, response, expected_reason) in [
        (false, None, "not_configured"),
        (true, Some(Ok("不是 JSON".to_string())), "parse_failed"),
        (true, Some(Err("provider down".to_string())), "call_failed"),
    ] {
        let store = Arc::new(FakeNewsRepository::new());
        let first = store.seed_source("A", "https://a.example/rss", NewsCategory::General);
        let second = store.seed_source("B", "https://b.example/rss", NewsCategory::General);
        seed_scored(
            &store,
            first,
            &[(
                "a",
                "最高法发布未来五年规划",
                Some(1_800_000_000),
                Some(6.0),
            )],
        );
        seed_scored(
            &store,
            second,
            &[(
                "b",
                "最高法：司法改革五年规划纲要发布",
                Some(1_800_003_600),
                Some(6.0),
            )],
        );
        let llm = Arc::new(ScriptedNewsLlm::new(
            configured,
            response.into_iter().collect(),
        ));
        let cluster = cluster_service(&store, Arc::clone(&llm));
        let report = block_on(cluster.cluster_pending(false)).expect("cluster degrades");
        assert_eq!(report.processed, 2);
        assert_eq!(report.created_topics, 2, "中间档 AI 不可用时保守不合并");
        assert_eq!(report.joined_topics, 0);
        assert_eq!(report.ai_judged, 0);
        assert_eq!(report.ai_degraded, 1);
        assert_eq!(report.degraded_reasons.get(expected_reason), Some(&1));
        if !configured {
            assert_eq!(llm.calls(), 0);
        }
    }
}

#[test]
fn auto_cluster_runs_after_analysis_batch() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::General);
    store.seed_articles(
        source,
        &[
            entry("a", "最高法发布未来五年规划", 1_800_000_000),
            entry("b", "最高法发布未来五年规划纲要", 1_800_000_100),
        ],
    );
    let dir = tempfile::tempdir().expect("tempdir");
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok(r#"{"score": 8, "reason": "r", "one_liner": "o", "tags": []}"#.to_string()),
            Ok(r#"{"score": 7, "reason": "r", "one_liner": "o", "tags": []}"#.to_string()),
        ],
    ));
    let cluster_llm = Arc::new(ScriptedNewsLlm::new(false, vec![]));
    let cluster = Arc::new(cluster_service(&store, cluster_llm));
    let analysis = analysis_service(&store, Arc::clone(&llm), dir.path()).with_cluster(cluster);
    let report = block_on(analysis.analyze_pending(None)).expect("analyze");
    assert_eq!(report.analyzed, 2);
    let topics = store.lock().topics.len();
    assert_eq!(topics, 1, "analyze 完成后自动聚类");
    assert!(
        store
            .lock()
            .articles
            .iter()
            .all(|article| article.topic_id.is_some())
    );
}

// ---------------------------------------------------------------------------
// 结构化增益块（enrichment）
// ---------------------------------------------------------------------------

fn enrichment_service(
    store: &Arc<FakeNewsRepository>,
    llm: Arc<ScriptedNewsLlm>,
) -> crate::news::enrichment::NewsEnrichmentService {
    crate::news::enrichment::NewsEnrichmentService::new(
        Arc::clone(store) as Arc<dyn NewsRepositoryPort>,
        llm,
        crate::news::enrichment::NewsEnrichmentConfig::default(),
    )
}

fn valid_enrichment_json(background: &str) -> String {
    format!(r#"{{"background":"{background}","impact":"影响说明","discussion":"各方观点"}}"#)
}

#[test]
fn enrichment_generates_persists_caches_and_force_regenerates() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    let ids = seed_scored(
        &store,
        source,
        &[("a", "AI story", Some(1_800_000_000), Some(8.0))],
    );
    let key = format!("article:{}", ids[0]);
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok(valid_enrichment_json("背景 v1")),
            Ok(valid_enrichment_json("背景 v2")),
        ],
    ));
    let enrichment = enrichment_service(&store, Arc::clone(&llm));

    let first = block_on(enrichment.enrich_topic(&key, false)).expect("enrich");
    assert_eq!(
        first.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Ready
    );
    assert!(first.configured);
    assert!(!first.cached);
    assert_eq!(llm.calls(), 1);
    let saved = first.enrichment.expect("enrichment");
    assert_eq!(saved.topic_key, key);
    assert_eq!(saved.background.as_deref(), Some("背景 v1"));
    assert_eq!(saved.impact.as_deref(), Some("影响说明"));
    assert_eq!(saved.discussion.as_deref(), Some("各方观点"));
    assert_eq!(
        saved.status,
        devtoolbox_core::news::NewsEnrichmentStatus::Ready
    );
    assert_eq!(
        store.lock().enrichments.get(&key).map(|row| row.status),
        Some(devtoolbox_core::news::NewsEnrichmentStatus::Ready)
    );

    // 缓存命中：直接返回已落库内容，不再调 AI。
    let cached = block_on(enrichment.enrich_topic(&key, false)).expect("cached");
    assert_eq!(
        cached.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Cached
    );
    assert!(cached.cached);
    assert_eq!(llm.calls(), 1, "缓存命中不得重复调用 AI");
    assert_eq!(
        cached.enrichment.and_then(|row| row.background),
        Some("背景 v1".to_string())
    );

    // force 强制重生成并覆盖。
    let forced = block_on(enrichment.enrich_topic(&key, true)).expect("forced");
    assert_eq!(
        forced.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Ready
    );
    assert_eq!(llm.calls(), 2);
    assert_eq!(
        store.lock().enrichments[&key].background.as_deref(),
        Some("背景 v2")
    );
}

#[test]
fn enrichment_repairs_invalid_json_once_then_persists() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    let ids = seed_scored(
        &store,
        source,
        &[("a", "AI story", Some(1_800_000_000), Some(7.0))],
    );
    let key = format!("article:{}", ids[0]);
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok("这不是 JSON".to_string()),
            Ok(valid_enrichment_json("修复后背景")),
        ],
    ));
    let enrichment = enrichment_service(&store, Arc::clone(&llm));
    let outcome = block_on(enrichment.enrich_topic(&key, false)).expect("enrich");
    assert_eq!(
        outcome.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Ready
    );
    assert_eq!(llm.calls(), 2, "JSON 解析失败必须修复重试一次");
    assert_eq!(
        store.lock().enrichments[&key].background.as_deref(),
        Some("修复后背景")
    );
}

#[test]
fn enrichment_failure_saves_failed_and_is_retryable() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    let ids = seed_scored(
        &store,
        source,
        &[("a", "AI story", Some(1_800_000_000), Some(7.0))],
    );
    let key = format!("article:{}", ids[0]);
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok("bad json".to_string()),
            Ok("still bad".to_string()),
            Ok(valid_enrichment_json("重试成功")),
        ],
    ));
    let enrichment = enrichment_service(&store, Arc::clone(&llm));

    let failed = block_on(enrichment.enrich_topic(&key, false)).expect("degrade");
    assert_eq!(
        failed.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Failed
    );
    assert_eq!(llm.calls(), 2);
    let stored_failed = store.lock().enrichments[&key].clone();
    assert_eq!(
        stored_failed.status,
        devtoolbox_core::news::NewsEnrichmentStatus::Failed
    );
    assert_eq!(stored_failed.background, None);
    assert_eq!(stored_failed.impact, None);
    assert_eq!(stored_failed.discussion, None);
    assert!(stored_failed.generated_at > 0);

    // failed 状态可重试（不需要 force）。
    let retried = block_on(enrichment.enrich_topic(&key, false)).expect("retry");
    assert_eq!(
        retried.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Ready
    );
    assert_eq!(llm.calls(), 3);
    assert_eq!(
        store.lock().enrichments[&key].background.as_deref(),
        Some("重试成功")
    );
}

#[test]
fn enrichment_llm_error_degrades_to_failed_record() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    let ids = seed_scored(
        &store,
        source,
        &[("a", "AI story", Some(1_800_000_000), Some(7.0))],
    );
    let key = format!("article:{}", ids[0]);
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![Err("provider down".into())],
    ));
    let enrichment = enrichment_service(&store, Arc::clone(&llm));
    let outcome = block_on(enrichment.enrich_topic(&key, false)).expect("degrade");
    assert_eq!(
        outcome.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::Failed
    );
    assert_eq!(llm.calls(), 1, "调用失败不做无意义修复重试");
    assert_eq!(
        store.lock().enrichments[&key].status,
        devtoolbox_core::news::NewsEnrichmentStatus::Failed
    );
}

#[test]
fn enrichment_not_configured_returns_status_without_ai_call() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    let ids = seed_scored(
        &store,
        source,
        &[("a", "AI story", Some(1_800_000_000), Some(7.0))],
    );
    let key = format!("article:{}", ids[0]);
    let llm = Arc::new(ScriptedNewsLlm::new(false, vec![]));
    let enrichment = enrichment_service(&store, Arc::clone(&llm));
    let outcome = block_on(enrichment.enrich_topic(&key, false)).expect("status");
    assert_eq!(
        outcome.status,
        crate::news::enrichment::NewsEnrichmentRunStatus::NotConfigured
    );
    assert!(!outcome.configured);
    assert!(outcome.enrichment.is_none());
    assert_eq!(llm.calls(), 0);
    assert!(store.lock().enrichments.is_empty(), "未配置不得写失败缓存");
}

#[test]
fn enrichment_prewarm_brief_limits_top_and_skips_cached() {
    let store = Arc::new(FakeNewsRepository::new());
    let source = store.seed_source("Wire", "https://wire.example/rss", NewsCategory::Tech);
    let day = 1_709_164_800; // 2024-02-29 UTC
    let ids = seed_scored(
        &store,
        source,
        &[
            ("a", "高分一", Some(day + 3_600), Some(9.0)),
            ("b", "高分二", Some(day + 7_200), Some(8.0)),
            ("c", "低分三", Some(day + 10_800), Some(7.0)),
        ],
    );
    let llm = Arc::new(ScriptedNewsLlm::new(
        true,
        vec![
            Ok(valid_enrichment_json("背景 a")),
            Ok(valid_enrichment_json("背景 b")),
        ],
    ));
    let enrichment = enrichment_service(&store, Arc::clone(&llm));
    let report =
        block_on(enrichment.enrich_brief(Some("2024-02-29"), Some(2), false)).expect("prewarm");
    assert_eq!(
        report.status,
        crate::news::enrichment::NewsEnrichBriefStatus::Completed
    );
    assert_eq!(report.requested, 2, "limit 只取简报 Top 2");
    assert_eq!(report.generated, 2);
    assert_eq!(report.cached, 0);
    assert_eq!(report.failed, 0);
    assert_eq!(llm.calls(), 2);
    let cached_keys: Vec<String> = {
        let state = store.lock();
        let mut keys: Vec<String> = state.enrichments.keys().cloned().collect();
        keys.sort();
        keys
    };
    let mut expected = vec![format!("article:{}", ids[0]), format!("article:{}", ids[1])];
    expected.sort();
    assert_eq!(cached_keys, expected, "只预生成分数最高的两条");

    // 再次预生成：全部命中缓存，不再调用 AI。
    let second = block_on(enrichment.enrich_brief(Some("2024-02-29"), Some(2), false))
        .expect("second prewarm");
    assert_eq!(second.requested, 2);
    assert_eq!(second.generated, 0);
    assert_eq!(second.cached, 2, "预生成必须跳过已缓存条目");
    assert_eq!(second.failed, 0);
    assert_eq!(llm.calls(), 2);

    // 未配置：明确 not_configured 状态，不调用 AI。
    let offline_llm = Arc::new(ScriptedNewsLlm::new(false, vec![]));
    let offline = enrichment_service(&store, Arc::clone(&offline_llm));
    let report =
        block_on(offline.enrich_brief(Some("2024-02-29"), Some(2), false)).expect("not configured");
    assert_eq!(
        report.status,
        crate::news::enrichment::NewsEnrichBriefStatus::NotConfigured
    );
    assert!(!report.configured);
    assert_eq!(offline_llm.calls(), 0);
}
