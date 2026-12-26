//! 新闻主题聚类用例（相似度纯逻辑在 [`crate::news::topic`]）。
//!
//! 增量：只处理 `topic_id IS NULL` 的文章，与近 7 天已有主题比对；
//! 中间档候选对批量送 AI 判定（结果落库缓存，不重复消耗 token）；
//! AI 未配置/调用失败/解析失败一律降级为相似度结论（保守不合并），不阻塞阅读路径。
//! 全量重聚类：清空主题与文章 `topic_id` 后重跑（AI 缓存保留）。

use std::collections::BTreeMap;
use std::sync::Arc;

use devtoolbox_core::news::NewsArticle;
use serde_json::Value;

use crate::news::analysis::NewsAnalysisLlmPort;
use crate::news::ports::{NewsError, NewsRepositoryPort};
use crate::news::topic::{TopicPairMatch, TopicSimilarityTier, build_topic, match_articles};
use crate::time::now_unix;

/// 近 7 天已有主题比对窗口。
pub const TOPIC_LOOKBACK_SECONDS: i64 = 7 * 86_400;
/// 单批 AI 判定候选对上限（防一次 prompt 过长）。
const MAX_AI_PAIRS_PER_BATCH: usize = 12;

/// 聚类配置。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NewsClusterConfig {
    /// 已有主题回看窗口（秒，默认 7 天）。
    pub lookback_seconds: i64,
}

impl Default for NewsClusterConfig {
    fn default() -> Self {
        Self {
            lookback_seconds: TOPIC_LOOKBACK_SECONDS,
        }
    }
}

/// 聚类报告（`POST /api/v1/news/cluster` 返回统计）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NewsClusterReport {
    /// 本次处理的未聚类文章数。
    pub processed: usize,
    /// 新建主题数。
    pub created_topics: usize,
    /// 归入已有主题的文章数。
    pub joined_topics: usize,
    /// 实际送 AI 判定的候选对数。
    pub ai_judged: usize,
    /// 命中已落库 AI 判定缓存的对数。
    pub ai_cache_hits: usize,
    /// 降级的候选对数（未配置/调用失败/解析失败）。
    pub ai_degraded: usize,
    /// 降级原因计数（not_configured / call_failed / parse_failed）。
    pub degraded_reasons: BTreeMap<String, usize>,
}

/// 主题聚类服务。
pub struct NewsClusteringService {
    repository: Arc<dyn NewsRepositoryPort>,
    llm: Arc<dyn NewsAnalysisLlmPort>,
    config: NewsClusterConfig,
}

impl NewsClusteringService {
    #[must_use]
    pub fn new(
        repository: Arc<dyn NewsRepositoryPort>,
        llm: Arc<dyn NewsAnalysisLlmPort>,
        config: NewsClusterConfig,
    ) -> Self {
        Self {
            repository,
            llm,
            config,
        }
    }

    #[must_use]
    pub fn config(&self) -> NewsClusterConfig {
        self.config
    }

    /// 增量聚类未处理文章（`rebuild=false`）或清空后全量重聚类（`rebuild=true`）。
    pub async fn cluster_pending(&self, rebuild: bool) -> Result<NewsClusterReport, NewsError> {
        if rebuild {
            self.repository.clear_topics().map_err(NewsError::Store)?;
        }
        let mut report = NewsClusterReport::default();
        let unclustered = self
            .repository
            .unclustered_articles(i64::MAX)
            .map_err(NewsError::Store)?;
        if unclustered.is_empty() {
            return Ok(report);
        }

        let clustered = self
            .repository
            .articles_with_topic()
            .map_err(NewsError::Store)?;
        let mut topics: BTreeMap<i64, Vec<NewsArticle>> = BTreeMap::new();
        for article in clustered {
            if let Some(topic_id) = article.topic_id {
                topics.entry(topic_id).or_default().push(article);
            }
        }
        let mut ordered = unclustered;
        ordered.sort_by(|left, right| {
            left.published_at
                .unwrap_or(i64::MIN)
                .cmp(&right.published_at.unwrap_or(i64::MIN))
                .then_with(|| left.id.cmp(&right.id))
        });

        let now = now_unix();
        for article in ordered {
            report.processed += 1;
            if self
                .assign_article(&article, &mut topics, &mut report, now)
                .await?
            {
                // assigned either new or joined; counter updated inside
            }
        }
        Ok(report)
    }

