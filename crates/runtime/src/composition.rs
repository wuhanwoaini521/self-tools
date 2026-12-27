//! 桌面端组合根（Composition Root）：把基础设施实现绑定到 application 的端口。
//!
//! 本模块只做装配（创建适配器、把 Store/Port 接成 Service），不含业务规则、
//! SQL 或 UI；端口 trait 全部定义在 `devtoolbox_application`，基础设施类型
//! 全部来自 `devtoolbox_infrastructure`，二者在这里汇合。
//!
//! 每个领域一个轻量适配器（文档 + 设置 + History + Geography），
//! 避免出现中心化的 God Object。

use std::path::{Path, PathBuf};

use devtoolbox_application::workflows::{
    DocumentStoreError, DocumentStorePort, SettingsStoreError, SettingsStorePort,
};
use devtoolbox_core::settings::AppSettings;
use devtoolbox_core::workspace::WorkspaceFile;
use devtoolbox_infrastructure::{SettingsStore, read_utf8, scan_markdown_files, write_utf8_atomic};

// ---------- 文档 / 工作区（文件系统适配器） ----------

/// 无状态文件系统文档存储：每次调用直接读 / 写 / 扫描，不持有任何状态。
#[derive(Clone, Copy, Default)]
pub struct DocumentStoreAdapter;

impl DocumentStorePort for DocumentStoreAdapter {
    fn read(&self, path: &Path) -> Result<String, DocumentStoreError> {
        read_utf8(path).map_err(|error| DocumentStoreError(error.to_string()))
    }
    fn write(&self, path: &Path, text: &str) -> Result<(), DocumentStoreError> {
        write_utf8_atomic(path, text).map_err(|error| DocumentStoreError(error.to_string()))
    }
    fn scan_markdown(&self, root: &Path) -> Result<Vec<WorkspaceFile>, DocumentStoreError> {
        scan_markdown_files(root).map_err(|error| DocumentStoreError(error.to_string()))
    }
}

// ---------- 设置（SettingsStore 适配器） ----------

/// 把 `devtoolbox_infrastructure::SettingsStore` 包装成 application 的设置端口。
pub struct SettingsStoreAdapter {
    store: SettingsStore,
}

impl SettingsStoreAdapter {
    #[must_use]
    pub fn new(store: SettingsStore) -> Self {
        Self { store }
    }

    /// 克隆一份适配器（SettingsStore 内部可共享底层路径与写锁）。
    #[must_use]
    pub fn shared(&self) -> Self {
        Self {
            store: self.store.clone(),
        }
    }
}

impl SettingsStorePort for SettingsStoreAdapter {
    fn path(&self) -> PathBuf {
        self.store.path().to_owned()
    }
    fn load(&self) -> Result<AppSettings, SettingsStoreError> {
        self.store
            .load()
            .map_err(|error| SettingsStoreError(error.to_string()))
    }
    fn save(&self, settings: &AppSettings) -> Result<(), SettingsStoreError> {
        self.store
            .save(settings)
            .map_err(|error| SettingsStoreError(error.to_string()))
    }
}

// ---------- Language（SQLite 适配器，Gate 7.5） ----------

use std::sync::Arc;

use parking_lot::Mutex;

pub use devtoolbox_infrastructure::ports::CourseStoreAdapter;
pub use devtoolbox_infrastructure::ports::GeographyQueryAdapter;
pub use devtoolbox_infrastructure::ports::LanguageStoreAdapter;
pub use devtoolbox_infrastructure::ports::SpeakingPracticeStoreAdapter;

use devtoolbox_application::study_board::ports::{StudyBoardStoreError, StudyBoardStorePort};
use devtoolbox_core::study_board::{StudyBoard, StudyBoardSnapshot, StudyBoardSummary};

/// 把 `devtoolbox_infrastructure::StudyBoardSqliteStore` 包装成 application 端口。
///
/// 只做错误类型转换：端口语义（upsert 幂等、列表不含笔迹）由 store 本身保证。
pub struct StudyBoardStoreAdapter {
    store: Arc<devtoolbox_infrastructure::StudyBoardSqliteStore>,
}

