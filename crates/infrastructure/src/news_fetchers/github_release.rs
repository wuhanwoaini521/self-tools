//! GitHub Releases 抓取器（免 token，带 User-Agent）。
//!
//! 源 URL 约定：`https://github.com/<owner>/<repo>/releases`
//! 抓取接口：`https://api.github.com/repos/<owner>/<repo>/releases?per_page=10`
//!
//! 映射：title = `<repo> <tag> <name>`、guid = `github-release:<owner>/<repo>@<tag>`、
//! draft 跳过、prerelease 在标题与摘要标注、summary 去掉 markdown 噪声并限长。
//! URL 解析与 JSON 解析和网络分离，便于 fixture 单测。

use std::time::Duration;

use serde::Deserialize;

use crate::error::InfrastructureError;
use devtoolbox_core::feed::{FetchedEntry, FetchedFeed};
use devtoolbox_core::news::parse_github_release_url;

const GITHUB_API_RELEASES: &str = "https://api.github.com/repos";
const RELEASES_PER_PAGE: usize = 10;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const SUMMARY_MAX_CHARS: usize = 500;
const USER_AGENT: &str = concat!(
    "DevToolbox/",
    env!("CARGO_PKG_VERSION"),
    " (+news releases)"
);

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
}

/// 解析 `https://github.com/<owner>/<repo>/releases`；非法 URL 返回明确错误。
pub fn parse_repo_url(url: &str) -> Result<(String, String), InfrastructureError> {
    parse_github_release_url(url).ok_or_else(|| {
        InfrastructureError::FeedFetch(format!(
            "invalid GitHub Release source url (expected https://github.com/<owner>/<repo>/releases): {url}"
        ))
    })
}

/// GitHub Releases API 地址（每页 10 条）。
pub fn releases_api_url(owner: &str, repo: &str) -> String {
    format!("{GITHUB_API_RELEASES}/{owner}/{repo}/releases?per_page={RELEASES_PER_PAGE}")
}

/// 解析 GitHub Releases JSON 数组为 `FetchedEntry` 列表（draft 跳过）。
pub fn parse_releases_json(
    bytes: &[u8],
    owner: &str,
    repo: &str,
) -> Result<Vec<FetchedEntry>, InfrastructureError> {
    let releases: Vec<GithubRelease> = serde_json::from_slice(bytes)
        .map_err(|source| InfrastructureError::FeedParse(format!("github releases: {source}")))?;
    let mut entries = Vec::new();
    for release in releases {
        if release.draft {
            continue;
        }
        let tag = release.tag_name.trim();
        if tag.is_empty() {
            continue;
        }
        let html_url = release.html_url.trim();
        if html_url.is_empty() {
            continue;
        }
        let mut title = format!("{repo} {tag}");
        if let Some(name) = release
            .name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            title.push(' ');
            title.push_str(name);
        }
        if release.prerelease {
            title.push_str(" [prerelease]");
        }
        let mut summary = clean_release_notes(release.body.as_deref().unwrap_or(""));
        if release.prerelease {
            summary = Some(match summary {
                Some(text) => format!("[prerelease] {text}"),
                None => "[prerelease]".to_string(),
            });
        }
        entries.push(FetchedEntry {
            guid: format!("github-release:{owner}/{repo}@{tag}"),
            url: html_url.to_string(),
            title,
            author: None,
            image_url: None,
            published_at: release
                .published_at
                .as_deref()
                .and_then(parse_iso8601_to_unix),
            summary,
        });
    }
    Ok(entries)
}

/// GitHub API 非 2xx 的明确错误文本（403 限流尤其要可读，会进源健康度）。
pub fn github_status_error_message(status: u16, body: &str) -> String {
    let mut message = if status == 403 || status == 429 {
        format!("GitHub Releases API rate limit exceeded or forbidden (HTTP {status}); retry later")
    } else {
        format!("GitHub Releases API returned HTTP {status}")
    };
    let snippet: String = body.trim().chars().take(160).collect();
    if !snippet.is_empty() {
        message.push_str(": ");
        message.push_str(&snippet);
    }
    message
}

/// ISO8601 / RFC3339 时间（`2026-01-15T10:30:00Z`、带小数秒或 `±HH:MM`）→ Unix 秒。
pub fn parse_iso8601_to_unix(raw: &str) -> Option<i64> {
    let value = raw.trim();
    if value.len() < 19 {
        return None;
    }
    let year: i64 = value.get(0..4)?.parse().ok()?;
    let month: i64 = value.get(5..7)?.parse().ok()?;
    let day: i64 = value.get(8..10)?.parse().ok()?;
    let hour: i64 = value.get(11..13)?.parse().ok()?;
    let minute: i64 = value.get(14..16)?.parse().ok()?;
    let second: i64 = value.get(17..19)?.parse().ok()?;
    let date_sep = value.as_bytes().get(10).copied()?;
    if date_sep != b'T' && date_sep != b't' && date_sep != b' ' {
        return None;
    }
    if value.as_bytes().get(13).copied()? != b':' || value.as_bytes().get(16).copied()? != b':' {
        return None;
    }
    if !(1..=12).contains(&month)
        || !(1..=days_in_month(year, month)).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = &value[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.chars().take_while(char::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        rest = &after_dot[digits..];
    }
    let offset_seconds = if rest.is_empty() || rest.eq_ignore_ascii_case("Z") {
        0
    } else {
        let sign = match rest.as_bytes().first().copied()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let offset = &rest[1..];
        if offset.len() != 5 || offset.as_bytes().get(2).copied()? != b':' {
            return None;
        }
        let hours: i64 = offset.get(0..2)?.parse().ok()?;
        let minutes: i64 = offset.get(3..5)?.parse().ok()?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        sign * (hours * 3600 + minutes * 60)
    };
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds)
}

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

