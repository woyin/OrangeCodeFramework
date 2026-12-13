import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("loads articles from the API after redirecting from the home page", async ({
  page,
}) => {
  await page.route("**/api/articles", (route) =>
    route.fulfill({ json: { items: [{ id: "smoke", title: "API article" }] } }),
  );

  await page.goto("/");
  await expect(page).toHaveURL("/articles");
  await expect(
    page.getByRole("heading", { name: "Articles", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveText("API article");
});

test("announces the API error and allows retry from the keyboard", async ({
  page,
}) => {
  await page.route("**/api/articles", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(
    "**/api/articles",
    (route) => route.fulfill({ status: 503 }),
    { times: 1 },
  );

  await page.goto("/articles");
  await expect(page.getByRole("alert")).toHaveText("Could not load articles.");
  const retry = page.getByRole("button", { name: "Retry" });
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toHaveText("No articles yet.");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("article list passes automated accessibility checks @a11y", async ({
  page,
}) => {
  await page.route("**/api/articles", (route) =>
    route.fulfill({
      json: { items: [{ id: "a11y", title: "Accessible article" }] },
    }),
  );

  await page.goto("/articles");
  await expect(page.getByRole("listitem")).toHaveText("Accessible article");
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations).toEqual([]);
});