    async fn assign_article(
        &self,
        article: &NewsArticle,
        topics: &mut BTreeMap<i64, Vec<NewsArticle>>,
        report: &mut NewsClusterReport,
        now: i64,
    ) -> Result<bool, NewsError> {
        let reference_time = article.published_at.or(article.analyzed_at).unwrap_or(now);
        let mut high_match: Option<(i64, f64)> = None;
        let mut candidates: Vec<(i64, i64, TopicPairMatch)> = Vec::new();

        for (topic_id, members) in topics.iter() {
            if !within_lookback(reference_time, members, self.config.lookback_seconds) {
                continue;
            }
            let mut best: Option<(i64, TopicPairMatch)> = None;
            for member in members {
                let assessment = match_articles(article, member);
                if assessment.tier == TopicSimilarityTier::Low {
                    continue;
                }
                let replace = match &best {
                    None => true,
                    Some((_, current)) => {
                        tier_rank(assessment.tier) > tier_rank(current.tier)
                            || (tier_rank(assessment.tier) == tier_rank(current.tier)
                                && assessment.similarity > current.similarity)
                    }
                };
                if replace {
                    best = Some((member.id, assessment));
                }
            }
            let Some((member_id, assessment)) = best else {
                continue;
            };
            match assessment.tier {
                TopicSimilarityTier::High => {
                    let replace =
                        high_match.is_none_or(|(_, current)| assessment.similarity > current);
                    if replace {
                        high_match = Some((*topic_id, assessment.similarity));
                    }
                }
                TopicSimilarityTier::Candidate => {
                    candidates.push((*topic_id, member_id, assessment));
                }
                TopicSimilarityTier::Low => {}
            }
        }

        if let Some((topic_id, _)) = high_match {
            self.join_topic(article, topic_id, topics)?;
            report.joined_topics += 1;
            return Ok(true);
        }

        if !candidates.is_empty() {
            candidates.sort_by(|left, right| {
                right
                    .2
                    .similarity
                    .partial_cmp(&left.2.similarity)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| left.0.cmp(&right.0))
            });
            if let Some(topic_id) = self
                .resolve_candidates(article, &candidates, report, now)
                .await?
            {
                self.join_topic(article, topic_id, topics)?;
                report.joined_topics += 1;
                return Ok(true);
            }
        }