/// 公历日期 → 自 1970-01-01 起的天数（Howard Hinnant civil-from-days 逆算法）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = year - i64::from(month <= 2);
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let year_of_era = adjusted_year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// 去 markdown 噪声并截断到 `SUMMARY_MAX_CHARS` 字符。
pub fn clean_release_notes(body: &str) -> Option<String> {
    let mut lines = Vec::new();
    let mut in_code_fence = false;
    for raw in body.lines() {
        let line = raw.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            in_code_fence = !in_code_fence;
            continue;
        }
        if in_code_fence || line.is_empty() {
            continue;
        }
        let line = line.trim_start_matches('#').trim_start();
        let line = line.trim_start_matches('>').trim_start();
        let line = strip_list_marker(line);
        let line = strip_html_tags(line);
        let line = strip_markdown_links(&line);
        let line = line
            .replace("**", "")
            .replace("__", "")
            .replace("~~", "")
            .replace(['`', '*', '~'], "");
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    let joined = lines.join(" ");
    if joined.is_empty() {
        return None;
    }
    let count = joined.chars().count();
    if count <= SUMMARY_MAX_CHARS {
        Some(joined)
    } else {
        let truncated: String = joined.chars().take(SUMMARY_MAX_CHARS - 1).collect();
        Some(format!("{truncated}…"))
    }
}

fn strip_list_marker(line: &str) -> &str {
    for marker in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(marker) {
            return rest.trim_start();
        }
    }
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 {
        let rest = &line[digits..];
        if let Some(rest) = rest.strip_prefix(". ") {
            return rest.trim_start();
        }
    }
    line
}

fn strip_html_tags(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => output.push(ch),
            _ => {}
        }
    }
    output
}

fn strip_markdown_links(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut output = String::with_capacity(input.len());
    let mut index = 0;
    while index < chars.len() {
        let is_image = chars[index] == '!' && chars.get(index + 1) == Some(&'[');
        let bracket_start = if is_image { index + 1 } else { index };
        if chars.get(bracket_start) == Some(&'[')
            && let Some(close) = find_char(&chars, bracket_start + 1, ']')
            && chars.get(close + 1) == Some(&'(')
            && let Some(end) = find_char(&chars, close + 2, ')')
        {
            if !is_image {
                output.extend(chars[bracket_start + 1..close].iter());
            }
            index = end + 1;
            continue;
        }
        output.push(chars[index]);
        index += 1;
    }
    output
}

fn find_char(chars: &[char], start: usize, target: char) -> Option<usize> {
    chars
        .iter()
        .enumerate()
        .skip(start)
        .find(|(_, ch)| **ch == target)
        .map(|(index, _)| index)
}

