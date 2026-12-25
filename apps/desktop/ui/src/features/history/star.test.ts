import { describe, expect, it } from "vitest";
import {
  STAR_CHAIN_MAX_LENGTH,
  STAR_LAYOUT_BOTTOM,
  STAR_LAYOUT_TOP,
  buildClusterConstellation,
  buildImportantConstellation,
  buildMajorConstellationBranches,
  buildStarClusterLayout,
  buildStarEdges,
  buildStarLayout,
  chainForEvent,
  chainInfoForEvent,
  chainStarEdges,
  faintStarEdges,
  fitStarOverviewViewBox,
  focusStarEdges,
  formatPeriodCompactRange,
  formatStarYearRange,
  importantStarNodeIds,
  layoutStarChainLabels,
  numberStarChain,
  orderedStarPeriods,
  relationsForEvent,
  starBadgeOffset,
  starClusterFootprintBox,
  starClusterXForYear,
} from "./star";
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodEvent,
} from "./semanticTypes";

function event(
  id: string,
  name: string,
  start: number,
  importance = "major",
  end: number | null = start,
): SemanticPeriodEvent {
  return {
    id,
    name_zh_cn: name,
    event_type: "political",
    start_year: start,
    end_year: end,
    importance,
    summary_zh_cn: `${name}的摘要。第二句。`,
    people_count: 0,
    relation_count: 0,
    evidence_count: 0,
  };
}

function relation(
  source: string,
  target: string,
  type: string,
  description: string | null = null,
): SemanticEventRelation {
  return {
    source_event_id: source,
    target_event_id: target,
    relation_type: type,
    confidence: null,
    description_zh_cn: description,
  };
}

function period(
  id: string,
  name: string,
  start: number | null,
  end: number | null,
  count: number,
): SemanticPeriod {
  return {
    id,
    name_zh_cn: name,
    start_year: start,
    end_year: end,
    event_count: count,
  };
}

describe("星图关系归一（复用 river 纯函数）", () => {
  const events = [
    event("e-early", "早事", 200),
    event("e-late", "晚事", 220),
    event("e-later", "更晚的事", 230),
  ];

  it("follows 按时间翻转，lead_to 保持早→晚，动词收敛到三档", () => {
    const edges = buildStarEdges(events, [
      relation("e-late", "e-early", "follows"),
      relation("e-early", "e-late", "leads_to", "早事导致了晚事"),
      relation("e-late", "e-later", "contributes_to", "起了推动作用"),
      relation("e-later", "e-early", "precedes"),
    ]);
    const byPair = new Map(
      edges.map((edge) => [`${edge.fromId}->${edge.toId}`, edge]),
    );
    const earlyLate = byPair.get("e-early->e-late");
    expect(earlyLate).toBeTruthy();
    // 同一对事件重复关系去重，优先因果（导致了）而不是时间在前。
    expect(byPair.size).toBe(3);
    expect(earlyLate?.verb).toBe("导致了");
    expect(earlyLate?.tier).toBe("caused");
    expect(earlyLate?.description).toBe("早事导致了晚事");

    const lateLater = byPair.get("e-late->e-later");
    expect(lateLater?.verb).toBe("帮了忙");
    expect(lateLater?.tier).toBe("helped");

    const earlier = byPair.get("e-early->e-later");
    expect(earlier?.verb).toBe("时间在前");
    expect(earlier?.tier).toBe("before");
  });

  it("忽略时期外关系与 part_of 保留方向", () => {
    const edges = buildStarEdges(events, [
      relation("e-early", "external", "leads_to"),
      relation("e-late", "e-early", "part_of", "晚事属于早事"),
    ]);
    expect(edges).toHaveLength(1);
    expect(edges[0].fromId).toBe("e-late");
    expect(edges[0].toId).toBe("e-early");
    expect(edges[0].tier).toBe("belongs");
    expect(edges[0].verb).toBe("属于");
  });
});

describe("星位布局确定性", () => {
  it("同数据多次调用、输入乱序都得到完全相同的布局；x 左早右晚", () => {
    const events = [
      event("e4", "丁", 640, "critical"),
      event("e1", "甲", 618),
      event("e3", "丙", 630, "critical"),
      event("e2", "乙", 626),
      event("e5", "戊", 690, "minor"),
    ];
    const relations = [
      relation("e1", "e2", "leads_to", "甲导致乙"),
      relation("e3", "e4", "precedes"),
      relation("e2", "e3", "follows"),
    ];
    const first = buildStarLayout(events, relations);
    const second = buildStarLayout(events, relations);
    const reversed = buildStarLayout(
      [...events].reverse(),
      [...relations].reverse(),
    );
    expect(second).toEqual(first);
    expect(reversed.nodes).toEqual(first.nodes);
    expect(reversed.edges).toEqual(first.edges);
    expect(first.nodes.map((node) => node.id)).toEqual([
      "e1",
      "e2",
      "e3",
      "e4",
      "e5",
    ]);
    for (let index = 1; index < first.nodes.length; index += 1) {
      expect(first.nodes[index].x).toBeGreaterThan(
        first.nodes[index - 1].x,
      );
      expect(first.nodes[index].year).toBeGreaterThanOrEqual(
        first.nodes[index - 1].year ?? Number.NEGATIVE_INFINITY,
      );
    }
    const positions = new Map(
      first.nodes.map((node) => [node.id, `${node.x.toFixed(3)},${node.y.toFixed(3)}`]),
    );
    expect(positions.get("e1")).toBeTruthy();
  });
});