        let topic_id = self.create_topic(article)?;
        let mut stored = article.clone();
        stored.topic_id = Some(topic_id);
        topics.insert(topic_id, vec![stored]);
        report.created_topics += 1;
        Ok(true)
    }

    async fn resolve_candidates(
        &self,
        article: &NewsArticle,
        candidates: &[(i64, i64, TopicPairMatch)],
        report: &mut NewsClusterReport,
        now: i64,
    ) -> Result<Option<i64>, NewsError> {
        let mut decisions: Vec<Option<bool>> = vec![None; candidates.len()];
        let mut uncached: Vec<usize> = Vec::new();
        for (index, (_, member_id, _)) in candidates.iter().enumerate() {
            match self
                .repository
                .cached_topic_verdict(article.id, *member_id)
                .map_err(NewsError::Store)?
            {
                Some(verdict) => {
                    decisions[index] = Some(verdict);
                    report.ai_cache_hits += 1;
                }
                None => uncached.push(index),
            }
        }

        if !uncached.is_empty() {
            if !self.llm.configured() {
                for index in &uncached {
                    decisions[*index] = Some(false);
                }
                report.ai_degraded += uncached.len();
                *report
                    .degraded_reasons
                    .entry("not_configured".to_string())
                    .or_default() += uncached.len();
            } else {
                for chunk in uncached.chunks(MAX_AI_PAIRS_PER_BATCH) {
                    match self.judge_batch(article, chunk, candidates).await {
                        Ok(verdicts) => {
                            for (slot, verdict) in chunk.iter().zip(verdicts) {
                                decisions[*slot] = Some(verdict);
                                report.ai_judged += 1;
                                let (topic_id, member_id, _) = &candidates[*slot];
                                self.repository
                                    .save_topic_verdict(
                                        *topic_id, article.id, *member_id, verdict, now,
                                    )
                                    .map_err(NewsError::Store)?;
                            }
                        }
                        Err(reason) => {
                            for slot in chunk {
                                decisions[*slot] = Some(false);
                            }
                            report.ai_degraded += chunk.len();
                            *report.degraded_reasons.entry(reason).or_default() += chunk.len();
                        }
                    }
                }
            }
        }

        for (index, decision) in decisions.into_iter().enumerate() {
            if decision == Some(true) {
                return Ok(Some(candidates[index].0));
            }
        }
        Ok(None)
    }

    async fn judge_batch(
        &self,
        article: &NewsArticle,
        slots: &[usize],
        candidates: &[(i64, i64, TopicPairMatch)],
    ) -> Result<Vec<bool>, String> {
        // 候选对需要标题/摘要对比；从 repository 取候选文章全文。
        let all = self
            .repository
            .query_articles(None, None, i64::MAX)
            .map_err(|_| "call_failed".to_string())?;
        let by_id: BTreeMap<i64, &NewsArticle> = all.iter().map(|item| (item.id, item)).collect();
        let system = "你是新闻事件聚类判定器。判断每一对新闻是否报道同一件具体事件（同一事实/同一政策/同一发布），\
不是同一领域或同一主题词。只输出严格 JSON 对象：{\"results\":[{\"pair\":1,\"same_event\":true}]}，\
不要 Markdown 代码块、不要解释；每个 pair 都必须出现，same_event 必须是 true 或 false。";
        let mut lines = Vec::new();
        for (offset, slot) in slots.iter().enumerate() {
            let (_, member_id, assessment) = &candidates[*slot];
            let Some(member) = by_id.get(member_id) else {
                return Err("call_failed".to_string());
            };
            lines.push(format!(
                "{}) A《{}》（来源 {}；摘要 {}） vs B《{}》（来源 {}；摘要 {}）；相似度 {:.2}",
                offset + 1,
                truncate(&article.title, 80),
                article.source_name,
                truncate(article.summary.as_deref().unwrap_or(""), 100),
                truncate(&member.title, 80),
                member.source_name,
                truncate(member.summary.as_deref().unwrap_or(""), 100),
                assessment.similarity,
            ));
        }
        let user = format!("待判定候选对：\n{}\n只输出 JSON。", lines.join("\n"));
        let raw = self
            .llm
            .complete(system, &user)
            .await
            .map_err(|_| "call_failed".to_string())?;
        parse_cluster_response(&raw, slots.len()).map_err(|_| "parse_failed".to_string())
    }

    fn join_topic(
        &self,
        article: &NewsArticle,
        topic_id: i64,
        topics: &mut BTreeMap<i64, Vec<NewsArticle>>,
    ) -> Result<(), NewsError> {
        let mut stored = article.clone();
        stored.topic_id = Some(topic_id);
        self.repository
            .assign_article_topic(article.id, topic_id)
            .map_err(NewsError::Store)?;
        let members = topics.entry(topic_id).or_default();
        members.push(stored);
        let topic = build_topic(topic_id, members);
        if let Some(existing) = members.iter_mut().find(|member| member.id == article.id) {
            existing.topic_id = Some(topic_id);
        }
        self.repository
            .update_topic(&topic)
            .map_err(NewsError::Store)?;
        Ok(())
    }

    fn create_topic(&self, article: &NewsArticle) -> Result<i64, NewsError> {
        let mut stored = article.clone();
        stored.topic_id = Some(0);
        let placeholder = build_topic(0, std::slice::from_ref(&stored));
        let topic_id = self
            .repository
            .create_topic(&placeholder)
            .map_err(NewsError::Store)?;
        self.repository
            .assign_article_topic(article.id, topic_id)
            .map_err(NewsError::Store)?;
        Ok(topic_id)
    }
}

