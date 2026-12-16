/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { CodeModeRoleNotice, type QuickjsSwitch } from "./code-mode-role-notice.tsx";
import { quickjsExecutorPatch } from "./code-mode-switch.ts";
import type { GuestCodeModeAgent, Role } from "./types.ts";

const guest = (agents?: GuestCodeModeAgent[]): Role => ({
  name: "guest",
  defined: true,
  sessions: "invited",
  maxInvitedAccess: "send",
  admin: false,
  requiresSandbox: false,
  ...(agents ? { codeMode: agents.length ? { ready: false, agents } : { ready: true } } : {}),
});

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
  flush();
};

const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

it("explains why guests can't use Code Mode by agent name and turns it on after confirm", async () => {
  let setRoles!: (roles: Role[]) => void;
  const saves: Array<(result: Awaited<ReturnType<QuickjsSwitch>>) => void> = [];
  const switchToQuickjs = vi.fn<QuickjsSwitch>(
    () =>
      new Promise((resolve) => {
        saves.push(resolve);
      }),
  );
  const { container } = mountSolid(() => {
    const [roles, update] = createSignal<Role[]>([
      guest([{ agentId: "main", reason: "node_executor" }]),
    ]);
    setRoles = update;
    return <CodeModeRoleNotice roles={roles()} switchToQuickjs={switchToQuickjs} />;
  });
  flush();
  const notice = () => container.querySelector(".ocid-access__code-mode-notice");
  expect(notice()?.querySelector("strong")?.textContent).toBe(
    "Guests can't use Code Mode with Main yet",
  );
  expect(notice()?.textContent).toContain(
    "Main runs code directly on this computer, so guests can't use Code Mode. Switch Main to the sandboxed runner to let them.",
  );
  expect(notice()?.textContent).not.toContain("main");
  button(container, "Turn on for guests…")!.click();
  flush();
  const dialog = () => container.querySelector("openclaw-modal-dialog");
  expect(dialog()?.querySelector(".exec-approval-title")?.textContent).toBe(
    "Let guests use Code Mode?",
  );
  expect(dialog()?.textContent).toContain(
    "Main will run code in a sandbox (QuickJS) instead of directly on this computer. Your replies work the same way. Takes effect from the next reply.",
  );
  const change = dialog()!.querySelector("details")!;
  expect(change.open).toBe(false);
  expect(change.querySelector("summary")?.textContent).toBe("Show config change");
  expect(change.textContent).toContain("agents.entries.main.tools.codeMode.executor → quickjs");

  button(container, "Turn on")!.click();
  flush();
  expect(switchToQuickjs).toHaveBeenCalledExactlyOnceWith(["main"]);
  expect(button(container, "Turning on…")?.disabled).toBe(true);
  const dismissal = new CustomEvent("modal-cancel", { cancelable: true });
  dialog()!.dispatchEvent(dismissal);
  expect(dismissal.defaultPrevented).toBe(true);
  saves.shift()!({ saved: false, error: "Config changed since it was loaded." });
  await settle();
  expect(dialog()?.querySelector("[role=alert]")?.textContent).toBe(
    "Config changed since it was loaded.",
  );
  expect(button(container, "Turn on")?.disabled).toBe(false);

  button(container, "Turn on")!.click();
  flush();
  saves.shift()!({ saved: true });
  await settle();
  expect(dialog()).toBeNull();

  setRoles([guest([])]);
  flush();
  expect(notice()).toBeNull();
});

it("disables Turn on after the sandboxed runner turns out to be unavailable", async () => {
  const switchToQuickjs = vi.fn<QuickjsSwitch>(async () => ({
    saved: false,
    error: "The sandboxed runner isn't available on this Gateway, so nothing changed.",
    unavailable: true,
  }));
  const { container } = mountSolid(() => (
    <CodeModeRoleNotice
      roles={[guest([{ agentId: "main", reason: "node_executor" }])]}
      switchToQuickjs={switchToQuickjs}
    />
  ));
  flush();
  button(container, "Turn on for guests…")!.click();
  flush();
  button(container, "Turn on")!.click();
  await settle();
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "The sandboxed runner isn't available on this Gateway, so nothing changed.",
  );
  expect(button(container, "Turn on")?.disabled).toBe(true);
  button(container, "Turn on")!.click();
  await settle();
  expect(switchToQuickjs).toHaveBeenCalledOnce();
});

