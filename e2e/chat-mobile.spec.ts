import type { Page } from "@playwright/test";
import { contactQuestion } from "../src/shared/site-copy";
import { done } from "../src/testing/agent-fakes";
import { ask, conversation, expect, type OpenChat, test } from "./fixtures";

// The chat on a phone while an answer streams: the transcript follows its end
// only while the visitor is there, and the text field stays in view. Runs in
// both projects of playwright.config.ts.

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

/** Adds paragraphs to the open answer and waits until the page has drawn them. */
async function stream(page: Page, chat: OpenChat, name: string, paragraphs = 20) {
  const lines = Array.from({ length: paragraphs }, (_, i) => `${name}, paragraph ${i + 1}.`);
  await chat.push({ type: "text", delta: `${lines.join("\n\n")}\n\n` });
  await expect(conversation(page).getByText(lines.at(-1)!, { exact: true })).toBeAttached();
  await drawn(page);
}

/** Two frames: scroll events and effects of the last change have run. */
const drawn = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

/** How far the transcript is from its start and from its end, in pixels. */
const place = (page: Page) =>
  conversation(page).evaluate((log) => ({
    top: log.scrollTop,
    toEnd: log.scrollHeight - log.clientHeight - log.scrollTop,
  }));

const expectAtEnd = (page: Page) =>
  expect.poll(async () => (await place(page)).toEnd).toBeLessThanOrEqual(1);

/** Scrolls the transcript as the visitor would; negative is up. */
async function scrollBy(page: Page, pixels: number) {
  await conversation(page).evaluate((log, by) => log.scrollBy(0, by), pixels);
  await drawn(page);
}

test("text that arrives doesn't move a visitor who scrolled up", async ({ page, agent }) => {
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await ask(page, "What has he built?");
  await stream(page, chat, "First");

  await scrollBy(page, -100);
  const { top } = await place(page);
  expect(top).toBeGreaterThan(0);
  await stream(page, chat, "Second");

  expect((await place(page)).top).toBe(top);
});

test("the transcript follows the answer while the visitor is at its end", async ({
  page,
  agent,
}) => {
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await ask(page, "What has he built?");
  await stream(page, chat, "First");
  await expectAtEnd(page);

  await stream(page, chat, "Second");
  await expectAtEnd(page);

  // Leaves the end and comes back to it.
  await scrollBy(page, -100);
  await scrollBy(page, 100);
  await stream(page, chat, "Third");
  await expectAtEnd(page);
});

/** An answer in many small pieces, for `trickle`. */
const pieces = Array.from({ length: 300 }, (_, i) => ({
  type: "text" as const,
  delta: `Piece ${i + 1}.\n\n`,
}));

test("the transcript keeps following an answer that arrives in many small pieces", async ({
  page,
  agent,
}) => {
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await ask(page, "What has he built?");
  await stream(page, chat, "First");

  await chat.trickle(...pieces);

  await expect(conversation(page).getByText("Piece 300.", { exact: true })).toBeAttached();
  await expectAtEnd(page);
});

test("small pieces that keep arriving don't pull back a visitor who scrolls up", async ({
  page,
  agent,
}) => {
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await ask(page, "What has he built?");
  await stream(page, chat, "First");

  const arriving = chat.trickle(...pieces);
  await expect(conversation(page).getByText("Piece 20.", { exact: true })).toBeAttached();
  const top = await conversation(page).evaluate((log) => {
    log.scrollBy(0, -100);
    return log.scrollTop;
  });
  await arriving;

  await expect(conversation(page).getByText("Piece 300.", { exact: true })).toBeAttached();
  await drawn(page);
  expect((await place(page)).top).toBe(top);
});

test("the transcript still follows the answer after the phone is turned", async ({
  page,
  agent,
}) => {
  await page.setViewportSize({ width: 812, height: 375 });
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await ask(page, "What has he built?");
  // Long enough to take more lines in portrait, so the end moves away.
  await stream(page, chat, "First ".repeat(20).trim());
  await expectAtEnd(page);

  await page.setViewportSize({ width: 375, height: 812 });
  await drawn(page);
  expect((await place(page)).toEnd).toBeGreaterThan(100);
  await stream(page, chat, "Second");

  await expectAtEnd(page);
});

/** Asks a question and scrolls up while its answer arrives, away from the end when it ends. */
async function readEarlierText(page: Page, chat: OpenChat) {
  await ask(page, "What has he built?");
  await stream(page, chat, "First");
  await scrollBy(page, -100);
  await stream(page, chat, "Second");
  await chat.push(done());
  await expect(conversation(page)).toHaveAttribute("aria-busy", "false");
  await drawn(page);
  expect((await place(page)).toEnd).toBeGreaterThan(100);
}

test("a new question brings a visitor who scrolled up back to the end", async ({
  page,
  agent,
}) => {
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await readEarlierText(page, chat);

  await ask(page, "And before that?");

  await expect(conversation(page).getByText("And before that?")).toBeInViewport();
  await expectAtEnd(page);
  await stream(page, chat, "Third");
  await expectAtEnd(page);
});

