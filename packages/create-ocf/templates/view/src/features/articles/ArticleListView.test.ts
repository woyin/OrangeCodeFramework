// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, nextTick } from "vue";
import { ArticleListView, listArticles } from "./index";

vi.mock("./operations", () => ({ listArticles: vi.fn() }));

const loadArticles = vi.mocked(listArticles);
const target = document.createElement("div");
let app: ReturnType<typeof createApp> | undefined;

function mount() {
  app = createApp(ArticleListView, { source: "api" });
  app.mount(target);
}

function unmount() {
  app?.unmount();
  app = undefined;
}

function deferArticles() {
  type Result = Awaited<ReturnType<typeof listArticles>>;
  let resolve!: (result: Result) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Result>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => loadArticles.mockReset());
afterEach(unmount);

it("shows a pending announcement, then renders the articles", async () => {
  const request = deferArticles();
  loadArticles.mockReturnValueOnce(request.promise);
  mount();

  expect(target.querySelector("h1")?.textContent).toBe("Articles");
  expect(target.querySelector('[role="status"]')?.textContent).toBe(
    "Loading articles…",
  );
  expect(loadArticles).toHaveBeenCalledWith("api", expect.any(AbortSignal));

  request.resolve({ items: [{ id: "1", title: "First article" }] });
  await request.promise;
  await nextTick();

  expect(target.querySelector('[role="status"]')).toBeNull();
  expect(target.querySelector("ul > li")?.textContent).toBe("First article");
});

it("announces that the list is empty", async () => {
  loadArticles.mockResolvedValueOnce({ items: [] });
  mount();

  await vi.waitFor(() => {
    expect(target.querySelector('[role="status"]')?.textContent).toBe(
      "No articles yet.",
    );
    expect(target.querySelector("ul")).toBeNull();
  });
});

it("announces an error and fetches again when Retry is clicked", async () => {
  loadArticles.mockRejectedValueOnce(new Error("API unavailable"));
  loadArticles.mockResolvedValueOnce({
    items: [{ id: "1", title: "Recovered article" }],
  });
  mount();

  await vi.waitFor(() => {
    expect(target.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load articles.",
    );
  });
  const retry = target.querySelector("button");
  expect(retry?.textContent).toBe("Retry");
  retry?.click();

  await vi.waitFor(() => {
    expect(loadArticles).toHaveBeenCalledTimes(2);
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(target.querySelector("ul > li")?.textContent).toBe(
      "Recovered article",
    );
  });
});

it.each(["success", "failure"] as const)(
  "aborts on unmount and ignores late %s",
  async (outcome) => {
    const request = deferArticles();
    loadArticles.mockReturnValueOnce(request.promise);
    loadArticles.mockResolvedValueOnce({
      items: [{ id: "new", title: "Current article" }],
    });
    mount();

    const signal = loadArticles.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    expect(target.childNodes).toHaveLength(0);
    mount();

    if (outcome === "success") {
      request.resolve({ items: [{ id: "old", title: "Stale article" }] });
    } else {
      request.reject(new Error("Late error"));
    }
    await request.promise.catch(() => {});
    await nextTick();

    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(
      [...target.querySelectorAll("li")].map((item) => item.textContent),
    ).toEqual(["Current article"]);
  },
);
