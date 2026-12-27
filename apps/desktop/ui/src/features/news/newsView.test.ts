import { describe, expect, it } from "vitest";
import {
  briefDateShortLabel,
  formatNewsClusterSummary,
  formatNewsEnrichBriefSummary,
  formatNewsScore,
  isNewsEnrichUnsupportedMessage,
  isNewsTopicGroup,
  NEWS_ENRICH_PROGRESS_LABEL,
  NEWS_ENRICH_UNSUPPORTED_MESSAGE,
  newsEnrichmentBlocks,
  newsEnrichmentStatusLabel,
  newsScoreTone,
  newsSourceTypeLabel,
  newsTopicBadgeLabel,
  newsTopicKey,
  recentUtcDates,
  resolveNewsGroupScore,
  sortNewsTopicMembers,
} from "./newsView";

describe("News 评分展示语义", () => {
  it("按阈值划分语义档位：>=8 高亮、5-7 中性、<5 弱化、空值待评", () => {
    expect(newsScoreTone(10)).toBe("high");
    expect(newsScoreTone(8)).toBe("high");
    expect(newsScoreTone(7.9)).toBe("mid");
    expect(newsScoreTone(5)).toBe("mid");
    expect(newsScoreTone(4.9)).toBe("low");
    expect(newsScoreTone(0)).toBe("low");
    expect(newsScoreTone(null)).toBe("pending");
    expect(newsScoreTone(undefined)).toBe("pending");
    expect(newsScoreTone(Number.NaN)).toBe("pending");
  });

  it("分数统一一位小数，未评分显示待评占位", () => {
    expect(formatNewsScore(8)).toBe("8.0");
    expect(formatNewsScore(7.25)).toBe("7.3");
    expect(formatNewsScore(0)).toBe("0.0");
    expect(formatNewsScore(null)).toBe("待评");
    expect(formatNewsScore(undefined)).toBe("待评");
  });
});

describe("每日简报日期辅助", () => {
  it("近 7 日从 UTC 今天起倒序，跨月跨年稳定", () => {
    const now = new Date("2026-01-02T23:30:00Z");
    expect(recentUtcDates(7, now)).toEqual([
      "2026-01-02",
      "2026-01-01",
      "2025-12-31",
      "2025-12-30",
      "2025-12-29",
      "2025-12-28",
      "2025-12-27",
    ]);
  });

  it("日期短标签：今天 / 月日", () => {
    expect(briefDateShortLabel("2026-12-25", "2026-12-25")).toBe("今天");
    expect(briefDateShortLabel("2026-12-24", "2026-12-25")).toBe("12/24");
  });
});

describe("主题组展示", () => {
  it("单条组无徽标，多条组显示 N 家在报", () => {
    expect(newsTopicBadgeLabel({ member_count: 1, source_count: 1 })).toBeNull();
    expect(newsTopicBadgeLabel({})).toBeNull();
    expect(isNewsTopicGroup({ member_count: 3 })).toBe(true);
    expect(newsTopicBadgeLabel({ member_count: 3, source_count: 2 })).toBe(
      "2 家在报",
    );
  });

  it("组分数优先 group_score，缺失回退代表分数", () => {
    expect(resolveNewsGroupScore({ group_score: 8, score: 7 })).toBe(8);
    expect(resolveNewsGroupScore({ group_score: null, score: 7 })).toBe(7);
    expect(resolveNewsGroupScore({})).toBeNull();
  });

  it("成员排序：代表置顶，其余按分数降序未评分靠后", () => {
    const sorted = sortNewsTopicMembers([
      { id: 1, score: 9 },
      { id: 2, score: null },
      { id: 3, score: 7, is_representative: true },
      { id: 4, score: 8 },
    ]);
    expect(sorted.map((member) => member.id)).toEqual([3, 1, 4, 2]);
  });

  it("聚类摘要全 0 不制造噪音", () => {
    expect(formatNewsClusterSummary({ created_topics: 0, joined_topics: 0 })).toBe("");
    expect(formatNewsClusterSummary({ created_topics: 2, joined_topics: 3 })).toContain("2 组");
  });
});

