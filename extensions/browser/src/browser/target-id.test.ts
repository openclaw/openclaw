import { describe, expect, it } from "vitest";
import type { BrowserTab, ProfileRuntimeState } from "./server-context.types.js";
import { assignTabAlias, assignTabAliases, resolveTargetIdFromTabs } from "./target-id.js";

describe("assignTabAlias", () => {
  it("rejects invalid labels without initializing alias state", () => {
    const profileState: ProfileRuntimeState = {
      profile: {} as ProfileRuntimeState["profile"],
      running: null,
    };

    expect(() =>
      assignTabAlias({
        profileState,
        tab: { targetId: "TARGET", title: "", url: "about:blank", type: "page" },
        label: "not allowed",
      }),
    ).toThrow(/tab label/i);
    expect(profileState.tabAliases).toBeUndefined();
  });
});

describe("tab handles across a Gateway restart", () => {
  const first = "0604C5A1B2C3D4E5F60718293A4B5C6D";
  const second = "9F01AB77C0DE4F5A8B9C0D1E2F304152";
  const startedService = (): ProfileRuntimeState => ({
    profile: {} as ProfileRuntimeState["profile"],
    running: null,
  });
  const list = (profileState: ProfileRuntimeState, ...targetIds: string[]) =>
    assignTabAliases(
      profileState,
      targetIds.map((targetId): BrowserTab => ({
        targetId,
        title: "",
        url: "about:blank",
        type: "page",
      })),
      true,
    );

  it("names the same tab when the new service lists the tabs in another order", () => {
    const [before] = list(startedService(), first);
    const after = list(startedService(), second, first);
    expect(resolveTargetIdFromTabs(before!.tabId!, after)).toEqual({ ok: true, targetId: first });
  });

  it("names no tab once its tab is closed", () => {
    const [before] = list(startedService(), first);
    const after = list(startedService(), second);
    expect(resolveTargetIdFromTabs(before!.tabId!, after)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("names the same tab when target ids share their start and the order changes", () => {
    const sharedStart = `${first.slice(0, 31)}E`;
    const [before] = list(startedService(), first, sharedStart);
    const after = list(startedService(), sharedStart, first);
    expect(resolveTargetIdFromTabs(before!.tabId!, after)).toEqual({ ok: true, targetId: first });
  });

  it("keeps numbers for tabs without a Chromium target id", () => {
    expect(
      list(startedService(), "chrome-mcp:000000000001:1", "tab-7").map((tab) => tab.tabId),
    ).toEqual(["t1", "t2"]);
  });
});

describe("resolveTargetIdFromTabs", () => {
  it("reports every match for an ambiguous raw target-id prefix", () => {
    expect(
      resolveTargetIdFromTabs("ABC", [{ targetId: "ABCDEF123456" }, { targetId: "ABC999" }]),
    ).toEqual({
      ok: false,
      reason: "ambiguous",
      matches: ["ABCDEF123456", "ABC999"],
    });
  });

  it("rejects a raw-id and label collision regardless of tab order", () => {
    const collidingTabs = [
      {
        targetId: "ABC999",
        suggestedTargetId: "t2",
        tabId: "t2",
      },
      {
        targetId: "OTHER",
        label: "ABC999",
      },
    ];

    for (const orderedTabs of [collidingTabs, collidingTabs.toReversed()]) {
      const expectedMatches = orderedTabs.map((tab) => tab.targetId);
      expect(resolveTargetIdFromTabs("ABC999", orderedTabs)).toEqual({
        ok: false,
        reason: "ambiguous",
        matches: expectedMatches,
      });
    }
  });

  it("rejects friendly references shared by different tabs", () => {
    expect(
      resolveTargetIdFromTabs("shared", [
        { targetId: "FIRST", label: "shared" },
        { targetId: "SECOND", tabId: "shared" },
      ]),
    ).toEqual({
      ok: false,
      reason: "ambiguous",
      matches: ["FIRST", "SECOND"],
    });
  });
});