describe("因果链序号排序", () => {
  it("只沿因果边收集祖先与后代，按时间排序，孤点返回自身", () => {
    const events = [
      event("c", "结果", 763),
      event("a", "起因", 751),
      event("b", "经过", 756),
      event("lonely", "孤点", 800),
    ];
    const relations = [
      relation("c", "b", "follows"),
      relation("a", "b", "leads_to"),
      relation("b", "c", "leads_to"),
    ];
    const layout = buildStarLayout(events, relations);
    expect(chainForEvent(layout, "b")).toEqual(["a", "b", "c"]);
    expect(chainForEvent(layout, "c")).toEqual(["a", "b", "c"]);
    expect(chainForEvent(layout, "lonely")).toEqual(["lonely"]);
    expect(chainForEvent(layout, "missing")).toEqual([]);
  });
});

describe("聚焦因果链边界（只沿因果边 / 长度上限 / 序号连续）", () => {
  it("链不含 precedes/follows/part_of 邻居，方向归一后含因果祖先与后代", () => {
    const events = [
      event("a", "甲", 618),
      event("b", "乙", 626),
      event("c", "丙", 630),
      event("d", "丁", 640),
      event("e", "戊", 650),
    ];
    const relations = [
      relation("a", "c", "precedes"), // 时间在前：不进因果链
      relation("c", "b", "follows"), // 归一后 b→c，时间在前：不进因果链
      relation("b", "d", "part_of"), // 属于：不进因果链
      relation("c", "d", "leads_to"), // 因果：c→d
      relation("e", "d", "causes"), // 源晚于目标，归一为 d→e
    ];
    const layout = buildStarLayout(events, relations);
    expect(chainForEvent(layout, "a")).toEqual(["a"]);
    expect(chainForEvent(layout, "b")).toEqual(["b"]);
    expect(chainForEvent(layout, "c")).toEqual(["c", "d", "e"]);
    expect(chainForEvent(layout, "d")).toEqual(["c", "d", "e"]);
    expect(chainForEvent(layout, "e")).toEqual(["c", "d", "e"]);
    const chainEdges = chainStarEdges(layout, ["c", "d", "e"]);
    expect(chainEdges.map((edge) => `${edge.fromId}->${edge.toId}`)).toEqual([
      "c->d",
      "d->e",
    ]);
    expect(
      chainEdges.every(
        (edge) => edge.tier === "caused" || edge.tier === "helped",
      ),
    ).toBe(true);
  });

  it("链过长时按图距离取最近至多 15 件（含自身），序号连续且按时间序", () => {
    const count = 30;
    const events = Array.from({ length: count }, (_, index) =>
      event(`n${index}`, `事件${index}`, 600 + index),
    );
    const relations = events
      .slice(1)
      .map((item, index) =>
        relation(events[index].id, item.id, "leads_to"),
      );
    const layout = buildStarLayout(events, relations);
    const info = chainInfoForEvent(layout, "n15");
    expect(info.total).toBe(30);
    expect(info.truncated).toBe(true);
    expect(info.ids).toHaveLength(STAR_CHAIN_MAX_LENGTH);
    expect(info.ids[0]).toBe("n8");
    expect(info.ids[info.ids.length - 1]).toBe("n22");
    expect(info.ids).toContain("n15");
    expect(info.ids).toEqual(
      Array.from({ length: 15 }, (_, index) => `n${index + 8}`),
    );
    const order = numberStarChain(layout, info.ids);
    expect(info.ids.map((id) => order.get(id))).toEqual(
      Array.from({ length: 15 }, (_, index) => index + 1),
    );
    for (let index = 1; index < info.ids.length; index += 1) {
      expect(layout.nodeById.get(info.ids[index])!.rank).toBeGreaterThan(
        layout.nodeById.get(info.ids[index - 1])!.rank,
      );
    }

    const shortEvents = events.slice(0, 6);
    const shortRelations = relations.slice(0, 5);
    const shortLayout = buildStarLayout(shortEvents, shortRelations);
    const shortInfo = chainInfoForEvent(shortLayout, "n2");
    expect(shortInfo.total).toBe(6);
    expect(shortInfo.truncated).toBe(false);
    expect(shortInfo.ids).toEqual(["n0", "n1", "n2", "n3", "n4", "n5"]);
  });
});