describe("增益块键与状态文案", () => {
  it("topic_id>0 用 topic:<id>，负数 / 缺省 / 非法回退 article:<id>", () => {
    expect(newsTopicKey({ id: 99, topic_id: 12 })).toBe("topic:12");
    expect(newsTopicKey({ id: 7, topic_id: -3 })).toBe("article:7");
    expect(newsTopicKey({ id: 7, topic_id: null })).toBe("article:7");
    expect(newsTopicKey({ id: 7 })).toBe("article:7");
    expect(newsTopicKey({ id: 7, topic_id: 0 })).toBe("article:7");
    expect(newsTopicKey({ id: 7, topic_id: Number.NaN })).toBe("article:7");
  });

  it("增益状态文案覆盖已生成 / 缓存 / 失败 / 未配置 / 桌面降级 / 生成中", () => {
    expect(newsEnrichmentStatusLabel("ready")).toBe("已生成");
    expect(newsEnrichmentStatusLabel("cached")).toBe("已缓存");
    expect(newsEnrichmentStatusLabel("failed")).toContain("重试");
    expect(newsEnrichmentStatusLabel("not_configured")).toBe("AI 未配置");
    expect(newsEnrichmentStatusLabel("unsupported")).toBe(NEWS_ENRICH_UNSUPPORTED_MESSAGE);
    expect(newsEnrichmentStatusLabel("generating")).toBe(NEWS_ENRICH_PROGRESS_LABEL);
    expect(newsEnrichmentStatusLabel("idle")).toBe("未生成");
  });

  it("三块结构化内容固定顺序并带语义 tone，缺失内容有兜底", () => {
    const blocks = newsEnrichmentBlocks({
      background: " 事件背景 ",
      impact: "可能影响",
      discussion: null,
    });
    expect(blocks.map((block) => [block.key, block.label, block.tone])).toEqual([
      ["background", "背景", "background"],
      ["impact", "影响", "impact"],
      ["discussion", "各方讨论", "discussion"],
    ]);
    expect(blocks[0].content).toBe("事件背景");
    expect(blocks[2].content).toBe("材料未提及");
    expect(newsEnrichmentBlocks(null)).toEqual([]);
  });

  it("桌面端降级文案可识别，普通未配置文案不误判", () => {
    expect(isNewsEnrichUnsupportedMessage(NEWS_ENRICH_UNSUPPORTED_MESSAGE)).toBe(true);
    expect(isNewsEnrichUnsupportedMessage("桌面端暂不支持增益生成")).toBe(true);
    expect(
      isNewsEnrichUnsupportedMessage("AI provider 未配置：请在设置 → AI 中填写 base_url 与 model"),
    ).toBe(false);
    expect(isNewsEnrichUnsupportedMessage(null)).toBe(false);
  });

  it("简报预生成结果文案汇总数量，未配置 / 零条目有明确说明", () => {
    expect(
      formatNewsEnrichBriefSummary({
        status: "completed",
        requested: 5,
        generated: 3,
        cached: 1,
        failed: 1,
      }),
    ).toContain("已生成 3 条");
    expect(
      formatNewsEnrichBriefSummary({
        status: "completed",
        requested: 5,
        generated: 3,
        cached: 1,
        failed: 1,
      }),
    ).toContain("失败 1 条");
    expect(
      formatNewsEnrichBriefSummary({ status: "completed", requested: 0 }),
    ).toContain("暂无");
    expect(
      formatNewsEnrichBriefSummary({
        status: "not_configured",
        message: "AI 未配置",
      }),
    ).toBe("AI 未配置");
  });
});

describe("新闻源类型标签", () => {
  it("RSS / Atom / JSON Feed / API / HN / GitHub Release 映射为友好名称", () => {
    expect(newsSourceTypeLabel("rss")).toBe("RSS");
    expect(newsSourceTypeLabel("atom")).toBe("Atom");
    expect(newsSourceTypeLabel("json_feed")).toBe("JSON Feed");
    expect(newsSourceTypeLabel("api")).toBe("API");
    expect(newsSourceTypeLabel("hacker_news")).toBe("Hacker News");
    expect(newsSourceTypeLabel("github_release")).toBe("GitHub Release");
    expect(newsSourceTypeLabel("custom_type")).toBe("CUSTOM_TYPE");
    expect(newsSourceTypeLabel(null)).toBe("未知类型");
  });
});
