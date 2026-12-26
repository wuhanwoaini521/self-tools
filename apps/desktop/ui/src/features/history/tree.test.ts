import { describe, expect, it } from "vitest";
import {
  buildEventRelationFlow,
  buildHistoryTree,
  computeConcurrentPeriods,
  groupTreeByEra,
  locateEventInTree,
  locateInHistoryTree,
  periodsOverlap,
  searchHistoryTree,
  splitHighlight,
} from "./tree";
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticPeriodEvent,
  SemanticPeriodStage,
} from "./semanticTypes";

function period(
  id: string,
  name: string,
  start: number | null,
  end: number | null,
  extra: Partial<SemanticPeriod> = {},
): SemanticPeriod {
  return {
    id,
    name_zh_cn: name,
    start_year: start,
    end_year: end,
    ...extra,
  };
}

function event(
  id: string,
  name: string,
  start: number | null,
  end: number | null,
  extra: Partial<SemanticPeriodEvent> = {},
): SemanticPeriodEvent {
  return {
    id,
    name_zh_cn: name,
    start_year: start,
    end_year: end,
    people_count: 0,
    relation_count: 0,
    evidence_count: 0,
    ...extra,
  };
}

function stage(
  index: number,
  start: number,
  end: number,
  openingName: string,
  eventCount: number,
): SemanticPeriodStage {
  return {
    index,
    start_year: start,
    end_year: end,
    opening_event_id: `opening-${index}`,
    opening_event_name: openingName,
    event_count: eventCount,
  };
}

function detail(
  owner: SemanticPeriod,
  stages: SemanticPeriodStage[],
  events: SemanticPeriodEvent[],
  relations: SemanticEventRelation[] = [],
): SemanticPeriodDetail {
  return {
    period: owner,
    regimes: [],
    stories: [],
    events,
    people: [],
    stages,
    relations,
  };
}

function songLiaoJinPeriods(): SemanticPeriod[] {
  return [
    period("period-tang", "唐", 618, 907),
    period("period-song-liao-jin", "宋辽金时期", 960, 1279),
    period("period-liao", "辽", 907, 1125),
    period("period-northern-song", "北宋", 960, 1127),
    period("period-western-xia", "西夏", 1038, 1227),
    period("period-jin", "金", 1115, 1234),
    period("period-southern-song", "南宋", 1127, 1279),
  ];
}

describe("buildHistoryTree", () => {
  it("构建 朝代 → 阶段 → 事件 层级并改用期顺序", () => {
    const tang = period("period-tang", "唐", 618, 907, {
      date_precision: "exact",
      event_count: 3,
    });
    const qin = period("period-qin", "秦", -221, -207);
    const liao = period("period-liao", "辽", 907, 1125);
    const details = {
      [tang.id]: detail(
        tang,
        [stage(0, 618, 700, "唐初", 2), stage(1, 701, 907, "盛唐", 1)],
        [
          event("e1", "玄武门之变", 626, 626, { importance: "critical" }),
          event("e2", "贞观之治", 627, 649),
          event("e3", "安史之乱", 755, 763, { importance: "major" }),
        ],
      ),
    };
    const nodes = buildHistoryTree([tang, qin, liao], details);
    expect(nodes.map((node) => node.id)).toEqual([
      "period-qin",
      "period-tang",
      "period-liao",
    ]);
    expect(nodes.map((node) => node.eraLabel)).toEqual([
      "秦汉",
      "隋唐五代",
      "宋辽金夏",
    ]);
    const tangNode = nodes.find((node) => node.id === "period-tang");
    expect(tangNode?.loaded).toBe(true);
    expect(tangNode?.rangeLabel).toBe("618—907年");
    expect(tangNode?.stages).toHaveLength(2);
    expect(tangNode?.stages[0].key).toBe("period-tang::0");
    expect(tangNode?.stages[0].title).toBe("唐初");
    expect(tangNode?.stages[0].events.map((item) => item.event.id)).toEqual([
      "e1",
      "e2",
    ]);
    expect(tangNode?.stages[1].events.map((item) => item.event.id)).toEqual([
      "e3",
    ]);
    const liaoNode = nodes.find((node) => node.id === "period-liao");
    expect(liaoNode?.loaded).toBe(false);
    expect(liaoNode?.stages).toEqual([]);
  });

  it("后端没有阶段数据时合成「全期」阶段承载全部事件", () => {
    const qin = period("period-qin", "秦", -221, -207);
    const nodes = buildHistoryTree([qin], {
      [qin.id]: detail(qin, [], [
        event("q1", "统一六国", -221, -221),
        event("q2", "书同文", -221, -221),
      ]),
    });
    expect(nodes[0].stages).toHaveLength(1);
    expect(nodes[0].stages[0].synthetic).toBe(true);
    expect(nodes[0].stages[0].title).toContain("全期");
    expect(nodes[0].stages[0].events).toHaveLength(2);
  });

  it("按大时代分组保留顺序", () => {
    const nodes = buildHistoryTree(
      [
        period("period-tang", "唐", 618, 907),
        period("period-qin", "秦", -221, -207),
        period("period-extra", "旁支", 1, 2),
      ],
      {},
    );
    expect(groupTreeByEra(nodes).map((group) => group.label)).toEqual([
      "秦汉",
      "隋唐五代",
      "其他",
    ]);
  });
});