describe("孤点归属", () => {
  it("无内部关系的事件标记孤点，保留节点并归属到朝代中心星", () => {
    const events = [
      event("a", "甲", 618),
      event("b", "乙", 626),
      event("c", "孤星", 700),
    ];
    const relations = [
      relation("a", "b", "leads_to"),
      // 只连到时期外事件，不算内部关系。
      relation("c", "outside", "leads_to"),
    ];
    const layout = buildStarLayout(events, relations);
    expect(layout.isolatedIds).toEqual(["c"]);
    const isolated = layout.nodeById.get("c")!;
    expect(isolated.isolated).toBe(true);
    expect(layout.nodeById.get("a")!.isolated).toBe(false);
    expect(layout.adjacency.get("c")).toEqual([]);
    expect(layout.center.x).toBeGreaterThan(0);
    expect(layout.center.y).toBeGreaterThan(0);
    expect(Number.isFinite(isolated.x)).toBe(true);
    expect(Number.isFinite(isolated.y)).toBe(true);
    expect(relationsForEvent(layout, "c")).toEqual([]);
    // 全连通时没有孤点。
    const connected = buildStarLayout([events[0], events[1]], [relations[0]]);
    expect(connected.isolatedIds).toEqual([]);
  });
});

describe("critical 标签防撞与边界", () => {
  it("密集同年的 critical 长名互不重叠，且标签落在舞台内", () => {
    const criticalNames = [
      "甲事件很长很长的名字一",
      "乙事件很长很长的名字二",
      "丙事件很长很长的名字三",
      "丁事件很长很长的名字四",
      "戊事件很长很长的名字五",
      "己事件很长很长的名字六",
      "庚事件很长很长的名字七",
      "辛事件很长很长的名字八",
    ];
    const events = criticalNames.map((name, index) =>
      event(`crit-${index}`, name, 620 + Math.floor(index / 3), "critical"),
    );
    events.push(event("normal-1", "普通事件", 630));
    const relations = events.slice(1).map((item) => relation(events[0].id, item.id, "leads_to"));
    const layout = buildStarLayout(events, relations);
    const critical = layout.nodes.filter((node) => node.importance === "critical");
    expect(critical).toHaveLength(8);
    for (const node of critical) {
      expect(node.labelBounds).not.toBeNull();
      expect(node.labelBounds!.x0).toBeGreaterThanOrEqual(0);
      expect(node.labelBounds!.x1).toBeLessThanOrEqual(
        layout.width,
      );
      expect(node.labelBounds!.y0).toBeGreaterThanOrEqual(0);
      expect(node.labelBounds!.y1).toBeLessThanOrEqual(
        layout.height,
      );
      expect(node.y).toBeGreaterThanOrEqual(STAR_LAYOUT_TOP - 0.001);
      expect(node.y).toBeLessThanOrEqual(STAR_LAYOUT_BOTTOM + 0.001);
    }
    for (let i = 0; i < critical.length; i += 1) {
      for (let j = i + 1; j < critical.length; j += 1) {
        const a = critical[i].labelBounds!;
        const b = critical[j].labelBounds!;
        const overlap =
          a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        expect(overlap).toBe(false);
      }
    }
    // 暗星保留悬停名，但布局里不需要 critical 标签框。
    expect(layout.nodes.find((node) => node.id === "normal-1")!.labelBounds).toBeNull();
  });
});

