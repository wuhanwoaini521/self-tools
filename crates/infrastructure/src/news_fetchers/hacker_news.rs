//! Hacker News 官方 Firebase API 抓取器（免 key）。
//!
//! 流程：`v0/topstories.json` 取前 30 个 id → 并发（限流）逐个取 `v0/item/<id>.json`。
//! 单条 item 拉取/解析失败直接跳过，不影响其余条目；deleted/dead 条目跳过。
//! 解析函数与网络分离，便于用本地 fixture JSON 做单测。

use std::time::Duration;

use futures_util::stream::{self, StreamExt};
use serde::Deserialize;

use crate::error::InfrastructureError;
use devtoolbox_core::feed::{FetchedEntry, FetchedFeed};

pub const HN_TOP_STORIES_URL: &str = "https://hacker-news.firebaseio.com/v0/topstories.json";
pub const HN_ITEM_URL: &str = "https://hacker-news.firebaseio.com/v0/item/";
pub const HN_ITEM_PAGE: &str = "https://news.ycombinator.com/item?id=";
pub const TOP_STORIES_LIMIT: usize = 30;
const ITEM_FETCH_CONCURRENCY: usize = 6;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Deserialize)]
struct HnItem {
    id: i64,
    #[serde(default)]
    by: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    score: Option<i64>,
    #[serde(default)]
    descendants: Option<i64>,
    #[serde(default)]
    kids: Option<Vec<i64>>,
    #[serde(default)]
    time: Option<i64>,
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    dead: bool,
}

/// 解析 topstories JSON（id 数组）。
pub fn parse_top_stories_json(bytes: &[u8]) -> Result<Vec<i64>, InfrastructureError> {
    serde_json::from_slice::<Vec<i64>>(bytes).map_err(|source| {
        InfrastructureError::FeedParse(format!("hacker news topstories: {source}"))
    })
}

/// 解析单个 item JSON；deleted / dead / 无标题返回 `Ok(None)`。
pub fn parse_item_json(bytes: &[u8]) -> Result<Option<FetchedEntry>, InfrastructureError> {
    let item: HnItem = serde_json::from_slice(bytes)
        .map_err(|source| InfrastructureError::FeedParse(format!("hacker news item: {source}")))?;
    Ok(entry_from_item(item))
}

fn entry_from_item(item: HnItem) -> Option<FetchedEntry> {
    if item.deleted || item.dead {
        return None;
    }
    let title = item.title.as_deref().map(str::trim)?.to_string();
    if title.is_empty() {
        return None;
    }
    let discussion_url = format!("{HN_ITEM_PAGE}{}", item.id);
    let url = item
        .url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| discussion_url.clone());
    let points = item.score.unwrap_or(0);
    let comments = item
        .descendants
        .unwrap_or_else(|| item.kids.as_ref().map_or(0, |kids| kids.len() as i64));
    let author = item
        .by
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    // 评论数与 points 直接进入 summary，让评分/聚类上下文能感知社区热度。
    let summary =
        format!("▲ {points} · 💬 {comments} · news.ycombinator.com 讨论：{discussion_url}");
    Some(FetchedEntry {
        guid: format!("hn:{}", item.id),
        url,
        title,
        author,
        image_url: None,
        published_at: item.time,
        summary: Some(summary),
    })
}

