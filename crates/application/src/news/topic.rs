//! 新闻主题聚合纯逻辑：标题/URL 归一化、相似度、时间窗、主题组构建。
//!
//! 三档相似度：
//! - `High`：直接同组（规范化 URL 相同，或加权相似度 >= [`TOPIC_HIGH_SIMILARITY`]）；
//! - `Candidate`：中间档，交给 AI 判定是否同一事件；
//! - `Low`：不同组。
//!
//! 时间窗：两条文章发布时间相差超过 72 小时不合并；任一侧缺失时间不因此排除。

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use devtoolbox_core::news::{NEWS_TOPIC_TIME_WINDOW_SECONDS, NewsArticle, NewsSort, NewsTopic};

/// 高相似阈值：达到即直接归入同一主题。
pub const TOPIC_HIGH_SIMILARITY: f64 = 0.62;
/// 中间档阈值：达到且未到高阈值 → AI 判定候选。
pub const TOPIC_CANDIDATE_SIMILARITY: f64 = 0.28;

/// 标题权重（其余信号缺失时按可用权重归一）。
const TITLE_WEIGHT: f64 = 0.70;
const DETAIL_WEIGHT: f64 = 0.18;
const TAGS_WEIGHT: f64 = 0.12;

/// 相似度档位。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TopicSimilarityTier {
    /// 高相似：直接同组。
    High,
    /// 中间档：AI 判定候选。
    Candidate,
    /// 低相似：不同组。
    Low,
}

/// 单对文章的匹配评估。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TopicPairMatch {
    /// 加权相似度（0..=1）。
    pub similarity: f64,
    /// 规范化 URL 是否相同（非空）。
    pub same_url: bool,
    /// 发布时间是否在时间窗内（缺失时间视为通过）。
    pub within_window: bool,
    /// 分档结果。
    pub tier: TopicSimilarityTier,
}

/// 去掉标题前常见的栏目式前缀（`【独家】` / `[视频]` / `(图)`）与来源尾巴。
///
/// 只做保守清理：括号必须闭合且位于开头，来源尾巴仅在分隔符后段较短时删除。
pub fn strip_title_affixes(raw: &str) -> String {
    let mut text = raw.trim().to_string();
    loop {
        let trimmed = text.trim_start();
        let mut changed = false;
        for (open, close) in [('【', '】'), ('[', ']'), ('（', '）'), ('(', ')')] {
            if let Some(rest) = trimmed.strip_prefix(open)
                && let Some(index) = rest.find(close)
                && index <= 18
            {
                text = rest[index + close.len_utf8()..].trim_start().to_string();
                changed = true;
                break;
            }
        }
        if !changed {
            break;
        }
    }
    let trimmed = text.trim_end();
    for separator in [" - ", " — ", " – ", " | ", "｜", " |"] {
        if let Some(index) = trimmed.rfind(separator) {
            let suffix = trimmed[index + separator.len()..].trim();
            let prefix = trimmed[..index].trim();
            if !prefix.is_empty() && !suffix.is_empty() && suffix.chars().count() <= 16 {
                return prefix.to_string();
            }
        }
    }
    trimmed.to_string()
}