it("names several agents in a natural list, using configured names", () => {
  const { container } = mountSolid(() => (
    <CodeModeRoleNotice
      roles={[
        guest([
          { agentId: "main", reason: "node_executor" },
          { agentId: "ops", agentName: "Ops Desk", reason: "node_executor" },
        ]),
      ]}
      switchToQuickjs={vi.fn<QuickjsSwitch>()}
    />
  ));
  flush();
  const notice = container.querySelector(".ocid-access__code-mode-notice")!;
  expect(notice.querySelector("strong")?.textContent).toBe(
    "Guests can't use Code Mode with Main and Ops Desk yet",
  );
  expect(notice.textContent).toContain(
    "Main and Ops Desk run code directly on this computer, so guests can't use Code Mode. Switch them to the sandboxed runner to let guests use it.",
  );
  button(container, "Turn on for guests…")!.click();
  flush();
  expect(container.querySelector("openclaw-modal-dialog")?.textContent).toContain(
    "Main and Ops Desk will run code in a sandbox (QuickJS) instead of directly on this computer.",
  );
});

it("shows the notice without an action to viewers who cannot write config", () => {
  const { container } = mountSolid(() => (
    <CodeModeRoleNotice roles={[guest([{ agentId: "main", reason: "node_executor" }]), guest()]} />
  ));
  flush();
  expect(container.textContent).toContain("Guests can't use Code Mode with Main yet");
  expect(container.querySelector(".ocid-access__code-mode-notice button")).toBeNull();
});

it.each([
  [{ agentId: "main", reason: "node_executor", quickjsUnavailable: "QuickJS plugin disabled." }],
  [{ agentId: "main", reason: "quickjs_unavailable", detail: "QuickJS plugin disabled." }],
] as const)(
  "says the sandboxed runner isn't available and keeps the reason under Details (%j)",
  (agent) => {
    const { container } = mountSolid(() => (
      <CodeModeRoleNotice roles={[guest([agent])]} switchToQuickjs={vi.fn<QuickjsSwitch>()} />
    ));
    flush();
    const notice = container.querySelector(".ocid-access__code-mode-notice")!;
    expect(notice.textContent).toContain(
      "The sandboxed runner isn't available on this Gateway, so guests can't use Code Mode here.",
    );
    const details = notice.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("Details");
    expect(details.textContent).toContain("QuickJS plugin disabled.");
    expect(notice.textContent).not.toContain("Switch Main to the sandboxed runner");
    expect(notice.querySelector("button")).toBeNull();
  },
);

it.each([
  [undefined, { executor: "quickjs" }],
  [{ timeoutMs: 5000, executor: "node" }, { executor: "quickjs" }],
  [true, { enabled: true, executor: "quickjs" }],
  [false, { enabled: false, executor: "quickjs" }],
  ["auto", { enabled: "auto", executor: "quickjs" }],
])("keeps agent Code Mode activation %j when switching to QuickJS", (codeMode, expected) => {
  expect(
    quickjsExecutorPatch({ agents: { entries: { main: { tools: { codeMode } }, research: {} } } }, [
      "main",
      "research",
    ]),
  ).toEqual({
    agents: {
      entries: {
        main: { tools: { codeMode: expected } },
        research: { tools: { codeMode: { executor: "quickjs" } } },
      },
    },
  });
});

it("patches authored agent keys and refuses agents the config no longer has", () => {
  expect(
    quickjsExecutorPatch({ agents: { entries: { OPS: { tools: { codeMode: true } } } } }, ["ops"]),
  ).toEqual({
    agents: { entries: { OPS: { tools: { codeMode: { enabled: true, executor: "quickjs" } } } } },
  });
  expect(quickjsExecutorPatch({}, ["main"])).toEqual({
    agents: { entries: { main: { tools: { codeMode: { executor: "quickjs" } } } } },
  });
  expect(quickjsExecutorPatch({ agents: { entries: { main: {} } } }, ["retired"])).toBeUndefined();
  expect(quickjsExecutorPatch({ agents: { list: [{ id: "main" }] } }, ["main"])).toBeUndefined();
});
