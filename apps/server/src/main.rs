//! Self Tools loopback HTTP service for the versioned product API.
//!
//! Composition only: config (env + CLI) → runtime → routes → loopback listener
//! and graceful shutdown. The API includes local write endpoints but has no
//! per-user authentication; non-loopback binds are rejected, Host/Origin are
//! guarded, and CORS remains disabled.

mod ai_api;
mod backup_api;
mod conversation_api;
mod exploration_api;
mod gateway_auth;
mod geography_api;
mod history_enrichment_api;
mod knowledge_api;
mod language_api;
mod language_course_api;
mod language_data_api;
mod language_speaking_api;
mod language_write_api;
mod learning_api;
mod news_api;
mod openapi;
mod readiness_api;
mod routes;
mod rss_api;
mod security;
mod server_api;
mod settings_api;
mod study_board_api;
mod travel_api;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use tracing::{error, info};
use tracing_subscriber::EnvFilter;

use devtoolbox_application::history::HistoryService;
use devtoolbox_core::{AgentError, AgentRequest, AgentResponse};
use std::future::Future;
use std::pin::Pin;

/// 默认监听 loopback；当前未认证服务拒绝非 loopback bind（默认 127.0.0.1）。
const DEFAULT_BIND: &str = "127.0.0.1:8080";
/// 唯一事实源（Gate 5.5）：`history-data-pipeline/dist/history.duckdb`。
const DEFAULT_HISTORY_DB: &str = "history-data-pipeline/dist/history.duckdb";
const ENV_BIND: &str = "SELF_TOOLS_BIND";
const ENV_HISTORY_DB: &str = "SELF_TOOLS_HISTORY_DB";
/// Language / 学习库 / 设置目录。默认指向**桌面端同一个目录**，
/// 这样网页端配好的 AI provider 与学习进度，桌面端立刻可见，反之亦然。
///
/// 桌面端在 dev 构建下用 `<仓库根>/config`（见 `project_config_directory`），
/// 且两端启动时都会对同一目录加进程锁（见 `docs/operations/BACKUP_RESTORE.md`）。
/// 这里必须用同一个相对路径，否则网页端会读到一套空数据。
const ENV_DATA_DIR: &str = "SELF_TOOLS_DATA_DIR";
const DEFAULT_DATA_DIR: &str = "config";

#[derive(Debug)]
struct Config {
    bind: SocketAddr,
    history_db: PathBuf,
    data_dir: PathBuf,
}

/// 配置解析：CLI 覆盖 env，env 覆盖默认值。未知参数 → 读取错误（exit 2）。
fn load_config() -> Result<Config, String> {
    let mut bind = std::env::var(ENV_BIND)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_BIND.to_string());
    let mut history_db = std::env::var(ENV_HISTORY_DB)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_HISTORY_DB.to_string());
    // 数据目录优先级与桌面端一致：SELF_TOOLS_DATA_DIR（服务端专用）
    // > SELF_TOOLS_HOME/config（V11 统一 home）> 仓库内 config（dev 默认）。
    let mut data_dir = std::env::var(ENV_DATA_DIR)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            std::env::var_os("SELF_TOOLS_HOME")
                .filter(|home| !home.is_empty())
                .map(|home| {
                    PathBuf::from(home)
                        .join("config")
                        .to_string_lossy()
                        .into_owned()
                })
        })
        .unwrap_or_else(|| DEFAULT_DATA_DIR.to_string());

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bind" => {
                bind = args.next().ok_or("--bind requires a value")?;
            }
            "--history-db" => {
                history_db = args.next().ok_or("--history-db requires a value")?;
            }
            "--data-dir" => {
                data_dir = args.next().ok_or("--data-dir requires a value")?;
            }
            "--help" | "-h" => {
                println!(
                    "usage: devtoolbox-server [--bind ADDR] [--history-db PATH]\n\
                     env:   SELF_TOOLS_BIND (default {DEFAULT_BIND}; non-loopback rejected)\n\
                     \tSELF_TOOLS_HISTORY_DB (default {DEFAULT_HISTORY_DB})\n\
                     \tSELF_TOOLS_DATA_DIR (default {DEFAULT_DATA_DIR})\n\
                     \tRUST_LOG (default info)"
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    let bind: SocketAddr = bind
        .parse()
        .map_err(|error| format!("invalid bind address '{bind}' ({ENV_BIND}): {error}"))?;
    Ok(Config {
        bind,
        history_db: PathBuf::from(history_db),
        data_dir: PathBuf::from(data_dir),
    })
}

/// 轻量日志（Gate 9.5）：日志级别由 `RUST_LOG` 控制（默认 info）。
/// 仅记录启动 / 监听 / 知识库就绪 / 请求错误 / 关闭；不记录任何密钥。
fn init_logging() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .init();
}

