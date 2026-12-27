import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandTransport } from "../../transport";
import { createNewsClient } from "./newsClient";
import { NEWS_ENRICH_UNSUPPORTED_MESSAGE } from "./newsView";

const fetchMock = vi.fn();

function fakeTransport(tauri: boolean): CommandTransport {
  return {
    invoke: vi.fn(),
    isTauriRuntime: () => tauri,
    subscribe: () => () => {},
  };
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("newsClient 增益接口", () => {
  it("网页端按契约调用 GET 缓存 / POST 生成 / POST 预生成", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(jsonResponse({ topic_key: "topic:1", found: true, enrichment: null }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        status: "ready",
        configured: true,
        cached: false,
        topic_key: "topic:1",
        enrichment: null,
        message: "增益块已生成",
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        status: "completed",
        configured: true,
        date: "2026-12-27",
        requested: 5,
        generated: 5,
        cached: 0,
        failed: 0,
        concurrency: 2,
        message: "ok",
      }),
    );

    const client = createNewsClient(fakeTransport(false));

    await client.getEnrichment("topic:1");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/v1/news/enrich?topic_key=topic%3A1",
      expect.objectContaining({ headers: { Accept: "application/json" } }),
    );

    await client.enrichTopic("topic:1", true);
    const [enrichUrl, enrichInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(enrichUrl).toBe("/api/v1/news/enrich");
    expect(enrichInit.method).toBe("POST");
    expect(JSON.parse(String(enrichInit.body))).toEqual({
      topic_key: "topic:1",
      force: true,
    });

    await client.enrichBrief("2026-12-27", 5);
    const [briefUrl, briefInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(briefUrl).toBe("/api/v1/news/enrich/brief?date=2026-12-27&limit=5");
    expect(briefInit.method).toBe("POST");
  });

  it("桌面端无增益命令时优雅降级，不触发网络请求", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const client = createNewsClient(fakeTransport(true));

    const lookup = await client.getEnrichment("article:7");
    expect(lookup).toEqual({
      topic_key: "article:7",
      found: false,
      enrichment: null,
    });

    const outcome = await client.enrichTopic("article:7");
    expect(outcome.status).toBe("not_configured");
    expect(outcome.configured).toBe(false);
    expect(outcome.enrichment).toBeNull();
    expect(outcome.message).toBe(NEWS_ENRICH_UNSUPPORTED_MESSAGE);

    const report = await client.enrichBrief("2026-12-27");
    expect(report.status).toBe("not_configured");
    expect(report.configured).toBe(false);
    expect(report.message).toBe(NEWS_ENRICH_UNSUPPORTED_MESSAGE);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("addSource 兼容网页端 {source} 包装与桌面端裸对象", async () => {
    const source = {
      id: 1,
      name: "Hacker News",
      url: "https://news.ycombinator.com/",
      source_type: "hacker_news",
    };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ source })
      .mockResolvedValueOnce(source);
    const transport: CommandTransport = {
      invoke,
      isTauriRuntime: () => false,
      subscribe: () => () => {},
    };
    const client = createNewsClient(transport);

    await expect(
      client.addSource("https://news.ycombinator.com/", "tech"),
    ).resolves.toEqual(source);
    await expect(
      client.addSource("https://news.ycombinator.com/", "tech"),
    ).resolves.toEqual(source);
  });
});
