//! News 领域契约（ADR-010：**独立 bounded context** —— 新闻发现 / 聚合 / 阅读 / AI 理解）。
//!
//! NewsSource 可以通过 RSS / Atom 取新闻，但 **RSS 只是 `NewsSourceType`
//! 的一种摄取方式，不是 News 的领域模型**。对比错误建模
//! `Feed { kind: Rss | News }` —— News 不是 RSS 的子类。
//!
//! 核心对象（ADR-010）：
//!
//! - [`NewsSource`] —— 新闻源（系统维护 / 推荐，不是用户 RSS 订阅的分类）
//! - [`NewsArticle`] —— 新闻文章
//! - [`NewsCategory`] —— 新闻分类（产品语义）
//! - [`NewsTopic`] —— 事件聚合 / Timeline / 多来源对照（同一事件多源报道归组）。
//!
//! 纯数据模型，无任何 I/O。**不含 `core::rss` 类型引用**（两个 context 只在
//! 共享 `core::feed` 摄取契约处相遇）。

use serde::{Deserialize, Serialize};

/// 新闻源的摄取方式（**技术属性**，不是产品分类）。
///
/// `Rss` / `Atom` / `JsonFeed` 复用共享 `feed_fetcher`（`FeedFetcherPort`）；
/// `HackerNews` 走 HN 官方 Firebase API；`GitHubRelease` 走 GitHub Releases API。
/// `Api` 为将来接入其它结构化新闻 API 预留。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NewsSourceType {
    #[default]
    Rss,
    Atom,
    JsonFeed,
    Api,
    HackerNews,
    GitHubRelease,
}

impl NewsSourceType {
    /// 稳定 id（持久化 / 前端分支用）。
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::Rss => "rss",
            Self::Atom => "atom",
            Self::JsonFeed => "json_feed",
            Self::Api => "api",
            Self::HackerNews => "hacker_news",
            Self::GitHubRelease => "github_release",
        }
    }

    /// 从稳定 id 解析（未知 → `None`，不做模糊匹配）。
    #[must_use]
    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "rss" => Some(Self::Rss),
            "atom" => Some(Self::Atom),
            "json_feed" => Some(Self::JsonFeed),
            "api" => Some(Self::Api),
            "hacker_news" => Some(Self::HackerNews),
            "github_release" => Some(Self::GitHubRelease),
            _ => None,
        }
    }

    /// 按 URL 约定自动识别源类型（add_source / seed / repair 共用）。
    ///
    /// - Hacker News：`https://news.ycombinator.com/`（也兼容 `hn://top` 别名）；
    ///   选它作为 canonical 地址是因为源 URL 校验与推荐目录都要求 http(s)。
    /// - GitHub Release：`https://github.com/<owner>/<repo>/releases`。
    /// - 其余沿用既有行为（RSS 默认值），不猜测普通网页或 feed 地址。
    #[must_use]
    pub fn detect_from_url(url: &str) -> Self {
        if is_hacker_news_url(url) {
            Self::HackerNews
        } else if parse_github_release_url(url).is_some() {
            Self::GitHubRelease
        } else {
            Self::Rss
        }
    }
}

/// 是否为 Hacker News 源约定地址。
#[must_use]
pub fn is_hacker_news_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.eq_ignore_ascii_case("hn://top") || trimmed.eq_ignore_ascii_case("hn://top/") {
        return true;
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if !authority.eq_ignore_ascii_case("news.ycombinator.com") {
        return false;
    }
    let path = rest[authority.len()..]
        .split(['?', '#'])
        .next()
        .unwrap_or_default();
    path.trim_matches('/').is_empty()
}

/// 解析 GitHub Release 源约定 URL：`https://github.com/<owner>/<repo>/releases`。
///
/// 返回 `(owner, repo)`；非该约定（或非法 owner/repo）返回 `None`。
#[must_use]
pub fn parse_github_release_url(url: &str) -> Option<(String, String)> {
    let trimmed = url.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let rest = rest.split(['?', '#']).next().unwrap_or(rest);
    let mut segments = rest.split('/');
    let host = segments.next()?;
    if !host.eq_ignore_ascii_case("github.com") && !host.eq_ignore_ascii_case("www.github.com") {
        return None;
    }
    let mut tail: Vec<&str> = segments.collect();
    while matches!(tail.last(), Some(segment) if segment.is_empty()) {
        tail.pop();
    }
    if tail.len() != 3 || !tail[2].eq_ignore_ascii_case("releases") {
        return None;
    }
    let owner = tail[0];
    let repo = tail[1];
    let valid_segment = |value: &str, allow_dot: bool| {
        !value.is_empty()
            && value != "."
            && value != ".."
            && value.chars().all(|ch| {
                ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || (allow_dot && ch == '.')
            })
    };
    if !valid_segment(owner, false) || !valid_segment(repo, true) {
        return None;
    }
    Some((owner.to_string(), repo.to_string()))
}