describe("31 朝代星团总览布局", () => {
  const periods = [
    period("period-tang", "唐", 618, 907, 60),
    period("period-antiquity", "上古", null, -2070, 0),
    period("period-qin", "秦", -221, -207, 14),
    period("period-xia", "夏", -2070, -1600, 4),
    period("period-modern", "近现代", 1840, 2000, 1),
    period("period-republic", "中华民国", 1912, 1949, 53),
  ];

  it("按年代从早到晚排列，名字/事件数/年份元信息正确且位置确定", () => {
    const ordered = orderedStarPeriods(periods).map((item) => item.id);
    expect(ordered).toEqual([
      "period-antiquity",
      "period-xia",
      "period-qin",
      "period-tang",
      "period-modern",
      "period-republic",
    ]);
    const layout = buildStarClusterLayout(periods);
    const again = buildStarClusterLayout([...periods].reverse());
    expect(again).toEqual(layout);
    expect(layout.items).toHaveLength(6);
    const tang = layout.items.find((item) => item.id === "period-tang")!;
    expect(tang.name).toBe("唐");
    expect(tang.count).toBe(60);
    expect(tang.yearsLabel).toBe("618–907");
    expect(tang.meta).toBe("60 事件 · 618–907");
    expect(tang.dots).toHaveLength(20);
    const antiquity = layout.items[0];
    expect(antiquity.name).toBe("上古");
    expect(antiquity.meta).toBe("传说时代");
    expect(antiquity.dots).toEqual([]);
    const republic = layout.items[layout.items.length - 1];
    expect(republic.yearsLabel).toBe("1912–1949");
  });

  it("公元前年份格式紧凑，不出现公元重复", () => {
    expect(formatPeriodCompactRange(period("p", "夏", -2070, -1600, 4))).toBe(
      "前2070–前1600",
    );
    expect(formatStarYearRange(-221, -207)).toBe("前221–前207");
    expect(formatStarYearRange(618, 618)).toBe("618");
    expect(formatStarYearRange(null, -2070)).toBe("至前2070");
  });
});
describe("朝代星座形状生成", () => {
  it("同朝代同事件数形状完全确定，不同朝代 id 形状不同", () => {
    const first = buildClusterConstellation("period-tang", 60, 38);
    const second = buildClusterConstellation("period-tang", 60, 38);
    expect(second).toEqual(first);
    const other = buildClusterConstellation("period-song", 60, 38);
    expect(other.stars).not.toEqual(first.stars);
    const otherPoints = other.stars.map(
      (star) => `${star.x.toFixed(3)},${star.y.toFixed(3)}`,
    );
    const firstPoints = first.stars.map(
      (star) => `${star.x.toFixed(3)},${star.y.toFixed(3)}`,
    );
    expect(otherPoints).not.toEqual(firstPoints);
  });

  it("亮星数量随事件数缩放（事件少 3-5 颗，常规 5-9 颗），连线段数 = 星数 - 1", () => {
    for (const count of [0, 3, 4, 6]) {
      const constellation = buildClusterConstellation(
        `period-low-${count}`,
        count,
        24,
      );
      expect(constellation.stars.length).toBeGreaterThanOrEqual(3);
      expect(constellation.stars.length).toBeLessThanOrEqual(5);
      expect(constellation.segments).toHaveLength(
        constellation.stars.length - 1,
      );
    }
    for (const count of [7, 14, 24, 60]) {
      const constellation = buildClusterConstellation(
        `period-high-${count}`,
        count,
        38,
      );
      expect(constellation.stars.length).toBeGreaterThanOrEqual(5);
      expect(constellation.stars.length).toBeLessThanOrEqual(9);
      expect(constellation.segments).toHaveLength(
        constellation.stars.length - 1,
      );
      expect(constellation.mainCount).toBeGreaterThanOrEqual(3);
      expect(constellation.mainCount).toBeLessThan(
        constellation.stars.length,
      );
      for (const star of constellation.stars) {
        expect(Number.isFinite(star.x)).toBe(true);
        expect(Number.isFinite(star.y)).toBe(true);
        expect(Math.abs(star.x)).toBeLessThanOrEqual(38);
        expect(Math.abs(star.y)).toBeLessThanOrEqual(38);
        expect(star.r).toBeGreaterThan(0);
        expect(star.glow).toBeGreaterThan(star.r);
      }
      for (const segment of constellation.segments) {
        expect(segment.from).not.toBe(segment.to);
        const a = constellation.stars[segment.from];
        const b = constellation.stars[segment.to];
        expect(segment.x1).toBeCloseTo(a.x, 6);
        expect(segment.y1).toBeCloseTo(a.y, 6);
        expect(segment.x2).toBeCloseTo(b.x, 6);
        expect(segment.y2).toBeCloseTo(b.y, 6);
      }
    }
  });

  it("主链是带明显转折的折线，不是一条直线", () => {
    const constellation = buildClusterConstellation("period-tang", 60, 38);
    const chain = constellation.stars.slice(0, constellation.mainCount);
    let maxTurn = 0;
    for (let index = 1; index < chain.length - 1; index += 1) {
      const ax = chain[index].x - chain[index - 1].x;
      const ay = chain[index].y - chain[index - 1].y;
      const bx = chain[index + 1].x - chain[index].x;
      const by = chain[index + 1].y - chain[index].y;
      const cross = Math.abs(ax * by - ay * bx);
      const scale = Math.max(
        0.001,
        Math.hypot(ax, ay) * Math.hypot(bx, by),
      );
      maxTurn = Math.max(maxTurn, cross / scale);
    }
    expect(maxTurn).toBeGreaterThan(0.15);
  });
});