async fn fetch_bytes(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, InfrastructureError> {
    let response = client
        .get(url)
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .map_err(|source| InfrastructureError::FeedFetch(source.to_string()))?;
    if !response.status().is_success() {
        return Err(InfrastructureError::FeedFetch(format!(
            "hacker news api returned {} for {url}",
            response.status()
        )));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|source| InfrastructureError::FeedFetch(source.to_string()))?;
    Ok(bytes.to_vec())
}

async fn fetch_item(client: &reqwest::Client, id: i64) -> Option<FetchedEntry> {
    let url = format!("{HN_ITEM_URL}{id}.json");
    let bytes = fetch_bytes(client, &url).await.ok()?;
    parse_item_json(&bytes).ok().flatten()
}

/// 抓取 HN topstories 前 30 条并按约定映射为 `FetchedFeed`。
pub async fn fetch_hacker_news(
    client: &reqwest::Client,
) -> Result<FetchedFeed, InfrastructureError> {
    let bytes = fetch_bytes(client, HN_TOP_STORIES_URL).await?;
    let ids: Vec<i64> = parse_top_stories_json(&bytes)?
        .into_iter()
        .take(TOP_STORIES_LIMIT)
        .collect();
    let futures = ids.into_iter().map(|id| {
        let client = client.clone();
        async move { fetch_item(&client, id).await }
    });
    // `buffered` 限并发且保持 topstories 原始顺序；失败条目为 None 被过滤。
    let entries: Vec<FetchedEntry> = stream::iter(futures)
        .buffered(ITEM_FETCH_CONCURRENCY)
        .filter_map(|entry| async move { entry })
        .collect()
        .await;
    Ok(FetchedFeed {
        title: "Hacker News".to_string(),
        site_url: Some("https://news.ycombinator.com/".to_string()),
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NORMAL_STORY: &str = r#"{
        "id": 424242,
        "type": "story",
        "by": "pg",
        "title": "Rust in 2026",
        "url": "https://example.com/rust-2026",
        "score": 128,
        "descendants": 64,
        "time": 1767225600,
        "kids": [1, 2, 3]
    }"#;

    const ASK_HN: &str = r#"{
        "id": 777,
        "type": "story",
        "by": "alice",
        "title": "Ask HN: What are you building?",
        "text": "Tell me about your projects",
        "score": 42,
        "descendants": 15,
        "time": 1767225700
    }"#;

    const DELETED_ITEM: &str = r#"{
        "id": 9001,
        "deleted": true,
        "type": "story",
        "title": "gone"
    }"#;

    const DEAD_ITEM: &str = r#"{
        "id": 9002,
        "dead": true,
        "type": "story",
        "title": "flagged"
    }"#;

    #[test]
    fn parses_normal_story_and_signals() {
        let entry = parse_item_json(NORMAL_STORY.as_bytes())
            .expect("parse")
            .expect("entry");
        assert_eq!(entry.guid, "hn:424242");
        assert_eq!(entry.url, "https://example.com/rust-2026");
        assert_eq!(entry.title, "Rust in 2026");
        assert_eq!(entry.author.as_deref(), Some("pg"));
        assert_eq!(entry.published_at, Some(1_767_225_600));
        let summary = entry.summary.expect("summary");
        assert!(summary.contains("▲ 128"), "points missing: {summary}");
        assert!(summary.contains("💬 64"), "comments missing: {summary}");
        assert!(summary.contains("https://news.ycombinator.com/item?id=424242"));
    }

    #[test]
    fn ask_hn_without_url_falls_back_to_item_page() {
        let entry = parse_item_json(ASK_HN.as_bytes())
            .expect("parse")
            .expect("entry");
        assert_eq!(entry.guid, "hn:777");
        assert_eq!(entry.url, "https://news.ycombinator.com/item?id=777");
        assert_eq!(entry.title, "Ask HN: What are you building?");
        let summary = entry.summary.expect("summary");
        assert!(summary.contains("▲ 42"));
        assert!(summary.contains("💬 15"));
    }

    #[test]
    fn skips_deleted_and_dead_items() {
        assert!(
            parse_item_json(DELETED_ITEM.as_bytes())
                .expect("parse deleted")
                .is_none()
        );
        assert!(
            parse_item_json(DEAD_ITEM.as_bytes())
                .expect("parse dead")
                .is_none()
        );
    }

    #[test]
    fn parses_top_stories_ids() {
        let ids = parse_top_stories_json(b"[424242, 777, 1]").expect("parse ids");
        assert_eq!(ids, vec![424242, 777, 1]);
        assert!(parse_top_stories_json(b"not json").is_err());
    }

    #[test]
    fn missing_descendants_falls_back_to_kids_count() {
        let fixture = r#"{
            "id": 5,
            "by": "bob",
            "title": "No descendants field",
            "url": "https://example.com/x",
            "score": 10,
            "kids": [1, 2, 3, 4],
            "time": 1767225800
        }"#;
        let entry = parse_item_json(fixture.as_bytes())
            .expect("parse")
            .expect("entry");
        assert!(entry.summary.expect("summary").contains("💬 4"));
    }
}
