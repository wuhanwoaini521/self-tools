//! News AI 评分管线（应用层用例 + 纯逻辑）。
//!
//! 流程：
//! 1. 只取 `analysis_status = pending` 的未分析文章（增量，已分析/已失败不重复）；
//! 2. 按分类读取可编辑 rubric（`NewsRubricStore`），构造严格 JSON 输出 prompt；
//! 3. 并发限流调用 LLM（默认 3，可配置）；
//! 4. 解析失败时带错误原因做**一次修复重试**；再失败则把评分字段存 null / 状态
//!    `failed`，不阻塞同批其它文章；
//! 5. 成功写回 score/reason/one_liner/tags/analyzed_at/status=analyzed。
//!
//! AI 未配置时返回明确的 `NotConfigured` 报告（不是错误/崩溃）。

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use devtoolbox_core::news::{NewsAnalysisStatus, NewsArticle, NewsCategory};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

use crate::news::cluster::NewsClusteringService;
use crate::news::ports::{NewsError, NewsRepositoryPort};
use crate::news::rubric::NewsRubricStore;
use crate::time::now_unix;

/// 单批默认上限（可用 env 或端点 `limit` 覆盖）。
pub const DEFAULT_BATCH_LIMIT: usize = 20;
/// 单批硬上限（防误传过大值）。
pub const MAX_BATCH_LIMIT: usize = 100;
/// 并发默认值。
pub const DEFAULT_CONCURRENCY: usize = 3;
/// 并发硬上限。
pub const MAX_CONCURRENCY: usize = 8;

/// 评分管线配置（单批上限与并发数可配）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NewsAnalysisConfig {
    pub batch_limit: usize,
    pub concurrency: usize,
}

impl Default for NewsAnalysisConfig {
    fn default() -> Self {
        Self {
            batch_limit: DEFAULT_BATCH_LIMIT,
            concurrency: DEFAULT_CONCURRENCY,
        }
    }
}

impl NewsAnalysisConfig {
    /// 从环境变量读取（`SELF_TOOLS_NEWS_ANALYZE_BATCH` /
    /// `SELF_TOOLS_NEWS_ANALYZE_CONCURRENCY`），非法值回退默认。
    #[must_use]
    pub fn from_env() -> Self {
        Self::default().with_env()
    }

    #[must_use]
    pub fn with_env(mut self) -> Self {
        if let Some(value) = std::env::var("SELF_TOOLS_NEWS_ANALYZE_BATCH")
            .ok()
            .and_then(|raw| raw.trim().parse::<usize>().ok())
        {
            self.batch_limit = value.clamp(1, MAX_BATCH_LIMIT);
        }
        if let Some(value) = std::env::var("SELF_TOOLS_NEWS_ANALYZE_CONCURRENCY")
            .ok()
            .and_then(|raw| raw.trim().parse::<usize>().ok())
        {
            self.concurrency = value.clamp(1, MAX_CONCURRENCY);
        }
        self
    }

    #[must_use]
    pub fn effective_batch_limit(self, override_limit: Option<usize>) -> usize {
        override_limit
            .unwrap_or(self.batch_limit)
            .clamp(1, MAX_BATCH_LIMIT)
    }

    #[must_use]
    pub fn effective_concurrency(self) -> usize {
        self.concurrency.clamp(1, MAX_CONCURRENCY)
    }
}

/// LLM 文本补全端口（由 runtime 用现有 `AiSettings` / OpenAI-Compatible
/// provider 装配；不在这里读取密钥）。
#[async_trait]
pub trait NewsAnalysisLlmPort: Send + Sync {
    /// 当前设置是否足以发起模型调用。
    fn configured(&self) -> bool;
    /// 当前模型标识（可选，仅用于增益块标记展示；默认不标记）。
    fn model_label(&self) -> Option<String> {
        None
    }
    /// 发送 system + user 消息，返回 assistant 文本。
    async fn complete(&self, system_prompt: &str, user_prompt: &str) -> Result<String, String>;
}

