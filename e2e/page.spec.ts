import { THEMES } from "../src/lib/theme";
import { profile } from "../src/shared/profile";
import { json } from "../src/testing/agent-fakes";
import { openIn, scan } from "./axe";
import { expect, test } from "./fixtures";

test("loads without console errors", async ({ page, agent }) => {
  // In a build with a PostHog key the page calls PostHog too: the automatic
  // `posthog` stub answers for it, as `agent` does below.
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  // The usage line calls the agent, which isn't running here; the browser
  // would log the refused connection. Answer for it (no line to show).
  await agent.stats(json(200, {}));

  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");

  expect(errors).toEqual([]);
});

test.describe("an unknown address", () => {
  const UNKNOWN = "/no-such-page";

  test("answers 404 with the site's page, whose one link goes home", async ({ page }) => {
    const response = await page.goto(UNKNOWN);

    expect(response!.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
    const link = page.getByRole("main").getByRole("link");
    await expect(link).toHaveCount(1);
    await link.click();
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("heading", { level: 1, name: profile.name })).toBeVisible();
  });

  test("doesn't present itself as the home page to search engines", async ({ page }) => {
    await page.goto(UNKNOWN);

    await expect(page).toHaveTitle(`Page not found · ${profile.name}`);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex");
    await expect(page.locator('link[rel="canonical"], meta[property="og:url"]')).toHaveCount(0);
  });

  for (const theme of THEMES) {
    test(`opens in the saved ${theme} theme and passes axe`, async ({ page }) => {
      await openIn(page, theme, UNKNOWN);

      expect(await scan(page)).toEqual({ violations: [], undecided: [] });
    });
  }
});