describe("单朝代主星座链与 major 支脉", () => {
  it("主链只连 critical 大事星（按时间序），major 不进入主链且不连 minor", () => {
    const events = [
      event("late-critical", "晚大事", 760, "critical"),
      event("early-major", "早要事", 620, "major"),
      event("mid-minor", "中小事", 700, "minor"),
      event("mid-major", "中要事", 680, "major"),
      event("early-critical", "早大事", 618, "critical"),
      event("mid-critical", "中大事", 720, "critical"),
    ];
    const relations = [
      relation("early-major", "mid-major", "leads_to"),
    ];
    const layout = buildStarLayout(events, relations);
    const segments = buildImportantConstellation(layout);
    expect(segments.map((segment) => segment.fromId)).toEqual([
      "early-critical",
      "mid-critical",
    ]);
    expect(segments.map((segment) => segment.toId)).toEqual([
      "mid-critical",
      "late-critical",
    ]);
    const mainIds = new Set([
      ...segments.map((segment) => segment.fromId),
      ...segments.map((segment) => segment.toId),
    ]);
    expect(mainIds.has("early-major")).toBe(false);
    expect(mainIds.has("mid-major")).toBe(false);
    expect(mainIds.has("mid-minor")).toBe(false);
    for (const segment of segments) {
      expect(segment.path).toContain("L");
      expect(segment.path).not.toContain("Q");
      expect(segment.path).not.toContain("C");
      const from = layout.nodeById.get(segment.fromId)!;
      const to = layout.nodeById.get(segment.toId)!;
      expect(segment.x1).toBeCloseTo(from.x, 6);
      expect(segment.y1).toBeCloseTo(from.y, 6);
      expect(segment.x2).toBeCloseTo(to.x, 6);
      expect(segment.y2).toBeCloseTo(to.y, 6);
    }
    for (const edge of layout.edges) {
      expect(edge.path).not.toContain("Q");
      expect(edge.path).not.toContain("C");
    }
  });

  it("critical 少于 3 颗时按重要性补 major 到 3-5 颗，补位星不重复作支脉", () => {
    const events = [
      event("crit", "唯一大事", 700, "critical"),
      event("minor", "暗星", 690, "minor"),
      { ...event("major-low", "普通要事", 630, "major"), relation_count: 1 },
      { ...event("major-high", "核心要事", 640, "major"), relation_count: 9 },
      { ...event("major-top", "头号要事", 650, "major"), relation_count: 12 },
      { ...event("major-mid", "重要要事", 660, "major"), relation_count: 5 },
    ];
    const layout = buildStarLayout(events, []);
    const segments = buildImportantConstellation(layout);
    expect(segments).toHaveLength(4);
    const mainIds = [
      segments[0].fromId,
      ...segments.map((segment) => segment.toId),
    ];
    // 1 颗 critical + 关联度最高的 4 颗 major，按时间序排成主链，上限 5 颗。
    expect(mainIds).toEqual([
      "major-low",
      "major-high",
      "major-top",
      "major-mid",
      "crit",
    ]);
    expect(mainIds).not.toContain("minor");
    const branches = buildMajorConstellationBranches(layout);
    // 全部 major 都已补入主链，补位星不重复作支脉。
    expect(branches).toEqual([]);
  });

  it("0 颗 critical 时用重要的 major 组成主链（最多 5 颗），没有 critical 可连时无支脉", () => {
    const events = Array.from({ length: 6 }, (_, index) => ({
      ...event(`m${index}`, `要事${index}`, 620 + index * 10, "major"),
      relation_count: 6 - index,
    }));
    const layout = buildStarLayout(events, []);
    const segments = buildImportantConstellation(layout);
    expect(segments).toHaveLength(4);
    const mainIds = [
      segments[0].fromId,
      ...segments.map((segment) => segment.toId),
    ];
    expect(mainIds).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(mainIds).not.toContain("m5");
    expect(buildMajorConstellationBranches(layout)).toEqual([]);
  });

  it("每颗 critical 最多挂 3 条 major 支线，按关联度/证据数/人物数取最重要者", () => {
    const scored = (
      id: string,
      name: string,
      year: number,
      relationCount: number,
      evidenceCount = 0,
      peopleCount = 0,
    ) => ({
      ...event(id, name, year, "major"),
      relation_count: relationCount,
      evidence_count: evidenceCount,
      people_count: peopleCount,
    });
    const events = [
      event("crit-a", "大事甲", 700, "critical"),
      event("crit-b", "大事乙", 1200, "critical"),
      event("crit-c", "大事丙", 1600, "critical"),
      scored("a-rel", "甲关联", 690, 9, 0, 0),
      scored("a-evid", "甲证据", 692, 6, 4, 0),
      scored("a-people", "甲人物", 694, 6, 2, 12),
      scored("a-fourth", "甲第四", 696, 6, 2, 3),
      scored("a-fifth", "甲第五", 698, 6, 1, 99),
      scored("b-rel", "乙关联", 1180, 8, 0, 0),
      scored("b-evid", "乙证据", 1182, 7, 3, 0),
      scored("b-people", "乙人物", 1184, 7, 2, 6),
      scored("b-fourth", "乙第四", 1186, 7, 2, 1),
    ];
    const layout = buildStarLayout(events, []);
    const branches = buildMajorConstellationBranches(layout);
    expect(branches.map((branch) => `${branch.fromId}->${branch.toId}`)).toEqual([
      "a-rel->crit-a",
      "a-evid->crit-a",
      "a-people->crit-a",
      "b-rel->crit-b",
      "b-evid->crit-b",
      "b-people->crit-b",
    ]);
    for (const criticalId of ["crit-a", "crit-b"]) {
      expect(
        branches.filter((branch) => branch.toId === criticalId).length,
      ).toBeLessThanOrEqual(3);
    }
    for (const id of ["a-fourth", "a-fifth", "b-fourth"]) {
      expect(layout.nodeById.get(id)?.importance).toBe("major");
      expect(
        branches.some((branch) => branch.fromId === id || branch.toId === id),
      ).toBe(false);
    }
  });

  it("每颗 major 以直线段连到时间上最近的 critical，而非按 rank 就近或串成链", () => {
    const events = [
      event("crit-early", "早大事", 620, "critical"),
      event("major-early", "早要事", 622, "major"),
      event("crit-mid", "中大事", 630, "critical"),
      event("major-late", "晚要事", 1000, "major"),
      ...Array.from({ length: 5 }, (_, index) =>
        event(`minor-${index}`, `暗星${index}`, 1001 + index, "minor"),
      ),
      event("crit-late", "晚大事", 1200, "critical"),
    ];
    const layout = buildStarLayout(events, []);
    const branches = buildMajorConstellationBranches(layout);
    expect(branches.map((branch) => branch.fromId)).toEqual([
      "major-early",
      "major-late",
    ]);
    expect(branches.map((branch) => branch.toId)).toEqual([
      "crit-early",
      "crit-late",
    ]);
    expect(branches.some((branch) => branch.toId === "minor-0")).toBe(false);
    expect(branches.some((branch) => branch.toId === "major-early")).toBe(false);
    for (const branch of branches) {
      expect(branch.path).toContain("L");
      expect(branch.path).not.toContain("Q");
      expect(branch.path).not.toContain("C");
      const from = layout.nodeById.get(branch.fromId)!;
      const to = layout.nodeById.get(branch.toId)!;
      expect(branch.x1).toBeCloseTo(from.x, 6);
      expect(branch.y1).toBeCloseTo(from.y, 6);
      expect(branch.x2).toBeCloseTo(to.x, 6);
      expect(branch.y2).toBeCloseTo(to.y, 6);
    }
  });
});

