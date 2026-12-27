//! News 结构化增益块（背景 / 影响 / 各方讨论与观点）。
//!
//! - 以主题组为单位（`topic:<topic_id>`），未聚类单条以代表文章为单位
//!   （`article:<article_id>`）—— 统一用 `topic_key` 字符串作为缓存键；
//! - 复用一期 [`NewsAnalysisLlmPort`]（AI 出口与配置读取方式一致）；
//! - 缓存命中（`ready`）直接返回，不重复调 AI；`force` 可强制重生成；
//! - 失败（调用 / 解析重试后仍失败）落库 `failed` 状态，后续请求自动重试；
//! - AI 未配置返回明确的 `NotConfigured` 状态（不阻塞阅读）。

use std::sync::Arc;

use devtoolbox_core::news::{
    NewsArticle, NewsEnrichment, NewsEnrichmentStatus, NewsSort, NewsTopic,
};
use futures_util::StreamExt;
use serde_json::Value;

use crate::news::analysis::NewsAnalysisLlmPort;
use crate::news::ports::{NewsError, NewsRepositoryPort};
use crate::news::service::NewsService;
use crate::news::sort::compare_articles;
use crate::news::topic::build_topic;
use crate::time::now_unix;

/// 单主题组送入模型的成员采样上限（控制 prompt 长度）。
pub const MAX_ENRICHMENT_MEMBERS: usize = 8;
/// 预生成默认取简报 Top 条数。
pub const DEFAULT_BRIEF_ENRICH_LIMIT: usize = 5;
/// 预生成条数硬上限。
pub const MAX_BRIEF_ENRICH_LIMIT: usize = 20;
/// 预生成默认并发。
pub const DEFAULT_ENRICH_CONCURRENCY: usize = 2;
/// 预生成并发硬上限。
pub const MAX_ENRICH_CONCURRENCY: usize = 4;

/// 主题组增益键前缀（已聚类主题）。
pub const TOPIC_ENRICHMENT_KEY_PREFIX: &str = "topic:";
/// 未聚类单条增益键前缀（代表文章）。
pub const ARTICLE_ENRICHMENT_KEY_PREFIX: &str = "article:";

/// 增益生成配置（预生成并发数可配置）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NewsEnrichmentConfig {
    pub concurrency: usize,
}

impl Default for NewsEnrichmentConfig {
    fn default() -> Self {
        Self {
            concurrency: DEFAULT_ENRICH_CONCURRENCY,
        }
    }
}

impl NewsEnrichmentConfig {
    /// 从环境变量读取（`SELF_TOOLS_NEWS_ENRICH_CONCURRENCY`），非法值回退默认。
    #[must_use]
    pub fn from_env() -> Self {
        Self::default().with_env()
    }

    #[must_use]
    pub fn with_env(mut self) -> Self {
        if let Some(value) = std::env::var("SELF_TOOLS_NEWS_ENRICH_CONCURRENCY")
            .ok()
            .and_then(|raw| raw.trim().parse::<usize>().ok())
        {
            self.concurrency = value.clamp(1, MAX_ENRICH_CONCURRENCY);
        }
        self
    }

    #[must_use]
    pub fn effective_concurrency(self) -> usize {
        self.concurrency.clamp(1, MAX_ENRICH_CONCURRENCY)
    }
}

/// 主题组的增益缓存键。
///
/// 已聚类主题（成员带 `topic_id`）→ `topic:<topic_id>`；
/// 未聚类单条（`topic_id = None`）→ `article:<representative.id>`。
/// 这样既复用查询层 `group_articles_by_topic` 的分组语义，又不改动
/// `NewsTopic` / `NewsArticle` 契约。
#[must_use]
pub fn topic_enrichment_key(topic: &NewsTopic) -> String {
    match topic.representative.topic_id {
        Some(topic_id) => format!("{TOPIC_ENRICHMENT_KEY_PREFIX}{topic_id}"),
        None => format!("{ARTICLE_ENRICHMENT_KEY_PREFIX}{}", topic.representative.id),
    }
}

