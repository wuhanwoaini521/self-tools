//! News 的 HTTP 接口（网页端）。
//!
//! 重点：**推荐订阅源目录是 `core::news::recommended_sources()` 里的纯函数**
//! （22 条，跨五个分类），不依赖数据库也不依赖网络。网页端看不到推荐源，
//! 纯粹是因为这个端点没接上——不是数据缺失。
//!
//! 桌面端 `news_recommended` 会先滤掉「用户已订阅」的 url，这里保持同样语义：
//! 列表来源唯一（core 目录），不重复订阅。

use std::sync::Arc;

use devtoolbox_application::news::{
    NewsAnalysisReport, NewsAnalysisService, NewsArticle, NewsCategory, NewsClusteringService,
    NewsEnrichBriefReport, NewsEnrichBriefStatus, NewsEnrichment, NewsEnrichmentOutcome,
    NewsEnrichmentRunStatus, NewsEnrichmentService, NewsError, NewsIngestPort, NewsPort,
    NewsService, NewsSort, NewsTopic,
};
use serde::Deserialize;

use crate::ai_api::ApiError;

/// `GET /api/v1/news/recommended`
pub async fn recommended(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let view = news.sources().map_err(|error| ApiError {
        code: "news_failed",
        message: error.to_string(),
    })?;
    let existing: Vec<String> = view
        .sources
        .iter()
        .map(|source| source.url.clone())
        .collect();

    let list: Vec<serde_json::Value> = devtoolbox_application::news::recommended_sources()
        .into_iter()
        .filter(|candidate| !existing.contains(&candidate.url))
        .map(|candidate| {
            serde_json::json!({
                "name": candidate.name,
                "url": candidate.url,
                "site_url": candidate.site_url,
                "category": candidate.category,
                "note": candidate.note,
                "verified_on": candidate.verified_on,
            })
        })
        .collect();
    // 前端契约：`news_recommended` 返回**裸数组**（与桌面端一致）。
    Ok(axum::Json(serde_json::json!(list)))
}

/// `GET /api/v1/news/sources` —— 已订阅源 + 概览。
pub async fn sources(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let view = news.sources().map_err(|error| ApiError {
        code: "news_failed",
        message: error.to_string(),
    })?;
    let items: Vec<serde_json::Value> = view.sources.iter().map(source_json).collect();
    Ok(axum::Json(serde_json::json!({
        "sources": items,
        "health": match view.health {
            devtoolbox_application::news::NewsSourceHealth::Degraded => "degraded",
            devtoolbox_application::news::NewsSourceHealth::Healthy => "healthy",
        },
    })))
}

/// `GET /api/v1/news/headlines?scope=all|starred|by_category&limit=30&sort=time|score`
///
/// scope 语义与桌面端 `news_headlines` 一致；默认 `all`。
/// `sort=score`：已评分按分数降序在前，未评分排后按时间倒序。
pub async fn headlines(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Query(params): axum::extract::Query<HeadlinesQuery>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let limit = params.limit.unwrap_or(30).clamp(1, 200) as i64;
    let sort_raw = params
        .sort
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("time");
    let sort = NewsSort::from_id(sort_raw).ok_or_else(|| ApiError {
        code: "invalid",
        message: format!("sort must be time or score: {sort_raw}"),
    })?;
    let topics = match params.scope.as_deref().unwrap_or("all") {
        "starred" => news.starred_topics(limit, sort),
        "by_category" => {
            let Some(category) = params.category.as_deref().and_then(parse_category) else {
                return Err(ApiError {
                    code: "invalid",
                    message: "scope=by_category 需要合法的 category".to_string(),
                });
            };
            news.by_category_topics(category, limit, sort)
        }
        "by_source" => {
            let Some(source_id) = params.source_id else {
                return Err(ApiError {
                    code: "invalid",
                    message: "scope=by_source 需要 source_id".to_string(),
                });
            };
            news.by_source_topics(source_id, limit, sort)
        }
        _ => news.latest_topics(limit, sort),
    }
    .map_err(|error| ApiError {
        code: "news_failed",
        message: error.to_string(),
    })?;
    Ok(axum::Json(serde_json::json!(
        topics.iter().map(topic_json).collect::<Vec<_>>()
    )))
}