test("a question from 'ask my agent' brings a visitor who scrolled up back to the end", async ({
  page,
  agent,
}) => {
  const chat = await agent.openChat();
  await page.goto("/#agent");
  await readEarlierText(page, chat);

  await page.locator("#contact").getByRole("button", { name: "ask my agent" }).tap();

  await expect(conversation(page).getByText(contactQuestion, { exact: true })).toBeInViewport();
  await expectAtEnd(page);
  await stream(page, chat, "Third");
  await expectAtEnd(page);
});

const field = (page: Page) => page.getByRole("textbox", { name: /ask the agent/i });

/** What the visitor sees of the window: its height, and whether the whole field is in it. */
const visibleArea = (page: Page) =>
  field(page).evaluate((input) => {
    const { top, bottom } = input.getBoundingClientRect();
    const { offsetTop, height } = window.visualViewport!;
    return { height, holdsField: top >= offsetTop && bottom <= offsetTop + height };
  });

test.describe("the text field on a large phone", () => {
  // iPhone 11 in Safari: a 414 x 896 screen, less the browser's bars.
  test.use({ viewport: { width: 414, height: 715 } });

  test.beforeEach(({ page }) => page.emulateMedia({ reducedMotion: "reduce" }));

  /** Asks a question and checks the field after each part of the answer and at its end. */
  async function expectFieldStays(page: Page, chat: OpenChat) {
    expect((await visibleArea(page)).holdsField).toBe(true);
    await ask(page, "What has he built?");
    for (const name of ["First", "Second", "Third"]) {
      await stream(page, chat, name, 6);
      expect((await visibleArea(page)).holdsField, `after ${name}`).toBe(true);
    }
    await chat.push(done());
    await expect(conversation(page)).toHaveAttribute("aria-busy", "false");
    await drawn(page);
    expect((await visibleArea(page)).holdsField, "at the end").toBe(true);
    await expectAtEnd(page);
  }

  test("stays in view while an answer arrives, with the keyboard closed", async ({
    page,
    agent,
  }) => {
    const chat = await agent.openChat();
    await page.goto("/#agent");

    await expectFieldStays(page, chat);
  });

  test("stays in view while an answer arrives, with the keyboard open", async ({
    page,
    agent,
    browserName,
  }) => {
    // Playwright has no on-screen keyboard. A real one covers part of the
    // window without resizing it, so only the visual viewport gets shorter.
    // Zooming in does that too (it also makes it narrower), and only Chromium
    // lets a test zoom.
    test.skip(browserName !== "chromium", "needs the DevTools protocol");
    const chat = await agent.openChat();
    await page.goto("/#agent");
    const devTools = await page.context().newCDPSession(page);
    await devTools.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.6 });
    await field(page).focus();
    await expect.poll(async () => (await visibleArea(page)).height).toBeLessThan(450);
    expect(await page.evaluate(() => window.innerHeight)).toBe(715);

    await expectFieldStays(page, chat);
  });

  test("stays in view from the bottom edge, with an answer in many small pieces", async ({
    page,
    agent,
  }) => {
    const chat = await agent.openChat();
    await page.goto("/#agent");
    // Where a browser leaves a field it reveals.
    await field(page).evaluate((input) => input.scrollIntoView({ block: "end" }));

    await ask(page, "What has he built?");
    await chat.trickle(...pieces);

    await expect(conversation(page).getByText("Piece 300.", { exact: true })).toBeAttached();
    await drawn(page);
    expect((await visibleArea(page)).holdsField).toBe(true);
  });

  test("doesn't move the page when the chat's code loads after the visitor scrolled", async ({
    page,
    agent,
  }) => {
    const usage = await agent.stats("unreachable", { hold: true });
    let deliver = () => {};
    const delivered = new Promise<void>((resolve) => (deliver = resolve));
    await page.route("**/_next/static/**/*.js", async (route) => {
      await delivered;
      await route.fallback();
    });
    // The page's load event would wait for the held scripts.
    await page.goto("/", { waitUntil: "domcontentloaded" });
    // The start of the transcript is in view, and the field still below it.
    await field(page).evaluate((input) => {
      const { bottom } = input.getBoundingClientRect();
      window.scrollBy(0, bottom - window.innerHeight - 30);
    });
    await expect(field(page)).not.toBeInViewport();
    const scrolledTo = await page.evaluate(() => window.scrollY);

    deliver();
    // The page asks for the usage stats once its components are mounted.
    await expect.poll(() => usage.requests.length).toBe(1);
    await drawn(page);

    expect(await page.evaluate(() => window.scrollY)).toBe(scrolledTo);
  });

  test("doesn't pull back a visitor who scrolled the page away from it", async ({
    page,
    agent,
  }) => {
    const chat = await agent.openChat();
    await page.goto("/#agent");
    await ask(page, "What has he built?");

    const scrolledTo = await page.evaluate(() => {
      window.scrollBy(0, -400);
      return window.scrollY;
    });
    await expect(field(page)).not.toBeInViewport();
    // The transcript still grows: it isn't at its full height yet.
    const height = () => conversation(page).evaluate((log) => log.clientHeight);
    const before = await height();
    await stream(page, chat, "First");
    expect(await height()).toBeGreaterThan(before + 100);

    expect(await page.evaluate(() => window.scrollY)).toBe(scrolledTo);
  });
});