/// 单次按需生成的结果状态。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NewsEnrichmentRunStatus {
    /// 本次新生成成功。
    Ready,
    /// 命中已缓存 `ready` 内容（未调用模型）。
    Cached,
    /// 调用 / 解析失败，已落库 `failed`（可重试）。
    Failed,
    /// AI 未配置。
    NotConfigured,
}

impl NewsEnrichmentRunStatus {
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Cached => "cached",
            Self::Failed => "failed",
            Self::NotConfigured => "not_configured",
        }
    }
}

/// 单主题按需生成结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewsEnrichmentOutcome {
    pub topic_key: String,
    pub status: NewsEnrichmentRunStatus,
    pub configured: bool,
    pub cached: bool,
    pub enrichment: Option<NewsEnrichment>,
}

/// 简报 Top 预生成批次状态。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NewsEnrichBriefStatus {
    Completed,
    NotConfigured,
}

impl NewsEnrichBriefStatus {
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::NotConfigured => "not_configured",
        }
    }
}

/// 简报 Top 预生成报告。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsEnrichBriefReport {
    pub status: NewsEnrichBriefStatus,
    pub configured: bool,
    pub date: String,
    /// 本次选中的 Top 条目数。
    pub requested: usize,
    /// 本次新生成成功的数量。
    pub generated: usize,
    /// 命中缓存跳过的数量。
    pub cached: usize,
    /// 生成失败（已落库 failed）的数量。
    pub failed: usize,
    pub concurrency: usize,
}

/// 模型返回的三块结构化文本（严格 JSON 解析后的规范化数据）。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsEnrichmentContent {
    pub background: String,
    pub impact: String,
    pub discussion: String,
}

// ---------------------------------------------------------------------------
// Prompt 构造与严格 JSON 解析（纯函数，可单测）
// ---------------------------------------------------------------------------

/// 构造 system prompt：要求三字段严格 JSON、中文、每块 2-4 句、不编造。
#[must_use]
pub fn build_enrichment_system_prompt() -> String {
    "你是一名严谨的中文新闻编辑，负责为同一新闻事件的多来源报道撰写结构化增益块。\n\
     只输出一个合法 JSON 对象，不要 Markdown 代码块、不要解释、不要多余文字。\n\
     字段必须齐全且类型正确：\n\
     {\n  \"background\": \"事件背景\",\n  \"impact\": \"可能影响\",\n  \"discussion\": \"各方讨论与观点\"\n}\n\
     要求：\n\
     - 三个字段都必须是非空中文文本，每块 2-4 句；\n\
     - 只能基于输入材料归纳，不得编造材料中未出现的具体数字、引语、机构表态或因果；\n\
     - 材料不足以支撑某一块时，在该块中明确说明「材料未提及相关背景/影响/各方观点」；\n\
     - 不要输出任何 JSON 之外的字符。"
        .to_string()
}

/// 构造 user prompt：采样组内成员的标题 / 来源 / 分数 / 一句话 / 摘要（限长）。
#[must_use]
pub fn build_enrichment_user_prompt(topic: &NewsTopic) -> String {
    let total = topic.members.len();
    let sampled: Vec<&NewsArticle> = topic.members.iter().take(MAX_ENRICHMENT_MEMBERS).collect();
    let mut lines = Vec::with_capacity(sampled.len() + 1);
    lines.push(format!(
        "请基于以下同一新闻事件的多来源材料撰写结构化增益块（背景 / 影响 / 各方讨论与观点）。\n\
         材料共 {total} 条，采样 {} 条：",
        sampled.len()
    ));
    for (index, member) in sampled.iter().enumerate() {
        let score = member
            .score
            .map(|value| format!("{value:.1}"))
            .unwrap_or_else(|| "未评分".to_string());
        let one_liner = present_text(member.one_liner.as_deref(), 200, "（无一话摘要）");
        let summary = present_text(member.summary.as_deref(), 500, "（无摘要）");
        lines.push(format!(
            "{}. 标题：{}\n   来源：{}\n   分数：{score}\n   一句话：{one_liner}\n   摘要：{summary}",
            index + 1,
            truncate_chars(&member.title, 120),
            member.source_name,
        ));
    }
    lines.push(
        "只基于以上材料作答，不要编造材料之外的具体数字、引语或事实。\n\
         只输出严格 JSON：{\"background\": \"...\", \"impact\": \"...\", \"discussion\": \"...\"}"
            .to_string(),
    );
    lines.join("\n")
}