/// Ctrl+C 与 SIGTERM 都触发优雅关闭（Gate 9.5）。
async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl+C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
    info!("shutdown signal received, closing HTTP server");
}

struct RuntimeAiChatRunner {
    core: Arc<devtoolbox_runtime::AppCore>,
}

impl ai_api::AiChatRunner for RuntimeAiChatRunner {
    fn chat<'a>(
        &'a self,
        request: AgentRequest,
        trace_id: String,
    ) -> Pin<Box<dyn Future<Output = Result<AgentResponse, AgentError>> + Send + 'a>> {
        Box::pin(async move {
            let sink = self.core.job_events.sink(&trace_id);
            let result = async {
                let settings = (self.core.settings_loader)().map_err(AgentError::provider)?;
                if !settings.ai.is_configured() {
                    return Err(AgentError::model_unavailable("AI provider 未配置"));
                }
                let provider = devtoolbox_runtime::personal_ai::build_provider(
                    self.core.client.clone(),
                    &settings.ai,
                );
                let progress_sink: Arc<dyn devtoolbox_core::AgentProgressSink> = sink.clone();
                let agent = devtoolbox_runtime::personal_ai::build_agent(
                    provider,
                    Arc::clone(&self.core.personal_ai),
                    Arc::clone(&self.core.ai_session),
                )
                .with_progress_sink(progress_sink);
                let mut response = self.core.ai_runs.run(&trace_id, agent.run(request)).await?;
                response.trace_id = Some(trace_id.clone());
                Ok(response)
            }
            .await;
            // 终态兜底：取消或前置失败不会经过 Agent 的 emit，也必须让订阅者收尾。
            match &result {
                Ok(_) => {
                    let _ = sink.finish_done();
                }
                Err(error) => {
                    let _ = sink.finish_failed(error.code(), error.message.clone());
                }
            }
            result
        })
    }

    fn job_events(&self) -> Option<Arc<devtoolbox_runtime::job_events::AiJobEvents>> {
        Some(Arc::clone(&self.core.job_events))
    }

    fn catalog(
        &self,
    ) -> (
        Vec<devtoolbox_core::ModuleDescriptor>,
        Vec<devtoolbox_core::ToolSpec>,
    ) {
        (
            self.core.personal_ai.modules.descriptors(),
            self.core.personal_ai.tools.specs(),
        )
    }

    fn cancel_run(&self, trace_id: &str) -> bool {
        self.core.ai_runs.cancel(trace_id)
    }

    fn confirm_travel_change(
        &self,
        proposal_id: &str,
    ) -> Result<
        devtoolbox_core::travel::TravelPlan,
        devtoolbox_application::travel::TravelPlanChangeError,
    > {
        self.core
            .travel_plan_changes
            .confirm(proposal_id, devtoolbox_infrastructure::now_unix())
    }

    fn cancel_travel_change(
        &self,
        proposal_id: &str,
    ) -> Result<(), devtoolbox_application::travel::TravelPlanChangeError> {
        self.core.travel_plan_changes.cancel(proposal_id)
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let config = match load_config() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("configuration error: {error}");
            return ExitCode::from(2);
        }
    };
    if !security::is_loopback_bind(config.bind) {
        eprintln!(
            "configuration error: unauthenticated HTTP server must bind to a loopback address; remote access requires an authenticated gateway"
        );
        return ExitCode::from(2);
    }
    init_logging();

    // ------------------------------------------------------------------
    // 共享组合根（Gate 9）
    //
    // 桌面端与网页端现在共用 `devtoolbox_runtime::AppCore`：同一份 settings、
    // 同一批 SQLite、同一套 provider。此前 server 在这里**另写了一套装配**，
    // 只覆盖一部分模块，于是 AI / Travel / 知识库 / 语言导入长期缺接口——
    // 每次补一个仍会漏，因为根因是「两套装配必然漂移」。
    // ------------------------------------------------------------------
    let core = match devtoolbox_runtime::AppCore::build(
        &config.data_dir,
        config.history_db.clone(),
        devtoolbox_runtime::server::web_trust(),
    ) {
        Ok(core) => Arc::new(core),
        Err(error) => {
            error!("runtime unavailable: {error}");
            return ExitCode::from(3);
        }
    };
    // 网页进程的 Server 写操作只可能来自局域网网关；审计来源固定标记 gateway，
    // 具体是哪个 principal 由票据绑定的 session_id 记录（不记录请求体）。
    core.server
        .actions
        .set_audit_source(devtoolbox_core::server::AuditSource::Gateway);
    info!(
        db = %config.history_db.display(),
        "runtime ready (shared with desktop)"
    );
    let ai_runner: Arc<dyn ai_api::AiChatRunner> = Arc::new(RuntimeAiChatRunner {
        core: Arc::clone(&core),
    });

    let listener = match tokio::net::TcpListener::bind(config.bind).await {
        Ok(listener) => listener,
        Err(error) => {
            error!("cannot bind {}: {error}", config.bind);
            return ExitCode::from(1);
        }
    };

    let service = HistoryService::new(Box::new(
        devtoolbox_runtime::history_query::HistoryQueryAdapter::new(Arc::clone(&core.history_repo)),
    ));
    let language_store = Arc::clone(&core.language_store);
    let content: Arc<dyn devtoolbox_application::language::LanguageStorePort> =
        Arc::clone(&core.language_port);
    let learning_os = Arc::clone(&core.learning);
    let learning = Arc::new(
        devtoolbox_application::language::LanguageLearningService::new(
            Arc::clone(&content),
            Arc::clone(&learning_os),
        ),
    );
    let dictionary = Arc::new(devtoolbox_application::language::LanguageService::new(
        Arc::clone(&content),
    ));
    let course: Arc<devtoolbox_application::language::course::CourseService> = Arc::new(
        devtoolbox_application::language::course::CourseService::new(
            Arc::clone(&core.course_store)
                as Arc<dyn devtoolbox_application::language::course::CourseStorePort>,
            Arc::clone(&core.learning),
        ),
    );
    let knowledge = Arc::clone(&core.knowledge);
    let geography: Arc<devtoolbox_application::geography::GeographyService> = Arc::new(
        devtoolbox_application::geography::GeographyService::new(Arc::clone(&core.geography_port)),
    );
    // router 需要具体的 NewsService（History 侧同理）：AppCore 保留一份。
    let news = Arc::clone(&core.news_service);
    let news_ingest = Arc::clone(&core.news_ingest);
    let news_analysis = Arc::clone(&core.news_analysis);
    let news_cluster = Arc::clone(&core.news_cluster);
    let news_enrichment = Arc::clone(&core.news_enrichment);
    let settings: Arc<dyn ai_api::SettingsAccess> = Arc::new(ai_api::FileSettingsAccess::new(
        std::path::Path::new(&config.data_dir),
    ));
    let travel = Arc::new(travel_api::TravelDeps {
        client: core.client.clone(),
        store: Arc::clone(&core.travel_store),
        registry: Arc::clone(&core.travel_registry),
        settings_loader: Arc::clone(&core.settings_loader),
    });
    // 学习板：同一份用例（桌面端命令也用它），同一份 config/study_boards.db。
    let study_board = Arc::clone(&core.study_board);
    // 跟读发音评分：与课程读写同一个 language.db。
    let speaking = Arc::clone(&core.speaking);
    // 句子挖掘：写入平台学习库（同一套 SRS）。
    let mining = Arc::clone(&core.mining);
    // 26 周能力路线图。
    let roadmap = Arc::clone(&core.roadmap);
    let speaking_practice = Arc::clone(&core.speaking_practice);
    // RSS：桌面端 8 个命令的 HTTP 等价，共用同一个仓储与抓取器。
    let rss = Arc::new(rss_api::RssDeps {
        repository: Arc::clone(&core.rss_repository),
        fetcher: Arc::new(devtoolbox_runtime::composition::FeedFetcherAdapter::new(
            core.client.clone(),
        )),
        // 文章抓取逐跳校验目标地址，绝不交给 reqwest 自动跟随重定向。
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("rss article client"),
    });

    let app = routes::router(
        Arc::new(service),
        Arc::clone(&learning),
        dictionary,
        content,
        course,
        config.data_dir.clone(),
        knowledge,
        Arc::clone(&core.conversation),
        Arc::clone(&language_store),
        travel,
        Arc::new(language_data_api::DataPaths {
            config_dir: config.data_dir.clone(),
        }),
        Arc::default(),
        settings,
        Some(ai_runner),
        learning_os,
        geography,
        news,
        news_ingest,
        news_analysis,
        news_cluster,
        news_enrichment,
        study_board,
        speaking,
        mining,
        roadmap,
        speaking_practice,
        rss,
        Arc::clone(&core.history_enrichment),
        Arc::clone(&core.server),
    );
    info!(
        bind = %config.bind,
        "HTTP server listening (loopback only; Host and browser Origin guarded; no CORS)"
    );
    match axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        Ok(()) => {
            info!("HTTP server stopped cleanly");
            ExitCode::SUCCESS
        }
        Err(error) => {
            error!("HTTP server error: {error}");
            ExitCode::from(1)
        }
    }
}