describe("并存判定", () => {
  it("宋辽金夏：正确标出并存的朝代", () => {
    const periods = songLiaoJinPeriods();
    const byId = new Map(periods.map((item) => [item.id, item]));
    expect(
      periodsOverlap(
        byId.get("period-northern-song")!,
        byId.get("period-liao")!,
      ),
    ).toBe(true);
    expect(
      periodsOverlap(
        byId.get("period-northern-song")!,
        byId.get("period-western-xia")!,
      ),
    ).toBe(true);
    expect(
      periodsOverlap(byId.get("period-liao")!, byId.get("period-jin")!),
    ).toBe(true);
    // 北宋与南宋只在 1127 年交界，不算并存；唐与辽同在 907 年交界也不算。
    expect(
      periodsOverlap(
        byId.get("period-northern-song")!,
        byId.get("period-southern-song")!,
      ),
    ).toBe(false);
    expect(
      periodsOverlap(byId.get("period-tang")!, byId.get("period-liao")!),
    ).toBe(false);

    const concurrent = computeConcurrentPeriods(periods);
    expect(new Set(concurrent.get("period-northern-song"))).toEqual(
      new Set([
        "period-song-liao-jin",
        "period-liao",
        "period-western-xia",
        "period-jin",
      ]),
    );
    expect(new Set(concurrent.get("period-southern-song"))).toEqual(
      new Set(["period-song-liao-jin", "period-western-xia", "period-jin"]),
    );
    expect(new Set(concurrent.get("period-song-liao-jin"))).toEqual(
      new Set([
        "period-liao",
        "period-northern-song",
        "period-western-xia",
        "period-jin",
        "period-southern-song",
      ]),
    );
    expect(concurrent.get("period-tang")).toEqual([]);
  });

  it("缺年份不判定重叠，构建节点时带上并存 id", () => {
    const a = period("a", "甲", null, 100);
    const b = period("b", "乙", 50, 120);
    expect(periodsOverlap(a, b)).toBe(false);
    const c = period("c", "丙", 60, 110);
    const nodes = buildHistoryTree([b, c], {});
    expect(nodes.find((node) => node.id === "b")?.concurrentIds).toEqual(["c"]);
    expect(nodes.find((node) => node.id === "c")?.concurrentIds).toEqual(["b"]);
  });
});

