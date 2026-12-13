// @vitest-environment jsdom

import { expect, it, vi } from "vitest";

it("mounts the application and redirects the home page to the fixture list", async () => {
  vi.stubEnv("VITE_OCF_API", "0");
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = '<div id="app"></div>';

  try {
    await import("./main");
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/articles");
      expect(document.querySelector("main h1")?.textContent).toBe("Articles");
      expect(document.querySelector("main li")?.textContent).toBe(
        "Orange starter article",
      );
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