/// 一条新闻的评分结果（严格 JSON 解析后的规范化数据）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NewsAnalysisResult {
    /// 0–10 分。
    pub score: f64,
    /// 一句话评分理由。
    pub reason: String,
    /// 一句话摘要。
    pub one_liner: String,
    /// 标签（非空、去重）。
    pub tags: Vec<String>,
}

/// 一次批量评分的结果状态。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NewsAnalysisRunStatus {
    /// AI 未配置（settings.json `ai` 缺 base_url 或 model）。
    NotConfigured,
    /// 没有待分析文章。
    NoPending,
    /// 已完成一批处理（成功/失败计数见 report）。
    Completed,
    /// 已有后台批次正在运行（避免重复评分）。
    Busy,
}

impl NewsAnalysisRunStatus {
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::NotConfigured => "not_configured",
            Self::NoPending => "idle",
            Self::Completed => "completed",
            Self::Busy => "busy",
        }
    }
}

/// 批量评分报告（HTTP 端点直接映射）。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsAnalysisReport {
    pub status: NewsAnalysisRunStatus,
    pub configured: bool,
    /// 本批实际尝试处理的文章数。
    pub processed: usize,
    /// 成功写回评分的文章数。
    pub analyzed: usize,
    /// 失败（LLM/解析重试后仍失败）并写入空评分的文章数。
    pub failed: usize,
    /// 本批使用的上限。
    pub batch_limit: usize,
}

impl NewsAnalysisReport {
    fn not_configured(batch_limit: usize) -> Self {
        Self {
            status: NewsAnalysisRunStatus::NotConfigured,
            configured: false,
            processed: 0,
            analyzed: 0,
            failed: 0,
            batch_limit,
        }
    }

    fn with_status(status: NewsAnalysisRunStatus, batch_limit: usize) -> Self {
        Self {
            status,
            configured: true,
            processed: 0,
            analyzed: 0,
            failed: 0,
            batch_limit,
        }
    }
}

// ---------------------------------------------------------------------------
// Prompt 构造与严格 JSON 解析（纯函数，可单测）
// ---------------------------------------------------------------------------

/// 构造 system prompt：引用对应分类 rubric + 严格 JSON 输出约束。
#[must_use]
pub fn build_analysis_system_prompt(category: NewsCategory, rubric: &str) -> String {
    format!(
        "你是一名严格的新闻编辑，负责为新闻条目评分（0-10 分）并提炼一句话摘要。\n\
         当前分类：{label}（{id}）。\n\n\
         === 评分标准（rubric）===\n{rubric}\n=== 评分标准结束 ===\n\n\
         只输出一个合法 JSON 对象，不要 Markdown 代码块、不要解释、不要多余文字。\n\
         字段必须齐全且类型正确：\n\
         {{\n  \"score\": number 0-10,\n  \"reason\": \"一句话中文评分理由\",\n  \"one_liner\": \"一句话中文摘要\",\n  \"tags\": [\"标签1\", \"标签2\"]\n}}\n\
         规则：score 必须是 0 到 10 之间的数字；reason 与 one_liner 必须是非空字符串；tags 是字符串数组（可为空数组）。",
        label = category.label(),
        id = category.id(),
    )
}

/// 构造 user prompt：输入文章标题/来源/时间/摘要（截断避免超长）。
#[must_use]
pub fn build_analysis_user_prompt(article: &NewsArticle) -> String {
    let summary = article
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| truncate_chars(text, 2_000))
        .unwrap_or_else(|| "（无摘要）".to_string());
    let published = article
        .published_at
        .map(|value| value.to_string())
        .unwrap_or_else(|| "未知".to_string());
    format!(
        "请分析以下新闻并输出严格 JSON：\n\
         标题：{}\n来源：{}\n发布时间（Unix 秒）：{published}\n摘要：{summary}",
        truncate_chars(&article.title, 500),
        article.source_name,
    )
}

