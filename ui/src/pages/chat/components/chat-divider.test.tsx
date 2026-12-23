import { expect, it, vi } from "vitest";
import { GatewayBrowserClient } from "../../../api/gateway.ts";
import { markdownSessionLinkFromEvent } from "../../../components/markdown-session-links.ts";
import "../../../components/session-progress-hovercard-registration.ts";
import type { SessionProgressHovercardProvider } from "../../../components/session-progress-hovercard.runtime.tsx";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { projectChatSystemNotice } from "../chat-system-notice.ts";
import { loadNoticeContent } from "../system-notice-kinds.ts";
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

it.each([false, true])(
  "shows each model's own maker icon behind an unbranded proxy (reversed catalog: %s)",
  (reversed) => {
    const rows = [
      { provider: "cliproxy", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { provider: "cliproxy", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
      { provider: "cliproxy", id: "house-model", name: "House" },
    ];
    const notice = (from: string, to: string) => (
      <ChatNotice
        item={{
          kind: "notice",
          key: `${from}-${to}`,
          timestamp: 1,
          text: "",
          label: "Model changed",
          modelChange: { from, to },
        }}
        modelCatalog={reversed ? rows.toReversed() : rows}
      />
    );
    const view = mountSolid(() => (
      <>
        {notice("cliproxy/claude-opus-5-5", "cliproxy/gpt-6.3-astra")}
        {notice("cliproxy/gpt-6.3-astra", "cliproxy/house-model")}
      </>
    ));
    expect(
      [
        ...view.container.querySelectorAll<HTMLElement>(
          ".chat-divider__model .provider-brand-icon",
        ),
      ].map((icon) => icon.dataset.providerIcon ?? icon.textContent),
    ).toEqual(["claude", "codex", "codex", "C"]);
  },
);

it.each(["demo", "openai/demo"])(
  "names the providers when a handoff routes the same model through %s",
  (id) => {
    const view = mountSolid(() => (
      <ChatNotice
        item={{
          kind: "notice",
          key: "route",
          timestamp: 1,
          text: "",
          label: `Context handoff openai/demo → clawrouter/${id}`,
          modelChange: { from: "openai/demo", to: `clawrouter/${id}` },
          handoffDetail: "Context handoff done",
        }}
        modelCatalog={[
          { provider: "openai", id: "demo", name: "Demo" },
          { provider: "clawrouter", id, name: "Demo" },
        ]}
      />
    ));
    const rule = view.container.querySelector("[role=separator]")!;
    expect([...rule.querySelectorAll("bdi")].map((node) => node.textContent)).toEqual([
      "OpenAI",
      "ClawRouter",
    ]);
    expect(rule.getAttribute("aria-label")).toBe(
      "Context handoff OpenAI → ClawRouter, Context handoff done",
    );
  },
);

it("shows a handoff's prompt sizes on the line with one plain accessible label", () => {
  const view = mountSolid(() => (
    <ChatNotice
      item={{
        kind: "notice",
        key: "handoff",
        timestamp: 1,
        text: "",
        label: "Context handoff workstation/first → workstation/second",
        modelChange: { from: "workstation/first", to: "workstation/second" },
        handoffMetric: "256.8k → 23.3k tokens",
      }}
    />
  ));
  const rule = view.container.querySelector<HTMLElement>(".chat-divider__rule")!;
  expect(rule.querySelector(".chat-divider__metric")?.textContent).toBe("256.8k → 23.3k tokens");
  expect(rule.closest("openclaw-tooltip")).toBeNull();
  expect(rule.hasAttribute("title")).toBe(false);
  expect(rule.hasAttribute("aria-describedby")).toBe(false);
  expect(rule.getAttribute("aria-label")).toBe(
    "Context handoff workstation/first → workstation/second, 256.8k → 23.3k tokens",
  );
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

it.for(["named", "unavailable", "global", "unscoped"] as const)(
  "presents the %s destination without exposing routing IDs",
  async (outcome, { onTestFinished }) => {
    await loadNoticeContent.preload();
    const sessionKey =
      outcome === "global"
        ? "agent:reviewer:home"
        : outcome === "unscoped"
          ? "global"
          : "agent:main:launch checklist\nreview";
    const agentId = outcome === "global" ? "reviewer" : "main";
    const runId = "unread-run";
    const content = `OpenClaw did not deliver a message this chat sent to ${sessionKey} (runId ${runId}), because the Gateway restarted before it ran. Send it again if it is still needed.`;
    const message = {
      role: "custom",
      customType: "openclaw.system-note",
      content,
      display: true,
      timestamp: 1,
    };
    const [item] = projectChatSystemNotice({ kind: "message", key: "withdrawal", message });
    if (item?.kind !== "notice") {
      throw new Error("Expected withdrawal notice");
    }
    const client = new GatewayBrowserClient({ url: "ws://example.test" });
    const context = createInitializationContext(client);
    context.gateway.snapshot.hello = gatewayHelloForMethods(["controlUi.sessionPreview"]);
    context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "home",
      scope: "global",
      agents: [],
    };
    const preview = Promise.withResolvers<unknown>();
    const request = vi.spyOn(client, "request").mockReturnValue(preview.promise);
    const provider = Object.assign(
      document.createElement(
        "openclaw-session-progress-hovercard-provider",
      ) as SessionProgressHovercardProvider,
      { client, context },
    );
    document.body.append(provider);
    const container = provider.appendChild(document.createElement("div"));
    const view = mountSolid(() => <ChatNotice item={item} />, { container });
    onTestFinished(() => {
      view.unmount();
      provider.remove();
      request.mockRestore();
    });
    if (outcome === "unscoped") {
      await provider.updateComplete;
      expect(view.container.querySelector('a, [role="link"], [tabindex="0"]')).toBeNull();
      expect(view.container.textContent).toContain("Chat");
      expect(request).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith("controlUi.sessionPreview", { sessionKey }),
      );
      const link = view.container.querySelector<HTMLAnchorElement>("a.markdown-session-link")!;
      expect(link.textContent).toBe("Chat");
      expect(view.container.textContent).not.toContain(sessionKey);
      expect(view.container.textContent).not.toContain(runId);
      preview.resolve(
        outcome === "unavailable"
          ? { status: "forbidden" }
          : {
              status: "ok",
              sessionKey: outcome === "global" ? "global" : sessionKey,
              agentId,
              title: "Review the launch checklist",
            },
      );
      await provider.updateComplete;
      await vi.waitFor(() =>
        expect(link.textContent).toBe(
          outcome === "unavailable" ? "Chat" : "Review the launch checklist",
        ),
      );
      expect(link.dataset.sessionKey).toBe(sessionKey);
      const open = vi.fn();
      link.addEventListener("click", (event) => {
        event.preventDefault();
        open(markdownSessionLinkFromEvent(event));
      });
      link.click();
      expect(open).toHaveBeenCalledExactlyOnceWith({ sessionKey, agentId });
      if (outcome === "global") {
        expect(link.getAttribute("href")).toBe("/chat/reviewer");
      }
    }
    expect(view.container.textContent).not.toContain(sessionKey);
    expect(view.container.textContent).not.toContain(runId);
    expect(view.container.textContent).toContain("Send it again if it is still needed.");
    expect(message.content).toBe(content);
  },
);

it("retains actionable update outcomes rather than collapsing them", async () => {
  await loadNoticeContent.preload();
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
  expect(view.container.textContent).toContain("OpenClaw couldn’t finish the update");
  expect(view.container.textContent).not.toContain("doctor");
});
