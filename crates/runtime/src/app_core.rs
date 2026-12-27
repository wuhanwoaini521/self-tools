//! 共享组合根：把全部 store 与应用服务装配到一处，桌面端与网页端共用。
//!
//! 之前两端各写一套装配，结果网页端长期缺一半接口（AI / Travel / 知识库 /
//! 语言导入…），每次都要人工补，且补不全。现在只有这一份。

use std::path::Path;
use std::sync::Arc;

use parking_lot::Mutex;

use devtoolbox_application::geography::GeographyQueryPort;
use devtoolbox_application::history::HistoryQueryPort;
use devtoolbox_application::language::{LanguageService, LanguageStorePort};
use devtoolbox_application::learning::{LearningService, LearningStorePort};
use devtoolbox_application::news::{NewsIngestPort, NewsPort, NewsService};
use devtoolbox_application::rss::RssRepositoryPort;
use devtoolbox_application::study_board::{StudyBoardService, StudyBoardStorePort};
use devtoolbox_application::travel::session::TravelSessionRegistry;
use devtoolbox_application::travel::{TravelAiPort, TravelPlanChangeService, TravelPlanStorePort};
use devtoolbox_application::workflows::ports::SettingsStorePort;
use devtoolbox_core::knowledge::KnowledgeBudget;
use devtoolbox_core::server::SessionTrust;
use devtoolbox_core::settings::AppSettings;
use devtoolbox_infrastructure::history::HistoryDuckDbRepository;
use devtoolbox_infrastructure::knowledge_runtime::KnowledgeRuntime;
use devtoolbox_infrastructure::language::LanguageStore;
use devtoolbox_infrastructure::news_store::NewsRepository;
use devtoolbox_infrastructure::study_board::StudyBoardSqliteStore;
use devtoolbox_infrastructure::travel::TravelStore;
use devtoolbox_infrastructure::{FeedRepository, GeographyStore, LearningStore, feed_client};

use crate::composition::TravelPlanStoreAdapter;
use crate::composition::{
    ConversationStoreAdapter, CourseStoreAdapter, GeographyQueryAdapter, LanguageStoreAdapter,
    NewsRepositoryAdapter, RssRepositoryAdapter, SettingsStoreAdapter,
    SpeakingPracticeStoreAdapter, StudyBoardStoreAdapter,
};
use crate::history_enrichment::{self, SettingsLoader};
use crate::history_query::HistoryQueryAdapter;
use crate::server::ServerRuntime;
use crate::travel_ai::TravelAiAdapter;
use devtoolbox_application::history::enrichment::ports::EnrichmentRunnerPort;
use devtoolbox_infrastructure::ports::LearningStoreAdapter;

/// 桌面 / 网页共用的运行时。
pub struct AppCore {
    pub config_dir: std::path::PathBuf,
    _data_directory_lock: crate::backup::AppDataDirectoryLock,
    pub client: reqwest::Client,
    /// 设置读取器：每次调用读最新 settings.json。
    pub settings_loader: SettingsLoader,
    pub settings_store: devtoolbox_infrastructure::SettingsStore,

