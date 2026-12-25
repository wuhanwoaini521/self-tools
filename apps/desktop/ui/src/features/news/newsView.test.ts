import { describe, expect, it } from "vitest";
import {
  briefDateShortLabel,
  formatNewsScore,
  newsScoreTone,
  recentUtcDates,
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