/// 解析失败后的一次修复 prompt（把错误原因告诉模型，要求只返回合法 JSON）。
#[must_use]
pub fn build_repair_user_prompt(original_user: &str, parse_error: &str) -> String {
    format!(
        "{original_user}\n\n你上一次的输出无法解析为所需 JSON：{parse_error}\n\
         请重新只输出一个严格合法的 JSON 对象（不要代码块/解释），字段为 score、reason、one_liner、tags。"
    )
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

/// 从 `start`（必须是 `{`）开始找配对的 `}`，正确跳过 JSON 字符串与转义。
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

fn parse_analysis_object(candidate: &str) -> Result<NewsAnalysisResult, String> {
    let value: serde_json::Value =
        serde_json::from_str(candidate).map_err(|error| format!("invalid JSON: {error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "analysis output must be a JSON object".to_string())?;

    let score = object
        .get("score")
        .and_then(serde_json::Value::as_f64)
        .ok_or_else(|| "score must be a number".to_string())?;
    if !score.is_finite() || !(0.0..=10.0).contains(&score) {
        return Err(format!("score out of range (0-10): {score}"));
    }

    let reason = object
        .get("reason")
        .and_then(serde_json::Value::as_str)
        .map(normalize_inline)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| "reason must be a non-empty string".to_string())?;

    let one_liner = object
        .get("one_liner")
        .and_then(serde_json::Value::as_str)
        .map(normalize_inline)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| "one_liner must be a non-empty string".to_string())?;

    let raw_tags = object
        .get("tags")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "tags must be an array of strings".to_string())?;
    let mut tags: Vec<String> = Vec::new();
    for tag in raw_tags {
        let text = tag
            .as_str()
            .ok_or_else(|| "tags must contain only strings".to_string())?;
        let normalized = normalize_inline(text);
        if normalized.is_empty() || tags.iter().any(|existing| existing == &normalized) {
            continue;
        }
        tags.push(normalized);
        if tags.len() >= 8 {
            break;
        }
    }

    Ok(NewsAnalysisResult {
        score,
        reason,
        one_liner,
        tags,
    })
}

/// 从模型文本中提取并严格校验分析 JSON（支持代码块、字符串内花括号与尾随文本）。
pub fn parse_analysis_response(raw: &str) -> Result<NewsAnalysisResult, String> {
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
        match parse_analysis_object(candidate) {
            Ok(result) => return Ok(result),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error.unwrap_or_else(|| "response has no JSON object".to_string()))
}

// ---------------------------------------------------------------------------
// NewsAnalysisService
// ---------------------------------------------------------------------------

/// 批量评分服务（手动端点与 ingest 后异步触发共用）。
pub struct NewsAnalysisService {
    repository: Arc<dyn NewsRepositoryPort>,
    llm: Arc<dyn NewsAnalysisLlmPort>,
    rubrics: NewsRubricStore,
    config: NewsAnalysisConfig,
    running: AtomicBool,
    /// 评分完成后的自动主题聚类（未装配时保持纯评分）。
    cluster: Option<Arc<NewsClusteringService>>,
}

impl NewsAnalysisService {
    #[must_use]
    pub fn new(
        repository: Arc<dyn NewsRepositoryPort>,
        llm: Arc<dyn NewsAnalysisLlmPort>,
        rubrics: NewsRubricStore,
        config: NewsAnalysisConfig,
    ) -> Self {
        Self {
            repository,
            llm,
            rubrics,
            config,
            running: AtomicBool::new(false),
            cluster: None,
        }
    }

    /// 装配评分完成后的自动主题聚类。
    #[must_use]
    pub fn with_cluster(mut self, cluster: Arc<NewsClusteringService>) -> Self {
        self.cluster = Some(cluster);
        self
    }