describe("搜索过滤与祖先展开", () => {
  const tang = period("period-tang", "唐", 618, 907);
  const liao = period("period-liao", "辽", 907, 1125);
  const details = {
    [tang.id]: detail(
      tang,
      [stage(0, 618, 700, "唐初", 2), stage(1, 701, 907, "盛唐", 1)],
      [
        event("e1", "玄武门之变", 626, 626),
        event("e2", "贞观之治", 627, 649),
        event("e3", "安史之乱", 755, 763),
      ],
    ),
  };
  const nodes = buildHistoryTree([tang, liao], details);

  it("匹配事件时只保留命中分支并自动展开朝代与阶段", () => {
    const result = searchHistoryTree(nodes, "贞观");
    expect(result.active).toBe(true);
    expect(result.nodes.map((node) => node.id)).toEqual(["period-tang"]);
    expect(result.matchedEventIds).toEqual(["e2"]);
    expect(result.matchedStageKeys).toEqual([]);
    expect(result.expandPeriodIds).toEqual(["period-tang"]);
    expect(result.expandStageKeys).toContain("period-tang::0");
    expect(result.nodes[0].stages).toHaveLength(1);
    expect(result.nodes[0].stages[0].events.map((item) => item.event.id)).toEqual([
      "e2",
    ]);
    expect(result.nodes[0].stages[0].events[0].matched).toBe(true);
    expect(result.nodes[0].stages[0].matched).toBe(false);
    expect(result.totalMatches).toBe(1);
  });

  it("匹配朝代名时保留该朝代全部阶段且不高亮未命中事件", () => {
    const result = searchHistoryTree(nodes, "唐");
    expect(result.nodes.map((node) => node.id)).toEqual(["period-tang"]);
    expect(result.matchedPeriodIds).toEqual(["period-tang"]);
    expect(result.expandPeriodIds).toEqual(["period-tang"]);
    expect(result.nodes[0].stages).toHaveLength(2);
    expect(result.nodes[0].matched).toBe(true);
    expect(result.nodes[0].stages[0].events.every((item) => !item.matched)).toBe(
      true,
    );
    // 阶段名「唐初」「盛唐」也含「唐」，因此一并计入匹配。
    expect(result.totalMatches).toBe(3);
  });

  it("匹配阶段名时保留阶段与事件，展开祖先", () => {
    const result = searchHistoryTree(nodes, "盛唐");
    expect(result.nodes).toHaveLength(1);
    expect(result.matchedStageKeys).toEqual(["period-tang::1"]);
    expect(result.expandStageKeys).toEqual(["period-tang::1"]);
    expect(result.nodes[0].stages.map((item) => item.key)).toEqual([
      "period-tang::1",
    ]);
    expect(result.nodes[0].stages[0].matched).toBe(true);
  });

  it("未加载朝代只按朝代名命中并回传加载提示", () => {
    const result = searchHistoryTree(nodes, "辽");
    expect(result.nodes.map((node) => node.id)).toEqual(["period-liao"]);
    expect(result.nodes[0].loaded).toBe(false);
    expect(result.matchedPeriodIds).toEqual(["period-liao"]);
    expect(result.matchingUnloadedPeriodIds).toEqual(["period-liao"]);
    expect(result.unloadedPeriodIds).toEqual(["period-liao"]);
    expect(result.expandPeriodIds).toEqual(["period-liao"]);
  });

  it("无匹配返回空结果；清空查询恢复全部节点", () => {
    const empty = searchHistoryTree(nodes, "不存在的事件");
    expect(empty.nodes).toEqual([]);
    expect(empty.totalMatches).toBe(0);
    expect(empty.expandPeriodIds).toEqual([]);

    const reset = searchHistoryTree(nodes, "   ");
    expect(reset.active).toBe(false);
    expect(reset.nodes.map((node) => node.id)).toEqual(["period-tang", "period-liao"]);
    expect(reset.unloadedPeriodIds).toEqual(["period-liao"]);
  });

  it("高亮片段按查询词切分且大小写不敏感", () => {
    expect(splitHighlight("贞观之治", "观")).toEqual([
      { text: "贞", match: false },
      { text: "观", match: true },
      { text: "之治", match: false },
    ]);
    expect(splitHighlight("Tang", "t")).toEqual([
      { text: "T", match: true },
      { text: "ang", match: false },
    ]);
    expect(splitHighlight("贞观之治", "")).toEqual([
      { text: "贞观之治", match: false },
    ]);
  });
});