describe("星图全景镜头", () => {
  it("初始 fit 视图包含全部星与常显标签，并留出边距", () => {
    const events = Array.from({ length: 12 }, (_, index) =>
      event(
        `fit-${index}`,
        `事件${index}·较长名字`,
        600 + index * 20,
        index % 4 === 0 ? "critical" : "major",
      ),
    );
    const relations = events.slice(1).map((item) =>
      relation(events[0].id, item.id, "leads_to"),
    );
    const layout = buildStarLayout(events, relations);
    const view = fitStarOverviewViewBox(layout);
    expect(view.y).toBe(0);
    expect(view.height).toBe(layout.height);
    expect(view.x).toBeGreaterThanOrEqual(0);
    expect(view.x + view.width).toBeLessThanOrEqual(layout.width);
    for (const node of layout.nodes) {
      expect(node.x).toBeGreaterThan(view.x);
      expect(node.x).toBeLessThan(view.x + view.width);
      expect(node.y).toBeGreaterThan(view.y);
      expect(node.y).toBeLessThan(view.y + view.height);
      if (node.labelBounds) {
        expect(node.labelBounds.x0).toBeGreaterThanOrEqual(view.x);
        expect(node.labelBounds.x1).toBeLessThanOrEqual(view.x + view.width);
        expect(node.labelBounds.y0).toBeGreaterThanOrEqual(view.y);
        expect(node.labelBounds.y1).toBeLessThanOrEqual(view.y + view.height);
      }
    }
    expect(view.x).toBeLessThanOrEqual(
      Math.min(...layout.nodes.map((node) => node.x)) - 22,
    );
    expect(view.x + view.width).toBeGreaterThanOrEqual(
      Math.max(...layout.nodes.map((node) => node.x)) + 22,
    );
  });
});

describe("走读/聚焦链标签防撞错层", () => {
  it("密集长标签自动上下错层且互不重叠", () => {
    const events = Array.from({ length: 16 }, (_, index) =>
      event(
        `chain-${index}`,
        `安禄山兼领三镇很长的标签${index}`,
        751 + index,
        index % 5 === 0 ? "critical" : "major",
      ),
    );
    const relations = events.slice(1).map((item) =>
      relation(events[0].id, item.id, "leads_to"),
    );
    const layout = buildStarLayout(events, relations, {
      top: 300,
      bottom: 320,
    });
    const visibleIds = layout.nodes.map((node) => node.id);
    const placements = layoutStarChainLabels(layout, visibleIds);
    expect(placements.size).toBe(visibleIds.length);
    const placed = visibleIds.map((id) => placements.get(id)!);
    expect(placed.some((item) => item.offsetY !== 0)).toBe(true);
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const a = placed[i].box;
        const b = placed[j].box;
        const overlap =
          a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        expect(overlap).toBe(false);
      }
    }
  });

  it("相邻两枚标签贴在一起时至少有一枚换层", () => {
    const events = [
      event("a", "安禄山兼领三镇", 751, "major"),
      event("b", "潼关失守", 756, "major"),
    ];
    // 构造水平间距很小的布局（同一年集中）。
    const layout = buildStarLayout(events, [], {
      width: 400,
      height: 400,
      left: 180,
      right: 220,
      top: 300,
      bottom: 310,
    });
    const placements = layoutStarChainLabels(layout, ["a", "b"]);
    const first = placements.get("a")!;
    const second = placements.get("b")!;
    expect(first.offsetY === 0 || second.offsetY === 0).toBe(true);
    expect(first.offsetY).not.toBe(second.offsetY);
    const a = first.box;
    const b = second.box;
    const overlap =
      a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
    expect(overlap).toBe(false);
  });
});

