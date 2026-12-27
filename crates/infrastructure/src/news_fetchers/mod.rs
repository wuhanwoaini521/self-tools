//! News 专用结构化源抓取器（Hacker News / GitHub Releases）。
//!
//! 端口 `FeedFetcherPort::fetch_feed(url)` 只携带 URL，不携带 `source_type`。
//! 为保持端口与所有实现/fake 不变，这里**按 URL 约定分发**：
//!
//! - `https://news.ycombinator.com/`（兼容 `hn://top`）→ Hacker News 官方 API；
//! - `https://github.com/<owner>/<repo>/releases` → GitHub Releases API；
//! - 其余 URL → 原有 `feed_fetcher::fetch_feed`（RSS/Atom/JSON Feed 路径不变）。

pub mod github_release;
pub mod hacker_news;

use devtoolbox_core::feed::FetchedFeed;
use devtoolbox_core::news::NewsSourceType;

use crate::error::InfrastructureError;

/// 抓取一个新闻源 URL：先按 URL 约定识别 HN / GitHub Release，否则回退 RSS 抓取。
pub async fn fetch_news_feed(
    url: &str,
    client: &reqwest::Client,
) -> Result<FetchedFeed, InfrastructureError> {
    match NewsSourceType::detect_from_url(url) {
        NewsSourceType::HackerNews => hacker_news::fetch_hacker_news(client).await,
        NewsSourceType::GitHubRelease => github_release::fetch_github_releases(url, client).await,
        _ => crate::feed_fetcher::fetch_feed(url, client).await,
    }
}

#[cfg(test)]
mod tests {

    use devtoolbox_core::news::NewsSourceType;

    #[test]
    fn dispatches_by_url_convention_without_changing_rss() {
        assert_eq!(
            NewsSourceType::detect_from_url("https://news.ycombinator.com/"),
            NewsSourceType::HackerNews
        );
        assert_eq!(
            NewsSourceType::detect_from_url("hn://top"),
            NewsSourceType::HackerNews
        );
        assert_eq!(
            NewsSourceType::detect_from_url("https://github.com/rust-lang/rust/releases"),
            NewsSourceType::GitHubRelease
        );
        assert_eq!(
            NewsSourceType::detect_from_url("https://example.com/feed.xml"),
            NewsSourceType::Rss
        );
        assert_eq!(
            NewsSourceType::detect_from_url("https://hnrss.org/frontpage"),
            NewsSourceType::Rss
        );
    }
}