/// `POST /api/v1/news/cluster[?rebuild=1]` —— 手动触发主题聚类。
///
/// 缺省增量只处理 `topic_id` 为空的文章；`rebuild=1` 清空主题后全量重跑。
/// AI 未配置/调用失败/解析失败均降级为相似度结论，200 返回统计与降级原因。
pub async fn cluster(
    axum::Extension(cluster): axum::Extension<Arc<NewsClusteringService>>,
    axum::extract::Query(query): axum::extract::Query<ClusterQuery>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let rebuild = query.rebuild.as_deref().is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    });
    let report = cluster
        .cluster_pending(rebuild)
        .await
        .map_err(|error| ApiError {
            code: "news_cluster_failed",
            message: error.to_string(),
        })?;
    Ok(axum::Json(serde_json::json!({
        "processed": report.processed,
        "created_topics": report.created_topics,
        "joined_topics": report.joined_topics,
        "ai_judged": report.ai_judged,
        "ai_cache_hits": report.ai_cache_hits,
        "ai_degraded": report.ai_degraded,
        "degraded_reasons": report.degraded_reasons,
    })))
}

/// `POST /api/v1/news/analyze[?limit=N]`（也接受 JSON body `{"limit": N}`）。
///
/// 批量增量分析未评分文章；AI 未配置返回 200 + `status=not_configured`，
/// 不崩溃也不抛错误。可配上限：env `SELF_TOOLS_NEWS_ANALYZE_BATCH`（默认 20，
/// 硬上限 100）与 `SELF_TOOLS_NEWS_ANALYZE_CONCURRENCY`（默认 3，硬上限 8）。
pub async fn analyze(
    axum::Extension(analysis): axum::Extension<Arc<NewsAnalysisService>>,
    axum::extract::Query(query): axum::extract::Query<AnalyzeQuery>,
    body: axum::body::Bytes,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let mut limit = query.limit;
    if !body.is_empty() {
        let value: serde_json::Value = serde_json::from_slice(&body).map_err(|error| ApiError {
            code: "invalid",
            message: format!("invalid analyze request json: {error}"),
        })?;
        if limit.is_none() {
            limit = value
                .get("limit")
                .and_then(serde_json::Value::as_u64)
                .map(|value| value as usize);
        }
    }
    let report = analysis
        .analyze_pending(limit)
        .await
        .map_err(|error| ApiError {
            code: "news_analyze_failed",
            message: error.to_string(),
        })?;
    Ok(axum::Json(analysis_report_json(&report)))
}

/// `POST /api/v1/news/enrich` —— 按需生成单个主题组 / 单条新闻的结构化增益块。
///
/// body：`{"topic_key": "topic:1"}`（兼容 `topic_id: 1` 或 `topic` 字段），
/// 可选 `force: true` 强制重生成；缓存命中（ready）直接返回不调 AI；
/// AI 未配置返回 200 + `status=not_configured`。
pub async fn enrich(
    axum::Extension(enrichment): axum::Extension<Arc<NewsEnrichmentService>>,
    body: axum::body::Bytes,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let request: EnrichRequest = if body.is_empty() {
        EnrichRequest::default()
    } else {
        serde_json::from_slice(&body).map_err(|error| ApiError {
            code: "news_enrich_invalid_request",
            message: format!("invalid enrich request json: {error}"),
        })?
    };
    let key = enrich_topic_key(
        request.topic_key.as_deref(),
        request.topic.as_deref(),
        request.topic_id,
    )?;
    let outcome = enrichment
        .enrich_topic(&key, request.force.unwrap_or(false))
        .await
        .map_err(enrich_error)?;
    Ok(axum::Json(enrich_outcome_json(&outcome)))
}