    /// AI 是否已配置（ingest 后异步触发前可先判断，避免无谓 spawn）。
    #[must_use]
    pub fn is_configured(&self) -> bool {
        self.llm.configured()
    }

    #[must_use]
    pub fn config(&self) -> NewsAnalysisConfig {
        self.config
    }

    /// 批量分析待处理文章；返回报告（AI 未配置 / 无待处理 / 正在运行均为明确状态）。
    pub async fn analyze_pending(
        &self,
        limit_override: Option<usize>,
    ) -> Result<NewsAnalysisReport, NewsError> {
        let batch_limit = self.config.effective_batch_limit(limit_override);
        if !self.llm.configured() {
            return Ok(NewsAnalysisReport::not_configured(batch_limit));
        }
        if self
            .running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Ok(NewsAnalysisReport::with_status(
                NewsAnalysisRunStatus::Busy,
                batch_limit,
            ));
        }
        let result = self.run_batch(batch_limit).await;
        self.running.store(false, Ordering::Release);
        if result.is_ok()
            && let Some(cluster) = &self.cluster
            && let Err(error) = cluster.cluster_pending(false).await
        {
            eprintln!("[news] automatic clustering failed: {error}");
        }
        result
    }

    async fn run_batch(&self, batch_limit: usize) -> Result<NewsAnalysisReport, NewsError> {
        let pending = self
            .repository
            .pending_analysis_articles(batch_limit as i64)
            .map_err(NewsError::Store)?;
        if pending.is_empty() {
            return Ok(NewsAnalysisReport::with_status(
                NewsAnalysisRunStatus::NoPending,
                batch_limit,
            ));
        }
        let sources = self.repository.list_sources().map_err(NewsError::Store)?;
        let categories: std::collections::HashMap<i64, NewsCategory> = sources
            .into_iter()
            .map(|source| (source.id, source.category))
            .collect();
        let now = now_unix();
        let concurrency = self.config.effective_concurrency();
        let futures = pending.into_iter().map(|article| {
            let category = categories
                .get(&article.source_id)
                .copied()
                .unwrap_or(NewsCategory::General);
            async move { self.analyze_article(article, category, now).await }
        });
        let outcomes: Vec<Result<bool, NewsError>> = futures_util::stream::iter(futures)
            .buffer_unordered(concurrency)
            .collect()
            .await;

        let mut report =
            NewsAnalysisReport::with_status(NewsAnalysisRunStatus::Completed, batch_limit);
        for outcome in outcomes {
            report.processed += 1;
            match outcome? {
                true => report.analyzed += 1,
                false => report.failed += 1,
            }
        }
        Ok(report)
    }

    /// 分析单条：成功 true / 失败（已写 failed 空评分）false。
    async fn analyze_article(
        &self,
        article: NewsArticle,
        category: NewsCategory,
        analyzed_at: i64,
    ) -> Result<bool, NewsError> {
        let rubric = self.rubrics.load_or_default(category);
        let system = build_analysis_system_prompt(category, &rubric);
        let user = build_analysis_user_prompt(&article);

        let raw = match self.llm.complete(&system, &user).await {
            Ok(raw) => raw,
            Err(_) => {
                self.mark_failed(article.id, analyzed_at)?;
                return Ok(false);
            }
        };
        let parsed = match parse_analysis_response(&raw) {
            Ok(result) => Ok(result),
            Err(first_error) => {
                let repair_user = build_repair_user_prompt(&user, &first_error);
                match self.llm.complete(&system, &repair_user).await {
                    Ok(repaired) => parse_analysis_response(&repaired),
                    Err(_) => Err(first_error),
                }
            }
        };
        let result = match parsed {
            Ok(result) => result,
            Err(_) => {
                self.mark_failed(article.id, analyzed_at)?;
                return Ok(false);
            }
        };
        self.repository
            .save_article_analysis(article.id, &result, analyzed_at)
            .map_err(NewsError::Store)?;
        Ok(true)
    }

    fn mark_failed(&self, article_id: i64, analyzed_at: i64) -> Result<(), NewsError> {
        self.repository
            .mark_article_analysis_failed(article_id, analyzed_at)
            .map_err(NewsError::Store)
    }

    /// 分析状态常量（供外部判断空评分语义时使用）。
    #[must_use]
    pub fn analyzed_status() -> NewsAnalysisStatus {
        NewsAnalysisStatus::Analyzed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn article() -> NewsArticle {
        NewsArticle {
            id: 7,
            source_id: 3,
            source_name: "IT之家".into(),
            guid: "g7".into(),
            url: "https://example.com/7".into(),
            title: "新模型发布".into(),
            author: None,
            image_url: None,
            published_at: Some(1_800_000_000),
            summary: Some("摘要".into()),
            is_read: false,
            starred: false,
            score: None,
            reason: None,
            one_liner: None,
            tags: Vec::new(),
            analyzed_at: None,
            analysis_status: NewsAnalysisStatus::Pending,
            topic_id: None,
        }
    }

    #[test]
    fn parses_strict_json_and_fenced_json() {
        let raw = r#"{"score": 8.5, "reason": " 影响面广 ", "one_liner": "一句话摘要", "tags": ["AI", "AI", " 发布 "]}"#;
        let parsed = parse_analysis_response(raw).expect("parse");
        assert_eq!(parsed.score, 8.5);
        assert_eq!(parsed.reason, "影响面广");
        assert_eq!(parsed.one_liner, "一句话摘要");
        assert_eq!(parsed.tags, vec!["AI".to_string(), "发布".to_string()]);

        let fenced = "```json\n{\"score\": 6, \"reason\": \"ok\", \"one_liner\": \"摘要\", \"tags\": []}\n```";
        let parsed = parse_analysis_response(fenced).expect("fenced parse");
        assert_eq!(parsed.score, 6.0);
        assert!(parsed.tags.is_empty());

        let braces_and_trailing = r#"说明 {"score": 7, "reason": "包含 } 和 { 字符", "one_liner": "摘要 {x}", "tags": ["a"]} 尾随内容 {"ignored": true}"#;
        let parsed = parse_analysis_response(braces_and_trailing).expect("braces/trailing parse");
        assert_eq!(parsed.score, 7.0);
        assert_eq!(parsed.reason, "包含 } 和 { 字符");
        assert_eq!(parsed.one_liner, "摘要 {x}");
        assert_eq!(parsed.tags, vec!["a".to_string()]);
    }

    #[test]
    fn rejects_invalid_score_and_missing_fields() {
        assert!(parse_analysis_response("not json").is_err());
        assert!(
            parse_analysis_response(
                r#"{"score": 11, "reason": "x", "one_liner": "y", "tags": []}"#
            )
            .is_err()
        );
        assert!(
            parse_analysis_response(r#"{"score": 5, "reason": "", "one_liner": "y", "tags": []}"#)
                .is_err()
        );
        assert!(
            parse_analysis_response(r#"{"score": 5, "reason": "x", "one_liner": "y"}"#).is_err()
        );
        assert!(
            parse_analysis_response(
                r#"{"score": 5, "reason": "x", "one_liner": "y", "tags": [1]}"#
            )
            .is_err()
        );
    }

    #[test]
    fn prompt_references_category_rubric_and_repair_mentions_error() {
        let system = build_analysis_system_prompt(NewsCategory::Tech, "自定义科技规则");
        assert!(system.contains("自定义科技规则"));
        assert!(system.contains("科技"));
        assert!(system.contains("one_liner"));
        let user = build_analysis_user_prompt(&article());
        assert!(user.contains("新模型发布"));
        let repair = build_repair_user_prompt(&user, "score must be a number");
        assert!(repair.contains("score must be a number"));
        assert!(repair.contains("JSON"));
    }
}
