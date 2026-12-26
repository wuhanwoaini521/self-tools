/**
 * @deprecated 第三期已由 ./HistoryTree 取代为正式目录树展示；本文件保留，
 * 因为历史谱系的纯函数（groupPeriodsByEra / adjacentEventRelation 等）与回归测试仍复用它们。
 */
import { useEffect, useRef, type CSSProperties } from "react";
import type {
  SemanticEventRelation,
  SemanticPeriod,
  SemanticPeriodDetail,
  SemanticPeriodEvent,
  SemanticPeriodStage,
} from "./semanticTypes";
import {
  PERIOD_ERA_GROUPS,
  chainVerb,
  eventsForStage,
  stageDisplayTitle,
} from "./periodDetailHelpers";
import { formatYearRange } from "./river";
import "./lineage.css";

export function groupPeriodsByEra(periods: SemanticPeriod[]) {
  const byId = new Map(periods.map((period) => [period.id, period]));
  const grouped = PERIOD_ERA_GROUPS.map((group) => ({
    label: group.label,
    periods: group.ids
      .map((id) => byId.get(id))
      .filter((period): period is SemanticPeriod => Boolean(period)),
  })).filter((group) => group.periods.length);
  const used = new Set(grouped.flatMap((group) => group.periods.map((period) => period.id)));
  const rest = periods.filter((period) => !used.has(period.id));
  if (rest.length) grouped.push({ label: "其他", periods: rest });
  return grouped;
}

/** 把按大时代分组的时期顺序摊平，用于计算当前朝代在时间轴上的位置。 */
export function orderPeriodsByEra(periods: SemanticPeriod[]): SemanticPeriod[] {
  return groupPeriodsByEra(periods).flatMap((group) => group.periods);
}

/** 当前朝代在全部时期中的位置（0–100），驱动 spine 已走过段填充。 */
export function lineageProgressPercent(
  periods: SemanticPeriod[],
  selectedId: string,
): number {
  const ordered = orderPeriodsByEra(periods);
  const index = ordered.findIndex((period) => period.id === selectedId);
  if (index < 0) return 0;
  if (ordered.length <= 1) return 100;
  return (index / (ordered.length - 1)) * 100;
}

const CAUSAL_RELATION_TYPES = new Set([
  "leads_to",
  "causes",
  "contributes_to",
  "caused_by",
]);
const SEQUENTIAL_RELATION_TYPES = new Set(["precedes", "follows", "part_of"]);

const REVERSED_RELATION_VERBS: Record<string, string> = {
  leads_to: "承继",
  causes: "承继",
  contributes_to: "承继",
  precedes: "承继",
};

function relationKindScore(type: string): number {
  if (CAUSAL_RELATION_TYPES.has(type)) return 2;
  if (SEQUENTIAL_RELATION_TYPES.has(type)) return 1;
  return 0;
}

function relationVerb(relation: SemanticEventRelation, reversed: boolean): string {
  const type = relation.relation_type ?? "";
  if (reversed) {
    return REVERSED_RELATION_VERBS[type] ?? chainVerb(type);
  }
  return chainVerb(type);
}

export interface AdjacentEventRelation {
  relation: SemanticEventRelation;
  verb: string;
  reversed: boolean;
}

/**
 * 时间轴相邻事件（按年代顺序）之间的已收录关系。
 * 只读取真实 relations；没有关系时返回 null，由界面仅画年代承继细线。
 */
export function adjacentEventRelation(
  fromId: string,
  toId: string,
  relations: SemanticEventRelation[],
): AdjacentEventRelation | null {
  if (!fromId || !toId || fromId === toId) return null;
  let best: (AdjacentEventRelation & { score: number }) | null = null;
  for (const relation of relations) {
    const forward =
      relation.source_event_id === fromId && relation.target_event_id === toId;
    const reverse =
      relation.source_event_id === toId && relation.target_event_id === fromId;
    if (!forward && !reverse) continue;
    const type = relation.relation_type ?? "";
    const score =
      relationKindScore(type) * 1000 +
      (relation.confidence ?? 0) -
      (reverse ? 0.5 : 0);
    if (!best || score > best.score) {
      best = {
        relation,
        verb: relationVerb(relation, reverse),
        reversed: reverse,
        score,
      };
    }
  }
  if (!best) return null;
  const { relation, verb, reversed } = best;
  return { relation, verb, reversed };
}

