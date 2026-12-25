/**
 * News 视图层的纯展示辅助函数（无 React / 无 IO，可单测）。
 *
 * 评分是这一期列表与简报的视觉锚点：先在这里把「语义档位」和「显示文本」
 * 收口，组件只负责渲染，避免卡片、简报两处各写一套阈值。
 */

export type NewsSort = "time" | "score";

export type NewsScoreTone = "high" | "mid" | "low" | "pending";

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
