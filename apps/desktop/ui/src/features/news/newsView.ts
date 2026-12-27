/**
 * News 视图层的纯展示辅助函数（无 React / 无 IO，可单测）。
 *
 * 评分是这一期列表与简报的视觉锚点：先在这里把「语义档位」和「显示文本」
 * 收口，组件只负责渲染，避免卡片、简报两处各写一套阈值。
 */

export type NewsSort = "time" | "score";

export type NewsScoreTone = "high" | "mid" | "low" | "pending";

/** 主题组展示所需的最小字段形状（兼容旧数据 / 桌面端缺省）。 */
export interface NewsTopicSummary {
  score?: number | null;
  group_score?: number | null;
  member_count?: number | null;
  source_count?: number | null;
  members?: readonly NewsTopicMemberOrderable[] | null;
}

export interface NewsTopicMemberOrderable {
  id?: number;
  source?: string;
  source_id?: number;
  score?: number | null;
  published_at?: number | null;
  is_representative?: boolean;
}

function finiteNewsNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 评分语义色档位：>=8 醒目绿，5–7 中性，<5 弱化，空值待评分。 */
export function newsScoreTone(score: number | null | undefined): NewsScoreTone {
  if (score === null || score === undefined || !Number.isFinite(score)) {
    return "pending";
  }
  if (score >= 8) return "high";
  if (score >= 5) return "mid";
  return "low";
}

/** 分数统一显示一位小数（等宽数字对齐）；未评分显示待评占位。 */
export function formatNewsScore(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) {
    return "待评";
  }
  return score.toFixed(1);
}

/** 近 N 天的 UTC 日期（YYYY-MM-DD），从今天起倒序，供简报日期切换。 */
export function recentUtcDates(count = 7, now: Date = new Date()): string[] {
  const days = Math.max(1, Math.floor(count));
  const todayUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(todayUtc - index * 86_400_000);
    return date.toISOString().slice(0, 10);
  });
}

/** 简报日期按钮的短标签：今天 / 12/25。 */
export function briefDateShortLabel(date: string, today: string): string {
  if (date === today) return "今天";
  const [, month, day] = date.split("-");
  if (!month || !day) return date;
  return `${month}/${day}`;
}

/** 主题组文章条数：缺失/非法（旧桌面端数据）按单条组 1 处理。 */
export function newsTopicMemberCount(
  topic: Pick<NewsTopicSummary, "member_count" | "members">,
): number {
  const raw = finiteNewsNumber(topic.member_count);
  if (raw !== null && raw >= 1) return Math.floor(raw);
  if (Array.isArray(topic.members) && topic.members.length > 0) {
    return topic.members.length;
  }
  return 1;
}

/** 主题组来源数：缺失时按成员 source_id / source 去重估算，仍无则回退成员数。 */
export function newsTopicSourceCount(topic: NewsTopicSummary): number {
  const raw = finiteNewsNumber(topic.source_count);
  if (raw !== null && raw >= 1) return Math.floor(raw);
  if (Array.isArray(topic.members) && topic.members.length > 0) {
    const keys = new Set<string>();
    for (const member of topic.members) {
      if (!member) continue;
      const sourceId = finiteNewsNumber(member.source_id);
      if (sourceId !== null) {
        keys.add(`id:${sourceId}`);
      } else if (typeof member.source === "string" && member.source.trim()) {
        keys.add(`name:${member.source.trim()}`);
      }
    }
    if (keys.size > 0) return keys.size;
  }
  return newsTopicMemberCount(topic);
}

/** 是否多来源/多条目的主题组（单条组不显示任何徽标/展开区）。 */
export function isNewsTopicGroup(topic: NewsTopicSummary): boolean {
  return newsTopicMemberCount(topic) > 1;
}

/** 主题组徽标文案：「N 家在报」（N = source_count）；单条组返回 null。 */
export function newsTopicBadgeLabel(topic: NewsTopicSummary): string | null {
  if (!isNewsTopicGroup(topic)) return null;
  return `${newsTopicSourceCount(topic)} 家在报`;
}

/** 组分数回退：优先 group_score，缺失/非法时回退代表文章 score。 */
export function resolveNewsGroupScore(
  topic: Pick<NewsTopicSummary, "group_score" | "score">,
): number | null {
  return finiteNewsNumber(topic.group_score) ?? finiteNewsNumber(topic.score);
}

/**
 * 成员展示排序：代表条目置顶，其余按分数降序（未评分靠后）、
 * 发布时间降序、id 降序（与后端 compare_representative 同口径）。
 */