impl StudyBoardStoreAdapter {
    #[must_use]
    pub fn new(store: Arc<devtoolbox_infrastructure::StudyBoardSqliteStore>) -> Self {
        Self { store }
    }
}

impl StudyBoardStorePort for StudyBoardStoreAdapter {
    fn upsert_board(&self, board: &StudyBoard) -> Result<(), StudyBoardStoreError> {
        self.store
            .upsert_board(board)
            .map_err(|error| StudyBoardStoreError(error.to_string()))
    }

    fn get_board(&self, id: &str) -> Result<Option<StudyBoard>, StudyBoardStoreError> {
        self.store
            .get_board(id)
            .map_err(|error| StudyBoardStoreError(error.to_string()))
    }

    fn list_boards(&self, limit: usize) -> Result<Vec<StudyBoardSummary>, StudyBoardStoreError> {
        self.store
            .list_boards(limit)
            .map_err(|error| StudyBoardStoreError(error.to_string()))
    }

    fn upsert_snapshot(&self, snapshot: &StudyBoardSnapshot) -> Result<(), StudyBoardStoreError> {
        self.store
            .upsert_snapshot(snapshot)
            .map_err(|error| StudyBoardStoreError(error.to_string()))
    }

    fn get_snapshot(&self, id: &str) -> Result<Option<StudyBoardSnapshot>, StudyBoardStoreError> {
        self.store
            .get_snapshot(id)
            .map_err(|error| StudyBoardStoreError(error.to_string()))
    }

    fn latest_snapshot(
        &self,
        board_id: &str,
    ) -> Result<Option<StudyBoardSnapshot>, StudyBoardStoreError> {
        self.store
            .latest_snapshot(board_id)
            .map_err(|error| StudyBoardStoreError(error.to_string()))
    }
}

// ---------- Conversation（SQLite 适配器 → application 端口，V11 §96） ----------

use devtoolbox_core::personal_ai::conversation::{
    Conversation, ConversationMessage, ConversationSummary,
};

/// 把 `devtoolbox_infrastructure::ConversationSqliteStore` 包装成 application 端口。
/// 只做错误类型转换；时间戳由 store 的 `now` 参数决定（调用方给 `now_unix`）。
pub struct ConversationStoreAdapter {
    store: Arc<devtoolbox_infrastructure::ConversationSqliteStore>,
}

impl ConversationStoreAdapter {
    #[must_use]
    pub fn new(store: Arc<devtoolbox_infrastructure::ConversationSqliteStore>) -> Self {
        Self { store }
    }
}

fn conversation_error(
    error: devtoolbox_infrastructure::InfrastructureError,
) -> devtoolbox_application::personal_ai::ConversationStoreError {
    devtoolbox_application::personal_ai::ConversationStoreError(error.to_string())
}

impl devtoolbox_application::personal_ai::ConversationStore for ConversationStoreAdapter {
    fn list(
        &self,
        limit: usize,
    ) -> Result<Vec<ConversationSummary>, devtoolbox_application::personal_ai::ConversationStoreError>
    {
        self.store.list(limit, false).map_err(conversation_error)
    }

    fn list_all(
        &self,
        limit: usize,
    ) -> Result<Vec<ConversationSummary>, devtoolbox_application::personal_ai::ConversationStoreError>
    {
        self.store.list(limit, true).map_err(conversation_error)
    }

    fn load(
        &self,
        conversation_id: &str,
    ) -> Result<Option<Conversation>, devtoolbox_application::personal_ai::ConversationStoreError>
    {
        self.store.load(conversation_id).map_err(conversation_error)
    }

    fn create(
        &self,
        title: &str,
        module_origin: Option<&str>,
    ) -> Result<Conversation, devtoolbox_application::personal_ai::ConversationStoreError> {
        self.store
            .create(title, module_origin, devtoolbox_infrastructure::now_unix())
            .map_err(conversation_error)
    }