describe("星团总览时间轴编码", () => {
  const allPeriods: SemanticPeriod[] = [
    period("period-antiquity", "上古", null, -2070, 0),
    period("period-xia", "夏", -2070, -1600, 4),
    period("period-shang", "商", -1600, -1046, 4),
    period("period-western-zhou", "西周", -1046, -771, 13),
    period("period-spring-autumn", "春秋", -770, -476, 24),
    period("period-warring-states", "战国", -475, -221, 37),
    period("period-qin", "秦", -221, -207, 14),
    period("period-western-han", "西汉", -206, 8, 45),
    period("period-xin", "新", 9, 23, 6),
    period("period-eastern-han", "东汉", 25, 220, 14),
    period("period-late-eastern-han", "东汉末", 184, 220, 22),
    period("period-three-kingdoms", "三国", 220, 280, 14),
    period("period-western-jin", "西晋", 265, 316, 12),
    period("period-sixteen-kingdoms", "十六国", 304, 439, 13),
    period("period-eastern-jin", "东晋", 317, 420, 8),
    period("period-northern-southern", "南北朝", 420, 589, 25),
    period("period-sui", "隋", 581, 618, 24),
    period("period-tang", "唐", 618, 907, 60),
    period("period-five-dynasties", "五代十国", 907, 979, 15),
    period("period-song-liao-jin", "宋辽金时期", 907, 1279, 10),
    period("period-liao", "辽", 916, 1125, 3),
    period("period-northern-song", "北宋", 960, 1127, 24),
    period("period-western-xia", "西夏", 1038, 1227, 6),
    period("period-jin", "金", 1115, 1234, 6),
    period("period-southern-song", "南宋", 1127, 1279, 16),
    period("period-yuan", "元", 1271, 1368, 30),
    period("period-ming", "明", 1368, 1644, 54),
    period("period-qing", "清", 1644, 1911, 21),
    period("period-late-qing", "晚清", 1840, 1911, 40),
    period("period-modern", "近现代", 1840, 2000, 1),
    period("period-republic", "中华民国", 1912, 1949, 53),
  ];

  it("星团横轴按年代左早右晚单调，非线性压缩且时间刻度递增", () => {
    const layout = buildStarClusterLayout(allPeriods);
    expect(layout.items).toHaveLength(31);
    expect(layout.ticks.length).toBeGreaterThan(5);
    for (let index = 1; index < layout.items.length; index += 1) {
      const previous = layout.items[index - 1];
      const current = layout.items[index];
      const previousYear = previous.period.start_year ?? -2300;
      const currentYear = current.period.start_year ?? -2300;
      expect(currentYear).toBeGreaterThanOrEqual(previousYear);
      if (currentYear > previousYear) {
        expect(current.x).toBeGreaterThan(previous.x);
      } else {
        expect(current.x).toBeGreaterThanOrEqual(previous.x);
      }
    }
    for (let index = 1; index < layout.ticks.length; index += 1) {
      expect(layout.ticks[index].x).toBeGreaterThan(
        layout.ticks[index - 1].x,
      );
      expect(layout.ticks[index].label.length).toBeGreaterThan(0);
    }
    // 非线性压缩：时间更近的唐—宋段比同为 400 年的先秦段展开得更宽。
    const tang = layout.items.find((item) => item.id === "period-tang")!;
    const song = layout.items.find(
      (item) => item.id === "period-northern-song",
    )!;
    const qin = layout.items.find((item) => item.id === "period-qin")!;
    const han = layout.items.find((item) => item.id === "period-western-han")!;
    expect(song.x - tang.x).toBeGreaterThan(han.x - qin.x);
    expect(starClusterXForYear(2000)).toBeGreaterThan(
      starClusterXForYear(618),
    );
  });

  it("星团纵向错落、圆圈大小保留事件数编码，标签互不重叠且落在舞台内", () => {
    const layout = buildStarClusterLayout(allPeriods);
    const lanes = new Set(layout.items.map((item) => item.y.toFixed(1)));
    expect(lanes.size).toBeGreaterThanOrEqual(3);
    const tang = layout.items.find((item) => item.id === "period-tang")!;
    const qin = layout.items.find((item) => item.id === "period-qin")!;
    const xia = layout.items.find((item) => item.id === "period-xia")!;
    expect(tang.radius).toBeGreaterThan(qin.radius);
    expect(qin.radius).toBeGreaterThan(xia.radius);
    const boxes = layout.items.map((item) => starClusterFootprintBox(item));
    for (const box of boxes) {
      expect(box.x0).toBeGreaterThan(0);
      expect(box.x1).toBeLessThan(layout.width);
      expect(box.y0).toBeGreaterThan(100);
      expect(box.y1).toBeLessThan(layout.height);
    }
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i];
        const b = boxes[j];
        const overlap =
          a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        expect(overlap).toBe(false);
      }
    }
  });
});