/// 标题归一化：去装饰前后缀、标点与空白，统一小写。
pub fn normalize_title(raw: &str) -> String {
    let stripped = strip_title_affixes(raw);
    stripped
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn is_cjk(ch: char) -> bool {
    matches!(ch as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

/// 标题/正文 token 化：中文按字符 bigram，英文/数字按小写词。
pub fn tokenize_text(raw: &str) -> BTreeSet<String> {
    let text = strip_title_affixes(raw).to_lowercase();
    let mut tokens = BTreeSet::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let mut word = String::new();

    let flush_cjk = |run: &mut Vec<char>, tokens: &mut BTreeSet<String>| {
        if run.is_empty() {
            return;
        }
        if run.len() == 1 {
            tokens.insert(run[0].to_string());
        } else {
            for window in run.windows(2) {
                tokens.insert(window.iter().collect());
            }
        }
        run.clear();
    };
    let flush_word = |word: &mut String, tokens: &mut BTreeSet<String>| {
        if !word.is_empty() {
            tokens.insert(std::mem::take(word));
        }
    };

    for ch in text.chars() {
        if is_cjk(ch) {
            flush_word(&mut word, &mut tokens);
            cjk_run.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            word.push(ch);
        } else {
            flush_cjk(&mut cjk_run, &mut tokens);
            flush_word(&mut word, &mut tokens);
        }
    }
    flush_cjk(&mut cjk_run, &mut tokens);
    flush_word(&mut word, &mut tokens);
    tokens
}

/// 两组 token 的 Jaccard 与 overlap 系数混合相似度。
pub fn token_set_similarity(left: &BTreeSet<String>, right: &BTreeSet<String>) -> f64 {
    if left.is_empty() || right.is_empty() {
        return 0.0;
    }
    let intersection = left.intersection(right).count() as f64;
    if intersection == 0.0 {
        return 0.0;
    }
    let union = left.union(right).count() as f64;
    let jaccard = intersection / union;
    let overlap = intersection / left.len().min(right.len()) as f64;
    0.5 * jaccard + 0.5 * overlap
}

/// 标题相似度（归一化后完全相同直接 1.0）。
pub fn title_similarity(left: &str, right: &str) -> f64 {
    let left_norm = normalize_title(left);
    let right_norm = normalize_title(right);
    if left_norm.is_empty() || right_norm.is_empty() {
        return 0.0;
    }
    if left_norm == right_norm {
        return 1.0;
    }
    token_set_similarity(&tokenize_text(left), &tokenize_text(right))
}

fn detail_text(article: &NewsArticle) -> String {
    let mut parts = Vec::new();
    if let Some(one_liner) = article.one_liner.as_deref() {
        let one_liner = one_liner.trim();
        if !one_liner.is_empty() {
            parts.push(one_liner);
        }
    }
    if let Some(summary) = article.summary.as_deref() {
        let summary = summary.trim();
        if !summary.is_empty() {
            parts.push(summary);
        }
    }
    parts.join(" ")
}

fn normalized_tags(article: &NewsArticle) -> BTreeSet<String> {
    article
        .tags
        .iter()
        .map(|tag| tag.trim().to_lowercase())
        .filter(|tag| !tag.is_empty())
        .collect()
}

/// 结合标题 / one_liner+summary / tags 的加权文章相似度（0..=1）。
pub fn article_similarity(left: &NewsArticle, right: &NewsArticle) -> f64 {
    if !normalize_url(&left.url).is_empty() && normalize_url(&left.url) == normalize_url(&right.url)
    {
        return 1.0;
    }
    let title = title_similarity(&left.title, &right.title);
    let left_detail = tokenize_text(&detail_text(left));
    let right_detail = tokenize_text(&detail_text(right));
    let detail_score = token_set_similarity(&left_detail, &right_detail);
    let left_tags = normalized_tags(left);
    let right_tags = normalized_tags(right);
    let tag_score = if left_tags.is_empty() || right_tags.is_empty() {
        0.0
    } else {
        let intersection = left_tags.intersection(&right_tags).count() as f64;
        let union = left_tags.union(&right_tags).count() as f64;
        if union == 0.0 {
            0.0
        } else {
            intersection / union
        }
    };

    let mut weighted = title * TITLE_WEIGHT;
    let mut total_weight = TITLE_WEIGHT;
    if !left_detail.is_empty() && !right_detail.is_empty() {
        weighted += detail_score * DETAIL_WEIGHT;
        total_weight += DETAIL_WEIGHT;
    }
    if !left_tags.is_empty() && !right_tags.is_empty() {
        weighted += tag_score * TAGS_WEIGHT;
        total_weight += TAGS_WEIGHT;
    }
    weighted / total_weight
}

/// URL 归一化：小写 scheme/host、去 fragment、去 utm_* 与常见跟踪参数、参数排序。
pub fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_fragment = trimmed.split('#').next().unwrap_or("");
    let (base, query) = match without_fragment.split_once('?') {
        Some((base, query)) => (base, Some(query)),
        None => (without_fragment, None),
    };
    let mut normalized_base = String::new();
    if let Some((scheme, rest)) = base.split_once("://") {
        normalized_base.push_str(&scheme.to_ascii_lowercase());
        normalized_base.push_str("://");
        let (host, path) = match rest.find('/') {
            Some(index) => (&rest[..index], &rest[index..]),
            None => (rest, ""),
        };
        normalized_base.push_str(&host.to_ascii_lowercase());
        let path = path.trim_end_matches('/');
        normalized_base.push_str(path);
    } else {
        normalized_base.push_str(base.to_ascii_lowercase().trim_end_matches('/'));
    }
    let Some(query) = query else {
        return normalized_base;
    };
    let kept: BTreeMap<String, String> = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .filter_map(|pair| {
            let (key, value) = match pair.split_once('=') {
                Some((key, value)) => (key.to_ascii_lowercase(), value.to_string()),
                None => (pair.to_ascii_lowercase(), String::new()),
            };
            if is_tracking_param(&key) {
                None
            } else {
                Some((key, value))
            }
        })
        .collect();
    if kept.is_empty() {
        normalized_base
    } else {
        let query = kept
            .iter()
            .map(|(key, value)| {
                if value.is_empty() {
                    key.clone()
                } else {
                    format!("{key}={value}")
                }
            })
            .collect::<Vec<_>>()
            .join("&");
        format!("{normalized_base}?{query}")
    }
}

fn is_tracking_param(key: &str) -> bool {
    key.starts_with("utm_")
        || matches!(
            key,
            "fbclid"
                | "gclid"
                | "yclid"
                | "igshid"
                | "mc_cid"
                | "mc_eid"
                | "spm"
                | "from"
                | "source"
                | "ref"
                | "share"
                | "_ga"
        )
}

/// 发布时间相差不超过 72 小时（任一侧缺失时间视为通过）。
pub fn within_time_window(left: &NewsArticle, right: &NewsArticle) -> bool {
    match (left.published_at, right.published_at) {
        (Some(a), Some(b)) => (a - b).abs() <= NEWS_TOPIC_TIME_WINDOW_SECONDS,
        _ => true,
    }
}

/// 评估两条文章是否同一主题（URL → 相似度 → 时间窗）。
pub fn match_articles(left: &NewsArticle, right: &NewsArticle) -> TopicPairMatch {
    let similarity = article_similarity(left, right);
    let same_url = {
        let normalized = normalize_url(&left.url);
        !normalized.is_empty() && normalized == normalize_url(&right.url)
    };
    let within_window = within_time_window(left, right);
    let tier = if !within_window {
        TopicSimilarityTier::Low
    } else if same_url || similarity >= TOPIC_HIGH_SIMILARITY {
        TopicSimilarityTier::High
    } else if similarity >= TOPIC_CANDIDATE_SIMILARITY {
        TopicSimilarityTier::Candidate
    } else {
        TopicSimilarityTier::Low
    };
    TopicPairMatch {
        similarity,
        same_url,
        within_window,
        tier,
    }
}

/// 代表文章排序：最高分优先；同分/无分按最新时间；再按 id。
pub fn compare_representative(left: &NewsArticle, right: &NewsArticle) -> Ordering {
    match (left.score, right.score) {
        (Some(a), Some(b)) => b
            .partial_cmp(&a)
            .unwrap_or(Ordering::Equal)
            .then_with(|| compare_time_desc(left, right)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => compare_time_desc(left, right),
    }
}

fn compare_time_desc(left: &NewsArticle, right: &NewsArticle) -> Ordering {
    let left_time = left.published_at.or(left.analyzed_at);
    let right_time = right.published_at.or(right.analyzed_at);
    match (left_time, right_time) {
        (Some(a), Some(b)) => b.cmp(&a).then_with(|| right.id.cmp(&left.id)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => right.id.cmp(&left.id),
    }
}

/// 构造主题组（成员排序后计算代表、组分数、来源数与最新时间）。
pub fn build_topic(id: i64, members: &[NewsArticle]) -> NewsTopic {
    let mut sorted = members.to_vec();
    sorted.sort_by(compare_representative);
    let representative = sorted
        .first()
        .cloned()
        .expect("topic must have at least one member");
    let score =
        sorted
            .iter()
            .filter_map(|article| article.score)
            .fold(None, |best: Option<f64>, value| match best {
                Some(current) if current >= value => Some(current),
                _ => Some(value),
            });
    let sources: BTreeSet<i64> = sorted.iter().map(|article| article.source_id).collect();
    let latest_at = sorted
        .iter()
        .filter_map(|article| article.published_at)
        .max();
    let member_count = sorted.len();
    let source_count = sources.len();
    let score_note = format!("组内最高分（{member_count} 条 / {source_count} 个来源）");
    NewsTopic {
        id,
        representative,
        score,
        score_note,
        member_count,
        source_count,
        latest_at,
        members: sorted,
    }
}

/// 把文章按 `topic_id` 聚合成主题组；未聚类文章各自成单条组。
pub fn group_articles_by_topic(articles: Vec<NewsArticle>) -> Vec<NewsTopic> {
    let mut groups: BTreeMap<i64, Vec<NewsArticle>> = BTreeMap::new();
    for article in articles {
        let key = article.topic_id.unwrap_or(-article.id);
        groups.entry(key).or_default().push(article);
    }
    groups
        .into_iter()
        .map(|(id, members)| build_topic(id, &members))
        .collect()
}

/// 主题组排序：time 按组内最新时间，score 按组分数（代表文章评分）。
pub fn sort_topics(topics: &mut [NewsTopic], sort: NewsSort) {
    topics.sort_by(|left, right| match sort {
        NewsSort::Time => compare_topic_time(left, right),
        NewsSort::Score => crate::news::sort::compare_articles(
            &left.representative,
            &right.representative,
            NewsSort::Score,
        ),
    });
}

fn compare_topic_time(left: &NewsTopic, right: &NewsTopic) -> Ordering {
    match (left.latest_at, right.latest_at) {
        (Some(a), Some(b)) => b
            .cmp(&a)
            .then_with(|| right.representative.id.cmp(&left.representative.id)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => right.representative.id.cmp(&left.representative.id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use devtoolbox_core::news::NewsAnalysisStatus;

    fn article(
        id: i64,
        source_id: i64,
        title: &str,
        url: &str,
        published_at: Option<i64>,
    ) -> NewsArticle {
        NewsArticle {
            id,
            source_id,
            source_name: format!("S{source_id}"),
            guid: format!("g{id}"),
            url: url.into(),
            title: title.into(),
            author: None,
            image_url: None,
            published_at,
            summary: None,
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
    fn same_event_different_titles_scores_high() {
        let left = article(
            1,
            1,
            "【独家】最高法发布未来五年规划 - 新华网",
            "https://a.example/1",
            Some(1_800_000_000),
        );
        let right = article(
            2,
            2,
            "最高法：未来五年规划发布",
            "https://b.example/2",
            Some(1_800_003_600),
        );
        let assessment = match_articles(&left, &right);
        assert!(
            assessment.similarity >= TOPIC_HIGH_SIMILARITY,
            "同事件异标题应高：{assessment:?}"
        );
        assert_eq!(assessment.tier, TopicSimilarityTier::High);
    }

    #[test]
    fn different_events_score_low() {
        let left = article(
            1,
            1,
            "央行宣布降准0.5个百分点",
            "https://a.example/1",
            Some(1_800_000_000),
        );
        let right = article(
            2,
            2,
            "台风格美在福建沿海登陆",
            "https://b.example/2",
            Some(1_800_003_600),
        );
        let assessment = match_articles(&left, &right);
        assert!(
            assessment.similarity < TOPIC_CANDIDATE_SIMILARITY,
            "{assessment:?}"
        );
        assert_eq!(assessment.tier, TopicSimilarityTier::Low);
    }

    #[test]
    fn middle_similarity_is_ai_candidate() {
        let left = article(
            1,
            1,
            "最高法发布未来五年规划",
            "https://a.example/1",
            Some(1_800_000_000),
        );
        let right = article(
            2,
            2,
            "最高法：司法改革五年规划纲要发布",
            "https://b.example/2",
            Some(1_800_006_000),
        );
        let assessment = match_articles(&left, &right);
        assert!(
            assessment.similarity >= TOPIC_CANDIDATE_SIMILARITY
                && assessment.similarity < TOPIC_HIGH_SIMILARITY,
            "应落中间档：{assessment:?}"
        );
        assert_eq!(assessment.tier, TopicSimilarityTier::Candidate);
    }

    #[test]
    fn url_normalization_strips_tracking_and_fragment() {
        assert_eq!(
            normalize_url("HTTPS://Example.com/a/b/?utm_source=x&utm_medium=y&id=7#frag"),
            normalize_url("https://example.com/a/b?id=7")
        );
        assert_eq!(
            normalize_url("https://example.com/a?b=2&a=1&fbclid=z"),
            normalize_url("https://example.com/a?a=1&b=2")
        );
        let left = article(
            1,
            1,
            "标题 A",
            "https://a.example/story?utm_source=feed",
            Some(100),
        );
        let right = article(
            2,
            2,
            "完全不同的标题 B",
            "https://a.example/story#section",
            Some(200),
        );
        let assessment = match_articles(&left, &right);
        assert!(assessment.same_url);
        assert_eq!(
            assessment.tier,
            TopicSimilarityTier::High,
            "URL 归一相同直接同组"
        );
    }

    #[test]
    fn time_window_blocks_but_missing_time_is_not_excluded() {
        let base = article(
            1,
            1,
            "最高法发布未来五年规划",
            "https://a.example/1",
            Some(1_800_000_000),
        );
        let far = article(
            2,
            2,
            "最高法发布未来五年规划",
            "https://b.example/2",
            Some(1_800_000_000 + 72 * 3600 + 1),
        );
        assert_eq!(match_articles(&base, &far).tier, TopicSimilarityTier::Low);

        let boundary = article(
            3,
            3,
            "最高法发布未来五年规划",
            "https://c.example/3",
            Some(1_800_000_000 + 72 * 3600),
        );
        assert_eq!(
            match_articles(&base, &boundary).tier,
            TopicSimilarityTier::High
        );

        let missing = article(4, 4, "最高法发布未来五年规划", "https://d.example/4", None);
        assert!(within_time_window(&base, &missing));
        assert_eq!(
            match_articles(&base, &missing).tier,
            TopicSimilarityTier::High
        );
    }

    #[test]
    fn tags_and_detail_can_lift_similarity() {
        let mut left = article(
            1,
            1,
            "OpenAI ships new model",
            "https://a.example/1",
            Some(1_800_000_000),
        );
        let mut right = article(
            2,
            2,
            "OpenAI ships new model",
            "https://b.example/2",
            Some(1_800_000_100),
        );
        left.tags = vec!["AI".into(), "OpenAI".into()];
        right.tags = vec!["ai".into(), "openai".into()];
        left.summary = Some("same summary".into());
        right.summary = Some("same summary".into());
        assert!(article_similarity(&left, &right) >= 0.9);
    }

    #[test]
    fn representative_prefers_score_then_latest_and_groups_count_distinct_sources() {
        let mut a = article(1, 1, "A", "https://a.example/1", Some(100));
        let mut b = article(2, 2, "A", "https://b.example/2", Some(200));
        let mut c = article(3, 2, "A copy", "https://c.example/3", Some(300));
        a.score = Some(9.0);
        b.score = Some(7.0);
        c.score = Some(7.0);
        let topic = build_topic(5, &[a, b, c]);
        assert_eq!(topic.representative.id, 1);
        assert_eq!(topic.score, Some(9.0));
        assert_eq!(topic.member_count, 3);
        assert_eq!(topic.source_count, 2);
        assert_eq!(topic.latest_at, Some(300));

        let mut x = article(10, 1, "X", "https://x.example/1", Some(100));
        let mut y = article(11, 2, "X", "https://x.example/2", Some(200));
        x.score = Some(7.0);
        y.score = Some(7.0);
        assert_eq!(build_topic(6, &[x, y]).representative.id, 11, "同分取最新");
    }
}
