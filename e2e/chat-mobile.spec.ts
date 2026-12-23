import type { Page } from "@playwright/test";
import { contactQuestion } from "../src/shared/site-copy";
import { done } from "../src/testing/agent-fakes";
import { ask, conversation, expect, type OpenChat, test } from "./fixtures";

// The transcript's scrolling on a phone while an answer streams: it follows
// its end only while the visitor is there. Runs on Chromium and on the iPhone
// (WebKit) profile.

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