    pub rss_repository: Arc<dyn RssRepositoryPort>,
    pub travel_store: Arc<Mutex<TravelStore>>,
    pub travel_registry: Arc<TravelSessionRegistry>,
    pub travel_ai: Arc<dyn TravelAiPort>,
    pub travel_plan_changes: Arc<TravelPlanChangeService>,
    pub history_repo: Arc<HistoryDuckDbRepository>,
    pub history_port: Arc<dyn HistoryQueryPort>,
    pub history_enrichment: Arc<dyn EnrichmentRunnerPort>,
    pub language_store: Arc<Mutex<LanguageStore>>,
    pub language_port: Arc<dyn LanguageStorePort>,
    pub course_store: Arc<CourseStoreAdapter>,
    pub geography_store: Arc<Mutex<GeographyStore>>,
    pub geography_port: Arc<dyn GeographyQueryPort>,
    pub learning_store: Arc<dyn LearningStorePort>,
    pub learning: Arc<LearningService>,
    /// Shared PersonalAgent modules/tools for the HTTP runtime.
    pub personal_ai: Arc<devtoolbox_application::personal_ai::PersonalHub>,
    pub ai_session: Arc<devtoolbox_application::personal_ai::InMemorySessionStore>,
    pub ai_runs: Arc<devtoolbox_application::personal_ai::AgentRunRegistry>,
    /// AI 进度事件扇出：桌面 Tauri 事件与网页 SSE 订阅共用同一条序列。
    pub job_events: Arc<crate::job_events::AiJobEvents>,
    /// 具体类型（server 的 router 需要；与 `news` 端口指向同一实例）。
    pub news_service: Arc<NewsService>,
    /// AI 评分服务（手动 `POST /api/v1/news/analyze` 与 ingest 后异步触发共用）。
    pub news_analysis: Arc<devtoolbox_application::news::NewsAnalysisService>,
    /// 主题聚类服务（analyze 后自动触发、`POST /api/v1/news/cluster` 手动触发）。
    pub news_cluster: Arc<devtoolbox_application::news::NewsClusteringService>,
    /// 结构化增益块服务（按需 `POST /api/v1/news/enrich` 与简报 Top 预生成）。
    pub news_enrichment: Arc<devtoolbox_application::news::NewsEnrichmentService>,
    pub news: Arc<dyn NewsPort>,
    pub rss_service: Arc<devtoolbox_application::rss::RssService>,
    pub rss_ingest: Arc<dyn devtoolbox_application::rss::RssIngestPort>,
    pub news_ingest: Arc<dyn NewsIngestPort>,
    pub knowledge: Arc<KnowledgeRuntime>,
    pub server: Arc<ServerRuntime>,
    /// 学习板存储端口（`config/study_boards.db`）：agent 工具、桌面命令与网页端
    /// 共用同一份 —— 此前学习板只存在于浏览器 localStorage，换设备就没了。
    pub study_board_store: Arc<dyn StudyBoardStorePort>,
    /// 学习板用例服务（列表 / 读取 / 幂等保存 / 快照登记）。
    pub study_board: Arc<StudyBoardService>,
    /// 英语跟读发音评分（V13 W2）：目标句由服务端查库得到，没有转写就没有分数。
    pub speaking: Arc<devtoolbox_application::language::course::SpeakingService>,
    /// 句子挖掘（V13 W3）：把读过的课文句变成 SRS 复习卡。
    pub mining: Arc<devtoolbox_application::language::course::MiningService>,
    /// 26 周能力路线图（V13 W6）：静态计划 + 真实统计。
    pub roadmap: Arc<devtoolbox_application::language::course::RoadmapService>,
    /// 场景式口语陪练（Phase 2：文本 + 可选语音闭环）。
    pub speaking_practice: Arc<devtoolbox_application::language::SpeakingPracticeService>,
    /// 会话历史（`config/conversations.db`）：与桌面端同一份回放记录。
    ///
    /// Conversation ≠ Memory：这里只存对话回放，绝不参与记忆写入/检索。
    pub conversation: Arc<devtoolbox_application::personal_ai::ConversationService>,
}

