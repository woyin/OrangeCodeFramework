import { expect, test } from "@playwright/test";

test("generated route reads the OrangeServe article through OrangeView @a11y", async ({ page }) => {
  const api = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/articles");
  await page.goto("/");
  await expect(page).toHaveURL(/\/articles$/);
  await expect(page.getByRole("heading", { name: "Articles" })).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveText("Article from OrangeServe");
  const response = await api;
  expect(response.ok()).toBe(true);
  expect(response.headers()["x-request-id"]).toBeTruthy();
  expect(await response.json()).toEqual({
    items: [{ id: "example", title: "Article from OrangeServe" }],
  });
});
