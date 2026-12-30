/* @vitest-environment jsdom */

import { assert, expect, it, onTestFinished, vi } from "vitest";
import type { AgentsListResult } from "../api/types.ts";
import { createContext, createGateway, createSessions } from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { createControlUiComponents } from "./control-ui-components.ts";

it("resolves picker options from the first live row without rescanning the roster", async () => {
  let reads = 0;
  let unrelatedReads = 0;
  const rows = Array.from({ length: 100 }, (_, index) => ({
    get id() {
      reads += 1;
      if (index > 0) {
        unrelatedReads += 1;
      }
      return `agent-${index}`;
    },
  }));
  const first = { id: "writer", name: "First" };
  const empty = { id: "", name: "Empty" };
  let roster: AgentsListResult = {
    defaultId: "writer",
    mainKey: "main",
    scope: "per-sender",
    agents: [...rows, first, { id: "writer", name: "Last" }, empty],
  };
  const gateway = createGateway(createTestGatewayClient(async () => roster));
  const context = createContext(gateway, createSessions("writer", []), roster);
  const lifetime = new AbortController();
  const onError = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  onTestFinished(() => {
    lifetime.abort();
    container.remove();
  });
  const components = createControlUiComponents({
    current: () => context,
    signal: lifetime.signal,
    onError,
  });
  const fallback = { id: "writer", name: "Plugin" };
  const props = {
    accessibleLabel: "Agent",
    value: "default",
    onSelect: vi.fn(),
    options: [
      { value: "default", label: "Default", agent: fallback },
      { value: "empty", label: "Empty", agent: { id: "" } },
      { value: "writer", label: "No agent" },
      ...rows.map((_, index) => {
        const id = `agent-${index}`;
        return { value: id, label: id, agent: { id } };
      }),
    ],
  };
  reads = 0;
  const handle = components.mountAgentPicker(container, props);
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(container.querySelector("openclaw-agent-select")).toBeTruthy());
  const picker = container.querySelector("openclaw-agent-select");
  assert.ok(picker);
  const optionAt = (index: number) => {
    const option = picker.options[index];
    assert.isDefined(option);
    return option;
  };
  expect(optionAt(0).agent).toBe(first);
  expect(optionAt(1).agent).toBe(empty);
  expect(optionAt(2).agent).toBeUndefined();
  expect(picker.options.at(-1)?.agent).toBe(rows.at(-1));
  expect(reads).toBeLessThanOrEqual(12 * rows.length);

  reads = 0;
  handle.update({ ...props, value: "", options: [] });
  await waitForSolid(() => expect(picker.options).toHaveLength(0));
  expect(reads).toBe(0);

  unrelatedReads = 0;
  handle.update({
    ...props,
    value: "only",
    options: [{ value: "only", label: "Only", agent: { id: "agent-0" } }],
  });
  await waitForSolid(() => expect(picker.options).toHaveLength(1));
  expect(optionAt(0).value).toBe("only");
  expect(optionAt(0).agent).toBe(rows[0]);
  expect(unrelatedReads).toBe(0);

  reads = 0;
  handle.update(props);
  await waitForSolid(() => expect(optionAt(0).agent).toBe(first));
  expect(reads).toBeLessThanOrEqual(12 * rows.length);

  const replacement = { id: "writer", name: "Replacement" };
  roster = { ...roster, agents: [replacement] };
  await context.agents.refreshList();
  await waitForSolid(() => expect(optionAt(0).agent).toBe(replacement));
  roster = { ...roster, agents: [] };
  await context.agents.refreshList();
  await waitForSolid(() => expect(optionAt(0).agent).toBe(fallback));

  const updated = { id: "reader" };
  handle.update({
    ...props,
    value: "new",
    options: [{ value: "new", label: "New", agent: updated }],
  });
  await waitForSolid(() => expect(optionAt(0).agent).toBe(updated));
  expect(picker.value).toBe("new");
  handle.dispose();
  roster = { ...roster, agents: [{ id: "reader", name: "After disposal" }] };
  await context.agents.refreshList();
  expect(optionAt(0).agent).toBe(updated);
  expect(container.childElementCount).toBe(0);
  expect(onError).not.toHaveBeenCalled();
});