/// `GET /api/v1/news/enrich?topic_key=topic:1` —— 查询已缓存增益块。
///
/// 也接受 `topic=` 与 `topic_id=`；未缓存返回 200 `found=false`。
pub async fn enrich_lookup(
    axum::Extension(enrichment): axum::Extension<Arc<NewsEnrichmentService>>,
    axum::extract::Query(query): axum::extract::Query<EnrichLookupQuery>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let key = enrich_topic_key(
        query.topic_key.as_deref(),
        query.topic.as_deref(),
        query.topic_id,
    )?;
    let cached = enrichment.cached(&key).map_err(enrich_error)?;
    Ok(axum::Json(serde_json::json!({
        "topic_key": key,
        "found": cached.is_some(),
        "enrichment": cached.as_ref().map(enrichment_json),
    })))
}

/// `POST /api/v1/news/enrich/brief?date=YYYY-MM-DD&limit=N[&force=1]`
///
/// 预生成当日简报 Top 条目的增益块（限并发，默认跳过已缓存 ready 条目）。
pub async fn enrich_brief(
    axum::Extension(enrichment): axum::Extension<Arc<NewsEnrichmentService>>,
    axum::extract::Query(query): axum::extract::Query<EnrichBriefQuery>,
    body: axum::body::Bytes,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let mut date = query.date;
    let mut limit = query.limit;
    let mut force = query.force.as_deref().is_some_and(is_truthy);
    if !body.is_empty() {
        let request: EnrichBriefRequest =
            serde_json::from_slice(&body).map_err(|error| ApiError {
                code: "news_enrich_invalid_request",
                message: format!("invalid enrich brief request json: {error}"),
            })?;
        if date.is_none() {
            date = request.date;
        }
        if limit.is_none() {
            limit = request.limit;
        }
        if query.force.is_none() {
            force = request.force.unwrap_or(false);
        }
    }
    let report = enrichment
        .enrich_brief(date.as_deref(), limit, force)
        .await
        .map_err(|error| match error {
            NewsError::InvalidDate(_) => ApiError {
                code: "news_invalid_date",
                message: error.to_string(),
            },
            other => enrich_error(other),
        })?;
    Ok(axum::Json(enrich_brief_report_json(&report)))
}

fn is_truthy(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes"
    )
}

fn enrich_topic_key(
    topic_key: Option<&str>,
    topic: Option<&str>,
    topic_id: Option<i64>,
) -> Result<String, ApiError> {
    let explicit = topic_key
        .or(topic)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(value) = explicit {
        return Ok(value.to_string());
    }
    if let Some(topic_id) = topic_id {
        return Ok(format!("topic:{topic_id}"));
    }
    Err(ApiError {
        code: "news_enrich_invalid_request",
        message: "enrich 需要 topic_key（如 topic:1 / article:7）或 topic_id".to_string(),
    })
}

fn enrich_error(error: NewsError) -> ApiError {
    match error {
        NewsError::TopicNotFound(_) => ApiError {
            code: "news_enrich_topic_not_found",
            message: error.to_string(),
        },
        other => ApiError {
            code: "news_enrich_failed",
            message: other.to_string(),
        },
    }
}

fn enrichment_json(enrichment: &NewsEnrichment) -> serde_json::Value {
    serde_json::json!({
        "topic_key": enrichment.topic_key,
        "background": enrichment.background,
        "impact": enrichment.impact,
        "discussion": enrichment.discussion,
        "generated_at": enrichment.generated_at,
        "status": enrichment.status.id(),
        "model": enrichment.model,
    })
}

fn enrich_outcome_json(outcome: &NewsEnrichmentOutcome) -> serde_json::Value {
    let message = match outcome.status {
        NewsEnrichmentRunStatus::Ready => "增益块已生成",
        NewsEnrichmentRunStatus::Cached => "命中已缓存增益块",
        NewsEnrichmentRunStatus::Failed => "AI 生成失败，已记录 failed 状态，可稍后重试",
        NewsEnrichmentRunStatus::NotConfigured => {
            "AI provider 未配置：请在设置 → AI 中填写 base_url 与 model"
        }
    };
    serde_json::json!({
        "status": outcome.status.id(),
        "configured": outcome.configured,
        "cached": outcome.cached,
        "topic_key": outcome.topic_key,
        "enrichment": outcome.enrichment.as_ref().map(enrichment_json),
        "message": message,
    })
}

