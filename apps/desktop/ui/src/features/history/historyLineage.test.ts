import { describe, expect, it } from "vitest";
import {
  adjacentEventRelation,
  groupPeriodsByEra,
  lineageProgressPercent,
  orderPeriodsByEra,
} from "./HistoryLineage";
import { PERIOD_ERA_GROUPS, chainVerb } from "./periodDetailHelpers";
import type { SemanticEventRelation, SemanticPeriod } from "./semanticTypes";

function period(
  id: string,
  name: string,
  start: number,
  end: number,
): SemanticPeriod {
  return { id, name_zh_cn: name, start_year: start, end_year: end };
}

function relation(
  source: string,
  target: string,
  type: string,
  confidence?: number,
): SemanticEventRelation {
  return {
    source_event_id: source,
    target_event_id: target,
    relation_type: type,
    confidence,
  };
}

describe("groupPeriodsByEra", () => {
  it("按大时代切段，未知时期落到其他", () => {
    const periods = [
      period("period-qin", "秦", -221, -207),
      period("period-tang", "唐", 618, 907),
      period("period-extra", "旁支", 1, 2),
    ];
    const grouped = groupPeriodsByEra(periods);
    expect(grouped.map((group) => group.label)).toEqual([
      "秦汉",
      "隋唐五代",
      "其他",
    ]);
    expect(grouped[0].periods.map((item) => item.id)).toEqual(["period-qin"]);
    expect(PERIOD_ERA_GROUPS.some((group) => group.label === "其他")).toBe(false);
  });
});

describe("lineageProgressPercent", () => {
  it("按大时代顺序计算当前朝代在时间轴上的位置", () => {
    const periods = [
      period("period-modern", "近现代", 1840, 2000),
      period("period-qin", "秦", -221, -207),
      period("period-tang", "唐", 618, 907),
    ];
    expect(orderPeriodsByEra(periods).map((item) => item.id)).toEqual([
      "period-qin",
      "period-tang",
      "period-modern",
    ]);
    expect(lineageProgressPercent(periods, "period-qin")).toBe(0);
    expect(lineageProgressPercent(periods, "period-tang")).toBe(50);
    expect(lineageProgressPercent(periods, "period-modern")).toBe(100);
  });

  it("未知朝代返回 0，单朝代返回 100", () => {
    const single = [period("period-qin", "秦", -221, -207)];
    expect(lineageProgressPercent(single, "period-qin")).toBe(100);
    expect(lineageProgressPercent(single, "period-unknown")).toBe(0);
  });
});

describe("adjacentEventRelation", () => {
  it("相邻事件有真实关系时返回对应动词，无关系时不编造", () => {
    const relations = [relation("e1", "e2", "leads_to", 0.8)];
    const link = adjacentEventRelation("e1", "e2", relations);
    expect(link?.reversed).toBe(false);
    expect(link?.verb).toBe(chainVerb("leads_to"));
    expect(adjacentEventRelation("e2", "e3", relations)).toBeNull();
    expect(adjacentEventRelation("e1", "e2", [])).toBeNull();
  });

  it("因果优先于顺序，反向关系使用承继等方向词", () => {
    const relations = [
      relation("e1", "e2", "precedes", 0.99),
      relation("e1", "e2", "leads_to", 0.2),
    ];
    expect(adjacentEventRelation("e1", "e2", relations)?.verb).toBe(
      chainVerb("leads_to"),
    );
    const reversed = adjacentEventRelation("e1", "e2", [
      relation("e2", "e1", "causes"),
    ]);
    expect(reversed?.reversed).toBe(true);
    expect(reversed?.verb).toBe("承继");
  });

  it("忽略不连接这两个事件的关系", () => {
    const relations = [relation("e1", "e3", "causes")];
    expect(adjacentEventRelation("e1", "e2", relations)).toBeNull();
  });
});
