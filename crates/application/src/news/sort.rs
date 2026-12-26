//! 新闻列表排序纯逻辑（与 SQL 排序语义保持一致，可离线单测）。
//!
//! - `Time`：`published_at` 倒序（空值排最后），同分按 `id` 倒序稳定。
//! - `Score`：已评分（`score` 非空）按分降序在前；未评分（含分析失败）
//!   整体排后，再按 `Time` 规则排序。同分按时间倒序。

use std::cmp::Ordering;

use devtoolbox_core::news::{NewsArticle, NewsSort};

#[must_use]
pub fn compare_articles(left: &NewsArticle, right: &NewsArticle, sort: NewsSort) -> Ordering {
    match sort {
        NewsSort::Time => compare_time(left, right),
        NewsSort::Score => compare_score(left, right),
    }
}

fn compare_time(left: &NewsArticle, right: &NewsArticle) -> Ordering {
    // 空发布时间排最后；时间相同按 id 倒序（新入库优先）。
    match (left.published_at, right.published_at) {
        (Some(a), Some(b)) => b.cmp(&a).then_with(|| right.id.cmp(&left.id)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => right.id.cmp(&left.id),
    }
}

fn compare_score(left: &NewsArticle, right: &NewsArticle) -> Ordering {
    match (left.score, right.score) {
        (Some(a), Some(b)) => b
            .partial_cmp(&a)
            .unwrap_or(Ordering::Equal)
            .then_with(|| compare_time(left, right)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => compare_time(left, right),
    }
}

/// 就地对文章列表排序（`limit` 截断由调用方负责）。
pub fn sort_articles(articles: &mut [NewsArticle], sort: NewsSort) {
    articles.sort_by(|left, right| compare_articles(left, right, sort));
}

#[cfg(test)]
mod tests {
    use super::*;
    use devtoolbox_core::news::NewsAnalysisStatus;

    fn article(id: i64, published_at: Option<i64>, score: Option<f64>) -> NewsArticle {
        NewsArticle {
            id,
            source_id: 1,
            source_name: "Wire".into(),
            guid: format!("g{id}"),
            url: format!("https://example.com/{id}"),
            title: format!("T{id}"),
            author: None,
            image_url: None,
            published_at,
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
        }
    }

    #[test]
    fn score_sort_puts_unscored_after_scored_and_sorts_by_time() {
        let mut rows = vec![
            article(1, Some(300), None),
            article(2, Some(100), Some(8.0)),
            article(3, Some(200), Some(9.5)),
            article(4, Some(400), Some(8.0)),
            article(5, None, Some(7.0)),
        ];
        sort_articles(&mut rows, NewsSort::Score);
        let ids: Vec<i64> = rows.iter().map(|row| row.id).collect();
        assert_eq!(ids, vec![3, 4, 2, 5, 1]);
    }

    #[test]
    fn time_sort_handles_null_published_and_ties() {
        let mut rows = vec![
            article(1, None, None),
            article(2, Some(100), None),
            article(3, Some(100), None),
            article(4, Some(200), Some(1.0)),
        ];
        sort_articles(&mut rows, NewsSort::Time);
        let ids: Vec<i64> = rows.iter().map(|row| row.id).collect();
        assert_eq!(ids, vec![4, 3, 2, 1]);
    }
}
