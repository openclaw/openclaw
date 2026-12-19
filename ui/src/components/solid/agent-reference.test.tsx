/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, expect, it } from "vitest";
import type { ApplicationContext } from "../../app/context-types.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import "./agent-reference.tsx";

type AgentsList = { agents: Array<Record<string, unknown>> } | null;
const listeners = new Set<() => void>();
const state: { agentsList: AgentsList } = { agentsList: null };
const context = {
  agents: {
    state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
} as unknown as ApplicationContext;

const mounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of mounts.splice(0)) {
    unmount();
  }
  document.body.replaceChildren();
  state.agentsList = null;
  listeners.clear();
});

async function reference(agentId: string, label = `@${agentId}`) {
  const provider = document.createElement("div");
  const view = mountSolid(() => <ApplicationProvider host={provider} value={context} />, {
    container: provider,
  });
  mounts.push(() => view.unmount());
  document.body.append(provider);
  const host = document.createElement("openclaw-agent-reference");
  host.agentId = agentId;
  host.label = label;
  host.textContent = label;
  provider.append(host);
  await host.updateComplete;
  flush();
  return host;
}
const pill = (host: Element) => host.querySelector(".markdown-agent-reference")!;

it("shows the roster name and avatar beside a hidden @ prefix", async () => {
  state.agentsList = {
    agents: [{ id: "designer", name: "Designer", identity: { emoji: "🎨" } }],
  };
  const host = await reference("designer");
  expect(pill(host).textContent).toContain("Designer");
  expect(pill(host).getAttribute("title")).toBe("@designer");
  expect(pill(host).classList.contains("markdown-agent-reference--missing")).toBe(false);
  expect(host.querySelector(".markdown-agent-reference__avatar")).not.toBeNull();
  expect(host.querySelector(".markdown-agent-reference__prefix")?.textContent?.trim()).toBe("@");
});

it("keeps the @id text and requests no avatar before the roster loads", async () => {
  const host = await reference("designer");
  expect(pill(host).textContent?.replace(/\s+/gu, "")).toBe("@designer");
  expect(host.querySelector(".markdown-agent-reference__avatar")).toBeNull();
  expect(pill(host).classList.contains("markdown-agent-reference--missing")).toBe(false);
});

it("renders an agent that left the roster muted, as plain @id, with no avatar", async () => {
  state.agentsList = { agents: [{ id: "other", name: "Other" }] };
  const host = await reference("designer");
  expect(pill(host).classList.contains("markdown-agent-reference--missing")).toBe(true);
  expect(pill(host).textContent?.replace(/\s+/gu, "")).toBe("@designer");
  expect(host.querySelector(".markdown-agent-reference__avatar")).toBeNull();
  expect(host.querySelector("img")).toBeNull();
});

it("picks up the agent once the roster arrives", async () => {
  const host = await reference("designer");
  expect(host.querySelector(".markdown-agent-reference__avatar")).toBeNull();
  state.agentsList = { agents: [{ id: "designer", name: "Designer" }] };
  for (const listener of listeners) {
    listener();
  }
  flush();
  expect(pill(host).textContent).toContain("Designer");
  expect(host.querySelector(".markdown-agent-reference__avatar")).not.toBeNull();
});
