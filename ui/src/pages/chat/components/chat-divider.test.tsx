import { flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { projectChatSystemNotice } from "../chat-system-notice.ts";
import { ChatNotice } from "./chat-notice-view.tsx";

it("keeps row-specific provider presentation after the lazy notice icon resolves", async () => {
  const view = mountSolid(() => (
    <ChatNotice
      item={{
        kind: "notice",
        key: "model-change",
        timestamp: 1,
        text: "",
        label: "Model changed",
        modelChange: { from: "workstation/first", to: "workstation/second" },
      }}
      modelCatalog={[
        { provider: "workstation", id: "first", name: "First", providerName: "Alpha" },
        { provider: "workstation", id: "second", name: "Second", providerName: "Bravo" },
      ]}
    />
  ));
  const initials = () =>
    [...view.container.querySelectorAll(".chat-divider__model .provider-brand-icon")].map(
      (icon) => icon.textContent,
    );
  expect(initials()).toEqual(["A", "B"]);
  await vi.dynamicImportSettled();
  expect(initials()).toEqual(["A", "B"]);
});

it("shows a handoff's prompt sizes on the line and announces them once", () => {
  const view = mountSolid(() => (
    <ChatNotice
      item={{
        kind: "notice",
        key: "handoff",
        timestamp: 1,
        text: "",
        label: "Context handoff workstation/first → workstation/second",
        modelChange: { from: "workstation/first", to: "workstation/second" },
        handoffDetail: "Context handoff done · 256.8k → 23.3k tokens",
        handoffMetric: "256.8k → 23.3k tokens",
      }}
    />
  ));
  const rule = view.container.querySelector<HTMLElement>(".chat-divider__rule")!;
  expect(rule.querySelector(".chat-divider__metric")?.textContent).toBe("256.8k → 23.3k tokens");
  const tooltip = rule.closest("openclaw-tooltip") as (HTMLElement & { content: string }) | null;
  expect(tooltip?.content).toBe("Context handoff done · 256.8k → 23.3k tokens");
  const hover = new MouseEvent("pointerenter", { bubbles: true, composed: true });
  Object.defineProperty(hover, "pointerType", { value: "mouse" });
  rule.dispatchEvent(hover);
  flush();
  const described = (rule.getAttribute("aria-describedby") ?? "")
    .split(/\s+/u)
    .filter(Boolean)
    .map((id) => rule.ownerDocument.getElementById(id)?.textContent ?? "")
    .join(" ");
  const announced = `${rule.getAttribute("aria-label")} ${rule.getAttribute("title") ?? ""} ${described}`;
  expect(announced.split("256.8k").length).toBe(2);
});

it.each(["queued", "cancelled", "history"] as const)(
  "keeps restart recovery out of %s notices",
  (stage) => {
    const timestamp = 1000;
    const message = {
      role: "user",
      content: "The Gateway restarted while you were working. Resume your work.",
      timestamp,
      provenance: { kind: "internal_system", sourceTool: "restart" },
    };
    const items = projectChatSystemNotice(
      { kind: "message", key: "restart", message },
      undefined,
      stage !== "history" ? { status: stage, key: "pending:restart", timestamp } : undefined,
    );
    expect(items).toEqual([]);
  },
);

it("retains actionable update outcomes rather than collapsing them", () => {
  const text =
    "Update failed. Run openclaw doctor to inspect the installation before trying again.";
  const [item] = projectChatSystemNotice({
    kind: "message",
    key: "sentinel",
    message: {
      role: "user",
      content: text,
      provenance: { kind: "internal_system", sourceTool: "restart-sentinel" },
    },
  });
  if (item?.kind !== "notice") {
    throw new Error("Expected update outcome");
  }
  const view = mountSolid(() => <ChatNotice item={item} />);
  expect(view.container.textContent).toContain(text);
  expect(view.container.querySelector("details")).toBeNull();
});