fn tier_rank(tier: TopicSimilarityTier) -> u8 {
    match tier {
        TopicSimilarityTier::Low => 0,
        TopicSimilarityTier::Candidate => 1,
        TopicSimilarityTier::High => 2,
    }
}

fn within_lookback(reference_time: i64, members: &[NewsArticle], lookback_seconds: i64) -> bool {
    let latest = members
        .iter()
        .filter_map(|member| member.published_at.or(member.analyzed_at))
        .max();
    match latest {
        Some(latest) => (reference_time - latest).abs() <= lookback_seconds,
        None => true,
    }
}

fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn parse_cluster_response(raw: &str, expected: usize) -> Result<Vec<bool>, String> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let mut candidate: Option<&str> = None;
    for start in 0..bytes.len() {
        if bytes[start] != b'{' {
            continue;
        }
        if let Some(end) = matching_brace_end(bytes, start) {
            let slice = &trimmed[start..=end];
            if let Ok(value) = serde_json::from_str::<Value>(slice)
                && value.get("results").and_then(Value::as_array).is_some()
            {
                candidate = Some(slice);
                break;
            }
        }
    }
    let Some(candidate) = candidate else {
        return Err("no results json object".to_string());
    };
    let value: Value = serde_json::from_str(candidate).map_err(|error| error.to_string())?;
    let results = value
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing results array".to_string())?;
    let mut decisions = vec![None; expected];
    for item in results {
        let pair = item
            .get("pair")
            .and_then(Value::as_u64)
            .ok_or_else(|| "result pair must be a number".to_string())? as usize;
        if pair == 0 || pair > expected {
            return Err(format!("pair out of range: {pair}"));
        }
        let same_event = item
            .get("same_event")
            .and_then(Value::as_bool)
            .ok_or_else(|| "same_event must be bool".to_string())?;
        if decisions[pair - 1].is_some() {
            return Err(format!("duplicate pair: {pair}"));
        }
        decisions[pair - 1] = Some(same_event);
    }
    decisions
        .into_iter()
        .map(|decision| decision.ok_or_else(|| "missing pair decision".to_string()))
        .collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_batch_verdict_json_with_fences_and_trailing_text() {
        let raw = "```json\n{\"results\":[{\"pair\":1,\"same_event\":true},{\"pair\":2,\"same_event\":false}]}\n``` 尾随";
        assert_eq!(
            parse_cluster_response(raw, 2).expect("parse"),
            vec![true, false]
        );
        assert!(parse_cluster_response("not json", 1).is_err());
        assert!(
            parse_cluster_response("{\"results\":[{\"pair\":1,\"same_event\":true}]}", 2).is_err()
        );
        assert!(
            parse_cluster_response("{\"results\":[{\"pair\":1,\"same_event\":\"yes\"}]}", 1)
                .is_err()
        );
    }

    #[test]
    fn lookback_allows_recent_and_missing_times() {
        let now = 1_800_000_000;
        let mut member = NewsArticle {
            id: 1,
            source_id: 1,
            source_name: "S".into(),
            guid: "g".into(),
            url: "https://example.com/1".into(),
            title: "T".into(),
            author: None,
            image_url: None,
            published_at: Some(now - 3 * 86_400),
            summary: None,
            is_read: false,
            starred: false,
            score: None,
            reason: None,
            one_liner: None,
            tags: Vec::new(),
            analyzed_at: None,
            analysis_status: devtoolbox_core::news::NewsAnalysisStatus::Pending,
            topic_id: Some(1),
        };
        assert!(within_lookback(
            now,
            std::slice::from_ref(&member),
            TOPIC_LOOKBACK_SECONDS
        ));
        member.published_at = Some(now - 9 * 86_400);
        assert!(!within_lookback(
            now,
            std::slice::from_ref(&member),
            TOPIC_LOOKBACK_SECONDS
        ));
        member.published_at = None;
        assert!(within_lookback(now, &[member], TOPIC_LOOKBACK_SECONDS));
    }
}
