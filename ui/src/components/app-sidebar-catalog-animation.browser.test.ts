import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  mountRoster,
  settleRoster,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import { catalogPage } from "../test-helpers/app-sidebar.ts";
import "../test-helpers/load-styles.ts";
import "./app-sidebar.tsx";

setupSidebarTest();

it("keeps live catalog rows updating beside a hidden subagent run", async () => {
  const visible: GatewaySessionRow = {
    key: "agent:main:adopted",
    agentId: "main",
    kind: "direct",
    label: "Review in progress",
    updatedAt: 1_800_000_000_000,
  };
  const hidden = { ...visible, key: "agent:main:subagent:hidden", label: "Hidden run" };
  const { sidebar, sessions, result } = await mountRoster(undefined, [hidden, visible]);
  sidebar.sessionData.sessionCatalogs = catalogPage([
    { threadId: "hidden", name: "Hidden run", sessionKey: hidden.key },
    { threadId: "visible", name: "Native title", sessionKey: visible.key },
  ]).catalogs;
  sidebar.sessionData.requestSessionDataUpdate();
  await settleRoster(sidebar);

  const row = () => sidebar.querySelector(`[data-session-key="${visible.key}"]`);
  expect(() => sidebar.childSessionParents()).not.toThrow();
  expect(row()?.textContent).toContain("Review in progress");
  expect(sidebar.textContent).not.toContain("Hidden run");

  result.sessions = [
    hidden,
    { ...visible, label: "Review finished", updatedAt: 1_800_000_001_000 },
  ];
  sessions.publishList({ result });
  await settleRoster(sidebar);
  expect(row()?.textContent).toContain("Review finished");
  expect(sidebar.textContent).not.toContain("Hidden run");
});

it("keeps a catalog's active animation across unread changes and shows later status transitions", async () => {
  const row: GatewaySessionRow = {
    key: "agent:main:working",
    agentId: "main",
    kind: "direct",
    label: "Running checks",
    updatedAt: 1_800_000_000_000,
    hasActiveRun: true,
    status: "running",
    unread: false,
  };
  const { sidebar, sessions, result } = await mountRoster(undefined, [row]);
  sidebar.style.cssText =
    "display:block;position:fixed;inset:0 auto auto 0;width:320px;height:900px";
  sidebar.sessionData.sessionCatalogs = catalogPage([
    { threadId: "working", name: "Running checks", sessionKey: row.key },
  ]).catalogs;
  sidebar.sessionData.requestSessionDataUpdate();
  await settleRoster(sidebar);
  sidebar.sessionOrganizer.saveCollapsedSessionSections(new Set(["catalog:codex"]));
  await settleRoster(sidebar);
  const header = sidebar.querySelector<HTMLElement>(
    '[data-session-section="catalog:codex"] .sidebar-session-group-toggle',
  )!;
  expect(header).not.toBeNull();
  const spinner = header.querySelector<HTMLElement>(".session-run-spinner")!;
  expect(spinner).not.toBeNull();
  await userEvent.hover(header);
  expect(getComputedStyle(spinner).opacity).toBe("0");
  expect(spinner.getAnimations()).toHaveLength(0);
  await userEvent.unhover(header);
  const animation = spinner.getAnimations()[0]!;
  expect(animation).toBeDefined();
  expect(animation.playState).toBe("running");
  animation.pause();
  animation.currentTime = 500;

  for (const unread of [true, false, true]) {
    result.sessions = [{ ...row, unread }];
    sessions.publishList({ result });
    await settleRoster(sidebar);
    const current = header.querySelector<HTMLElement>(".session-run-spinner")!;
    expect(current).not.toBeNull();
    expect(current.getAnimations()[0]!.currentTime).toBe(500);
    expect(current).toBe(spinner);
    expect(current.getAnimations()[0]).toBe(animation);
    expect(header.querySelector(".session-unread-dot")).toBeNull();
  }

  result.sessions = [{ ...row, hasActiveRun: false, status: "done", unread: true }];
  sessions.publishList({ result });
  await settleRoster(sidebar);
  expect(header.querySelector(".session-run-spinner")).toBeNull();
  expect(header.querySelector(".session-unread-dot")).not.toBeNull();

  result.sessions = [{ ...row, hasActiveRun: false, status: "done", unread: false }];
  sessions.publishList({ result });
  await settleRoster(sidebar);
  expect(header.querySelector(".session-run-spinner, .session-unread-dot")).toBeNull();

  result.sessions = [row];
  sessions.publishList({ result });
  await settleRoster(sidebar);
  const restarted = header.querySelector<HTMLElement>(".session-run-spinner")!;
  expect(restarted).not.toBeNull();
  expect(restarted).not.toBe(spinner);
  expect(restarted.getAnimations()).toHaveLength(1);
});
