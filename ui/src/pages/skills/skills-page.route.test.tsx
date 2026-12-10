// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pathForClawHubSkill,
  pathForInstalledSkill,
  skillPageFromPath,
} from "../../app-route-paths.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { canonicalSkillsRouteLocation } from "./route-location.ts";
import { pages as skillPages } from "./route.ts";
import { mountSkills, personalLibrary } from "./skills-page.test-support.tsx";
import { createReport, createSkill } from "./view.test-support.ts";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Skill page addresses", () => {
  it("names installed and ClawHub skills by paths that read back", () => {
    expect(pathForInstalledSkill("repo-skill", "discovery")).toBe("/skills/installed/repo-skill");
    expect(pathForInstalledSkill("repo.skill", "settings", "/ui")).toBe(
      "/ui/settings/skills/repo%2Eskill",
    );
    expect(pathForClawHubSkill("@steipete/gog")).toBe("/skills/clawhub/@steipete/gog");
    expect(skillPageFromPath("/ui/settings/skills/repo%2Eskill", "/ui")).toEqual({
      kind: "installed",
      skillKey: "repo.skill",
    });
    expect(skillPageFromPath("/skills/clawhub/@steipete/gog")).toEqual({
      kind: "clawhub",
      ref: "@steipete/gog",
    });
    // The workshop keeps its own address.
    expect(skillPageFromPath("/skills/workshop")).toBeNull();
    expect(skillPageFromPath("/skills/installed/..")).toBeNull();
  });

  it("opens older ClawHub links on the skill's page", () => {
    expect(
      canonicalSkillsRouteLocation({
        pathname: "/skills",
        search: "?clawhub=%40steipete%2Fgog&agent=main",
        hash: "",
      }),
    ).toEqual({ pathname: "/skills/clawhub/@steipete/gog", search: "?agent=main", hash: "" });
    expect(
      canonicalSkillsRouteLocation({ pathname: "/skills", search: "?agent=main", hash: "" }),
    ).toBeNull();
  });
});

it("reads the linked agent after a cold start without overriding a later agent switch", async () => {
  const statusReads: unknown[] = [];
  const request = async (method: string, params: unknown) => {
    if (method === "skills.status") {
      statusReads.push(params);
      return createReport([]);
    }
    if (method === "skills.library.list") {
      return personalLibrary;
    }
    if (method === "skills.search") {
      return { results: [] };
    }
    throw new Error("Unexpected method: " + method);
  };
  const mounted = mountSkills(request, "discovery", { pendingRoute: true });
  const connected = mounted.context.gateway.snapshot;
  const connecting = { ...connected, phase: "connecting", hello: null } as const;
  mounted.connection.publish(connecting);
  const route = await skillPages[0].loader!(
    mounted.context,
    createRouteLoaderOptions({
      pathname: "/skills/clawhub/@alice/calendar",
      search: "?agent=research",
      hash: "",
    }),
  );
  mounted.publishRouteData({ ...route, report: null });
  expect(statusReads).toEqual([]);

  mounted.connection.publish(connected);
  await waitForFast(() => expect(statusReads).toEqual([{ agentId: "research" }]));
  expect(mounted.context.agentSelection.state.selectedId).toBe("research");

  mounted.context.agentSelection.set("main");
  await waitForFast(() => expect(statusReads.at(-1)).toEqual({ agentId: "main" }));
  const beforeReconnect = statusReads.length;
  mounted.connection.publish({ ...connected, phase: "reconnecting" });
  mounted.connection.publish(connected);
  await waitForFast(() =>
    expect(statusReads.slice(beforeReconnect)).toEqual([{ agentId: "main" }]),
  );
  expect(mounted.context.agentSelection.state.selectedId).toBe("main");
});