    fn append_message(
        &self,
        conversation_id: &str,
        message: &ConversationMessage,
    ) -> Result<(), devtoolbox_application::personal_ai::ConversationStoreError> {
        self.store
            .append_message(
                conversation_id,
                message,
                devtoolbox_infrastructure::now_unix(),
            )
            .map_err(conversation_error)
    }

    fn rename(
        &self,
        conversation_id: &str,
        title: &str,
    ) -> Result<(), devtoolbox_application::personal_ai::ConversationStoreError> {
        self.store
            .rename(conversation_id, title)
            .map_err(conversation_error)
    }

    fn set_archived(
        &self,
        conversation_id: &str,
        archived: bool,
    ) -> Result<(), devtoolbox_application::personal_ai::ConversationStoreError> {
        self.store
            .set_archived(conversation_id, archived)
            .map_err(conversation_error)
    }

    fn delete(
        &self,
        conversation_id: &str,
    ) -> Result<(), devtoolbox_application::personal_ai::ConversationStoreError> {
        self.store
            .delete(conversation_id)
            .map_err(conversation_error)
    }
}

// ---------- RSS（SQLite 仓储 + HTTP 抓取适配器，Gate 7.6） ----------

use devtoolbox_application::rss::{
    FeedFetchError, FeedFetchErrorKind, FeedFetcherPort, RssRepositoryPort,
};
use devtoolbox_core::feed::{FetchedEntry, FetchedFeed};
use devtoolbox_core::rss::{ArticleRow, FeedRow};
use devtoolbox_infrastructure::FeedRepository;

/// 把 `FeedRepository`（SQLite）包装成 application 的 RSS 持久化端口。
pub struct RssRepositoryAdapter {
    store: Arc<Mutex<FeedRepository>>,
}

impl RssRepositoryAdapter {
    #[must_use]
    pub fn new(store: Arc<Mutex<FeedRepository>>) -> Self {
        Self { store }
    }
}