export function compareNewsTopicMembers(
  left: NewsTopicMemberOrderable,
  right: NewsTopicMemberOrderable,
): number {
  const leftRepresentative = left.is_representative === true;
  const rightRepresentative = right.is_representative === true;
  if (leftRepresentative !== rightRepresentative) {
    return leftRepresentative ? -1 : 1;
  }

  const leftScore = finiteNewsNumber(left.score);
  const rightScore = finiteNewsNumber(right.score);
  if (leftScore !== null && rightScore !== null && leftScore !== rightScore) {
    return rightScore - leftScore;
  }
  if (leftScore !== null && rightScore === null) return -1;
  if (leftScore === null && rightScore !== null) return 1;

  const leftTime = finiteNewsNumber(left.published_at);
  const rightTime = finiteNewsNumber(right.published_at);
  if (leftTime !== null && rightTime !== null && leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  if (leftTime !== null && rightTime === null) return -1;
  if (leftTime === null && rightTime !== null) return 1;

  return (finiteNewsNumber(right.id) ?? 0) - (finiteNewsNumber(left.id) ?? 0);
}

/** 返回排序后的成员副本（不修改接口返回数组）。 */
export function sortNewsTopicMembers<T extends NewsTopicMemberOrderable>(
  members: readonly T[] | null | undefined,
): T[] {
  if (!members || members.length === 0) return [];
  return [...members].sort(compareNewsTopicMembers);
}

/** 聚类报告合并到评分状态文案：有聚合结果时才追加，全 0 不制造噪音。 */
export function formatNewsClusterSummary(report: {
  created_topics: number;
  joined_topics: number;
}): string {
  const created = finiteNewsNumber(report.created_topics) ?? 0;
  const joined = finiteNewsNumber(report.joined_topics) ?? 0;
  const parts: string[] = [];
  if (created > 0) parts.push(`已聚合 ${created} 组`);
  if (joined > 0) parts.push(`归并 ${joined} 条`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// 三期：结构化增益块（背景 / 影响 / 各方讨论）与结构化新闻源
// ---------------------------------------------------------------------------

/** 增益块缓存键：真主题组用 topic:<topic_id>，其余（负数 / 缺省 / 非法）用 article:<id>。 */
export function newsTopicKey(topic: {
  id: number;
  topic_id?: number | null;
}): string {
  const topicId = finiteNewsNumber(topic.topic_id);
  if (topicId !== null && Number.isInteger(topicId) && topicId > 0) {
    return `topic:${topicId}`;
  }
  return `article:${topic.id}`;
}

/** 桌面端暂无增益命令时的统一降级文案（客户端与 UI 共用）。 */
export const NEWS_ENRICH_UNSUPPORTED_MESSAGE = "桌面端暂不支持增益生成";
/** 生成中的进度文案。 */
export const NEWS_ENRICH_PROGRESS_LABEL = "AI 正在整理背景…";

export function isNewsEnrichUnsupportedMessage(
  message: string | null | undefined,
): boolean {
  return typeof message === "string" && message.includes(NEWS_ENRICH_UNSUPPORTED_MESSAGE);
}

/** 增益状态文案（用于状态行 / 单测；页面按阶段渲染更细的交互）。 */
export function newsEnrichmentStatusLabel(
  status: string | null | undefined,
): string {
  switch ((status ?? "").trim()) {
    case "ready":
      return "已生成";
    case "cached":
      return "已缓存";
    case "failed":
      return "生成失败，可重试";
    case "not_configured":
      return "AI 未配置";
    case "unsupported":
      return NEWS_ENRICH_UNSUPPORTED_MESSAGE;
    case "generating":
      return NEWS_ENRICH_PROGRESS_LABEL;
    case "loading":
      return "正在读取增益缓存…";
    case "idle":
    case "":
      return "未生成";
    default:
      return status ?? "未生成";
  }
}

export interface NewsEnrichmentBlock {
  key: "background" | "impact" | "discussion";
  label: string;
  tone: "background" | "impact" | "discussion";
  content: string;
}

/** 增益三块：固定顺序（背景 / 影响 / 各方讨论），缺内容给明确兜底而非空白。 */
export function newsEnrichmentBlocks(data: {
  background?: string | null;
  impact?: string | null;
  discussion?: string | null;
} | null | undefined): NewsEnrichmentBlock[] {
  if (!data) return [];
  const normalize = (value: string | null | undefined): string => {
    const text = typeof value === "string" ? value.trim() : "";
    return text || "材料未提及";
  };
  return [
    {
      key: "background",
      label: "背景",
      tone: "background",
      content: normalize(data.background),
    },
    {
      key: "impact",
      label: "影响",
      tone: "impact",
      content: normalize(data.impact),
    },
    {
      key: "discussion",
      label: "各方讨论",
      tone: "discussion",
      content: normalize(data.discussion),
    },
  ];
}

/** 简报预生成增益结果文案（带数量汇总；桌面端 / 未配置给出明确说明）。 */
export function formatNewsEnrichBriefSummary(report: {
  status: string;
  requested?: number;
  generated?: number;
  cached?: number;
  failed?: number;
  message?: string;
}): string {
  const status = (report.status ?? "").trim();
  if (status === "not_configured") {
    const message = (report.message ?? "").trim();
    return message || "AI 未配置：请在设置 → AI 中填写 base_url 与 model";
  }
  if (status !== "completed") {
    const message = (report.message ?? "").trim();
    return message || `增益预生成状态：${status || "未知"}`;
  }
  const requested = finiteNewsNumber(report.requested) ?? 0;
  const generated = finiteNewsNumber(report.generated) ?? 0;
  const cached = finiteNewsNumber(report.cached) ?? 0;
  const failed = finiteNewsNumber(report.failed) ?? 0;
  if (requested <= 0) return "当日暂无 Top 条目可预生成";
  const parts = [`已生成 ${Math.floor(generated)} 条`];
  if (cached > 0) parts.push(`命中缓存 ${Math.floor(cached)} 条`);
  if (failed > 0) parts.push(`失败 ${Math.floor(failed)} 条`);
  return `${parts.join(" · ")}（共 ${Math.floor(requested)} 条）`;
}

const NEWS_SOURCE_TYPE_LABELS: Record<string, string> = {
  rss: "RSS",
  atom: "Atom",
  json_feed: "JSON Feed",
  api: "API",
  hacker_news: "Hacker News",
  github_release: "GitHub Release",
};

/** 源类型展示名（中文友好名；未知类型原样大写，不伪装成 RSS）。 */
export function newsSourceTypeLabel(
  sourceType: string | null | undefined,
): string {
  const key = (sourceType ?? "").trim().toLowerCase();
  if (!key) return "未知类型";
  return NEWS_SOURCE_TYPE_LABELS[key] ?? key.toUpperCase();
}
