import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { ToolsCatalogResult, ToolsEffectiveResult } from "../../api/types.ts";
import { availableIdentity } from "../../features/github-connections/github-identity-harness.test-support.ts";
import { githubIdentityViewFixture } from "../../features/github-connections/github-identity.test-support.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { i18n } from "../../i18n/lib/translate.ts";
import type { SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { installBrowserHistoryIsolation } from "../../test-helpers/browser-history.ts";
import { mountSolid as mountConnected } from "../../test-helpers/mount-solid.ts";
import { cleanupSolid } from "../../test-helpers/solid-cleanup.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createBaseParams,
  createReadToolCatalog,
  openToolGroups,
} from "./panels-tools-skills.test-support.ts";
import { AgentTools } from "./panels-tools-skills.tsx";

installBrowserHistoryIsolation();
afterEach(cleanupSolid);

function mountTools(
  overrides: Parameters<typeof createBaseParams>[0] = {},
  container?: HTMLElement,
) {
  const view = mountSolid(AgentTools, createBaseParams(overrides), container);
  openToolGroups(view.container);
  return view;
}

const text = (element: Element | null | undefined) => element?.textContent?.trim();
const texts = (root: Element, selector: string) =>
  Array.from(root.querySelectorAll(selector), text);
const content = (root: Element, selector: string) => text(root.querySelector(selector));
type CatalogTool = ToolsCatalogResult["groups"][number]["tools"][number];
const catalogTool = (id: string, overrides: Partial<CatalogTool> = {}): CatalogTool => ({
  id,
  label: id,
  description: id,
  source: "core",
  defaultProfiles: [],
  ...overrides,
});
type PreviewTool = ToolsEffectiveResult["groups"][number]["tools"][number];
const previewTool = (id: string, overrides: Partial<PreviewTool> = {}): PreviewTool => ({
  id,
  label: id,
  description: id,
  rawDescription: id,
  source: "core",
  ...overrides,
});
const button = (root: Element, label: string) => {
  const control = Array.from(root.querySelectorAll("button")).find(
    (entry) => text(entry) === label,
  );
  assert(control, `Missing control: ${label}`);
  return control;
};
const toolSwitch = (root: Element, id: string) => {
  const card = Array.from(root.querySelectorAll(".agent-tool-card")).find(
    (entry) => content(entry, ".agent-tool-title") === id,
  );
  const control = card?.querySelector<HTMLInputElement>("input.settings-toggle__input");
  assert(control, `Missing tool switch: ${id}`);
  return control;
};

function policyCatalog(
  ids: string[],
  profile: ToolsCatalogResult["profiles"][number]["id"] = "full",
): ToolsCatalogResult {
  return {
    agentId: "main",
    profiles: [{ id: profile, label: profile === "full" ? "Full" : "Minimal" }],
    groups: [
      {
        id: "policy",
        label: "Policy",
        source: "core",
        tools: ids.map((id) => catalogTool(id)),
      },
    ],
  };
}

function pluginCatalog(optional: boolean): ToolsCatalogResult {
  return {
    agentId: "main",
    profiles: [{ id: "full", label: "Full" }],
    groups: [
      {
        id: "plugin:voice-call",
        label: "voice-call",
        source: "plugin",
        pluginId: "voice-call",
        tools: [
          catalogTool("voice_call", {
            source: optional ? "plugin" : (undefined as never),
            pluginId: optional ? "voice-call" : undefined,
            optional,
            defaultProfiles: optional ? [] : ["full"],
          }),
        ],
      },
    ],
  };
}

async function settleGitHubIdentity(container: HTMLElement) {
  if (!container.isConnected) {
    mountConnected(() => container);
  }
  const bridge = container.querySelector<SolidBridgeElement<object>>("openclaw-github-identity");
  assert(bridge, "Missing GitHub identity bridge");
  await bridge.updateComplete;
}

const toolPreview: ToolsEffectiveResult = {
  agentId: "main",
  profile: "full",
  groups: [
    {
      id: "core",
      label: "Built-in tools",
      source: "core",
      tools: [previewTool("read")],
    },
  ],
  notices: [{ id: "mcp-not-yet-listed", severity: "info", message: "Discovery is incomplete." }],
};