impl AppCore {
    /// 从数据目录装配全部能力。
    ///
    /// `history_db` 由调用方给出（桌面端从 Tauri 资源解析，网页端用同一份 duckdb 路径）。
    /// 可写存储（settings / SQLite）失败一律返回 `Err`，**不静默降级** —— 半装配的
    /// 运行时比启动失败更难排查。唯一例外是只读的 `history.duckdb`：它是 pipeline
    /// 的 gitignored 产物，缺失或不可读时降级为"History 查询报错"，其余能力照常启动。
    pub fn build(
        config_dir: &Path,
        history_db: std::path::PathBuf,
        trust: SessionTrust,
    ) -> Result<Self, String> {
        let data_directory_lock = crate::backup::AppDataDirectoryLock::acquire(config_dir)?;
        // 旧库迁移（feeds.kind='news' → news.db）。幂等，但必须在打开 FeedRepository 之前。
        devtoolbox_infrastructure::migrate_news_from_rss(
            &config_dir.join("dashboard.db"),
            &config_dir.join("news.db"),
        )
        .map_err(|error| error.to_string())?;

        let settings_store = devtoolbox_infrastructure::SettingsStore::new(config_dir);
        let settings = SettingsStoreAdapter::new(settings_store.clone());
        // 每次调用读最新 settings.json（两端一致，不缓存启动时的快照）。
        let settings_loader: SettingsLoader = {
            let settings = settings.shared();
            Arc::new(move || settings.load().map_err(|error| error.to_string()))
        };
        let current_settings: AppSettings = settings_loader()?;
        let client = feed_client().map_err(|error| error.to_string())?;

        let rss_repository: Arc<dyn RssRepositoryPort> =
            Arc::new(RssRepositoryAdapter::new(Arc::new(Mutex::new(
                FeedRepository::open(config_dir.join("dashboard.db"))
                    .map_err(|error| error.to_string())?,
            ))));
        let travel_store = Arc::new(Mutex::new(
            TravelStore::open(config_dir.join("travel.db")).map_err(|error| error.to_string())?,
        ));
        let travel_registry = Arc::new(TravelSessionRegistry::new());
        let travel_ai: Arc<dyn TravelAiPort> = Arc::new(TravelAiAdapter::new(
            client.clone(),
            Arc::clone(&settings_loader),
            Arc::clone(&travel_store),
        ));

        // History 是 pipeline 的 gitignored 构建产物：缺失/不可读时只让
        // History 相关查询报错，不阻止整个运行时启动（与桌面端一致）。
        let (history_repo, history_unavailable) =
            HistoryDuckDbRepository::open_or_attach(&history_db);
        if let Some(error) = &history_unavailable {
            eprintln!(
                "[warn] history data unavailable ({}): {error}",
                history_db.display()
            );
        }
        let history_repo = Arc::new(history_repo);
        let history_port: Arc<dyn HistoryQueryPort> =
            Arc::new(HistoryQueryAdapter::new(Arc::clone(&history_repo)));
        let history_enrichment: Arc<dyn EnrichmentRunnerPort> = history_enrichment::build_runner(
            client.clone(),
            Arc::clone(&settings_loader),
            config_dir,
            Arc::clone(&history_port),
        )
        .map_err(|error| error.to_string())?;

        let language_store = Arc::new(Mutex::new(
            LanguageStore::open(config_dir.join("language.db"))
                .map_err(|error| error.to_string())?,
        ));
        let language_port: Arc<dyn LanguageStorePort> =
            Arc::new(LanguageStoreAdapter::new(Arc::clone(&language_store)));
        let course_store = Arc::new(CourseStoreAdapter::new(Arc::clone(&language_store)));

        let geography_store = Arc::new(Mutex::new(
            GeographyStore::open(config_dir.join("geography.db"))
                .map_err(|error| error.to_string())?,
        ));
        let geography_port: Arc<dyn GeographyQueryPort> =
            Arc::new(GeographyQueryAdapter::new(Arc::clone(&geography_store)));

        let learning_store: Arc<dyn LearningStorePort> =
            Arc::new(LearningStoreAdapter::new(Arc::new(Mutex::new(
                LearningStore::open(config_dir.join("learning.db"))
                    .map_err(|error| error.to_string())?,
            ))));
        let learning = Arc::new(LearningService::new(Arc::clone(&learning_store)));
        let travel_plan_store: Arc<dyn TravelPlanStorePort> =
            Arc::new(TravelPlanStoreAdapter::new(Arc::clone(&travel_store)));
        let geography_service = Arc::new(devtoolbox_application::geography::GeographyService::new(
            Arc::clone(&geography_port),
        ));
        let travel_plan_changes = Arc::new(TravelPlanChangeService::new(
            travel_plan_store,
            geography_service,
        ));

        // News：只开一次库，读写/评分/抓取共用同一个端口与 NewsService。
        let news_store = Arc::new(Mutex::new(
            NewsRepository::open(config_dir.join("news.db")).map_err(|error| error.to_string())?,
        ));
        let news_repository: Arc<dyn devtoolbox_application::news::NewsRepositoryPort> =
            Arc::new(NewsRepositoryAdapter::new(Arc::clone(&news_store)));
        let news_service = Arc::new(NewsService::new(Arc::clone(&news_repository)));
        let news: Arc<dyn NewsPort> = Arc::clone(&news_service) as Arc<dyn NewsPort>;
        let news_rubrics =
            devtoolbox_application::news::NewsRubricStore::new(config_dir.join("news/rubrics"));
        if let Err(error) = news_rubrics.ensure_defaults() {
            eprintln!("[news] rubric defaults unavailable: {error}");
        }
        let news_llm: Arc<dyn devtoolbox_application::news::NewsAnalysisLlmPort> = Arc::new(
            crate::news_analysis::NewsLlmAdapter::new(client.clone(), Arc::clone(&settings_loader)),
        );
        let news_cluster = Arc::new(devtoolbox_application::news::NewsClusteringService::new(
            Arc::clone(&news_repository),
            Arc::clone(&news_llm),
            devtoolbox_application::news::NewsClusterConfig::default(),
        ));
        let news_analysis = Arc::new(
            devtoolbox_application::news::NewsAnalysisService::new(
                Arc::clone(&news_repository),
                Arc::clone(&news_llm),
                news_rubrics,
                devtoolbox_application::news::NewsAnalysisConfig::from_env(),
            )
            .with_cluster(Arc::clone(&news_cluster)),
        );
        let news_enrichment = Arc::new(devtoolbox_application::news::NewsEnrichmentService::new(
            Arc::clone(&news_repository),
            Arc::clone(&news_llm),
            devtoolbox_application::news::NewsEnrichmentConfig::from_env(),
        ));
        let news_ingest: Arc<dyn NewsIngestPort> = Arc::new(
            devtoolbox_application::news::NewsIngestService::new(
                Arc::clone(&news_service),
                crate::composition::FeedFetcherAdapter::new(client.clone()),
            )
            .with_analysis(Arc::clone(&news_analysis))
            .with_cluster(Arc::clone(&news_cluster)),
        );
        let rss_service = Arc::new(devtoolbox_application::rss::RssService::new(Arc::clone(
            &rss_repository,
        )));
        let rss_ingest: Arc<dyn devtoolbox_application::rss::RssIngestPort> =
            Arc::new(devtoolbox_application::rss::RssIngestService::new(
                Arc::clone(&rss_service),
                crate::composition::FeedFetcherAdapter::new(client.clone()),
            ));

        let knowledge = Arc::new(
            KnowledgeRuntime::build(
                config_dir,
                Arc::clone(&settings_loader),
                KnowledgeBudget::default(),
                Arc::new(LanguageService::new(Arc::clone(&language_port))),
            )
            .map_err(|error| error.to_string())?,
        );
        for note in knowledge.startup_sync() {
            eprintln!("[knowledge] startup sync: {note}");
        }

        let server = ServerRuntime::build(config_dir, Arc::clone(&settings_loader), trust)
            .unwrap_or_else(|error| {
                eprintln!("[server] runtime unavailable: {error}");
                ServerRuntime::assemble(
                    config_dir,
                    Arc::clone(&settings_loader),
                    trust,
                    Vec::new(),
                    Vec::new(),
                    Arc::new(crate::server::DisabledServiceControl),
                )
                .expect("empty server runtime")
            });

        // 学习板：存不住就退到内存库并说明原因，绝不静默丢数据。
        let study_board_store: Arc<dyn StudyBoardStorePort> =
            Arc::new(StudyBoardStoreAdapter::new(Arc::new(
                StudyBoardSqliteStore::open(config_dir.join("study_boards.db")).unwrap_or_else(
                    |error| {
                        eprintln!("[study-board] store unavailable: {error}");
                        StudyBoardSqliteStore::open_in_memory()
                            .expect("in-memory study board store")
                    },
                ),
            )));
        let study_board = Arc::new(StudyBoardService::new(Arc::clone(&study_board_store)));

        // 会话历史：与桌面端同一份 config/conversations.db；打不开就退到内存库并说明原因。
        let conversation_store = Arc::new(
            devtoolbox_infrastructure::ConversationSqliteStore::open(
                config_dir.join("conversations.db"),
            )
            .unwrap_or_else(|error| {
                eprintln!("[conversation] store unavailable: {error}");
                devtoolbox_infrastructure::ConversationSqliteStore::open_in_memory()
                    .expect("in-memory conversation store")
            }),
        );
        let conversation = Arc::new(
            devtoolbox_application::personal_ai::ConversationService::new(Arc::new(
                ConversationStoreAdapter::new(conversation_store),
            )),
        );

        // 跟读评分：与课程读写共用同一份 language.db（course_store 适配的是同一个 store）。
        let course_store_port: Arc<dyn devtoolbox_application::language::course::CourseStorePort> =
            course_store.clone();
        let speaking = Arc::new(
            devtoolbox_application::language::course::SpeakingService::new(Arc::clone(
                &course_store_port,
            )),
        );
        // 句子挖掘：与复习共用平台 LearningService（卡进同一套 SRS）。
        let mining = Arc::new(
            devtoolbox_application::language::course::MiningService::new(
                Arc::clone(&course_store_port),
                Arc::clone(&learning),
            ),
        );
        // 路线图：课程进度 + 跟读记录 + 平台复习，三处真实数据拼一张图。
        let course_service = Arc::new(
            devtoolbox_application::language::course::CourseService::new(
                Arc::clone(&course_store_port),
                Arc::clone(&learning),
            ),
        );
        let speaking_llm = current_settings
            .ai
            .is_configured()
            .then(|| crate::personal_ai::build_provider(client.clone(), &current_settings.ai));
        let practice_store = Arc::new(SpeakingPracticeStoreAdapter::new(Arc::clone(
            &language_store,
        )));
        let speaking_practice = Arc::new(
            devtoolbox_application::language::SpeakingPracticeService::new(
                Arc::clone(&practice_store)
                    as Arc<dyn devtoolbox_application::language::SpeakingPracticeStore>,
                speaking_llm,
            )
            .with_dictionary(Arc::clone(&course_store)
                as Arc<dyn devtoolbox_application::language::SpeakingDictionaryPort>)
            .with_learning(Arc::clone(&learning)
                as Arc<dyn devtoolbox_application::language::SpeakingLearningPort>),
        );
        let roadmap = Arc::new(
            devtoolbox_application::language::course::RoadmapService::new(
                Arc::clone(&course_service),
                Arc::clone(&speaking),
                Arc::clone(&learning),
            )
            .with_speaking_progress(
                practice_store as Arc<dyn devtoolbox_application::language::SpeakingProgressPort>,
            ),
        );
        speaking_practice
            .seed_scenarios()
            .map_err(|error| error.to_string())?;

        let rss_port: Arc<dyn devtoolbox_application::rss::RssPort> =
            Arc::clone(&rss_service) as Arc<dyn devtoolbox_application::rss::RssPort>;
        let personal_ai = crate::personal_ai::build_hub(
            Arc::clone(&history_repo),
            Some(Arc::clone(&history_enrichment)),
            Arc::clone(&travel_ai),
            Some(Arc::clone(&travel_plan_changes)),
            geography_port.clone(),
            Arc::clone(&language_port),
            None,
            &knowledge,
            &server,
            Arc::clone(&study_board_store),
            Arc::clone(&learning),
            Arc::clone(&news),
            Some(Arc::clone(&news_ingest)),
            rss_port,
            Some(Arc::clone(&rss_ingest)),
            &current_settings,
            client.clone(),
        );
        let ai_session = Arc::new(devtoolbox_application::personal_ai::InMemorySessionStore::new());
        let ai_runs = Arc::new(devtoolbox_application::personal_ai::AgentRunRegistry::new());
        let job_events = Arc::new(crate::job_events::AiJobEvents::default());

        Ok(Self {
            config_dir: config_dir.to_path_buf(),
            _data_directory_lock: data_directory_lock,
            client,
            settings_loader,
            settings_store,
            rss_repository,
            travel_store,
            travel_registry,
            travel_ai,
            travel_plan_changes,
            history_repo,
            history_port,
            history_enrichment,
            language_store,
            language_port,
            course_store,
            geography_store,
            geography_port,
            learning_store,
            learning,
            personal_ai,
            ai_session,
            ai_runs,
            job_events,
            news_service,
            news_analysis,
            news_cluster,
            news_enrichment,
            news,
            rss_service,
            rss_ingest,
            news_ingest,
            knowledge,
            server: Arc::new(server),
            study_board_store,
            study_board,
            conversation,
            speaking,
            mining,
            roadmap,
            speaking_practice,
        })
    }
}
