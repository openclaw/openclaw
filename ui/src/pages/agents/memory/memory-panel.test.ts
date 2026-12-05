/* @vitest-environment jsdom */

import { createComponent, createSignal, flush } from "solid-js";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../../test/helpers/promise.js";
import { ShellLayoutOwner } from "../../../app/shell-layout-owner.ts";
import { ShellLayoutProvider } from "../../../app/shell-layout-traits-solid.tsx";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  click,
  contextWithRequest,
  createAgentTarget,
  createPage,
} from "./memory-panel.test-support.ts";
import { AgentMemoryPanel } from "./memory-panel.tsx";
import { installWikiViewTestTranslations } from "./view.test-helpers.ts";

const restoreTranslations = installWikiViewTestTranslations();
afterAll(() => restoreTranslations());
afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const OVERVIEW = "wiki.overview";
const INSIGHTS = "wiki.importInsights";
const wikiHello = gatewayHelloForMethods([OVERVIEW, INSIGHTS]);
const emptyReply = () => null;
const PREVIEW_TEXT = ".dreams-diary__preview-pre";

it("scopes native memory requests to the current agent and releases shell layout", async () => {
  const request = vi.fn(emptyReply);
  const context = contextWithRequest(request);
  context.setConfig({ plugins: { entries: { "memory-wiki": { enabled: true } } } });
  context.emit({ hello: wikiHello });
  const unsubscribe = vi.fn();
  context.gateway.subscribe = () => unsubscribe;
  const content = document.createElement("main");
  content.className = "content";
  document.body.append(content);
  const owner = new ShellLayoutOwner();
  owner.contentRef(content);
  const provider = createSolidApplicationContextProvider(context);
  const originalTarget = createAgentTarget("main");
  const getInitialTarget = vi.fn(() => agentTarget());
  const replacementTarget = createAgentTarget("ignored");
  const [agentTarget, setAgentTarget] = createSignal(originalTarget);
  const view = mountSolid(
    () => {
      const panel = createComponent(ShellLayoutProvider, {
        value: { owner, host: content },
        get children() {
          return createComponent(AgentMemoryPanel, {
            get initialAgentTarget() {
              return getInitialTarget();
            },
          });
        },
      });
      expect(getInitialTarget).not.toHaveBeenCalled();
      originalTarget.set("support");
      return panel;
    },
    { container: content, wrapper: provider.wrapper },
  );
  await waitForSolid(() => expect(request).toHaveBeenCalledWith(OVERVIEW, { agentId: "support" }));
  expect(getInitialTarget).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(INSIGHTS, { agentId: "support" });
  const host = content.querySelector<HTMLElement>("openclaw-agent-memory-panel")!;
  expect(host.querySelector(".settings-page")).not.toBeNull();
  expect(owner.current.toolbarHeader).toBe(true);

  host.querySelector<HTMLButtonElement>(".dreams-review__row")?.click();
  flush();
  expect(originalTarget.subscriberCount()).toBe(1);
  setAgentTarget(replacementTarget);
  flush();
  expect(replacementTarget.subscriberCount()).toBe(0);
  originalTarget.set(" support ");
  expect(request).toHaveBeenCalledTimes(2);

  originalTarget.set("main");
  await waitForSolid(() => expect(request).toHaveBeenCalledWith(OVERVIEW, { agentId: "main" }));
  expect(content.querySelector("openclaw-agent-memory-panel")).toBe(host);
  expect(host.querySelector(".dreams-review__row")?.getAttribute("aria-expanded")).toBe("true");
  view.unmount();
  expect(originalTarget.subscriberCount()).toBe(0);
  expect(owner.current.toolbarHeader).toBeUndefined();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("waits for a committed agent before loading agent-scoped memory", async () => {
  const page = await createPage(undefined, "", wikiHello);
  await page.state.view().onOpenWikiPage("unowned.md");
  expect(page.request).not.toHaveBeenCalled();
  page.setAgentId("support");
  await waitForSolid(() => expect(page.request).toHaveBeenCalledTimes(2));
  expect(page.request).toHaveBeenCalledWith(OVERVIEW, { agentId: "support" });
  expect(page.request).toHaveBeenCalledWith(INSIGHTS, { agentId: "support" });
});

it.each(["support-only", ""])("loads scoped wiki preview content %j", async (content) => {
  const response = deferred<unknown>();
  const page = await createPage({ "wiki.get": () => response.promise }, "support");
  const pending = page.state.view().onOpenWikiPage("support.md");
  flush();
  const dialog = page.query("openclaw-modal-dialog");
  expect(dialog).not.toBeNull();
  expect(page.request).toHaveBeenCalledWith("wiki.get", {
    lookup: "support.md",
    fromLine: 1,
    lineCount: 5000,
    agentId: "support",
  });
  response.resolve({ content, totalLines: 6001, truncated: true });
  await pending;
  const expected = content || "No wiki content available.";
  expect(page.state.view().wikiPreview?.page.content).toBe(expected);
  await page.waitText(PREVIEW_TEXT, expected);
  expect(page.query("openclaw-modal-dialog")).toBe(dialog);
  expect(page.text(".dreams-diary__preview-hint")).toContain("6001");
  click(page.container, ".dreams-diary__preview-footer button");
  expect(page.state.view().wikiPreview).toBeNull();
});

it("keeps the preview dialog and focused close control when its read fails, then opens a fresh page", async () => {
  const failure = deferred<unknown>();
  let fail = true;
  const page = await createPage({
    "wiki.get": () =>
      fail ? failure.promise : { title: "Fresh", path: "fresh.md", content: "Fresh wiki content" },
  });
  const pending = page.state.view().onOpenWikiPage("failed.md");
  flush();
  const dialog = page.query("openclaw-modal-dialog");
  expect(dialog).not.toBeNull();
  await waitForSolid(() => expect(dialog?.querySelector("dialog")?.dataset.phase).toBe("open"));
  const close = page.query<HTMLButtonElement>(".dreams-diary__preview-footer button")!;
  close.focus();
  expect(document.activeElement).toBe(close);
  failure.reject(new Error("Wiki request failed"));
  await pending;
  await page.waitText(".dreams-diary__error", "Wiki request failed");
  expect(page.query("openclaw-modal-dialog")).toBe(dialog);
  expect(page.query(".dreams-diary__preview-footer button")).toBe(close);
  expect(document.activeElement).toBe(close);
  close.click();
  flush();
  expect(page.query("openclaw-modal-dialog")).toBeNull();
  fail = false;
  await page.state.view().onOpenWikiPage("fresh.md");
  await page.waitText(PREVIEW_TEXT, "Fresh wiki content");
  expect(page.query(".dreams-diary__error")).toBeNull();
});
