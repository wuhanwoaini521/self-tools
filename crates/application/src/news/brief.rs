//! 每日新闻简报：日期解析 + 分类配额选择（纯逻辑，可离线单测）。
//!
//! ## 日期口径（为什么按 published_at）
//!
//! 简报是「某一天的新闻」，优先按 `published_at` 归属日期；少数源没有给
//! 发布时间，此时回退到 `analyzed_at`（分析完成时间，近似入库处理时间）。
//! SQL 侧使用 `COALESCE(published_at, analyzed_at)`；日期边界按 UTC 日切
//! （Unix 秒 -> `YYYY-MM-DD`，格式与请求参数一致）。这使过去几天的简报可回看，
//! 也避免「今天分析的所有旧闻都挤进今天简报」。
//!
//! ## 配额规则
//!
//! - 阈值：默认 score >= 5.0 才进入主选；
//! - 总上限 20；每分类上限 6；
//! - 主选按分数降序（同分按时间）全局取，受分类/总数上限约束；
//! - 不足时放宽阈值补齐（仍未评分/低分文章），逐条标注 `relaxed: true`，
//!   对应分类小节与顶层也标记 `relaxed`，避免把低分补位伪装成达标新闻。

use devtoolbox_core::news::{NewsCategory, NewsSort, NewsTopic};

use crate::news::sort::compare_articles;

pub const DEFAULT_BRIEF_TOTAL_LIMIT: usize = 20;
pub const DEFAULT_BRIEF_PER_CATEGORY_LIMIT: usize = 6;
pub const DEFAULT_BRIEF_THRESHOLD: f64 = 5.0;
/// 单日简报候选查询上限（防极端库一次拉爆；远高于最终展示上限）。
pub const BRIEF_CANDIDATE_LIMIT: i64 = 2_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BriefConfig {
    pub total_limit: usize,
    pub per_category_limit: usize,
    pub threshold: f64,
}

impl Default for BriefConfig {
    fn default() -> Self {
        Self {
            total_limit: DEFAULT_BRIEF_TOTAL_LIMIT,
            per_category_limit: DEFAULT_BRIEF_PER_CATEGORY_LIMIT,
            threshold: DEFAULT_BRIEF_THRESHOLD,
        }
    }
}

/// 简报中的一条（主题组形态；`relaxed` 表示低于阈值/未评分补位）。
#[derive(Clone, Debug, PartialEq)]
pub struct BriefItem {
    pub topic: NewsTopic,
    pub relaxed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BriefSection {
    pub category: NewsCategory,
    pub label: &'static str,
    pub relaxed: bool,
    pub items: Vec<BriefItem>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BriefSelection {
    pub sections: Vec<BriefSection>,
    pub relaxed: bool,
    pub total: usize,
}

/// 对外返回的每日简报（HTTP 端点直接序列化）。
#[derive(Clone, Debug, PartialEq)]
pub struct NewsBrief {
    pub date: String,
    pub generated_at: i64,
    pub threshold: f64,
    pub total_limit: usize,
    pub per_category_limit: usize,
    pub relaxed: bool,
    pub total: usize,
    pub sections: Vec<BriefSection>,
}

// ---------------------------------------------------------------------------
// 日期工具（UTC，无外部日期依赖）
// ---------------------------------------------------------------------------

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Howard Hinnant 的 civil -> days（1970-01-01 为 0）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// days -> civil（与 `days_from_civil` 互逆）。
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    (year, month, day)
}

/// 解析严格 `YYYY-MM-DD`（UTC）为当天 00:00:00 的 Unix 秒。
///
/// 拒绝不存在的日期（如 2023-02-29），避免静默落到别的日子。
#[must_use]
pub fn parse_date_to_unix(date: &str) -> Option<i64> {
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = date[0..4].parse().ok()?;
    let month: i64 = date[5..7].parse().ok()?;
    let day: i64 = date[8..10].parse().ok()?;
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year, month);
    if !(1..=max_day).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400)
}