/// 新闻分类（**产品语义**：News 页的栏目）。
///
/// 不依赖任何源 —— 分类属于 News，源属于 NewsSource，两者是多对一。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NewsCategory {
    /// 综合要闻（通讯社 / 门户头条）。
    #[default]
    General,
    /// 科技 / AI。
    Tech,
    /// 财经 / 市场。
    Finance,
    /// 国际 / 外交。
    World,
    /// 中国 / 国内时政。
    China,
}

impl NewsCategory {
    /// 全部分类（顺序即展示顺序）。
    pub const ALL: [NewsCategory; 5] = [
        NewsCategory::General,
        NewsCategory::Tech,
        NewsCategory::Finance,
        NewsCategory::World,
        NewsCategory::China,
    ];

    /// 稳定 id（持久化 / 前端 i18n 键）。
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::General => "general",
            Self::Tech => "tech",
            Self::Finance => "finance",
            Self::World => "world",
            Self::China => "china",
        }
    }

    /// 中文标签。
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::General => "综合",
            Self::Tech => "科技",
            Self::Finance => "财经",
            Self::World => "国际",
            Self::China => "中国",
        }
    }

    /// 从稳定 id 解析（未知 → `None`，不做模糊匹配）。
    #[must_use]
    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|category| category.id() == id)
    }
}

/// 新闻源行（`news_sources` 表）。
///
/// 由**系统 seed / 推荐目录**建立，用户可删可改分类 —— 但它不是
/// `RssSubscription`：两边独立，同一 URL 允许同时存在。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsSource {
    pub id: i64,
    pub name: String,
    /// 摄取地址（RSS / Atom / JSON Feed URL，或 API endpoint）。
    pub url: String,
    pub source_type: NewsSourceType,
    pub category: NewsCategory,
    pub site_url: Option<String>,
    pub last_updated: Option<i64>,
    /// 最近一次抓取失败原因（`None` = 正常）。
    pub last_error: Option<String>,
    /// 未读条数（查询时由 articles 实时聚合）。
    pub unread_count: i64,
    /// **源健康度**（2026-10-05 起）。
    ///
    /// 为什么要单独一维：抓取「成功」不等于源还活着。实测发现人民网
    /// `people.com.cn/rss/politics.xml` 一直返回 200，但内容停在 2025-06 ——
    /// 这种「假活」源会静默贡献过期内容，用户只会觉得「新闻怎么不更新」。
    /// `Stale` 就是给这种源用的：**不报错，但明确标记为已停更**。
    pub health: SourceHealth,
    /// 该源最新一篇文章的发布时间（用于判断停更与展示）。
    pub latest_article_at: Option<i64>,
    /// 被系统停用的原因（`None` = 未停用）。
    ///
    /// 例如「人民网 politics RSS 仍返回 200，但最新条目停在 2025-06（已停更）」。
    /// 必须把原因告诉用户：源凭空消失会让人以为数据丢了。
    pub disabled_reason: Option<String>,
}

/// 新闻源健康度。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceHealth {
    /// 正常：抓取成功且内容新鲜。
    #[default]
    Ok,
    /// 抓取失败（404 / 401 / 返回 HTML / 网络错误）——`last_error` 有原因。
    Failing,
    /// 抓取成功但内容停更（最新文章超过阈值）——**最容易被忽略的一种坏**。
    Stale,
    /// 已被系统停用（例如上一版目录里的源已下线）。
    Disabled,
}

impl SourceHealth {
    #[must_use]
    pub const fn id(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Failing => "failing",
            Self::Stale => "stale",
            Self::Disabled => "disabled",
        }
    }

    #[must_use]
    pub fn from_id(raw: &str) -> Option<Self> {
        match raw {
            "ok" => Some(Self::Ok),
            "failing" => Some(Self::Failing),
            "stale" => Some(Self::Stale),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }

    /// 是否需要在 UI 上给出**明确的坏消息**（而不是假装正常）。
    #[must_use]
    pub const fn needs_attention(self) -> bool {
        matches!(self, Self::Failing | Self::Stale | Self::Disabled)
    }
}