impl RssRepositoryPort for RssRepositoryAdapter {
    fn list_feeds(&self) -> Result<Vec<FeedRow>, String> {
        self.store.lock().list_feeds().map_err(|e| e.to_string())
    }
    fn find_feed_id_by_url(&self, url: &str) -> Result<Option<i64>, String> {
        self.store
            .lock()
            .find_feed_id_by_url(url)
            .map_err(|e| e.to_string())
    }
    fn insert_feed(&self, title: &str, url: &str, site_url: Option<&str>) -> Result<i64, String> {
        self.store
            .lock()
            .insert_feed(title, url, site_url)
            .map_err(|e| e.to_string())
    }
    fn insert_articles(&self, feed_id: i64, entries: &[FetchedEntry]) -> Result<usize, String> {
        self.store
            .lock()
            .insert_articles(feed_id, entries)
            .map_err(|e| e.to_string())
    }
    fn set_feed_success(&self, feed_id: i64) -> Result<(), String> {
        self.store
            .lock()
            .set_feed_success(feed_id)
            .map_err(|e| e.to_string())
    }
    fn set_feed_error(&self, feed_id: i64, message: &str) -> Result<(), String> {
        self.store
            .lock()
            .set_feed_error(feed_id, message)
            .map_err(|e| e.to_string())
    }
    fn feed_title(&self, feed_id: i64) -> Result<Option<String>, String> {
        self.store
            .lock()
            .feed_title(feed_id)
            .map_err(|e| e.to_string())
    }
    fn list_articles(&self, feed_id: i64, limit: i64) -> Result<Vec<ArticleRow>, String> {
        self.store
            .lock()
            .list_articles(feed_id, limit)
            .map_err(|e| e.to_string())
    }
    fn latest_articles(&self, limit: i64) -> Result<Vec<ArticleRow>, String> {
        self.store
            .lock()
            .latest_articles(limit)
            .map_err(|e| e.to_string())
    }
    fn entry_by_id(&self, entry_id: i64) -> Result<Option<ArticleRow>, String> {
        self.store
            .lock()
            .entry_by_id(entry_id)
            .map_err(|e| e.to_string())
    }
    fn mark_article_read(&self, article_id: i64) -> Result<(), String> {
        self.store
            .lock()
            .mark_article_read(article_id)
            .map_err(|e| e.to_string())
    }
    fn delete_feed(&self, feed_id: i64) -> Result<(), String> {
        self.store
            .lock()
            .delete_feed(feed_id)
            .map_err(|e| e.to_string())
    }
    fn query_articles(
        &self,
        keyword: Option<&str>,
        feed_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<ArticleRow>, String> {
        self.store
            .lock()
            .query_articles(keyword, feed_id, limit)
            .map_err(|e| e.to_string())
    }
    fn starred_articles(&self, limit: i64) -> Result<Vec<ArticleRow>, String> {
        self.store
            .lock()
            .starred_articles(limit)
            .map_err(|e| e.to_string())
    }
    fn toggle_article_star(&self, article_id: i64) -> Result<bool, String> {
        self.store
            .lock()
            .toggle_article_star(article_id)
            .map_err(|e| e.to_string())
    }
}

/// 把共享 `reqwest::Client` + `fetch_feed` 包装成 application 的抓取端口。
pub struct FeedFetcherAdapter {
    client: reqwest::Client,
}

impl FeedFetcherAdapter {
    #[must_use]
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl FeedFetcherPort for FeedFetcherAdapter {
    async fn fetch_feed(&self, url: &str) -> Result<FetchedFeed, FeedFetchError> {
        devtoolbox_infrastructure::fetch_news_feed(url, &self.client)
            .await
            .map_err(|error| {
                let (kind, message) = match &error {
                    devtoolbox_infrastructure::InfrastructureError::FeedFetch(message) => {
                        (FeedFetchErrorKind::Fetch, message.clone())
                    }
                    devtoolbox_infrastructure::InfrastructureError::FeedParse(message) => {
                        (FeedFetchErrorKind::Parse, message.clone())
                    }
                    other => (FeedFetchErrorKind::Fetch, other.to_string()),
                };
                FeedFetchError { kind, message }
            })
    }
}

// ---------- TravelPlan CAS store adapter ----------

/// Adapts the shared SQLite plan store to the application proposal service.
pub struct TravelPlanStoreAdapter {
    store: Arc<Mutex<devtoolbox_infrastructure::TravelStore>>,
}

impl TravelPlanStoreAdapter {
    #[must_use]
    pub fn new(store: Arc<Mutex<devtoolbox_infrastructure::TravelStore>>) -> Self {
        Self { store }
    }
}

impl devtoolbox_application::travel::TravelPlanStorePort for TravelPlanStoreAdapter {
    fn get_plan(
        &self,
        context: &devtoolbox_core::travel::TravelPlanContext,
    ) -> Result<
        Option<devtoolbox_core::travel::TravelPlan>,
        devtoolbox_application::travel::TravelPlanPortError,
    > {
        self.store
            .lock()
            .get_plan(context)
            .map_err(map_travel_plan_error)
    }

    fn save_plan(
        &self,
        plan: &devtoolbox_core::travel::TravelPlan,
        now: i64,
    ) -> Result<
        devtoolbox_core::travel::TravelPlan,
        devtoolbox_application::travel::TravelPlanPortError,
    > {
        self.store
            .lock()
            .upsert_plan(plan, now)
            .map_err(map_travel_plan_error)
    }
}

fn map_travel_plan_error(
    error: devtoolbox_infrastructure::InfrastructureError,
) -> devtoolbox_application::travel::TravelPlanPortError {
    match error {
        devtoolbox_infrastructure::InfrastructureError::TravelPlanConflict => {
            devtoolbox_application::travel::TravelPlanPortError::Conflict
        }
        other => devtoolbox_application::travel::TravelPlanPortError::Storage(other.to_string()),
    }
}

// ---------- News（V12 / ADR-010：独立于 RSS 的持久化端口） ----------

use devtoolbox_application::news::NewsRepositoryPort;
use devtoolbox_application::news::analysis::NewsAnalysisResult;
use devtoolbox_core::news::{NewsArticle, NewsCategory, NewsSort, NewsSource};
use devtoolbox_infrastructure::NewsRepository;

/// 把 `NewsRepository`（`config/news.db`）包装成 application 的 News 持久化端口。
///
/// **与 `RssRepositoryAdapter` 无关** —— 两个 bounded context 各自持有各自的
/// store（ADR-010：共享基础设施，不共享 repository）。
pub struct NewsRepositoryAdapter {
    store: Arc<Mutex<NewsRepository>>,
}

impl NewsRepositoryAdapter {
    #[must_use]
    pub fn new(store: Arc<Mutex<NewsRepository>>) -> Self {
        Self { store }
    }

