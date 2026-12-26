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
