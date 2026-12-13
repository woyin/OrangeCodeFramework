import { afterEach, describe, expect, it, vi } from "vitest";
import { listArticles } from "./operations";

afterEach(() => vi.unstubAllGlobals());

describe("listArticles", () => {
  it("loads fixture data without making a network request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();

    await expect(listArticles("fixture", controller.signal)).resolves.toEqual({
      items: [{ id: "1", title: "Orange starter article" }],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("propagates cancellation to both adapters", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(controller.signal.reason);
    vi.stubGlobal("fetch", fetch);

    await expect(listArticles("fixture", controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    await expect(listArticles("api", controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(fetch).toHaveBeenCalledWith("/api/articles", {
      signal: controller.signal,
    });
  });

  it("loads same-origin API data and accepts an empty result", async () => {
    const signal = new AbortController().signal;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ items: [{ id: "42", title: "From PostgreSQL" }] }),
      )
      .mockResolvedValueOnce(Response.json({ items: [] }));
    vi.stubGlobal("fetch", fetch);

    await expect(listArticles("api", signal)).resolves.toEqual({
      items: [{ id: "42", title: "From PostgreSQL" }],
    });
    await expect(listArticles("api", signal)).resolves.toEqual({ items: [] });
  });

  it("rejects HTTP failures without reading the response body", async () => {
    const response = new Response(null, { status: 503 });
    const readBody = vi.spyOn(response, "json");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(
      listArticles("api", new AbortController().signal),
    ).rejects.toThrow("503");
    expect(readBody).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { items: "invalid" },
    { items: [null] },
    { items: [{ id: 3, title: "Invalid ID" }] },
    { items: [{ id: "3", title: 42 }] },
  ])("rejects malformed API data %#", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));

    await expect(
      listArticles("api", new AbortController().signal),
    ).rejects.toThrow("Invalid articles response");
  });
});