describe("当前阅读位置定位", () => {
  const tang = period("period-tang", "唐", 618, 907);
  const song = period("period-song-liao-jin", "宋辽金时期", 960, 1279);
  const details = {
    [tang.id]: detail(
      tang,
      [stage(0, 618, 700, "唐初", 1), stage(1, 701, 907, "盛唐", 1)],
      [event("e1", "玄武门之变", 626, 626), event("e2", "安史之乱", 755, 763)],
    ),
    [song.id]: detail(
      song,
      [stage(0, 960, 1279, "宋辽金", 1)],
      [event("s1", "澶渊之盟", 1005, 1005)],
    ),
  };
  const nodes = buildHistoryTree([tang, song], details);

  it("无当前事件时展开并定位到选中朝代的全部阶段", () => {
    const location = locateInHistoryTree(nodes, "period-tang", null);
    expect(location.periodFound).toBe(true);
    expect(location.eventFound).toBe(false);
    expect(location.periodId).toBe("period-tang");
    expect(location.scrollTarget).toBe("period");
    expect(location.expandPeriodIds).toEqual(["period-tang"]);
    expect(new Set(location.expandStageKeys)).toEqual(
      new Set(["period-tang::0", "period-tang::1"]),
    );
  });

  it("抽屉事件在树中时定位事件并展开其朝代的祖先链", () => {
    const location = locateInHistoryTree(nodes, "period-tang", "e2");
    expect(location.eventFound).toBe(true);
    expect(location.eventId).toBe("e2");
    expect(location.stageKey).toBe("period-tang::1");
    expect(location.scrollTarget).toBe("event");
    expect(location.expandPeriodIds).toContain("period-tang");
    expect(location.expandStageKeys).toContain("period-tang::1");
  });

  it("事件属于其它朝代时同时展开事件朝代与当前选中朝代", () => {
    const location = locateInHistoryTree(nodes, "period-tang", "s1");
    expect(location.periodId).toBe("period-song-liao-jin");
    expect(location.eventFound).toBe(true);
    expect(location.expandPeriodIds).toEqual(
      expect.arrayContaining(["period-tang", "period-song-liao-jin"]),
    );
    expect(location.expandStageKeys).toContain("period-song-liao-jin::0");
    expect(location.expandStageKeys).toContain("period-tang::0");
  });

  it("事件未找到时退回朝代级定位", () => {
    const location = locateInHistoryTree(nodes, "period-tang", "missing-event");
    expect(location.eventFound).toBe(false);
    expect(location.eventId).toBeNull();
    expect(location.scrollTarget).toBe("period");
    const unknown = locateInHistoryTree(nodes, "period-unknown", "missing-event");
    expect(unknown.periodFound).toBe(false);
    expect(unknown.scrollTarget).toBeNull();
    expect(locateEventInTree(nodes, "missing-event")).toBeNull();
    expect(locateEventInTree(nodes, "s1")).toEqual({
      periodId: "period-song-liao-jin",
      stageKey: "period-song-liao-jin::0",
      eventId: "s1",
    });
  });
});

describe("buildEventRelationFlow", () => {
  const events = new Map([
    ["e1", { name: "前因", year: 620 }],
    ["e2", { name: "当前事件", year: 627 }],
    ["e3", { name: "后果", year: 640 }],
    ["e4", { name: "后续", year: 700 }],
  ]);
  const lookup = {
    nameOf: (id: string) => events.get(id)?.name ?? null,
    yearOf: (id: string) => events.get(id)?.year ?? null,
  };

  it("拆分前驱与后继并复用关系归一的动词标签", () => {
    const relations: SemanticEventRelation[] = [
      {
        source_event_id: "e1",
        target_event_id: "e2",
        relation_type: "leads_to",
      },
      {
        source_event_id: "e2",
        target_event_id: "e3",
        relation_type: "contributes_to",
      },
      {
        source_event_id: "e4",
        target_event_id: "e2",
        relation_type: "follows",
      },
    ];
    const flow = buildEventRelationFlow("e2", relations, lookup);
    expect(flow.incoming.map((step) => [step.eventId, step.name, step.verb])).toEqual([
      ["e1", "前因", "导致了"],
    ]);
    expect(flow.outgoing.map((step) => [step.eventId, step.name, step.verb])).toEqual([
      ["e3", "后果", "帮了忙"],
      ["e4", "后续", "时间在前"],
    ]);
    expect(flow.outgoing[0].tier).toBe("helped");
  });

  it("无关系或无关事件时返回空动线", () => {
    expect(buildEventRelationFlow("e2", [], lookup)).toEqual({
      incoming: [],
      outgoing: [],
    });
    expect(
      buildEventRelationFlow(
        "e2",
        [
          {
            source_event_id: "e3",
            target_event_id: "e4",
            relation_type: "causes",
          },
        ],
        lookup,
      ),
    ).toEqual({ incoming: [], outgoing: [] });
  });
});