describe("默认因果淡线与手机大事层筛选", () => {
  it("默认淡线只保留至少一端是 critical 的因果边，两端非 critical 或非因果边不画", () => {
    const events = [
      event("crit", "大事", 620, "critical"),
      event("major-a", "要事甲", 630, "major"),
      event("major-b", "要事乙", 640, "major"),
      event("minor-a", "小事甲", 650, "minor"),
      event("minor-b", "小事乙", 660, "minor"),
    ];
    const relations = [
      relation("crit", "minor-a", "leads_to"),
      relation("crit", "major-a", "leads_to"),
      relation("major-a", "major-b", "leads_to"),
      relation("major-a", "minor-a", "causes"),
      relation("minor-a", "minor-b", "leads_to"),
      relation("crit", "major-b", "precedes"),
      relation("major-b", "crit", "part_of"),
    ];
    const layout = buildStarLayout(events, relations);
    const faint = faintStarEdges(layout);
    const pairs = faint
      .map((edge) => `${edge.fromId}->${edge.toId}`)
      .sort();
    expect(pairs).toEqual(["crit->major-a", "crit->minor-a"].sort());
    expect(
      faint.every((edge) => edge.tier === "caused" || edge.tier === "helped"),
    ).toBe(true);
    const focused = focusStarEdges(layout).map(
      (edge) => `${edge.fromId}->${edge.toId}`,
    );
    expect(focused).toContain("major-a->major-b");
    expect(focused).toContain("major-a->minor-a");
    expect(focused).toContain("crit->major-b");
    const visible = importantStarNodeIds(layout);
    expect(visible).toEqual(["crit", "major-a", "major-b"]);
    const mobileFaint = faintStarEdges(layout, visible);
    expect(mobileFaint.map((edge) => `${edge.fromId}->${edge.toId}`)).toEqual(
      ["crit->major-a"],
    );
  });

  it("手机端只保留 critical+major 大事层节点，仍按时间排序", () => {
    const events = [
      event("late-minor", "晚小事", 700, "minor"),
      event("early-major", "早要事", 618, "major"),
      event("late-critical", "晚大事", 690, "critical"),
      event("mid-minor", "中小事", 640, "minor"),
      event("mid-major", "中要事", 650, "major"),
    ];
    const layout = buildStarLayout(events, []);
    expect(
      importantStarNodeIds(layout).map(
        (id) => layout.nodeById.get(id)?.name,
      ),
    ).toEqual(["早要事", "中要事", "晚大事"]);
  });
});

describe("聚焦链序号与只画链路边", () => {
  it("序号按时间先后 1..n，链边只含两端都在链内的边，徽章避开标签框", () => {
    const events = [
      event("c", "结果事件", 763, "major"),
      event("a", "起因事件", 751, "critical"),
      event("b", "经过事件", 756, "major"),
      event("d", "链外事件", 800, "major"),
      event("e", "另一事件", 810, "major"),
    ];
    const relations = [
      relation("c", "b", "follows"),
      relation("a", "b", "leads_to"),
      relation("b", "c", "leads_to"),
      relation("d", "e", "leads_to"),
    ];
    const layout = buildStarLayout(events, relations);
    const chain = chainForEvent(layout, "b");
    expect(chain).toEqual(["a", "b", "c"]);
    const order = numberStarChain(layout, ["c", "a", "b"]);
    expect(order.get("a")).toBe(1);
    expect(order.get("b")).toBe(2);
    expect(order.get("c")).toBe(3);
    const chainEdges = chainStarEdges(layout, chain);
    expect(chainEdges).toHaveLength(2);
    expect(layout.edges).toHaveLength(3);
    expect(
      chainEdges.every(
        (edge) =>
          chain.includes(edge.fromId) && chain.includes(edge.toId),
      ),
    ).toBe(true);
    const placements = layoutStarChainLabels(layout, chain);
    for (const id of chain) {
      const node = layout.nodeById.get(id)!;
      const placement = placements.get(id)!;
      const badge = starBadgeOffset(node, placement.offsetY);
      expect(badge.x - 9).toBeGreaterThanOrEqual(
        placement.box.x1 - node.x - 0.01,
      );
    }
  });
});