fn enrich_brief_report_json(report: &NewsEnrichBriefReport) -> serde_json::Value {
    let message = match report.status {
        NewsEnrichBriefStatus::Completed => "简报 Top 增益块预生成完成",
        NewsEnrichBriefStatus::NotConfigured => {
            "AI provider 未配置：请在设置 → AI 中填写 base_url 与 model"
        }
    };
    serde_json::json!({
        "status": report.status.id(),
        "configured": report.configured,
        "date": report.date,
        "requested": report.requested,
        "generated": report.generated,
        "cached": report.cached,
        "failed": report.failed,
        "concurrency": report.concurrency,
        "message": message,
    })
}

/// `GET /api/v1/news/brief?date=YYYY-MM-DD`（缺省 = 当前 UTC 日）。
///
/// 每日简报：按分类配额选 Top（总上限 20、每类上限 6、阈值 5.0），
/// 不足时放宽阈值补齐并在条目/小节/顶层标注 `relaxed`。支持近几日回看，
/// 日期口径为 `published_at`（缺失时回退 `analyzed_at`）。
pub async fn brief(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Query(query): axum::extract::Query<BriefQuery>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let brief = news
        .brief(query.date.as_deref())
        .map_err(|error| match error {
            devtoolbox_application::news::NewsError::InvalidDate(_) => ApiError {
                code: "news_invalid_date",
                message: error.to_string(),
            },
            other => ApiError {
                code: "news_failed",
                message: other.to_string(),
            },
        })?;
    let sections: Vec<serde_json::Value> = brief
        .sections
        .iter()
        .map(|section| {
            let items: Vec<serde_json::Value> = section
                .items
                .iter()
                .map(|item| {
                    let mut value = topic_json(&item.topic);
                    value["relaxed"] = serde_json::json!(item.relaxed);
                    value
                })
                .collect();
            serde_json::json!({
                "category": section.category.id(),
                "label": section.label,
                "relaxed": section.relaxed,
                "count": items.len(),
                "items": items,
            })
        })
        .collect();
    Ok(axum::Json(serde_json::json!({
        "date": brief.date,
        "generated_at": brief.generated_at,
        "threshold": brief.threshold,
        "total_limit": brief.total_limit,
        "per_category_limit": brief.per_category_limit,
        "relaxed": brief.relaxed,
        "total": brief.total,
        "sections": sections,
    })))
}

fn analysis_report_json(report: &NewsAnalysisReport) -> serde_json::Value {
    let message = match report.status {
        devtoolbox_application::news::NewsAnalysisRunStatus::NotConfigured => {
            "AI provider 未配置：请在设置 → AI 中填写 base_url 与 model"
        }
        devtoolbox_application::news::NewsAnalysisRunStatus::NoPending => "没有待分析的新闻",
        devtoolbox_application::news::NewsAnalysisRunStatus::Completed => "本批新闻分析完成",
        devtoolbox_application::news::NewsAnalysisRunStatus::Busy => "已有分析批次正在运行",
    };
    serde_json::json!({
        "status": report.status.id(),
        "configured": report.configured,
        "analyzed": report.analyzed,
        "failed": report.failed,
        "processed": report.processed,
        "batch_limit": report.batch_limit,
        "message": message,
    })
}

/// `GET /api/v1/news/search?q=…&limit=20`
pub async fn search(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Query(params): axum::extract::Query<SearchQuery>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let query = params.q.trim().to_string();
    if query.is_empty() {
        return Ok(axum::Json(serde_json::json!(
            Vec::<serde_json::Value>::new()
        )));
    }
    let articles = news
        .search(&query, params.limit.unwrap_or(20).clamp(1, 200) as i64)
        .map_err(|error| ApiError {
            code: "news_failed",
            message: error.to_string(),
        })?;
    Ok(axum::Json(serde_json::json!(
        articles.iter().map(article_json).collect::<Vec<_>>()
    )))
}

/// `GET /api/v1/news/starred?limit=20`
pub async fn starred(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Query(params): axum::extract::Query<LimitQuery>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let articles = news
        .starred(params.limit.unwrap_or(20).clamp(1, 200) as i64)
        .map_err(|error| ApiError {
            code: "news_failed",
            message: error.to_string(),
        })?;
    Ok(axum::Json(serde_json::json!(
        articles.iter().map(article_json).collect::<Vec<_>>()
    )))
}