/// 抓取指定仓库的 GitHub Releases 并映射为 `FetchedFeed`。
pub async fn fetch_github_releases(
    url: &str,
    client: &reqwest::Client,
) -> Result<FetchedFeed, InfrastructureError> {
    let (owner, repo) = parse_repo_url(url)?;
    let api_url = releases_api_url(&owner, &repo);
    let response = client
        .get(&api_url)
        .timeout(FETCH_TIMEOUT)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|source| InfrastructureError::FeedFetch(source.to_string()))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        return Err(InfrastructureError::FeedFetch(github_status_error_message(
            status, &body,
        )));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|source| InfrastructureError::FeedFetch(source.to_string()))?;
    let entries = parse_releases_json(&bytes, &owner, &repo)?;
    Ok(FetchedFeed {
        title: format!("{owner}/{repo} Releases"),
        site_url: Some(format!("https://github.com/{owner}/{repo}/releases")),
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const RELEASES_FIXTURE: &str = r###"[
        {
            "tag_name": "v1.90.0",
            "name": "Rust 1.90.0",
            "html_url": "https://github.com/rust-lang/rust/releases/tag/v1.90.0",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-01-15T10:30:00Z",
            "body": "## Highlights\n\n- **Faster builds** for [everyone](https://example.com)\n- Fixed <code>many</code> bugs"
        },
        {
            "tag_name": "v1.91.0-beta.1",
            "name": "Rust 1.91 beta",
            "html_url": "https://github.com/rust-lang/rust/releases/tag/v1.91.0-beta.1",
            "draft": false,
            "prerelease": true,
            "published_at": "2026-02-01T00:00:00+08:00",
            "body": null
        },
        {
            "tag_name": "v2.0.0-draft",
            "name": "Draft release",
            "html_url": "https://github.com/rust-lang/rust/releases/tag/v2.0.0-draft",
            "draft": true,
            "prerelease": false,
            "published_at": "2026-03-01T00:00:00Z",
            "body": "should be skipped"
        }
    ]"###;

    #[test]
    fn parses_releases_mapping_draft_and_prerelease() {
        let entries =
            parse_releases_json(RELEASES_FIXTURE.as_bytes(), "rust-lang", "rust").expect("parse");
        assert_eq!(entries.len(), 2, "draft release must be skipped");

        let normal = &entries[0];
        assert_eq!(normal.title, "rust v1.90.0 Rust 1.90.0");
        assert_eq!(
            normal.url,
            "https://github.com/rust-lang/rust/releases/tag/v1.90.0"
        );
        assert_eq!(normal.guid, "github-release:rust-lang/rust@v1.90.0");
        assert_eq!(normal.published_at, Some(1_768_473_000));
        let summary = normal.summary.as_deref().expect("summary");
        assert!(summary.contains("Highlights"), "{summary}");
        assert!(summary.contains("Faster builds"), "{summary}");
        assert!(
            !summary.contains("##"),
            "markdown heading leaked: {summary}"
        );
        assert!(!summary.contains("**"), "markdown bold leaked: {summary}");
        assert!(
            !summary.contains("https://example.com"),
            "link url leaked: {summary}"
        );
        assert!(!summary.contains("<code>"), "html tag leaked: {summary}");

        let pre = &entries[1];
        assert_eq!(pre.title, "rust v1.91.0-beta.1 Rust 1.91 beta [prerelease]");
        assert_eq!(pre.guid, "github-release:rust-lang/rust@v1.91.0-beta.1");
        // 2026-02-01T00:00:00+08:00 == 2026-01-31T16:00:00Z
        assert_eq!(pre.published_at, Some(1_769_875_200));
        assert!(
            pre.summary
                .as_deref()
                .is_some_and(|summary| summary.contains("[prerelease]"))
        );
    }

    #[test]
    fn truncates_long_release_notes() {
        let body = "x".repeat(SUMMARY_MAX_CHARS + 200);
        let fixture = format!(
            r#"[{{"tag_name":"v1","name":"One","html_url":"https://github.com/a/b/releases/tag/v1","body":"{body}"}}]"#
        );
        let entries = parse_releases_json(fixture.as_bytes(), "a", "b").expect("parse");
        let summary = entries[0].summary.as_deref().expect("summary");
        assert_eq!(summary.chars().count(), SUMMARY_MAX_CHARS);
        assert!(summary.ends_with('…'));
    }

    #[test]
    fn parses_repo_url_and_rejects_invalid() {
        assert_eq!(
            parse_repo_url("https://github.com/rust-lang/rust/releases").expect("valid"),
            ("rust-lang".to_string(), "rust".to_string())
        );
        assert_eq!(
            parse_repo_url("https://github.com/rust-lang/rust/releases/").expect("trailing"),
            ("rust-lang".to_string(), "rust".to_string())
        );
        assert_eq!(
            releases_api_url("rust-lang", "rust"),
            "https://api.github.com/repos/rust-lang/rust/releases?per_page=10"
        );
        for invalid in [
            "https://github.com/rust-lang/rust",
            "https://github.com/rust-lang/rust/issues",
            "https://gitlab.com/rust-lang/rust/releases",
            "not a url",
            "https://github.com//rust/releases",
            "https://github.com/rust-lang/rust/releases/extra",
        ] {
            assert!(parse_repo_url(invalid).is_err(), "should reject {invalid}");
        }
    }

    #[test]
    fn parses_iso8601_variants() {
        assert_eq!(
            parse_iso8601_to_unix("2026-01-15T10:30:00Z"),
            Some(1_768_473_000)
        );
        assert_eq!(
            parse_iso8601_to_unix("2026-01-15T10:30:00.123Z"),
            Some(1_768_473_000)
        );
        assert_eq!(
            parse_iso8601_to_unix("2026-01-15T18:30:00+08:00"),
            Some(1_768_473_000)
        );
        assert_eq!(
            parse_iso8601_to_unix("2024-02-29T00:00:00Z"),
            Some(1_709_164_800)
        );
        assert_eq!(parse_iso8601_to_unix("2023-02-29T00:00:00Z"), None);
        assert_eq!(parse_iso8601_to_unix("garbage"), None);
    }

    #[test]
    fn status_error_mentions_rate_limit_for_403() {
        let message = github_status_error_message(403, r#"{"message":"API rate limit exceeded"}"#);
        assert!(message.contains("403"));
        assert!(message.contains("rate limit"));
        assert!(message.contains("API rate limit exceeded"));
        assert!(github_status_error_message(500, "").contains("500"));
    }
}