/// 停更判定阈值（天）。
///
/// 10 天：日更源（中新网 / BBC / HN / 东财 / IT之家）远低于此；
/// 周更源（阮一峰）也在此之内。超过 10 天基本等于「源死了但还在返回 200」。
pub const SOURCE_STALE_AFTER_DAYS: i64 = 10;

/// 文章排序方式（headlines `sort` 参数）。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NewsSort {
    /// 按发布时间倒序（默认）。
    #[default]
    Time,
    /// 已评分按分数降序；未评分排后按时间倒序。
    Score,
}

impl NewsSort {
    #[must_use]
    pub fn from_id(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "time" | "published" | "published_at" => Some(Self::Time),
            "score" => Some(Self::Score),
            _ => None,
        }
    }
}

/// AI 分析状态（增量评分/失败不阻塞/简报展示共用）。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NewsAnalysisStatus {
    /// 尚未分析（新入库文章默认值，也兼容旧库迁移后的行）。
    #[default]
    Pending,
    /// 已成功分析：`score` / `reason` / `one_liner` / `tags` 有效。
    Analyzed,
    /// 分析失败（连接/解析重试后仍失败）：保留空评分，不阻塞其它文章，也不重复评。
    Failed,
}

impl NewsAnalysisStatus {
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Analyzed => "analyzed",
            Self::Failed => "failed",
        }
    }

    #[must_use]
    pub fn from_id(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "analyzed" => Some(Self::Analyzed),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// 结构化增益块状态（背景 / 影响 / 各方讨论）。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NewsEnrichmentStatus {
    /// 尚未生成（默认值；接口层不会把未落库的占位记录当作缓存命中）。
    #[default]
    Pending,
    /// 已成功生成，三个文本块有效。
    Ready,
    /// 生成失败（调用或解析重试后仍失败）：文本块为空，可重试。
    Failed,
}

impl NewsEnrichmentStatus {
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Ready => "ready",
            Self::Failed => "failed",
        }
    }

    #[must_use]
    pub fn from_id(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "ready" => Some(Self::Ready),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// 新闻主题组的结构化增益块（`news_enrichments` 表）。
///
/// **键选择**：以 `topic_key` 字符串为唯一键（而非直接外键 `topic_id`），
/// 因为“主题组”包含两类：已聚类主题（`topic:<topic_id>`）与未聚类单条
/// （`article:<representative_article_id>`）。用统一字符串键可同时覆盖两类，
/// 且在主题重聚类 / 文章后续归组时不会破坏现有 `NewsTopic` / `NewsArticle` 契约。
///
/// 三个字段均为中文文本；`failed` / `pending` 时为空（`None`）。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewsEnrichment {
    pub topic_key: String,
    /// 背景。
    pub background: Option<String>,
    /// 影响。
    pub impact: Option<String>,
    /// 各方讨论与观点。
    pub discussion: Option<String>,
    /// 生成（或失败落库）时间（Unix 秒）。
    pub generated_at: i64,
    pub status: NewsEnrichmentStatus,
    /// 生成所用模型标识（可选，仅展示用途）。
    pub model: Option<String>,
}

/// 新闻文章行（`news_articles` 表；`source_name` 冗余便于列表直接展示）。
///
/// 与 `core::rss::ArticleRow`（`RssEntry`）是**平行类型**，不是同一类型的别名 ——
/// 两者未来会长出不同字段（News 会有 Topic / 多来源对照 / 事件聚合）。
#[derive(Clone, Debug, PartialEq)]
pub struct NewsArticle {
    pub id: i64,
    pub source_id: i64,
    pub source_name: String,
    /// 去重主键（摄取契约 `FetchedEntry::guid`）。
    pub guid: String,
    pub url: String,
    pub title: String,
    pub author: Option<String>,
    pub image_url: Option<String>,
    pub published_at: Option<i64>,
    pub summary: Option<String>,
    pub is_read: bool,
    pub starred: bool,
    /// AI 评分（0–10，可空；未分析/分析失败为 `None`）。
    pub score: Option<f64>,
    /// AI 一句话评分理由。
    pub reason: Option<String>,
    /// AI 一句话摘要（简报与列表用）。
    pub one_liner: Option<String>,
    /// AI 标签（规范化后去重；失败/未分析为空）。
    pub tags: Vec<String>,
    /// 分析完成（或失败落库）时间（Unix 秒）。
    pub analyzed_at: Option<i64>,
    /// 分析状态（增量评分只取 `Pending`）。
    pub analysis_status: NewsAnalysisStatus,
    /// 主题组 id（事件聚合结果；未聚类为 `None`）。
    pub topic_id: Option<i64>,
}

