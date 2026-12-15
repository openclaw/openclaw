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

it("labels the unrendered remainder instead of hiding it when the text exceeds the display cap", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const confirmation = createMcpAppConfirm();
  const mounted = mountSolid(() => <McpAppConfirmation confirmation={confirmation} />);
  const text = "y".repeat(25_000);
  const decision = confirmation.request({
    frame,
    title: "Huge payload",
    text,
    kind: "message",
    isCurrent: () => true,
  });
  await waitForSolid(() => expect(mounted.getByRole("alertdialog")).toBeDefined());
  expect(mounted.getByRole("alertdialog").textContent).toContain(
    "+5000 more characters will be sent",
  );
  confirmation.finish(false);
  await expect(decision).resolves.toBe(false);
});
