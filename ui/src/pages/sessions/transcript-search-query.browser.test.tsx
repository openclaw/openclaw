import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { mountSessionsRoute } from "./sessions-route.test-support.tsx";

it("submits the entire trimmed transcript query and keeps an over-limit draft editable", async () => {
  const search = vi.fn((_params: unknown) => ({
    results: [
      {
        sessionKey: "agent:main:cedar",
        sessionId: "cedar",
        messageId: "harvest",
        role: "user",
        snippet: "Cedar pear harvest",
        score: 1,
        timestamp: 1,
      },
    ],
    sessions: [],
  }));
  await mountSessionsRoute((method, params) =>
    method === "sessions.search" ? search(params) : sessionsResult([]),
  );

  const form = page.getByRole("search", { name: "Search chats" });
  const submit = form.getByRole("button", { name: "Search chats" });
  await submit.click();
  const input = form.getByRole("searchbox");
  const query = "🌱".padEnd(4092, " ") + "pear";
  const draft = ` ${query}`;
  await input.fill(draft);
  await userEvent.keyboard("{Enter}");
  expect(search).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ query, scope: expect.objectContaining({ excludeSubagents: true }) }),
  );
  await expect.element(input).toHaveValue(draft);
  const hit = page.getByRole("link", { name: /Cedar pear harvest/ });
  await expect.element(hit).toBeVisible();

  const overflow = query + "s";
  await input.fill(overflow);
  await submit.click();
  await expect.element(input).toHaveValue(overflow);
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription("4097 / 4096");
  await expect.element(hit).not.toBeInTheDocument();
  expect(search).toHaveBeenCalledTimes(1);

  await input.fill("   ");
  await userEvent.keyboard("{Enter}");
  expect(search).toHaveBeenCalledTimes(1);
  await input.fill("  pear ");
  await submit.click();
  expect(search).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ query: "pear" }));
  await expect.element(hit).toBeVisible();
});

it("keeps the sender and time together beside a long chat title on a phone", async () => {
  await page.viewport(390, 844);
  const key = "agent:main:review";
  const label = "Research journal: navigation labels and information architecture";
  await mountSessionsRoute((method) =>
    method === "sessions.search"
      ? {
          sessions: [{ key, label, kind: "direct" }],
          results: [
            {
              sessionKey: key,
              sessionId: "research",
              messageId: "notes",
              role: "assistant",
              snippet: "Review the proposed labels.",
              score: 1,
              timestamp: Date.now() - 600_000,
            },
          ],
        }
      : sessionsResult([]),
  );
  const form = page.getByRole("search", { name: "Search chats" });
  await form.getByRole("button", { name: "Search chats" }).click();
  await form.getByRole("searchbox").fill("review");
  await userEvent.keyboard("{Enter}");
  const hit = page.getByRole("link", { name: /Review the proposed labels/ });
  await expect.element(hit).toBeVisible();
  expect(hit.getByText(label).element().clientWidth).toBeGreaterThan(0);
  expect(hit.element().getAttribute("href")).toBe(
    "/chat/main/review?message=notes&transcript=research#hit=entry",
  );
  const metadata = hit.getByText(/Assistant ·/).element();
  const range = document.createRange();
  range.selectNodeContents(metadata);
  expect(new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size).toBe(1);
});