/// 解析失败后的一次修复 prompt（告知错误原因，要求只返回合法 JSON）。
#[must_use]
pub fn build_enrichment_repair_prompt(original_user: &str, parse_error: &str) -> String {
    format!(
        "{original_user}\n\n你上一次的输出无法解析为所需 JSON：{parse_error}\n\
         请重新只输出一个严格合法的 JSON 对象（不要代码块 / 解释），\
         字段为 background、impact、discussion（均为非空中文字符串，每块 2-4 句）。"
    )
}

fn present_text(raw: Option<&str>, max_chars: usize, fallback: &str) -> String {
    raw.map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| truncate_chars(text, max_chars))
        .unwrap_or_else(|| fallback.to_string())
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn normalize_inline(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn matching_brace_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (offset, byte) in bytes.iter().enumerate().skip(start) {
        if in_string {
            if escaped {
                escaped = false;
            } else if *byte == b'\\' {
                escaped = true;
            } else if *byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match *byte {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(offset);
                }
            }
            _ => {}
        }
    }
    None
}

fn required_field(object: &serde_json::Map<String, Value>, field: &str) -> Result<String, String> {
    let text = object
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{field} must be a non-empty string"))?;
    let normalized = normalize_inline(text);
    if normalized.is_empty() {
        Err(format!("{field} must be a non-empty string"))
    } else {
        Ok(normalized)
    }
}

