import { afterEach, expect, it } from "vitest";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { McpAppConfirmation } from "./mcp-app-confirm-solid.tsx";
import { createMcpAppConfirm } from "./mcp-app-confirm.ts";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
});

it("focuses each pending decision once and returns focus after keyboard completion", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const confirmation = createMcpAppConfirm();
  const mounted = mountSolid(() => <McpAppConfirmation confirmation={confirmation} />);
  const request = () =>
    confirmation.request({
      frame,
      title: "Parts library",
      text: "parts.txt",
      kind: "file",
      isCurrent: () => true,
    });

  for (const key of ["Enter", "Escape"]) {
    frame.focus();
    const decision = request();
    await expect(request()).resolves.toBe(false);
    await waitForSolid(() => expect(document.activeElement).toBe(mounted.getByRole("alertdialog")));
    const strip = mounted.getByRole("alertdialog");
    const cancel = mounted.getByRole("button", { name: "Cancel" });
    cancel.focus();
    confirmation.update();
    expect(document.activeElement).toBe(cancel);
    strip.focus();
    const repeat = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    strip.dispatchEvent(repeat);
    expect(repeat.defaultPrevented).toBe(true);
    expect(confirmation.read()).not.toBeNull();
    strip.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(frame);
    await expect(decision).resolves.toBe(key === "Enter");
    await waitForSolid(() => expect(mounted.queryByRole("alertdialog")).toBeNull());
  }
});

it("renders the full confirmation text without silent truncation", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const confirmation = createMcpAppConfirm();
  const mounted = mountSolid(() => <McpAppConfirmation confirmation={confirmation} />);
  const text = `${"x".repeat(500)}TAIL_VISIBLE_AFTER_200`;
  const decision = confirmation.request({
    frame,
    title: "Long note",
    text,
    kind: "file",
    isCurrent: () => true,
  });
  await waitForSolid(() => expect(mounted.getByRole("alertdialog")).toBeDefined());
  expect(mounted.getByRole("alertdialog").textContent).toContain("TAIL_VISIBLE_AFTER_200");
  confirmation.finish(true);
  await expect(decision).resolves.toBe(true);
});

it("allows inspection of the last page and return to the first before approval", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const confirmation = createMcpAppConfirm();
  const mounted = mountSolid(() => <McpAppConfirmation confirmation={confirmation} />);
  const text = JSON.stringify(["START" + "y".repeat(25_000) + "END"]);
  const decision = confirmation.request({
    frame,
    title: "Huge payload",
    text,
    kind: "message",
    messageSummary: { excerpt: "START…", count: 2, bytes: 1258291 },
    isCurrent: () => true,
  });
  await waitForSolid(() => expect(mounted.getByRole("alertdialog")).toBeDefined());
  const dialog = mounted.getByRole("alertdialog");
  expect(dialog.querySelector(".mcp-app-confirm__preview")).toBeNull();
  const review = mounted.getByRole("button", { name: /Review full content/ });
  expect(review.textContent).toContain("2 attachments · 1.2 MB");
  review.click();
  await waitForSolid(() => expect(dialog.textContent).toContain("Page 1 of 2"));
  expect(dialog.textContent).not.toContain("END");
  const next = mounted.getByRole("button", { name: "Next page" });
  next.focus();
  next.click();
  await waitForSolid(() =>
    expect(document.activeElement).toBe(dialog.querySelector(".mcp-app-confirm__preview")),
  );
  await waitForSolid(() => expect(dialog.textContent).toContain("END"));
  expect(dialog.textContent).toContain("Page 2 of 2");
  const previous = mounted.getByRole("button", { name: "Previous page" });
  previous.focus();
  previous.click();
  await waitForSolid(() =>
    expect(document.activeElement).toBe(dialog.querySelector(".mcp-app-confirm__preview")),
  );
  await waitForSolid(() => expect(dialog.textContent).toContain("Page 1 of 2"));
  expect(dialog.querySelector(".mcp-app-confirm__preview")?.textContent).toContain("START");
  expect(dialog.textContent).not.toContain("END");
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  await expect(decision).resolves.toBe(false);
  expect(document.activeElement).toBe(frame);
});