    fn lock(&self) -> parking_lot::MutexGuard<'_, NewsRepository> {
        self.store.lock()
    }
}

impl NewsRepositoryPort for NewsRepositoryAdapter {
    fn list_sources(&self) -> Result<Vec<NewsSource>, String> {
        self.lock()
            .list_sources()
            .map_err(|error| error.to_string())
    }
    fn source_by_id(&self, source_id: i64) -> Result<Option<NewsSource>, String> {
        self.lock()
            .source_by_id(source_id)
            .map_err(|error| error.to_string())
    }
    fn find_source_id_by_url(&self, url: &str) -> Result<Option<i64>, String> {
        self.lock()
            .find_source_id_by_url(url)
            .map_err(|error| error.to_string())
    }
    fn insert_source(
        &self,
        name: &str,
        url: &str,
        category: NewsCategory,
        site_url: Option<&str>,
    ) -> Result<i64, String> {
        self.lock()
            .insert_source(name, url, category, site_url)
            .map_err(|error| error.to_string())
    }
    fn set_source_category(&self, source_id: i64, category: NewsCategory) -> Result<(), String> {
        self.lock()
            .set_source_category(source_id, category)
            .map_err(|error| error.to_string())
    }
    fn set_source_health(&self, source_id: i64, error: Option<&str>) -> Result<(), String> {
        self.lock()
            .set_source_health(source_id, error)
            .map_err(|error| error.to_string())
    }
    fn delete_source(&self, source_id: i64) -> Result<(), String> {
        self.lock()
            .delete_source(source_id)
            .map_err(|error| error.to_string())
    }
    fn has_failed_source(&self) -> Result<bool, String> {
        self.lock()
            .has_failed_source()
            .map_err(|error| error.to_string())
    }
    fn insert_articles(
        &self,
        source_id: i64,
        entries: &[devtoolbox_core::feed::FetchedEntry],
    ) -> Result<usize, String> {
        self.lock()
            .insert_articles(source_id, entries)
            .map_err(|error| error.to_string())
    }
    fn latest(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock().latest(limit).map_err(|error| error.to_string())
    }
    fn latest_by_category(
        &self,
        category: NewsCategory,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .latest_by_category(category, limit)
            .map_err(|error| error.to_string())
    }
    fn latest_by_source(&self, source_id: i64, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .latest_by_source(source_id, limit)
            .map_err(|error| error.to_string())
    }
    fn article_by_id(&self, article_id: i64) -> Result<Option<NewsArticle>, String> {
        self.lock()
            .article_by_id(article_id)
            .map_err(|error| error.to_string())
    }
    fn query_articles(
        &self,
        keyword: Option<&str>,
        source_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .query_articles(keyword, source_id, limit)
            .map_err(|error| error.to_string())
    }
    fn starred_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .starred_articles(limit)
            .map_err(|error| error.to_string())
    }
    fn toggle_star(&self, article_id: i64) -> Result<bool, String> {
        self.lock()
            .toggle_star(article_id)
            .map_err(|error| error.to_string())
    }
    fn mark_read(&self, article_id: i64) -> Result<(), String> {
        self.lock()
            .mark_read(article_id)
            .map_err(|error| error.to_string())
    }
    fn unread_total(&self) -> Result<i64, String> {
        self.lock()
            .unread_total()
            .map_err(|error| error.to_string())
    }