fn parse_enrichment_object(candidate: &str) -> Result<NewsEnrichmentContent, String> {
    let value: Value =
        serde_json::from_str(candidate).map_err(|error| format!("invalid JSON: {error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "enrichment output must be a JSON object".to_string())?;
    Ok(NewsEnrichmentContent {
        background: required_field(object, "background")?,
        impact: required_field(object, "impact")?,
        discussion: required_field(object, "discussion")?,
    })
}

/// 从模型文本中提取并严格校验增益 JSON（支持代码块、尾随文本与字符串内花括号）。
pub fn parse_enrichment_response(raw: &str) -> Result<NewsEnrichmentContent, String> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let mut last_error: Option<String> = None;
    for start in 0..bytes.len() {
        if bytes[start] != b'{' {
            continue;
        }
        let Some(end) = matching_brace_end(bytes, start) else {
            last_error = Some("response has no closing JSON brace".to_string());
            continue;
        };
        let candidate = &trimmed[start..=end];
        match parse_enrichment_object(candidate) {
            Ok(content) => return Ok(content),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error.unwrap_or_else(|| "response has no JSON object".to_string()))
}

// ---------------------------------------------------------------------------
// NewsEnrichmentService
// ---------------------------------------------------------------------------

/// 结构化增益块生成服务（按需生成 + 简报 Top 预生成）。
pub struct NewsEnrichmentService {
    repository: Arc<dyn NewsRepositoryPort>,
    llm: Arc<dyn NewsAnalysisLlmPort>,
    config: NewsEnrichmentConfig,
}

impl NewsEnrichmentService {
    #[must_use]
    pub fn new(
        repository: Arc<dyn NewsRepositoryPort>,
        llm: Arc<dyn NewsAnalysisLlmPort>,
        config: NewsEnrichmentConfig,
    ) -> Self {
        Self {
            repository,
            llm,
            config,
        }
    }

    #[must_use]
    pub fn config(&self) -> NewsEnrichmentConfig {
        self.config
    }

    /// AI 是否已配置（端点在无谓调用前可先判断）。
    #[must_use]
    pub fn is_configured(&self) -> bool {
        self.llm.configured()
    }

    /// 读取已缓存增益块（GET 查询用；不存在返回 `None`）。
    pub fn cached(&self, topic_key: &str) -> Result<Option<NewsEnrichment>, NewsError> {
        self.repository
            .cached_enrichment(topic_key.trim())
            .map_err(NewsError::Store)
    }

    /// 按需生成单个主题 / 单条新闻的增益块。
    ///
    /// - `force = false` 且已有 `ready` 缓存：直接返回 `Cached`，不调用模型；
    /// - `force = true`：忽略缓存重新生成并覆盖；
    /// - 缓存为 `failed` / `pending`：视为可重试，继续调用模型；
    /// - AI 未配置：返回 `NotConfigured`（不改动已有缓存）；
    /// - 调用或解析重试失败：落库 `failed`，返回 `Failed`，不抛出错误。
    pub async fn enrich_topic(
        &self,
        topic_key: &str,
        force: bool,
    ) -> Result<NewsEnrichmentOutcome, NewsError> {
        let trimmed = topic_key.trim();
        let topic = self.resolve_topic(trimmed)?;
        let canonical_key = topic_enrichment_key(&topic);
        self.enrich_resolved(&topic, canonical_key, force).await
    }

    /// 简报 Top 条目批量预生成：限并发、跳过已缓存 `ready`。
    pub async fn enrich_brief(
        &self,
        date: Option<&str>,
        limit: Option<usize>,
        force: bool,
    ) -> Result<NewsEnrichBriefReport, NewsError> {
        let limit = limit
            .unwrap_or(DEFAULT_BRIEF_ENRICH_LIMIT)
            .clamp(1, MAX_BRIEF_ENRICH_LIMIT);
        let concurrency = self.config.effective_concurrency();
        // 复用 NewsService 的简报日期解析与配额逻辑（同一份仓储）。
        let brief = NewsService::new(Arc::clone(&self.repository)).brief(date)?;
        let mut topics: Vec<NewsTopic> = brief
            .sections
            .into_iter()
            .flat_map(|section| section.items.into_iter().map(|item| item.topic))
            .collect();
        topics.sort_by(|left, right| {
            compare_articles(&left.representative, &right.representative, NewsSort::Score)
        });
        topics.truncate(limit);
        let requested = topics.len();

        if !self.llm.configured() {
            return Ok(NewsEnrichBriefReport {
                status: NewsEnrichBriefStatus::NotConfigured,
                configured: false,
                date: brief.date,
                requested,
                generated: 0,
                cached: 0,
                failed: 0,
                concurrency,
            });
        }

        let futures = topics.into_iter().map(|topic| {
            let key = topic_enrichment_key(&topic);
            async move { self.enrich_resolved(&topic, key, force).await }
        });
        let outcomes: Vec<Result<NewsEnrichmentOutcome, NewsError>> =
            futures_util::stream::iter(futures)
                .buffer_unordered(concurrency)
                .collect()
                .await;

        let mut generated = 0usize;
        let mut cached = 0usize;
        let mut failed = 0usize;
        for outcome in outcomes {
            match outcome?.status {
                NewsEnrichmentRunStatus::Ready => generated += 1,
                NewsEnrichmentRunStatus::Cached => cached += 1,
                NewsEnrichmentRunStatus::Failed => failed += 1,
                NewsEnrichmentRunStatus::NotConfigured => failed += 1,
            }
        }
        Ok(NewsEnrichBriefReport {
            status: NewsEnrichBriefStatus::Completed,
            configured: true,
            date: brief.date,
            requested,
            generated,
            cached,
            failed,
            concurrency,
        })
    }

    async fn enrich_resolved(
        &self,
        topic: &NewsTopic,
        topic_key: String,
        force: bool,
    ) -> Result<NewsEnrichmentOutcome, NewsError> {
        let configured = self.llm.configured();
        if !force
            && let Some(cached) = self
                .repository
                .cached_enrichment(&topic_key)
                .map_err(NewsError::Store)?
            && cached.status == NewsEnrichmentStatus::Ready
        {
            return Ok(NewsEnrichmentOutcome {
                topic_key,
                status: NewsEnrichmentRunStatus::Cached,
                configured,
                cached: true,
                enrichment: Some(cached),
            });
        }
        if !configured {
            return Ok(NewsEnrichmentOutcome {
                topic_key,
                status: NewsEnrichmentRunStatus::NotConfigured,
                configured: false,
                cached: false,
                enrichment: None,
            });
        }

        let system = build_enrichment_system_prompt();
        let user = build_enrichment_user_prompt(topic);
        let generated_at = now_unix();
        let model = self.llm.model_label();

        let first = self.llm.complete(&system, &user).await;
        let parsed = match first {
            Ok(raw) => match parse_enrichment_response(&raw) {
                Ok(content) => Ok(content),
                Err(first_error) => {
                    let repair_user = build_enrichment_repair_prompt(&user, &first_error);
                    match self.llm.complete(&system, &repair_user).await {
                        Ok(repaired) => parse_enrichment_response(&repaired),
                        Err(_) => Err(first_error),
                    }
                }
            },
            Err(_) => Err("llm call failed".to_string()),
        };

        match parsed {
            Ok(content) => {
                let enrichment = NewsEnrichment {
                    topic_key: topic_key.clone(),
                    background: Some(content.background),
                    impact: Some(content.impact),
                    discussion: Some(content.discussion),
                    generated_at,
                    status: NewsEnrichmentStatus::Ready,
                    model,
                };
                self.repository
                    .save_enrichment(&enrichment)
                    .map_err(NewsError::Store)?;
                Ok(NewsEnrichmentOutcome {
                    topic_key,
                    status: NewsEnrichmentRunStatus::Ready,
                    configured: true,
                    cached: false,
                    enrichment: Some(enrichment),
                })
            }
            Err(_) => {
                let enrichment = NewsEnrichment {
                    topic_key: topic_key.clone(),
                    background: None,
                    impact: None,
                    discussion: None,
                    generated_at,
                    status: NewsEnrichmentStatus::Failed,
                    model,
                };
                self.repository
                    .save_enrichment(&enrichment)
                    .map_err(NewsError::Store)?;
                Ok(NewsEnrichmentOutcome {
                    topic_key,
                    status: NewsEnrichmentRunStatus::Failed,
                    configured: true,
                    cached: false,
                    enrichment: Some(enrichment),
                })
            }
        }
    }

    fn resolve_topic(&self, topic_key: &str) -> Result<NewsTopic, NewsError> {
        if let Some(raw_id) = topic_key.strip_prefix(TOPIC_ENRICHMENT_KEY_PREFIX) {
            let topic_id = raw_id
                .parse::<i64>()
                .map_err(|_| NewsError::TopicNotFound(topic_key.to_string()))?;
            let articles = self
                .repository
                .articles_with_topic()
                .map_err(NewsError::Store)?;
            let members: Vec<NewsArticle> = articles
                .into_iter()
                .filter(|article| article.topic_id == Some(topic_id))
                .collect();
            if members.is_empty() {
                return Err(NewsError::TopicNotFound(topic_key.to_string()));
            }
            return Ok(build_topic(topic_id, &members));
        }
        if let Some(raw_id) = topic_key.strip_prefix(ARTICLE_ENRICHMENT_KEY_PREFIX) {
            let article_id = raw_id
                .parse::<i64>()
                .map_err(|_| NewsError::TopicNotFound(topic_key.to_string()))?;
            let article = self
                .repository
                .article_by_id(article_id)
                .map_err(NewsError::Store)?
                .ok_or_else(|| NewsError::TopicNotFound(topic_key.to_string()))?;
            // 文章后续若已归组，按当前主题组解析，保持“增益以主题组为单位”。
            if let Some(topic_id) = article.topic_id {
                let articles = self
                    .repository
                    .articles_with_topic()
                    .map_err(NewsError::Store)?;
                let members: Vec<NewsArticle> = articles
                    .into_iter()
                    .filter(|member| member.topic_id == Some(topic_id))
                    .collect();
                if !members.is_empty() {
                    return Ok(build_topic(topic_id, &members));
                }
            }
            return Ok(build_topic(-article_id, std::slice::from_ref(&article)));
        }
        Err(NewsError::TopicNotFound(topic_key.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use devtoolbox_core::news::NewsAnalysisStatus;

    fn article(id: i64, topic_id: Option<i64>) -> NewsArticle {
        NewsArticle {
            id,
            source_id: 1,
            source_name: "IT之家".into(),
            guid: format!("g{id}"),
            url: format!("https://example.com/{id}"),
            title: format!("事件标题 {id}"),
            author: None,
            image_url: None,
            published_at: Some(1_800_000_000),
            summary: Some("摘要内容".into()),
            is_read: false,
            starred: false,
            score: Some(8.0),
            reason: None,
            one_liner: Some("一句话".into()),
            tags: Vec::new(),
            analyzed_at: None,
            analysis_status: NewsAnalysisStatus::Analyzed,
            topic_id,
        }
    }

    #[test]
    fn parses_strict_json_fences_and_trailing_text() {
        let raw = r#"{"background": " 背景 一句。 ", "impact": "影响一句。", "discussion": "观点一。观点二。"}"#;
        let parsed = parse_enrichment_response(raw).expect("parse");
        assert_eq!(parsed.background, "背景 一句。");
        assert_eq!(parsed.impact, "影响一句。");
        assert_eq!(parsed.discussion, "观点一。观点二。");

        let fenced = "```json\n{\"background\":\"背景\",\"impact\":\"影响\",\"discussion\":\"讨论\"}\n``` 尾随";
        assert_eq!(
            parse_enrichment_response(fenced).expect("fenced").impact,
            "影响"
        );
        let braces =
            r#"说明 {"background":"含 } 字符","impact":"影响 {x}","discussion":"讨论"} 尾随"#;
        assert_eq!(
            parse_enrichment_response(braces)
                .expect("braces")
                .background,
            "含 } 字符"
        );
    }

    #[test]
    fn rejects_missing_or_empty_fields() {
        assert!(parse_enrichment_response("not json").is_err());
        assert!(parse_enrichment_response(r#"{"background":"a","impact":"b"}"#).is_err());
        assert!(
            parse_enrichment_response(r#"{"background":"a","impact":"","discussion":"c"}"#)
                .is_err()
        );
        assert!(
            parse_enrichment_response(r#"{"background":1,"impact":"b","discussion":"c"}"#).is_err()
        );
    }

    #[test]
    fn prompt_samples_members_and_mentions_material_constraints() {
        let topic = build_topic(1, &[article(1, Some(1)), article(2, Some(1))]);
        let system = build_enrichment_system_prompt();
        assert!(system.contains("background"));
        assert!(system.contains("discussion"));
        assert!(system.contains("不编造") || system.contains("不得编造"));
        let user = build_enrichment_user_prompt(&topic);
        assert!(user.contains("来源：IT之家"));
        assert!(user.contains("分数：8.0"));
        assert!(user.contains("一句话"));
        assert!(user.contains("摘要"));
        let repair = build_enrichment_repair_prompt(&user, "background must be a non-empty string");
        assert!(repair.contains("background must be a non-empty string"));
        assert!(repair.contains("JSON"));
    }

    #[test]
    fn enrichment_key_uses_topic_or_singleton_article() {
        let clustered = build_topic(42, &[article(1, Some(42))]);
        assert_eq!(topic_enrichment_key(&clustered), "topic:42");
        let singleton = build_topic(-7, &[article(7, None)]);
        assert_eq!(topic_enrichment_key(&singleton), "article:7");
    }
}
