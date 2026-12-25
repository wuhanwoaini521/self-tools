import { describe, expect, it } from "vitest";
import { stageDisplayTitle } from "./periodDetailHelpers";
import type { SemanticPeriodStage } from "./semanticTypes";

function stage(
  index: number,
  opening_event_name: string,
  start_year: number,
  end_year: number,
): SemanticPeriodStage {
  return {
    index,
    start_year,
    end_year,
    opening_event_id: opening_event_name ? `event-${index}` : "",
    opening_event_name,
    event_count: 1,
  };
}

describe("stageDisplayTitle", () => {
  it("有锚点事件名时直接使用真实阶段名", () => {
    const stages = [
      stage(1, "", -475, -404),
      stage(2, "三家分晋", -403, -261),
    ];
    expect(stageDisplayTitle(stages[1], "战国", stages)).toBe("三家分晋");
  });

  it("开端章无锚点事件名时按时期名与阶段位置命名", () => {
    const stages = [
      stage(1, "", -475, -404),
      stage(2, "", -403, -261),
      stage(3, "", -260, -221),
    ];
    expect(stageDisplayTitle(stages[0], "战国", stages)).toBe("战国 · 前期");
    expect(stageDisplayTitle(stages[1], "战国", stages)).toBe("战国 · 中期");
    expect(stageDisplayTitle(stages[2], "战国", stages)).toBe("战国 · 后期");
    expect(stageDisplayTitle(stages[0], "战国", [stages[0]])).toBe(
      "战国 · 全期",
    );
  });

  it("缺少时期名时回退到年代范围，仍不出现裸「阶段 N」", () => {
    const stages = [stage(1, "", -475, -404)];
    expect(stageDisplayTitle(stages[0], "", stages)).toBe("前475 — 前404");
    const missingYears = {
      ...stage(1, "", 0, 0),
      start_year: null as unknown as number,
      end_year: null as unknown as number,
    };
    expect(stageDisplayTitle(missingYears, "", stages)).toBe("未命名阶段");
  });

  it("即使数据里混入「阶段 2」也不会把它当标题展示", () => {
    const stages = [
      stage(1, "阶段 2", -475, -404),
      stage(2, "三家分晋", -403, -261),
    ];
    const title = stageDisplayTitle(stages[0], "战国", stages);
    expect(title).toBe("战国 · 前期");
    expect(title).not.toMatch(/^阶段\s*\d+$/u);
  });
});