/// 同一事件的主题组（多源报道聚合）。
///
/// 组分数取组内最高文章分（`score`），`score_note` 解释口径；
/// `members` 包含代表文章本身，查询层按 `topic_id` 实时聚合或由持久化缓存重建。
#[derive(Clone, Debug, PartialEq)]
pub struct NewsTopic {
    /// 主题组 id（持久化 `news_topics.id`；未聚类单条为合成负 id）。
    pub id: i64,
    /// 代表文章：组内最高分；并列取最新；无分取最新。
    pub representative: NewsArticle,
    /// 组分数：组内最高文章分（无评分为 `None`）。
    pub score: Option<f64>,
    /// 组分数口径说明。
    pub score_note: String,
    /// 组内文章数。
    pub member_count: usize,
    /// 组内来源数（按 `source_id` 去重）。
    pub source_count: usize,
    /// 组内最新发布时间。
    pub latest_at: Option<i64>,
    /// 组内成员（含代表文章）。
    pub members: Vec<NewsArticle>,
}

/// 同一事件合并的时间窗（72 小时）；超出不合并。
pub const NEWS_TOPIC_TIME_WINDOW_SECONDS: i64 = 72 * 3_600;

/// 一个推荐新闻源（**系统 seed / 候选**，不是用户 RSS 订阅）。
///
/// 由 `news_store` 在首次打开 `news.db` 时灌进 `news_sources`
/// （「News 应建立独立的 NewsSource seed 数据」）。用户可删；
/// 删掉的会重新出现在 UI 的推荐区。
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct RecommendedSource {
    /// 展示名（站点名）。
    pub name: String,
    /// Feed 地址（http/https）。
    pub url: String,
    /// 站点首页（可选）。
    pub site_url: Option<String>,
    /// 分类。
    pub category: NewsCategory,
    /// 一句话说明（为什么推荐）。
    pub note: String,
    /// **人工实测日期**（`YYYY-MM-DD`）：这个 URL 在那天确实能拉到 feed。
    /// 没有它，目录就只是一张写着「看起来不错」的地址表。
    pub verified_on: String,
}

/// 内置推荐源目录（News 模块 onboarding 与 seed 的唯一来源）。
///
/// 这**不是订阅数据**：它描述「系统维护哪些新闻源」。用户随时可删源，
/// 本表只用于 seed 与推荐区展示。
///
/// 选取原则：① 官方/通讯社；② 格式稳定（RSS 2.0 / Atom / JSON Feed）；
/// ③ 覆盖五个分类。
pub fn recommended_sources() -> Vec<RecommendedSource> {
    RECOMMENDED_SOURCES
        .iter()
        .map(
            |&(name, url, site, category, note, verified_on)| RecommendedSource {
                name: (*name).to_string(),
                url: (*url).to_string(),
                site_url: site.map(str::to_string),
                category,
                note: (*note).to_string(),
                verified_on: (*verified_on).to_string(),
            },
        )
        .collect()
}

/// 目录表：(name, feed_url, site_url, category, note, verified_on)。
///
/// ## 为什么要带「实测日期」
///
/// 上一版目录里的 11 个源，到 2026-10-05 已有 **6 个死了**（404 / 401 / 返回 HTML），
/// 还有 1 个（人民网）**不报错但内容停在 2025-06** —— 这种「假活」最坏：
/// 用户只会看到「今日新闻里怎么都是三个月前的旧闻」。
///
/// 所以每个源都记录**人工实测日期**：目录不是写完就算数，是要定期复核的东西。
/// 复核脚本：`scripts/check_news_sources.sh`（逐个拉取、验证是否 feed、报告最新条目时间）。
///
/// ## 已下线的源（不要再加回来）
///
/// | 源 | 2026-10-05 实测 | 处置 |
/// |---|---|---|
/// | 新华网 `news.cn/rss/politics.xml` | 404 | 删除，政要用「中国新闻网·中国」 |
/// | 财联社 `cls.cn/nodeapi/telegraphList` | 404（非 RSS 接口） | 删除，财经用东方财富 |
/// | 第一财经 `yicai.com/rss/news.xml` | 404 | 删除 |
/// | 路透中文 `cn.reuters.com/tools/rss` | 301 → reuters.com，401 | 删除（中文站已下线） |
/// | 36 氪 `36kr.com/feed` | 200 但返回 HTML（JS 壳） | 删除，科技用 IT之家 / 极客公园 |
/// | 澎湃新闻 `thepaper.cn/rss.xml` | 302 → 首页 | 删除 |
/// | 人民网 `people.com.cn/rss/politics.xml` | 200 但最新条目 2025-06-05 | 停止 seed（内容停更），旧库由迁移自动停用 |
/// 目录表的一行：`(name, feed_url, site_url, category, note, verified_on)`。
type CatalogRow = (
    &'static str,
    &'static str,
    Option<&'static str>,
    NewsCategory,
    &'static str,
    &'static str,
);