describe("Installed skill page route", () => {
  function inventory() {
    const report = createReport([
      createSkill({ skillKey: "other", source: "unknown" }),
      createSkill({ skillKey: "extra", source: "openclaw-extra" }),
      createSkill({ skillKey: "installed", source: "openclaw-managed" }),
      createSkill({ skillKey: "bundled", source: "openclaw-custodian", bundled: true }),
      createSkill({ skillKey: "learned", source: "openclaw-workshop" }),
      createSkill({ source: "openclaw-workspace" }),
    ]);
    const request = vi.fn(async (method: string) => {
      if (method === "skills.status") {
        return report;
      }
      if (method === "skills.library.list") {
        return { ...personalLibrary, defaultTarget: "workspace" };
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const mounted = mountSkills(request, "settings");
    mounted.publishRouteData({ report });
    return mounted;
  }

  it.each(["", "?agent=main"])(
    "keeps the list and its agent search %s when opening a skill and going back",
    async (search) => {
      const mounted = inventory();
      await mounted.router.navigate(
        "skill-settings",
        mounted.context,
        {},
        { pathname: "/settings/skills", search, hash: "" },
      );
      await waitForFast(() =>
        expect(mounted.page.querySelector(".plugins-item__detail-button")).not.toBeNull(),
      );
      await waitForFast(() =>
        expect(
          [...mounted.page.querySelectorAll(".skills-group h2")].map((heading) =>
            heading.textContent?.replace(/\s+/g, " ").trim(),
          ),
        ).toEqual([
          "Workspace skills 1",
          "Learned skills 1",
          "Built-in skills 1",
          "Installed skills 1",
          "Extra skills 1",
          "Other skills 1",
        ]),
      );
      const link = mounted.page.querySelector<HTMLAnchorElement>("a.plugins-item__detail-button")!;
      expect(link?.getAttribute("href")).toBe("/settings/skills/repo-skill" + search);
      const modified = new MouseEvent("click", { ctrlKey: true, bubbles: true, cancelable: true });
      link.dispatchEvent(modified);
      expect(modified.defaultPrevented).toBe(false);
      expect(mounted.context.navigate).not.toHaveBeenCalled();
      link.click();
      expect(mounted.context.navigate).toHaveBeenLastCalledWith("skill-settings", {
        pathname: "/settings/skills/repo-skill",
        search,
      });
      await waitForFast(() =>
        expect(mounted.page.querySelector(".skill-page h1")?.textContent).toBe("Repo Skill"),
      );
      const list = mounted.page.querySelector<HTMLElement>(".skills-list-surface")!;
      expect(list.hidden).toBe(true);
      const row = mounted.page.querySelector(".plugins-item");

      mounted.page
        .querySelector<HTMLAnchorElement>(".plugins-settings-breadcrumb__parent")!
        .click();
      expect(mounted.context.navigate).toHaveBeenLastCalledWith("skill-settings", {
        search,
      });
      await waitForFast(() => expect(mounted.page.querySelector(".skill-page")).toBeNull());
      expect(list.hidden).toBe(false);
      // The same list comes back, not a reloaded one.
      expect(mounted.page.querySelector(".plugins-item")).toBe(row);
    },
  );

  it("shows a skill that is not installed as not found, with the way back", async () => {
    const mounted = inventory();
    await waitForFast(() =>
      expect(mounted.page.querySelector(".plugins-item__detail-button")).not.toBeNull(),
    );
    await mounted.router.navigate(
      "skill-settings",
      mounted.context,
      {},
      { pathname: "/settings/skills/missing-skill", search: "", hash: "" },
    );
    await waitForFast(() =>
      expect(mounted.page.querySelector(".skill-page__absent")?.textContent).toContain(
        "Skill not found.",
      ),
    );
    expect(
      mounted.page.querySelector(".skill-page .plugins-settings-breadcrumb__current")?.textContent,
    ).toBe("missing-skill");
    expect(
      mounted.page.querySelector(".skill-page .plugins-settings-breadcrumb__parent")?.textContent,
    ).toBe("Skills");
  });
});