/// `POST /api/v1/news/sources` —— 订阅一个源。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddSourceRequest {
    pub url: String,
    #[serde(default)]
    pub category: Option<String>,
}

/// `POST /api/v1/news/refresh`
///
/// **网页端此前完全没有刷新入口**：`news_refresh_now` 只是 Tauri 命令，
/// transport 里没有对应映射，于是浏览器打开 News 页点刷新只会得到
/// 「尚无网页端接口」—— 这台机器明明就是服务器，抓取链路也全在本地。
///
/// 现在补上：与桌面端调用**同一个** `NewsIngestPort::refresh`。
pub async fn refresh(
    axum::Extension(ingest): axum::Extension<Arc<dyn NewsIngestPort>>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let report = ingest.refresh().await.map_err(|error| ApiError {
        code: "news_refresh_failed",
        message: error.to_string(),
    })?;
    Ok(axum::Json(serde_json::json!({
        "new_articles": report.new_articles,
        "failures": report
            .failures
            .iter()
            .map(|failure| serde_json::json!({
                "source": failure.source,
                "message": failure.message,
            }))
            .collect::<Vec<_>>(),
    })))
}

pub async fn add_source(
    axum::Extension(ingest): axum::Extension<Arc<dyn NewsIngestPort>>,
    axum::Json(request): axum::Json<AddSourceRequest>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let category = request
        .category
        .as_deref()
        .and_then(parse_category)
        .unwrap_or(NewsCategory::World);
    let source = ingest
        .add_source(&request.url, category)
        .await
        .map_err(|error| ApiError {
            code: "news_add_source_failed",
            message: error.to_string(),
        })?;
    Ok(axum::Json(
        serde_json::json!({ "source": source_json(&source) }),
    ))
}

/// `POST /api/v1/news/sources/{id}/remove` —— 取消订阅。
pub async fn remove_source(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Path(source_id): axum::extract::Path<i64>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    news.remove_source(source_id).map_err(|error| ApiError {
        code: "news_remove_source_failed",
        message: error.to_string(),
    })?;
    Ok(axum::Json(serde_json::json!({ "ok": true })))
}

/// `POST /api/v1/news/articles/{id}/star` —— 收藏 / 取消。
pub async fn toggle_star(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Path(article_id): axum::extract::Path<i64>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let starred = news.toggle_star(article_id).map_err(|error| ApiError {
        code: "news_failed",
        message: error.to_string(),
    })?;
    Ok(axum::Json(serde_json::json!({ "starred": starred })))
}

/// `POST /api/v1/news/articles/{id}/read` —— 标记已读。
pub async fn mark_read(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Path(article_id): axum::extract::Path<i64>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    news.mark_read(article_id).map_err(|error| ApiError {
        code: "news_failed",
        message: error.to_string(),
    })?;
    Ok(axum::Json(serde_json::json!({ "ok": true })))
}