export function HistoryLineage({
  periods,
  selectedId,
  openStageIndex,
  lineageOpen,
  lineageLoading,
  details,
  onSelectPeriod,
  onSelectStage,
  onOpenEvent,
  onToggleLineage,
  onOpenPerson,
}: {
  periods: SemanticPeriod[];
  selectedId: string;
  openStageIndex: number | null;
  lineageOpen: boolean;
  lineageLoading: boolean;
  details: Record<string, SemanticPeriodDetail>;
  onSelectPeriod: (id: string) => void;
  onSelectStage: (periodId: string, stageIndex: number) => void;
  onOpenEvent: (id: string) => void;
  onToggleLineage: () => void;
  onOpenPerson: (id: string) => void;
}) {
  const eras = groupPeriodsByEra(periods);
  const orderedPeriods = eras.flatMap((era) => era.periods);
  const totalCount = orderedPeriods.length;
  const loadedCount = orderedPeriods.filter((period) =>
    Boolean(details[period.id]),
  ).length;
  const loadingPercent = totalCount
    ? Math.round((loadedCount / totalCount) * 100)
    : 0;
  const selected = periods.find((period) => period.id === selectedId) ?? periods[0];
  const activeId = selected?.id ?? selectedId;
  const selectedDetail = selected ? details[selected.id] : undefined;
  const nodeRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const currentIndex = orderedPeriods.findIndex((period) => period.id === activeId);
  const progress = lineageProgressPercent(periods, activeId);
  const indexById = new Map(
    orderedPeriods.map((period, index) => [period.id, index]),
  );

  useEffect(() => {
    if (!selectedId) return;
    nodeRefs.current[selectedId]?.scrollIntoView({
      behavior: "smooth",
      inline: "center",
      block: "nearest",
    });
  }, [selectedId]);

  return (
    <section className="history-lineage" aria-label="历史时间线脉络">
      <div className="history-lineage-toolbar">
        <button
          type="button"
          className="history-lineage-toggle sketch-raw"
          onClick={onToggleLineage}
          disabled={lineageLoading}
        >
          {lineageLoading ? "展开中…" : lineageOpen ? "收起脉络" : "展开脉络"}
        </button>
        <p>
          {lineageLoading
            ? "正在沿时间线整理各朝代阶段，先返回的先展开。"
            : lineageOpen
              ? "全部朝代的阶段已沿时间线展开。点阶段可看事件。"
              : "沿轴线滑动。点朝代展开阶段，再点阶段看事件。"}
        </p>
        {lineageLoading ? (
          <div
            className="history-lineage-progress"
            role="progressbar"
            aria-label="展开历史脉络进度"
            aria-valuemin={0}
            aria-valuemax={totalCount}
            aria-valuenow={loadedCount}
          >
            <span className="history-lineage-progress-label" aria-live="polite">
              已加载 {loadedCount}/{totalCount} 朝代
            </span>
            <span className="history-lineage-progress-track" aria-hidden="true">
              <i style={{ width: `${loadingPercent}%` }} />
            </span>
          </div>
        ) : null}
      </div>
      <div className="history-lineage-scroll">
        <div className="history-lineage-track">
          <div
            className="history-lineage-spine"
            style={{ "--lineage-progress": `${progress}%` } as CSSProperties}
            aria-hidden="true"
          />
          <div className="history-lineage-eras">
            {eras.map((era) => (
              <div key={era.label} className="history-lineage-era">
                <div className="history-lineage-era-label">{era.label}</div>
                <div className="history-lineage-rail">
                  {era.periods.map((period) => {
                    const detail = details[period.id];
                    const open = lineageOpen || period.id === selectedId;
                    const stages = detail?.stages ?? [];
                    const fallbackEvents = !stages.length ? detail?.events ?? [] : [];
                    const periodIndex = indexById.get(period.id) ?? -1;
                    const positionClass =
                      currentIndex >= 0 && periodIndex >= 0
                        ? periodIndex < currentIndex
                          ? " is-past"
                          : periodIndex > currentIndex
                            ? " is-future"
                            : ""
                        : "";
                    return (
                      <div
                        key={period.id}
                        className={`history-lineage-period${period.id === selectedId ? " is-current" : ""}${positionClass}${open && detail ? " is-open" : ""}`}
                      >
                        <button
                          type="button"
                          className="history-lineage-node sketch-raw"
                          ref={(node) => {
                            nodeRefs.current[period.id] = node;
                          }}
                          onClick={() => onSelectPeriod(period.id)}
                          aria-current={period.id === selectedId ? "true" : undefined}
                        >
                          <strong>{period.name_zh_cn}</strong>
                          <i className="history-lineage-dot" aria-hidden="true" />
                          <small>
                            {formatYearRange(
                              period.start_year,
                              period.end_year,
                              period.date_precision === "approximate",
                            )}
                          </small>
                        </button>
                        {open && detail ? (
                          <div className="history-lineage-branch">
                            {stages.length
                              ? stages.map((stage) => (
                                  <StageBlock
                                    key={`${period.id}-${stage.index}`}
                                    periodId={period.id}
                                    periodName={period.name_zh_cn}
                                    stage={stage}
                                    stages={stages}
                                    events={eventsForStage(detail.events, stage)}
                                    relations={detail.relations}
                                    current={
                                      period.id === selectedId &&
                                      openStageIndex === stage.index
                                    }
                                    showEvents={
                                      period.id === selectedId &&
                                      openStageIndex === stage.index
                                    }
                                    onSelectStage={onSelectStage}
                                    onOpenEvent={onOpenEvent}
                                  />
                                ))
                              : fallbackEvents.length ? (
                                  <LineageEventChain
                                    events={fallbackEvents}
                                    relations={detail.relations}
                                    onOpenEvent={onOpenEvent}
                                  />
                                ) : (
                                  <span className="history-lineage-empty">
                                    该时代暂无事件数据
                                  </span>
                                )}
                          </div>
                        ) : open && !detail ? (
                          <div
                            className="history-lineage-branch history-lineage-branch-loading"
                            aria-busy="true"
                          >
                            <span
                              className="history-lineage-skeleton"
                              aria-hidden="true"
                            >
                              <i />
                              <i />
                            </span>
                            <span className="history-lineage-pending">整理阶段…</span>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {selected ? (
        <div className="history-lineage-focus">
          <div className="history-lineage-focus-kicker">当前朝代</div>
          <h2>{selected.name_zh_cn}</h2>
          <p className="history-lineage-focus-years">
            {formatYearRange(
              selected.start_year,
              selected.end_year,
              selected.date_precision === "approximate",
            )}
            {selected.event_count ? ` · ${selected.event_count} 件事` : ""}
          </p>
          {selected.description_zh_cn ? (
            <p className="history-lineage-focus-intro">{selected.description_zh_cn}</p>
          ) : null}
          {selectedDetail?.people.length ? (
            <div className="history-lineage-people">
              {selectedDetail.people.slice(0, 8).map((person) => (
                <button
                  key={person.person_id}
                  type="button"
                  className="sketch-raw"
                  onClick={() => onOpenPerson(person.person_id)}
                >
                  {person.canonical_name_zh_cn}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function LineageEventChain({
  events,
  relations,
  onOpenEvent,
}: {
  events: SemanticPeriodEvent[];
  relations: SemanticEventRelation[];
  onOpenEvent: (id: string) => void;
}) {
  return (
    <div className="history-lineage-events">
      {events.map((event, index) => {
        const link =
          index > 0
            ? adjacentEventRelation(events[index - 1].id, event.id, relations)
            : null;
        return (
          <div key={event.id} className="history-lineage-event-item">
            {link ? (
              <div className="history-lineage-relation">
                <em>{link.verb}</em>
              </div>
            ) : null}
            <button
              type="button"
              className="history-lineage-event sketch-raw"
              onClick={() => onOpenEvent(event.id)}
            >
              <div className="history-lineage-event-head">
                <strong>{event.name_zh_cn}</strong>
                {event.relation_count > 0 ? (
                  <i
                    className="history-lineage-event-badge"
                    title={`收录了 ${event.relation_count} 条相关事件关系`}
                  >
                    连着 {event.relation_count} 件事
                  </i>
                ) : null}
              </div>
              <span>{formatYearRange(event.start_year, event.end_year)}</span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

function StageBlock({
  periodId,
  periodName,
  stage,
  stages,
  events,
  relations,
  current,
  showEvents,
  onSelectStage,
  onOpenEvent,
}: {
  periodId: string;
  periodName: string;
  stage: SemanticPeriodStage;
  stages: SemanticPeriodStage[];
  events: SemanticPeriodEvent[];
  relations: SemanticEventRelation[];
  current: boolean;
  showEvents: boolean;
  onSelectStage: (periodId: string, stageIndex: number) => void;
  onOpenEvent: (id: string) => void;
}) {
  return (
    <div className="history-lineage-stage-wrap">
      <button
        type="button"
        className={`history-lineage-stage sketch-raw${current ? " is-current" : ""}`}
        onClick={() => onSelectStage(periodId, stage.index)}
      >
        <strong>{stageDisplayTitle(stage, periodName, stages)}</strong>
        <span>
          {formatYearRange(stage.start_year, stage.end_year)}
          {stage.event_count ? ` · ${stage.event_count} 件事` : ""}
        </span>
      </button>
      {showEvents && events.length ? (
        <LineageEventChain
          events={events}
          relations={relations}
          onOpenEvent={onOpenEvent}
        />
      ) : null}
    </div>
  );
}