const RECOMMENDED_SOURCES: &[CatalogRow] = &[
    (
        "中国新闻网",
        "https://www.chinanews.com.cn/rss/scroll-news.xml",
        Some("https://www.chinanews.com.cn/"),
        NewsCategory::General,
        "中新社滚动新闻，社会要闻（实测更新最勤的中文源）",
        "2026-10-05",
    ),
    (
        "中国新闻网·中国",
        "https://www.chinanews.com.cn/rss/china.xml",
        Some("https://www.chinanews.com.cn/"),
        NewsCategory::China,
        "中新社国内要闻；分频道 RSS 比综合版更聚焦",
        "2026-10-05",
    ),
    (
        "中国新闻网·国际",
        "https://www.chinanews.com.cn/rss/world.xml",
        Some("https://www.chinanews.com.cn/"),
        NewsCategory::World,
        "中新社国际新闻",
        "2026-10-05",
    ),
    (
        "中国新闻网·财经",
        "https://www.chinanews.com.cn/rss/finance.xml",
        Some("https://www.chinanews.com.cn/"),
        NewsCategory::Finance,
        "中新社财经要闻",
        "2026-10-05",
    ),
    (
        "东方财富",
        "http://rss.eastmoney.com/rss_partener.xml",
        Some("https://www.eastmoney.com/"),
        NewsCategory::Finance,
        "财经资讯流，条目量大、更新快（替代已下线的财联社 / 第一财经）",
        "2026-10-05",
    ),
    (
        "BBC 中文",
        "https://feeds.bbci.co.uk/zhongwen/simp/rss.xml",
        Some("https://www.bbc.com/zhongwen/simp"),
        NewsCategory::World,
        "国际新闻与深度分析",
        "2026-10-05",
    ),
    (
        "联合国新闻（中文）",
        "https://news.un.org/feed/subscribe/zh/news/all/rss.xml",
        Some("https://news.un.org/zh/"),
        NewsCategory::World,
        "联合国官方中文稿源（替代已下线的路透中文）",
        "2026-10-05",
    ),
    (
        "IT之家",
        "https://www.ithome.com/rss/",
        Some("https://www.ithome.com/"),
        NewsCategory::Tech,
        "科技资讯与产品动态，条目多、更新快（替代已下线的 36 氪）",
        "2026-10-05",
    ),
    (
        "极客公园",
        "http://www.geekpark.net/rss",
        Some("https://www.geekpark.net/"),
        NewsCategory::Tech,
        "科技产品与创投观察",
        "2026-10-05",
    ),
    (
        "少数派",
        "https://sspai.com/feed",
        Some("https://sspai.com/"),
        NewsCategory::Tech,
        "效率工具与应用推荐",
        "2026-10-05",
    ),
    (
        "阮一峰的网络日志",
        "https://www.ruanyifeng.com/blog/atom.xml",
        Some("https://www.ruanyifeng.com/blog/"),
        NewsCategory::Tech,
        "科技周刊，长期高质量（周更）",
        "2026-10-05",
    ),
    (
        "Hacker News",
        "https://news.ycombinator.com/",
        Some("https://news.ycombinator.com/"),
        NewsCategory::Tech,
        "HN 官方 Front Page 前 30，summary 带 ▲ points / 💬 评论数信号（英文）",
        "2026-12-27",
    ),
    (
        "GitHub Release · rust-lang/rust",
        "https://github.com/rust-lang/rust/releases",
        Some("https://github.com/rust-lang/rust"),
        NewsCategory::Tech,
        "GitHub Releases 示例源；按 https://github.com/<owner>/<repo>/releases 换成你关注的仓库",
        "2026-12-27",
    ),
];