const toolFact = (root: Element | null | undefined, label: string) =>
  Array.from(root?.querySelectorAll(".agent-tool-details .settings-kv dt") ?? [])
    .find((term) => term.textContent?.trim() === label)
    ?.nextElementSibling?.textContent?.trim();

describe("agents tools panel (browser)", () => {
  it.each([false, true])(
    "does not invent configured facts while config is absent (loading: %s)",
    (configLoading) => {
      const { container } = mountTools({ configForm: null, configLoading, effective: toolPreview });
      expect(container.querySelector(".agent-tools-buttons")).toBeNull();
      expect(container.querySelector(".agent-tools-group")).toBeNull();
      expect(
        [...container.querySelectorAll(".settings-kv dt")].map((term) => text(term)),
      ).not.toContain("Tool profile");
      expect(container.querySelector(".agent-tools-runtime-chip")?.textContent).toContain("read");
    },
  );

  it("does not present retained config as readable after access is lost", () => {
    const { container } = mountTools({
      canReadConfig: false,
      configForm: {},
      effective: toolPreview,
    });
    expect(container.querySelector(".agent-tools-buttons")).toBeNull();
    expect(container.querySelector(".agent-tools-group")).toBeNull();
    expect(container.querySelector(".settings-kv")).toBeNull();
    expect(container.querySelector(".agent-tools-runtime-chip")?.textContent).toContain("read");
  });

  it("retains accepted default configuration facts without read-only editor controls", () => {
    const { container } = mountTools({ configForm: {}, canUpdateConfig: false });
    const facts = container.querySelector(".settings-kv");
    expect(facts?.textContent).toContain("full");
    expect(facts?.textContent).toContain("Default");
    expect(container.querySelector(".agent-tools-group")).not.toBeNull();
    expect(container.querySelector(".agent-tools-buttons")).toBeNull();
    expect(container.querySelector("input.settings-toggle__input")).toBeNull();
    expect(
      [...container.querySelectorAll("button")].some((control) => text(control) === "Enable all"),
    ).toBe(false);
  });

  it("updates preset and catalog labels when the mounted panel changes language", async () => {
    const restoreI18n = captureI18nStateForTesting();
    try {
      await i18n.setLocale("en");
      const { container } = mountTools({
        catalog: {
          agentId: "main",
          profiles: [{ id: "coding", label: "Coding" }],
          groups: [{ id: "media", label: "Media", source: "core", tools: [] }],
        },
      });
      const presetLabel = () => content(container, ".agent-tools-buttons button");
      const groupLabel = () => content(container, ".agent-tools-group__title");
      expect(presetLabel()).toBe("Coding");
      expect(groupLabel()).toBe("Media");

      await i18n.setLocale("de");
      await waitForSolid(() => {
        expect(presetLabel()).toBe("Programmierung");
        expect(groupLabel()).toBe("Medien");
      });
    } finally {
      await restoreI18n();
    }
  });

  it.each([
    { name: "not requested", overrides: {}, status: "Not loaded" },
    {
      name: "another agent",
      overrides: { runtimeSessionMatchesSelectedAgent: false, effective: toolPreview },
      status: "Other agent",
    },
  ])("does not treat a $name preview as zero tools or denied access", ({ overrides, status }) => {
    const container = document.createElement("div");
    const params = createBaseParams(overrides);
    if (params.effective) {
      params.effective = {
        ...params.effective,
        toolAccess: {
          checked: "live-session",
          profiles: [],
          tools: [
            {
              id: "exec",
              status: "excluded",
              reasons: [{ kind: "profile", label: "Old profile exclusion" }],
            },
          ],
        },
      };
    }
    mountSolid(AgentTools, params, container);
    openToolGroups(container);

    expect(container.querySelectorAll(".settings-kv dd")[3]?.textContent?.trim()).toBe(status);
    expect(container.querySelector(".agent-tools-runtime-chip")).toBeNull();
    expect(container.querySelector(".agent-tools-notices")).toBeNull();
    const row = container.querySelector("#agent-tool-exec");
    expect(row?.textContent).not.toContain("Old profile exclusion");
    expect(row?.querySelector(".agent-tool-policy")).toBeNull();
    expect(toolFact(row, "Tool preview")).toBe(status);
  });

  it("distinguishes missing preview entries from disabled tools and an empty result", () => {
    const container = document.createElement("div");
    const params = createBaseParams({ effective: toolPreview });
    const view = mountSolid(AgentTools, params, container);
    openToolGroups(container);

    expect(content(container, ".agent-tools-notices .callout.info")).toBe(
      "Discovery is incomplete.",
    );

    const included = container.querySelector("#agent-tool-read");
    const absent = container.querySelector("#agent-tool-exec");
    expect(toolFact(included, "Tool preview")).toBe("Listed in preview via Built-in.");
    expect(included?.textContent).toContain("Listed in preview via Built-in.");
    expect(toolFact(absent, "Tool preview")).toBe("Not listed");
    expect(absent?.querySelector<HTMLInputElement>("input.settings-toggle__input")?.checked).toBe(
      true,
    );
    expect(container.querySelector(".agent-tools-group__counts")?.textContent).toMatch(
      /^\d+\/\d+$/,
    );

    const emptyPreview: ToolsEffectiveResult = {
      ...toolPreview,
      groups: [{ id: "core", label: "Built-in tools", source: "core", tools: [] }],
    };
    view.update({ ...params, effective: emptyPreview, effectivePreview: emptyPreview });
    expect(container.querySelectorAll(".settings-kv dd")[3]?.textContent?.trim()).toBe("0");
    expect(container.textContent).toContain("No tools in this preview.");
    expect(container.querySelector(".agent-tools-runtime-chip")).toBeNull();
  });

  it("renders catalog provenance and a prospective tool preview", async () => {
    const { container } = mountTools({
      catalog: {
        ...pluginCatalog(true),
        groups: [
          {
            id: "media",
            label: "Media",
            source: "core",
            tools: [catalogTool("tts")],
          },
          ...pluginCatalog(true).groups,
        ],
      },
      effective: {
        agentId: "main",
        profile: "messaging",
        groups: [
          previewTool("message", {
            label: "Message Actions",
            source: "channel",
            channelId: "guildchat",
          }),
          previewTool("reproProbe__probe_tool", {
            label: "Probe Tool",
            source: "mcp",
            pluginId: "bundle-mcp",
          }),
        ].map((tool) => ({
          id: tool.source,
          label: tool.source,
          source: tool.source,
          tools: [tool],
        })),
      },
    });
    await settleGitHubIdentity(container);

    expect(container.querySelectorAll(".settings-kv dd")[3]?.textContent?.trim()).toBe("2");
    expect(container.textContent).toContain(
      "Based on saved session settings and discovered tools.",
    );
    expect(container.textContent).toContain("more tools may become available");
    expect(container.textContent).toContain("unsaved edits aren’t included");
    expect(texts(container, ".agent-tools-runtime-chip .mono")).toEqual([
      "Message Actions",
      "Probe Tool",
    ]);
    expect(texts(container, ".agent-tools-runtime-chip__meta")).toEqual([
      "Channel: guildchat",
      "MCP",
    ]);
    expect(texts(container, ".agent-tools-group__title > .settings-row__value")).toEqual([
      "Plugin: voice-call",
    ]);
    expect(toolFact(container.querySelector("#agent-tool-tts"), "Source")).toBe("Built-in");
    expect(toolFact(container.querySelector("#agent-tool-voice_call"), "Source")).toBe(
      "Plugin: voice-call · Optional",
    );
  });

  it.each([false, true])(
    "renders effective GitHub facts without credential controls (inherited: %s)",
    async (inherited) => {
      const effective = inherited
        ? {
            ...availableIdentity,
            source: "system-configured" as const,
            account: { login: "system-user" },
            gitAuthor: { name: "System Author", email: "system@example.com" },
            oauthScopes: ["repo", "workflow"],
          }
        : {
            ...availableIdentity,
            source: "system-detected" as const,
            credentialKind: "native" as const,
            account: { login: "octocat" },
            gitAuthor: { name: null, email: null },
            accessExpiresAtMs: null,
            refreshState: "not_applicable" as const,
            oauthScopes: [],
          };
      const scope = inherited ? "agent" : "system";
      const { container } = mountTools({
        githubIdentity: githubIdentityViewFixture({
          status: {
            agentId: "main",
            selectedScope: scope,
            selected: { scope, configured: false, identity: inherited ? null : effective },
            effective,
          },
        }),
      });
      await settleGitHubIdentity(container);

      const section = container.querySelector("openclaw-github-identity");
      assert(section, "Missing GitHub identity section");
      expect(section.textContent).toContain(inherited ? "@system-user" : "@octocat");
      expect(content(section, ".settings-status")).toBe("Verified");
      const details = section.querySelector<HTMLButtonElement>(
        'button[aria-label="Account details"]',
      );
      assert(details, "Missing account details button");
      details.click();
      await waitForSolid(() => {
        const authorRow = Array.from(section.querySelectorAll(".settings-row")).find((row) =>
          row.querySelector(".settings-row__title")?.textContent?.includes("Git author in use"),
        );
        expect(authorRow?.querySelector(".settings-row__value")?.textContent?.trim()).toBe(
          inherited ? "System Author · system@example.com" : "Not set",
        );
      });
      if (inherited) {
        expect(section.textContent).toContain("GitHub sign-in");
        expect(section.textContent).toContain("repo, workflow");
        expect(section.textContent).toContain("Uses the shared agent account");
      }
      // Accounts are set in Profile; this panel only reads the agent's account.
      expect(section.querySelector(".settings-secret input")).toBeNull();
      expect(section.textContent).not.toContain("Continue with GitHub");
      expect(section.textContent).not.toContain("Use a PAT instead");
      expect(section.textContent).toContain("Manage accounts in Profile");
      expect(section.textContent).not.toMatch(
        /system-detected|github-api|OS account running the Gateway|Advanced: agent GitHub override/,
      );
    },
  );

  it("shows global tool settings and preserves inherited grants on the first edit", () => {
    const onOverridesChange = vi.fn();
    const alsoAllow = ["group:fs", "web_*"];
    const { container } = mountTools({
      configForm: { tools: { profile: "minimal", deny: ["session_status"], alsoAllow } },
      catalog: policyCatalog(["session_status", "read", "tts"]),
      onOverridesChange,
    });
    const blocked = container.querySelector("#agent-tool-session_status summary");
    expect(text(blocked)).toContain("Blocked by global settings");
    expect(blocked?.querySelector("input")).toBeNull();
    expect(content(container, "#agent-tool-read summary")).toContain("Allowed by global settings");
    const read = toolSwitch(container, "read");
    expect(read.checked).toBe(true);
    read.checked = false;
    read.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onOverridesChange).toHaveBeenLastCalledWith("main", undefined, ["read"]);
    const tts = toolSwitch(container, "tts");
    tts.checked = true;
    tts.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onOverridesChange).toHaveBeenLastCalledWith("main", [...alsoAllow, "tts"], []);
    button(container, "Enable all").click();
    expect(onOverridesChange).toHaveBeenLastCalledWith("main", [...alsoAllow, "tts"], []);
    button(container, "Disable all").click();
    expect(onOverridesChange).toHaveBeenLastCalledWith("main", undefined, [
      "session_status",
      "read",
      "tts",
    ]);
  });

  it("does not offer stale or ineffective grants", () => {
    const params = createBaseParams({
      configForm: {
        tools: { profile: "minimal", deny: ["group:plugins"], alsoAllow: [null, " "] },
      },
      catalog: policyCatalog(["memory_search", "tts"]),
    });
    const view = mountTools(params);
    expect(content(view.container, "#agent-tool-memory_search summary")).toContain(
      "Blocked by global settings",
    );
    expect(toolSwitch(view.container, "tts").checked).toBe(false);
    view.update({ ...params, rawDraftPending: true });
    expect(view.container.querySelector(".agent-tool-toggle")).toBeNull();
    expect(view.container.textContent).toContain("Save or discard edits in the Raw editor");
  });

  it("edits fallback tool access without selecting Full and can return to Inherit", async () => {
    const onOverridesChange = vi.fn();
    const onProfileChange = vi.fn();
    const { container } = mountTools({
      configForm: { agents: { entries: { main: { tools: { profile: "coding" } } } } },
      onOverridesChange,
      onProfileChange,
    });
    await Promise.resolve();

    expect(container.textContent).toContain(
      "“Full” includes all tools, but doesn’t grant command permissions.",
    );
    const toggle = toolSwitch(container, "openclaw");
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onOverridesChange).toHaveBeenCalledExactlyOnceWith("main", ["openclaw"], []);
    expect(onProfileChange).not.toHaveBeenCalled();
    button(container, "Inherit").click();
    expect(onProfileChange).toHaveBeenCalledExactlyOnceWith("main", null, false);
  });

  it("uses section-level plugin provenance for tool details", async () => {
    const { container } = mountTools({ catalog: pluginCatalog(false) });
    await Promise.resolve();

    const tool = container.querySelector<HTMLDetailsElement>(".agent-tool-card");
    tool!.open = true;

    expect(toolFact(tool, "Source")).toBe("Plugin: voice-call");
  });

  it.each([
    { reduced: true, behavior: "auto" },
    { reduced: false, behavior: "smooth" },
  ] as const)("opens a live tool chip with $behavior scrolling", async ({ reduced, behavior }) => {
    const container = document.createElement("div");
    document.body.append(container);
    mountSolid(
      AgentTools,
      createBaseParams({ catalog: createReadToolCatalog(), effective: toolPreview }),
      container,
    );
    await Promise.resolve();

    const group = container.querySelector<HTMLDetailsElement>(".agent-tools-group");
    expect(container.querySelector(".agent-tool-card")).toBeNull();
    const chip = container.querySelector<HTMLAnchorElement>(
      '.agent-tools-runtime-chip[href="#agent-tool-read"]',
    );

    expect(chip?.getAttribute("href")).toBe("#agent-tool-read");
    assert(group && chip, "Missing agent tool runtime chip");

    expect(group.open).toBe(false);
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => {});
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: reduced }));
    const previousUrl = window.location.href;
    const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    try {
      chip.click();
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
      });

      const tool = container.querySelector<HTMLDetailsElement>(".agent-tool-card")!;
      const summary = tool.querySelector<HTMLElement>("summary")!;
      expect(group.open).toBe(true);
      expect(tool.open).toBe(true);
      expect(toolSwitch(container, "read").closest(".agent-tool-summary")).toBe(summary);
      expect(document.activeElement).toBe(summary);
      const requestedUrl = replaceState.mock.calls[0]?.[2];
      expect(requestedUrl).toBeInstanceOf(URL);
      expect((requestedUrl as URL).hash).toBe("#agent-tool-read");
      expect(window.location.href).toBe(previousUrl);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior });
      expect(scrollIntoView.mock.contexts[0]).toBe(tool);
      group.open = false;
      group.dispatchEvent(new Event("toggle"));
      expect(tool.open).toBe(false);
      await waitForSolid(() => expect(container.querySelector(".agent-tool-card")).toBeNull());
      group.querySelector<HTMLElement>(":scope > summary")!.click();
      await waitForSolid(() =>
        expect(container.querySelector<HTMLDetailsElement>(".agent-tool-card")?.open).toBe(false),
      );
    } finally {
      vi.unstubAllGlobals();
      scrollIntoView.mockRestore();
      replaceState.mockRestore();
      container.remove();
    }
  });

  it.each([
    {
      name: "enables one profile tool",
      tool: "session_status",
      enabled: true,
      expectedAllow: ["untouched", "exec", "web_*"],
      expectedDeny: ["read", "web_*"],
    },
    {
      name: "disables one aliased tool",
      tool: "bash",
      enabled: false,
      expectedAllow: ["untouched", "web_*"],
      expectedDeny: ["session_status", "read", "web_*", "exec"],
    },
    {
      name: "enables the catalog without removing wildcard denies",
      tool: null,
      enabled: true,
      expectedAllow: ["untouched", "exec", "web_*", "web_fetch"],
      expectedDeny: ["read", "web_*"],
    },
    {
      name: "disables the catalog without removing wildcard allows",
      tool: null,
      enabled: false,
      expectedAllow: ["untouched", "web_*"],
      expectedDeny: ["session_status", "read", "web_*", "exec", "web_fetch"],
    },
    {
      name: "publishes one normalized update for an empty catalog",
      tool: null,
      enabled: true,
      emptyCatalog: true,
      expectedAllow: ["untouched", "exec", "web_*"],
      expectedDeny: ["session_status", "read", "web_*"],
    },
  ])("$name with one immutable override update", async (testCase) => {
    const tools = {
      profile: "minimal",
      alsoAllow: [" untouched ", " BASH ", "exec", "", "web_*"],
      deny: [" SESSION_STATUS ", "read", "web_*", "", "read"],
    };
    const configForm = { agents: { entries: { main: { tools } } } };
    const originalConfig = structuredClone(configForm);
    const onOverridesChange = vi.fn();
    const toolIds = testCase.emptyCatalog ? [] : ["session_status", "bash", "web_fetch"];
    const { container } = mountTools({
      configForm,
      onOverridesChange,
      catalog: policyCatalog(toolIds, "minimal"),
    });
    await Promise.resolve();

    if (testCase.tool) {
      const toggle = toolSwitch(container, testCase.tool);
      expect(toggle.checked).toBe(!testCase.enabled);
      toggle.checked = testCase.enabled;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      button(container, testCase.enabled ? "Enable all" : "Disable all").click();
    }

    expect(onOverridesChange).toHaveBeenCalledExactlyOnceWith(
      "main",
      testCase.expectedAllow,
      testCase.expectedDeny,
    );
    expect(configForm).toEqual(originalConfig);
  });

  it.each([
    ["prefix wildcard", { allow: ["web_*"] }, { web_fetch: true, web_: true, read: false }],
    ["suffix wildcard", { allow: ["*fetch"] }, { web_fetch: true, read: false }],
    [
      "literal dots in wildcard",
      { allow: ["mcp.server.*"] },
      { "mcp.server.tool": true, mcpXserverXtool: false },
    ],
    [
      "base exec alias and direct deny",
      { allow: [" BASH "], deny: ["exec"] },
      { exec: false, apply_patch: false, write: false },
    ],
    [
      "override exec deny",
      { profile: "full", deny: ["exec"] },
      { exec: false, apply_patch: true, write: true },
    ],
    [
      "base write allow includes patching",
      { allow: ["write"] },
      { write: true, apply_patch: true, exec: false },
    ],
    [
      "override write allow includes patching",
      { profile: "minimal", alsoAllow: ["write"] },
      { write: true, apply_patch: true, exec: false },
    ],
    [
      "explicit patch deny wins over write allow",
      { profile: "minimal", alsoAllow: ["write"], deny: ["apply_patch"] },
      { write: true, apply_patch: false },
    ],
    [
      "group expansion and direct deny",
      { allow: ["group:fs"], deny: ["write"] },
      { read: true, write: false, apply_patch: true },
    ],
  ] as const)("renders configured tool policy: %s", async (_name, tools, expected) => {
    const { container } = mountTools({
      configForm: {
        agents: { entries: { main: { tools } } },
      },
      catalog: policyCatalog(Object.keys(expected), "full"),
    });
    await Promise.resolve();

    expect(
      Object.fromEntries(
        Array.from(container.querySelectorAll(".agent-tool-card"), (card) => {
          const toggle = card.querySelector<HTMLInputElement>("input.settings-toggle__input");
          expect(Boolean(toggle)).toBe(!("allow" in tools));
          expect(toolFact(card, "Agent setting")).toBeDefined();
          return [
            content(card, ".agent-tool-title"),
            toggle ? toggle.checked : toolFact(card, "Agent setting")?.startsWith("Enabled by "),
          ];
        }),
      ),
    ).toEqual(expected);
  });

  it("keeps tools in name order when a toggle or the preview changes", async () => {
    const params = createBaseParams({ catalog: policyCatalog(["zeta", "alpha", "mid"]) });
    const view = mountSolid(AgentTools, params);
    openToolGroups(view.container);
    const names = () => texts(view.container, ".agent-tool-title");
    const alphaSwitch = () =>
      view.container.querySelector<HTMLInputElement>(
        "#agent-tool-alpha input.settings-toggle__input",
      );
    expect(names()).toEqual(["alpha", "mid", "zeta"]);
    expect(alphaSwitch()?.checked).toBe(true);

    const preview: ToolsEffectiveResult = {
      ...toolPreview,
      groups: [{ ...toolPreview.groups[0]!, tools: [previewTool("zeta")] }],
    };
    view.update({
      ...params,
      configForm: {
        agents: { entries: { main: { tools: { profile: "full", deny: ["alpha"] } } } },
      },
      effective: preview,
      effectivePreview: preview,
    });

    await waitForSolid(() => expect(alphaSwitch()?.checked).toBe(false));
    expect(names()).toEqual(["alpha", "mid", "zeta"]);
  });
});