    fn latest_sorted(&self, limit: i64, sort: NewsSort) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .latest_sorted(limit, sort)
            .map_err(|error| error.to_string())
    }

    fn latest_by_category_sorted(
        &self,
        category: NewsCategory,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .latest_by_category_sorted(category, limit, sort)
            .map_err(|error| error.to_string())
    }

    fn latest_by_source_sorted(
        &self,
        source_id: i64,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .latest_by_source_sorted(source_id, limit, sort)
            .map_err(|error| error.to_string())
    }

    fn starred_articles_sorted(
        &self,
        limit: i64,
        sort: NewsSort,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .starred_articles_sorted(limit, sort)
            .map_err(|error| error.to_string())
    }

    fn pending_analysis_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .pending_analysis_articles(limit)
            .map_err(|error| error.to_string())
    }

    fn save_article_analysis(
        &self,
        article_id: i64,
        result: &NewsAnalysisResult,
        analyzed_at: i64,
    ) -> Result<(), String> {
        self.lock()
            .save_article_analysis(article_id, result, analyzed_at)
            .map_err(|error| error.to_string())
    }

    fn mark_article_analysis_failed(
        &self,
        article_id: i64,
        analyzed_at: i64,
    ) -> Result<(), String> {
        self.lock()
            .mark_article_analysis_failed(article_id, analyzed_at)
            .map_err(|error| error.to_string())
    }

    fn articles_for_brief(
        &self,
        start: i64,
        end: i64,
        limit: i64,
    ) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .articles_for_brief(start, end, limit)
            .map_err(|error| error.to_string())
    }

    fn unclustered_articles(&self, limit: i64) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .unclustered_articles(limit)
            .map_err(|error| error.to_string())
    }

    fn articles_with_topic(&self) -> Result<Vec<NewsArticle>, String> {
        self.lock()
            .articles_with_topic()
            .map_err(|error| error.to_string())
    }

    fn create_topic(&self, topic: &devtoolbox_core::news::NewsTopic) -> Result<i64, String> {
        self.lock()
            .create_topic(topic)
            .map_err(|error| error.to_string())
    }

    fn update_topic(&self, topic: &devtoolbox_core::news::NewsTopic) -> Result<(), String> {
        self.lock()
            .update_topic(topic)
            .map_err(|error| error.to_string())
    }

    fn assign_article_topic(&self, article_id: i64, topic_id: i64) -> Result<(), String> {
        self.lock()
            .assign_article_topic(article_id, topic_id)
            .map_err(|error| error.to_string())
    }

    fn clear_topics(&self) -> Result<(), String> {
        self.lock()
            .clear_topics()
            .map_err(|error| error.to_string())
    }

    fn cached_topic_verdict(
        &self,
        article_id: i64,
        candidate_id: i64,
    ) -> Result<Option<bool>, String> {
        self.lock()
            .cached_topic_verdict(article_id, candidate_id)
            .map_err(|error| error.to_string())
    }

    fn save_topic_verdict(
        &self,
        topic_id: i64,
        article_id: i64,
        candidate_id: i64,
        same_event: bool,
        judged_at: i64,
    ) -> Result<(), String> {
        self.lock()
            .save_topic_verdict(topic_id, article_id, candidate_id, same_event, judged_at)
            .map_err(|error| error.to_string())
    }

    fn cached_enrichment(
        &self,
        topic_key: &str,
    ) -> Result<Option<devtoolbox_core::news::NewsEnrichment>, String> {
        self.lock()
            .cached_enrichment(topic_key)
            .map_err(|error| error.to_string())
    }

    fn save_enrichment(
        &self,
        enrichment: &devtoolbox_core::news::NewsEnrichment,
    ) -> Result<(), String> {
        self.lock()
            .save_enrichment(enrichment)
            .map_err(|error| error.to_string())
    }
}

// 旅行的缓存存储适配器已下沉到 infrastructure（`travel::store_adapter::TravelStoreAdapter`），
// 桌面与网页共用同一个 adapter、同一份 travel.db。