/// `POST /api/v1/news/sources/{id}/category` —— 改新闻源分类（与 RSS 无关）。
pub async fn set_category(
    axum::Extension(news): axum::Extension<Arc<NewsService>>,
    axum::extract::Path(source_id): axum::extract::Path<i64>,
    axum::Json(request): axum::Json<SetCategoryRequest>,
) -> Result<axum::Json<serde_json::Value>, ApiError> {
    let category = parse_category(&request.category).ok_or_else(|| ApiError {
        code: "news_invalid_category",
        message: format!("unknown news category: {}", request.category),
    })?;
    news.set_category(source_id, category)
        .map_err(|error| ApiError {
            code: "news_failed",
            message: error.to_string(),
        })?;
    Ok(axum::Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub struct SetCategoryRequest {
    pub category: String,
}

#[derive(Debug, Deserialize)]
pub struct LimitQuery {
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct HeadlinesQuery {
    pub scope: Option<String>,
    pub source_id: Option<i64>,
    pub category: Option<String>,
    pub limit: Option<usize>,
    pub sort: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AnalyzeQuery {
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct BriefQuery {
    pub date: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ClusterQuery {
    pub rebuild: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct EnrichRequest {
    pub topic_key: Option<String>,
    pub topic: Option<String>,
    pub topic_id: Option<i64>,
    pub force: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct EnrichLookupQuery {
    pub topic_key: Option<String>,
    pub topic: Option<String>,
    pub topic_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct EnrichBriefQuery {
    pub date: Option<String>,
    pub limit: Option<usize>,
    pub force: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct EnrichBriefRequest {
    pub date: Option<String>,
    pub limit: Option<usize>,
    pub force: Option<bool>,
}

/// 分类字符串 → 枚举（与桌面端 `parse_news_category` 同语义）。
fn parse_category(raw: &str) -> Option<NewsCategory> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "general" | "综合" => Some(NewsCategory::General),
        "tech" | "科技" => Some(NewsCategory::Tech),
        "finance" | "财经" => Some(NewsCategory::Finance),
        "world" | "国际" => Some(NewsCategory::World),
        "china" | "中国" => Some(NewsCategory::China),
        _ => None,
    }
}

#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    pub q: String,
    pub limit: Option<usize>,
}

/// 新闻源 JSON —— **必须与桌面端 `news_source_json` 逐字段一致**，
/// 否则同一个前端类型在两端会解析出不同形状。
fn source_json(source: &devtoolbox_application::news::NewsSource) -> serde_json::Value {
    serde_json::json!({
        "id": source.id,
        "name": source.name,
        "url": source.url,
        "source_type": source.source_type.id(),
        "category": source.category.id(),
        "category_label": source.category.label(),
        "site_url": source.site_url,
        "last_updated": source.last_updated,
        "last_error": source.last_error,
        "unread_count": source.unread_count,
        "health": source.health.id(),
        "latest_article_at": source.latest_article_at,
        "disabled_reason": source.disabled_reason,
    })
}

/// 文章 JSON —— 与桌面端 `news_article_json` 一致（含 AI 分析字段）。
fn article_json(article: &NewsArticle) -> serde_json::Value {
    serde_json::json!({
        "id": article.id,
        "source_id": article.source_id,
        "source": article.source_name,
        "title": article.title,
        "url": article.url,
        "author": article.author,
        "image_url": article.image_url,
        "published_at": article.published_at,
        "summary": article.summary,
        "is_read": article.is_read,
        "starred": article.starred,
        "score": article.score,
        "reason": article.reason,
        "one_liner": article.one_liner,
        "tags": article.tags,
        "analyzed_at": article.analyzed_at,
        "analysis_status": article.analysis_status.id(),
        "topic_id": article.topic_id,
    })
}

/// 主题成员 JSON（组内各家：id/source/title/url/score/published_at/one_liner）。
fn topic_member_json(article: &NewsArticle, representative_id: i64) -> serde_json::Value {
    serde_json::json!({
        "id": article.id,
        "source": article.source_name,
        "source_id": article.source_id,
        "title": article.title,
        "url": article.url,
        "score": article.score,
        "published_at": article.published_at,
        "one_liner": article.one_liner,
        "is_representative": article.id == representative_id,
    })
}

/// 主题组 JSON：代表文章字段置顶 + topic_id/组分数/成员数/来源数/members。
fn topic_json(topic: &NewsTopic) -> serde_json::Value {
    let representative = &topic.representative;
    let mut value = article_json(representative);
    let object = value.as_object_mut().expect("article json object");
    object.insert(
        "topic_id".to_string(),
        serde_json::json!(representative.topic_id),
    );
    object.insert(
        "member_count".to_string(),
        serde_json::json!(topic.member_count),
    );
    object.insert(
        "source_count".to_string(),
        serde_json::json!(topic.source_count),
    );
    object.insert("group_score".to_string(), serde_json::json!(topic.score));
    object.insert(
        "score_note".to_string(),
        serde_json::json!(topic.score_note),
    );
    object.insert("latest_at".to_string(), serde_json::json!(topic.latest_at));
    object.insert(
        "members".to_string(),
        serde_json::json!(
            topic
                .members
                .iter()
                .map(|member| topic_member_json(member, representative.id))
                .collect::<Vec<_>>()
        ),
    );
    value
}