/// Unix 秒 -> UTC `YYYY-MM-DD`。
#[must_use]
pub fn format_date_utc(unix_seconds: i64) -> String {
    let days = unix_seconds.div_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// 解析请求日期（缺省/空串 = 当前 UTC 日），返回 `(date, start, end)`。
///
/// 任何非空但非法的日期都返回错误（由调用方转成 400），不做模糊猜测。
pub fn resolve_brief_date(date: Option<&str>, now: i64) -> Result<(String, i64, i64), String> {
    let raw = date.map(str::trim).filter(|value| !value.is_empty());
    match raw {
        Some(value) => {
            let start = parse_date_to_unix(value)
                .ok_or_else(|| format!("invalid date (expected YYYY-MM-DD): {value}"))?;
            Ok((value.to_string(), start, start + 86_400))
        }
        None => {
            let today = format_date_utc(now);
            let start = parse_date_to_unix(&today).unwrap_or(0);
            Ok((today, start, start + 86_400))
        }
    }
}

// ---------------------------------------------------------------------------
// 配额选择
// ---------------------------------------------------------------------------

fn category_index(category: NewsCategory) -> usize {
    NewsCategory::ALL
        .iter()
        .position(|candidate| *candidate == category)
        .unwrap_or(0)
}

fn is_primary(score: Option<f64>, threshold: f64) -> bool {
    score.is_some_and(|value| value >= threshold)
}

/// 按分类配额选 Top（以主题组计，同事件只占一席）：主选 threshold 以上 ->
/// 不足时放宽阈值补齐并标注。
pub fn select_brief(
    mut candidates: Vec<(NewsCategory, NewsTopic)>,
    config: &BriefConfig,
) -> BriefSelection {
    candidates.sort_by(|(_, left), (_, right)| {
        compare_articles(&left.representative, &right.representative, NewsSort::Score)
    });
    let total_limit = config.total_limit;
    let per_category_limit = config.per_category_limit;
    let mut counts = [0usize; 5];
    let mut selected: Vec<(usize, bool)> = Vec::new();
    let mut used = vec![false; candidates.len()];
    let mut total = 0usize;

    // 第一轮：达到阈值的 Top，全局按分数/时间取，受总上限与分类上限约束。
    for (index, (category, article)) in candidates.iter().enumerate() {
        if total >= total_limit || counts[category_index(*category)] >= per_category_limit {
            continue;
        }
        if !is_primary(article.score, config.threshold) {
            continue;
        }
        used[index] = true;
        counts[category_index(*category)] += 1;
        selected.push((index, false));
        total += 1;
    }

    // 第二轮：不足时放宽阈值补齐（低分/未评分/分析失败），同样尊重分类与总上限。
    if total < total_limit {
        for (index, (category, article)) in candidates.iter().enumerate() {
            if used[index]
                || total >= total_limit
                || counts[category_index(*category)] >= per_category_limit
            {
                continue;
            }
            // 达阈值却因分类上限未选的，不应以补位名义绕过分类上限。
            if is_primary(article.score, config.threshold) {
                continue;
            }
            used[index] = true;
            counts[category_index(*category)] += 1;
            selected.push((index, true));
            total += 1;
        }
    }

    let mut grouped: [Vec<BriefItem>; 5] = std::array::from_fn(|_| Vec::new());
    for (index, relaxed) in selected {
        let (category, topic) = &candidates[index];
        grouped[category_index(*category)].push(BriefItem {
            topic: topic.clone(),
            relaxed,
        });
    }

    let mut relaxed_any = false;
    let sections: Vec<BriefSection> = NewsCategory::ALL
        .into_iter()
        .enumerate()
        .map(|(index, category)| {
            let items = std::mem::take(&mut grouped[index]);
            let section_relaxed = items.iter().any(|item| item.relaxed);
            relaxed_any |= section_relaxed;
            BriefSection {
                category,
                label: category.label(),
                relaxed: section_relaxed,
                items,
            }
        })
        .collect();

    BriefSelection {
        sections,
        relaxed: relaxed_any,
        total,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::news::topic::build_topic;
    use devtoolbox_core::news::{NewsAnalysisStatus, NewsArticle};

    fn article(
        id: i64,
        source_id: i64,
        title: &str,
        published_at: i64,
        score: Option<f64>,
    ) -> NewsTopic {
        let article = NewsArticle {
            id,
            source_id,
            source_name: "Wire".into(),
            guid: format!("g{id}"),
            url: format!("https://example.com/{id}"),
            title: title.into(),
            author: None,
            image_url: None,
            published_at: Some(published_at),
            summary: None,
            is_read: false,
            starred: false,
            score,
            reason: None,
            one_liner: None,
            tags: Vec::new(),
            analyzed_at: None,
            analysis_status: if score.is_some() {
                NewsAnalysisStatus::Analyzed
            } else {
                NewsAnalysisStatus::Pending
            },
            topic_id: None,
        };
        build_topic(-id, &[article])
    }

    #[test]
    fn date_parsing_and_formatting_round_trip() {
        assert_eq!(parse_date_to_unix("1970-01-01"), Some(0));
        assert_eq!(parse_date_to_unix("2024-02-29"), Some(1_709_164_800));
        assert!(parse_date_to_unix("2023-02-29").is_none());
        assert!(parse_date_to_unix("2026-13-01").is_none());
        assert!(parse_date_to_unix("2026-1-1").is_none());
        assert!(parse_date_to_unix("not-a-date").is_none());
        assert_eq!(format_date_utc(0), "1970-01-01");
        assert_eq!(
            format_date_utc(parse_date_to_unix("2024-02-29").unwrap()),
            "2024-02-29"
        );
        let (date, start, end) = resolve_brief_date(None, 1_709_164_800 + 3_600).unwrap();
        assert_eq!(date, "2024-02-29");
        assert_eq!(start, 1_709_164_800);
        assert_eq!(end, start + 86_400);
        assert!(resolve_brief_date(Some("2024-02-30"), 0).is_err());
    }

    #[test]
    fn brief_selection_applies_threshold_total_and_category_caps() {
        let config = BriefConfig {
            total_limit: 4,
            per_category_limit: 2,
            threshold: 5.0,
        };
        let candidates = vec![
            (NewsCategory::Tech, article(1, 1, "T1", 100, Some(9.0))),
            (NewsCategory::Tech, article(2, 1, "T2", 200, Some(8.0))),
            (NewsCategory::Tech, article(3, 1, "T3", 300, Some(7.0))),
            (NewsCategory::Tech, article(4, 1, "T4", 400, Some(6.0))),
            (NewsCategory::Finance, article(5, 2, "F1", 100, Some(8.5))),
            (NewsCategory::Finance, article(6, 2, "F2", 200, Some(6.5))),
            (NewsCategory::Finance, article(7, 2, "F3", 300, Some(4.0))),
            (NewsCategory::World, article(8, 3, "W1", 100, Some(4.5))),
            (NewsCategory::World, article(9, 3, "W2", 200, None)),
        ];
        let selection = select_brief(candidates, &config);
        assert_eq!(selection.total, 4);
        assert_eq!(selection.sections.len(), 5);
        let tech: Vec<i64> = selection.sections[category_index(NewsCategory::Tech)]
            .items
            .iter()
            .map(|item| item.topic.representative.id)
            .collect();
        assert_eq!(tech, vec![1, 2], "科技分类上限 2，按分数取前二");
        let finance = &selection.sections[category_index(NewsCategory::Finance)];
        assert_eq!(
            finance
                .items
                .iter()
                .map(|item| item.topic.representative.id)
                .collect::<Vec<_>>(),
            vec![5, 6]
        );
        let world = &selection.sections[category_index(NewsCategory::World)];
        assert!(
            world.items.is_empty(),
            "达到总上限 4 后不再补位，且低于阈值的 World 不得挤入"
        );
        assert!(!world.relaxed);
        assert!(!selection.relaxed, "全部为达标主选，不应标注放宽");
        assert_eq!(
            selection.sections[category_index(NewsCategory::General)]
                .items
                .len(),
            0
        );
    }

    #[test]
    fn brief_relaxes_threshold_when_primary_insufficient_and_marks_items() {
        let config = BriefConfig {
            total_limit: 20,
            per_category_limit: 6,
            threshold: 5.0,
        };
        let candidates = vec![
            (NewsCategory::General, article(1, 1, "high", 100, Some(9.0))),
            (NewsCategory::General, article(2, 1, "low", 200, Some(3.0))),
            (NewsCategory::General, article(3, 1, "pending", 300, None)),
            (NewsCategory::China, article(4, 2, "high2", 100, Some(5.5))),
        ];
        let selection = select_brief(candidates, &config);
        assert_eq!(selection.total, 4);
        assert!(selection.relaxed, "有补位时顶层必须标注放宽");
        let general = &selection.sections[category_index(NewsCategory::General)];
        assert_eq!(general.items.len(), 3);
        assert!(!general.items[0].relaxed, "高分主选不标 relaxed");
        assert!(general.items[1].relaxed);
        assert!(general.items[2].relaxed);
        assert!(general.relaxed);
        let china = &selection.sections[category_index(NewsCategory::China)];
        assert!(!china.relaxed);
        assert_eq!(china.items[0].topic.representative.id, 4);
    }

    #[test]
    fn brief_with_all_high_scores_is_not_marked_relaxed() {
        let config = BriefConfig::default();
        let candidates = vec![
            (NewsCategory::Tech, article(1, 1, "a", 100, Some(8.0))),
            (NewsCategory::China, article(2, 2, "b", 100, Some(5.0))),
        ];
        let selection = select_brief(candidates, &config);
        assert_eq!(selection.total, 2);
        assert!(!selection.relaxed);
        assert!(selection.sections.iter().all(|section| !section.relaxed));
    }
}
