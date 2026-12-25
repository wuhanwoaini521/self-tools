import { describe, expect, it } from "vitest";
import { LINEAGE_LOAD_CONCURRENCY, mapWithConcurrency } from "./lineageLoad";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("mapWithConcurrency", () => {
  it("空列表不下发任何请求", async () => {
    await expect(mapWithConcurrency([], 6, async () => 1)).resolves.toEqual([]);
  });

  it("限制在途请求数，按完成顺序回调，但结果保持输入顺序", async () => {
    const items = [0, 1, 2, 3, 4];
    const gates = items.map(() => deferred<number>());
    const completed: number[] = [];
    let started = 0;
    const run = mapWithConcurrency(
      items,
      2,
      async (item) => {
        started += 1;
        return gates[item].promise;
      },
      (result) => completed.push(result),
    );
    await tick();
    expect(started).toBe(2);

    gates[1].resolve(11);
    await tick();
    expect(completed).toEqual([11]);
    expect(started).toBe(3);

    gates[0].resolve(10);
    gates[2].resolve(12);
    gates[3].resolve(13);
    gates[4].resolve(14);
    await expect(run).resolves.toEqual([10, 11, 12, 13, 14]);
    expect(completed).toHaveLength(5);
    expect(completed[0]).toBe(11);
  });

  it("默认并发窗口为 6，不会一次压上全部时期", async () => {
    expect(LINEAGE_LOAD_CONCURRENCY).toBe(6);
    const gates = Array.from({ length: 12 }, () => deferred<number>());
    let started = 0;
    const run = mapWithConcurrency(
      gates.map((_, index) => index),
      LINEAGE_LOAD_CONCURRENCY,
      async (index) => {
        started += 1;
        return gates[index].promise;
      },
    );
    await tick();
    expect(started).toBe(6);
    gates.forEach((gate, index) => gate.resolve(index));
    await expect(run).resolves.toHaveLength(12);
  });
});
