import { expect, it } from "vitest";
import { patchSettings } from "../app/settings.ts";
import {
  mountRoster,
  session,
  settleRoster,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";

setupSidebarTest();

const main = "agent:main:main";
const other = "agent:main:dashboard:notes";
const homeLink = (sidebar: HTMLElement) =>
  sidebar.querySelector<HTMLAnchorElement>(".sidebar-home-link a");

async function mountChip() {
  const mounted = await mountRoster(undefined, [
    session("main", 1),
    session("main", 2, { key: other, label: "Notes", isMain: false }),
  ]);
  patchSettings({ sidebarAgentsMode: "chip" });
  await settleRoster(mounted.sidebar);
  return mounted;
}

it("gives way to a pinned main session only while the pin is shown", async () => {
  const { sidebar } = await mountChip();
  expect(homeLink(sidebar)).not.toBeNull();
  sidebar.sidebarEntries = [`session:${main}`];
  await settleRoster(sidebar);
  expect(sidebar.querySelector(`[data-session-key="${main}"]`)).not.toBeNull();
  expect(homeLink(sidebar)).toBeNull();

  sidebar.toggleSection("pinned");
  await settleRoster(sidebar);
  expect(sidebar.querySelector(`[data-session-key="${main}"]`)).toBeNull();
  expect(homeLink(sidebar)).not.toBeNull();

  sidebar.toggleSection("pinned");
  await settleRoster(sidebar);
  expect(homeLink(sidebar)).toBeNull();
});

it("leaves the all-agents list to its agent headers", async () => {
  const { sidebar } = await mountChip();
  patchSettings({ sidebarAgentsMode: "roster" });
  await settleRoster(sidebar);
  expect(sidebar.querySelector(".sidebar-agent-roster__row")).not.toBeNull();
  expect(homeLink(sidebar)).toBeNull();
});

it("stays available when the pinned main session has no row to show", async () => {
  const { sidebar } = await mountRoster(undefined, [
    session("main", 2, { key: other, label: "Notes", isMain: false }),
  ]);
  patchSettings({ sidebarAgentsMode: "chip" });
  sidebar.sidebarEntries = [`session:${main}`];
  await settleRoster(sidebar);
  expect(sidebar.querySelector(`[data-session-key="${main}"]`)).toBeNull();
  expect(homeLink(sidebar)).not.toBeNull();
});
