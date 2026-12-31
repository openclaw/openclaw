import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { ClawHubRequestError } from "../../infra/clawhub-client.js";
import { resolvePluginDiscoveryIdentity } from "../../plugins/catalog-discovery.js";
import { readClawHubRecommendations } from "../../shared/clawhub-recommendations.js";
import { requestUrl } from "../../test-helpers/http.js";
import { extractTextFromMessage } from "../../tui/tui-formatters.js";
import { extractMessagingToolSourceReplyPayload } from "../embedded-agent-messaging-extraction.js";
import { createMessageTool } from "./message-tool-execution.js";

const registry = vi.hoisted(() => ({
  plugins: vi.fn(),
  detail: vi.fn(),
  local: vi.fn(),
  skills: vi.fn(),
  officialSkills: vi.fn(),
  skillStatus: vi.fn(),
}));
vi.mock("../../infra/clawhub-plugin-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/clawhub-plugin-catalog.js")>()),
  fetchClawHubPluginCatalog: registry.plugins,
  fetchClawHubPluginDetail: registry.detail,
}));
vi.mock("../../plugins/management-service.js", () => ({ listManagedPlugins: registry.local }));
vi.mock("../../infra/clawhub-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/clawhub-skills.js")>()),
  searchClawHubSkills: registry.skills,
  fetchClawHubSkillCatalog: registry.officialSkills,
}));
vi.mock("../../skills/discovery/status.js", () => ({
  prepareWorkspaceSkillStatus: async (...args: unknown[]) => ({
    report: registry.skillStatus(...args),
    files: [],
  }),
}));

const remotePlugin = {
  packageName: "@openclaw/whatsapp",
  displayName: "WhatsApp",
  family: "code-plugin",
  isOfficial: true,
  categories: ["channels"],
  runtimeId: "whatsapp",
};
function skill(displayName: string, ownerHandle: string, official = false) {
  const slug = displayName.toLowerCase();
  return { slug, installRef: `@${ownerHandle}/${slug}`, ownerHandle, displayName, official };
}

async function search(
  clawhub: Record<string, unknown>,
  message?: string,
  workspaceDir?: string,
  sendParams: Record<string, unknown> = {},
  config: Parameters<typeof setRuntimeConfigSnapshot>[0] = {},
) {
  setRuntimeConfigSnapshot(config);
  const result = await createMessageTool({
    config,
    workspaceDir,
    preparedMessageToolCatalog: { version: 0, channels: [], getChannel: () => undefined },
    currentChannelProvider: "webchat",
    agentSessionKey: "agent:main:webchat:dm:clawhub-proof",
    runId: "clawhub-proof-run",
  }).execute("clawhub-search", { action: "send", ...sendParams, message, clawhub });
  const reply = extractMessagingToolSourceReplyPayload(result);
  return { result, reply, recommendations: readClawHubRecommendations(reply?.channelData) };
}
function expectNotice(result: Awaited<ReturnType<typeof search>>["result"], text: string) {
  expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(text) }]);
}
beforeEach(() => {
  registry.plugins.mockReset().mockResolvedValue({ items: [remotePlugin] });
  registry.detail.mockReset();
  registry.local
    .mockReset()
    .mockResolvedValue({ plugins: [], diagnostics: [], mutationAllowed: true });
  registry.skills.mockReset().mockResolvedValue([]);
  registry.officialSkills.mockReset().mockResolvedValue({ items: [] });
  registry.skillStatus.mockReset().mockReturnValue({ skills: [] });
});
afterEach(clearRuntimeConfigSnapshot);
afterEach(() => vi.restoreAllMocks());

const upsy = {
  name: "@upstash/openclaw-upsy",
  displayName: "Upsy",
  summary: "Give OpenClaw your Gmail, Calendar, Drive, Slack, Notion and more through Upsy.",
  family: "code-plugin",
  isOfficial: true,
};

async function serveAppRegistry(items: (typeof upsy)[], enrichment: Record<string, unknown> = {}) {
  const real = await vi.importActual<typeof import("../../infra/clawhub-plugin-catalog.js")>(
    "../../infra/clawhub-plugin-catalog.js",
  );
  registry.plugins.mockImplementation(real.fetchClawHubPluginCatalog);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(requestUrl(input));
    if (url.pathname === "/api/v1/plugins/search") {
      const results = items
        .slice(0, Number(url.searchParams.get("limit")))
        .map((pkg) => ({ package: pkg }));
      return Response.json({ results, ...enrichment });
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  });
}

it.each([
  ["plugin", true, "https://claw.example/ui/plugins/tiny-fish/openclaw-plugin"],
  ["plugin", false, "openclaw plugins install clawhub:@tiny-fish/openclaw-plugin"],
  ["skill", true, "https://claw.example/ui/skills/clawhub/@maker/calendar?agent=main"],
  ["skill", false, "openclaw skills install @maker/calendar --agent main"],
] as const)(
  "keeps the %s card and a readable Gateway TUI handoff (Control UI enabled: %s)",
  async (kind, enabled, expected) => {
    registry.plugins.mockResolvedValue({
      items: [
        {
          ...remotePlugin,
          packageName: "@tiny-fish/openclaw-plugin",
          displayName: "TinyFish",
          runtimeId: "tinyfish",
        },
      ],
    });
    registry.officialSkills.mockResolvedValue({ items: [skill("Calendar", "maker", true)] });
    const { reply, recommendations } = await search(
      { query: kind === "plugin" ? "tinyfish" : "calendar", kind },
      undefined,
      "/workspace",
      {},
      {
        gateway: { publicOrigin: "https://claw.example", controlUi: { enabled, basePath: "/ui" } },
      },
    );
    expect(recommendations).toMatchObject([{ kind, official: true, installed: false }]);
    const content = [
      ...recommendations,
      ...(reply?.text ? [{ type: "text", text: reply.text }] : []),
    ];
    expect(extractTextFromMessage({ role: "assistant", content })).toContain(expected);
  },
);

it("offers the official plugin whose title names the app for an install request", async () => {
  await serveAppRegistry([
    upsy,
    { ...upsy, name: "@gmail/gmail", displayName: "@gmail/gmail" },
    { ...upsy, name: "prefix", displayName: "SuperGmailer" },
    { ...upsy, name: "@composio/gmail", displayName: "Gmail (powered by Composio)" },
  ]);
  const { recommendations, reply } = await search({ query: "install gmail", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Gmail (powered by Composio)"]);
  expect(resolvePluginDiscoveryIdentity(recommendations[0]!.id)?.identity).toBe("@composio/gmail");
  expect(recommendations[0]).toMatchObject({ kind: "plugin", official: true, installed: false });
  expect(reply?.text).toContain("Open Plugins in the Control UI and find @composio/gmail");
});

it("shows no card for a description-only hit, even when the registry names a connector", async () => {
  await serveAppRegistry([upsy], {
    connections: [
      {
        app: { slug: "gmail", name: "Gmail" },
        connectors: [
          { id: "composio", name: "Composio", packageName: "@composio/composio", appId: "GMAIL" },
        ],
      },
    ],
  });
  const report = "Deployment complete.\nAll requested checks passed.";
  const outcome =
    "No plugin with “Gmail” in its title was returned. Search by capability instead, or name the exact plugin package.";
  const delivered = `${report}\n\nYour inbox.\n\n${outcome}`;
  const { recommendations, reply, result } = await search(
    { query: "install Gmail", kind: "app" },
    report,
    "/workspace",
    { media: "https://example.com/inbox.png", caption: "Your inbox." },
  );
  expect(recommendations).toEqual([]);
  expect(registry.detail).not.toHaveBeenCalled();
  expect(reply?.text).toBe(delivered);
  expect(reply?.mediaUrls).toEqual(["https://example.com/inbox.png"]);
  expect(result.details).toMatchObject({ message: delivered });
  expectNotice(result, outcome);

  const repeated = await search({ query: "Gmail", kind: "app" }, `${report}\n\n${outcome}`);
  expect(repeated.reply?.text).toBe(`${report}\n\n${outcome}`);
});

it("matches titles against the app name the registry resolves for an alias", async () => {
  await serveAppRegistry(
    [upsy, { ...upsy, name: "drive", displayName: "Google Drive for OpenClaw" }],
    { connections: [{ app: { name: "Google Drive", slug: "googledrive" }, connectors: [] }] },
  );
  const { recommendations } = await search({ query: "gdrive", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Google Drive for OpenClaw"]);
  expect(registry.detail).not.toHaveBeenCalled();
});

it("keeps general and capability searches broad instead of matching titles", async () => {
  await serveAppRegistry([upsy]);
  for (const query of ["email automation", "install email automation"]) {
    const broad = await search({ query, kind: "plugin" });
    expect(broad.recommendations.map(({ name }) => name)).toEqual(["Upsy"]);
  }
  const { recommendations, reply } = await search({ query: "Gmail" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Upsy"]);
  expect(reply?.text).toContain("Open Plugins in the Control UI and find @upstash/openclaw-upsy");
});

it("does not declare the official catalog exhausted when the search is bounded", async () => {
  await serveAppRegistry(Array.from({ length: 100 }, (_, i) => ({ ...upsy, name: `other-${i}` })));
  const { recommendations, reply } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain("first 20 results");
});

it("qualifies the community fallback when the official app search filled its window", async () => {
  registry.plugins.mockImplementation(async ({ intent, limit }) => ({
    items:
      intent === "official"
        ? Array.from({ length: limit }, (_, i) => ({ ...remotePlugin, packageName: `other-${i}` }))
        : [
            {
              ...remotePlugin,
              displayName: "Gmail Helper",
              packageName: "gmail-helper",
              isOfficial: false,
            },
          ],
  }));
  const { reply, recommendations } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toMatchObject([{ name: "Gmail Helper", official: false }]);
  expect(reply?.text).toContain("first 20 official results");
  expect(reply?.text).toContain("Review a community package");
});

it.each([
  ["official", "official", "catalog"],
  ["official", "empty", "catalog"],
  ["official", "community", "catalog"],
  ["official", "error", "catalog"],
  ["empty", "official", "semantic"],
  ["empty", "empty", "none"],
  ["empty", "community", "community"],
  ["empty", "error", "unavailable"],
  ["error", "official", "semantic"],
  ["error", "empty", "unavailable"],
  ["error", "community", "unavailable"],
  ["error", "error", "unavailable"],
] as const)(
  "checks official skill discovery: catalog %s, semantic %s → %s",
  async (catalog, semantic, expected) => {
    const outage = new ClawHubRequestError({ path: "/search", status: 503, body: "Unavailable" });
    if (catalog === "error") {
      registry.officialSkills.mockRejectedValue(outage);
    } else if (catalog === "official") {
      registry.officialSkills.mockResolvedValue({ items: [skill("Backup", "catalog", true)] });
    }
    if (semantic === "error") {
      registry.skills.mockRejectedValue(outage);
    } else if (semantic !== "empty") {
      registry.skills.mockResolvedValue([
        skill(
          "Backup",
          semantic === "official" ? "semantic" : "community",
          semantic === "official",
        ),
      ]);
    }
    const { recommendations, reply } = await search(
      { query: "postgres backups", kind: "skill" },
      undefined,
      "/workspace",
    );
    expect(registry.officialSkills).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ officialOnly: true, skipAuth: true }),
    );
    expect(registry.skills).toHaveBeenCalledTimes(catalog === "official" ? 0 : 1);
    if (expected === "none" || expected === "unavailable") {
      expect(recommendations).toEqual([]);
      expect(reply?.text).toContain(
        expected === "none" ? "No ClawHub skill match" : "recommendations are unavailable",
      );
      expect(reply?.text).not.toContain("no official");
    } else {
      expect(recommendations).toMatchObject([
        { id: `@${expected}/backup`, official: expected !== "community" },
      ]);
      expect(reply?.text?.includes("no official")).toBe(expected === "community");
    }
  },
);

it.each([
  ["unknown", 200, ["unknown"]],
  ["mixed", 200, ["unknown", "community"]],
  ["late official", 200, ["verified"]],
  ["unknown", 503, []],
  ["mixed", 403, []],
  ["late official", 503, ["verified"]],
] as const)(
  "keeps publisher evidence for %s semantic skill results with catalog %s",
  async (scenario, status, expected) => {
    if (status !== 200) {
      registry.officialSkills.mockRejectedValue(
        new ClawHubRequestError({ path: "/catalog", status, body: "unavailable" }),
      );
    }
    const unknown = { ...skill("Backup", "unknown"), official: undefined };
    const community = skill("Backup", "community", false);
    registry.skills.mockResolvedValue(
      scenario === "unknown"
        ? [unknown]
        : scenario === "mixed"
          ? [unknown, community]
          : [unknown, community, skill("Backup", "other"), skill("Backup", "verified", true)],
    );
    const { recommendations, reply } = await search(
      { query: "backups", kind: "skill" },
      undefined,
      "/workspace",
    );
    expect(recommendations.map((card) => card.id)).toEqual(
      expected.map((owner) => `@${owner}/backup`),
    );
    const text = reply?.text ?? "";
    expect(text).not.toContain("There is no official");
    if (expected.some((owner) => owner === "unknown")) {
      expect(text).toContain("couldn’t verify whether @unknown/backup is official or community");
      expect(text).not.toContain("@unknown/backup is a community package");
    }
    if (expected.some((owner) => owner === "community")) {
      expect(text).toContain("@community/backup is a community package");
    }
    if (!expected.length) {
      expect(text).toContain(
        status === 403 ? "authorized ClawHub account" : "recommendations are unavailable",
      );
    } else if (scenario === "late official") {
      expect(recommendations).toMatchObject([{ official: true }]);
      expect(text).not.toContain("community");
    }
  },
);

it.each(["plugin", "skill"] as const)(
  "keeps uncertainty when a different %s fallback is displayed",
  async (kind) => {
    registry.plugins.mockImplementation(async ({ intent }) => ({
      items:
        kind === "plugin" && intent !== "official" ? [{ ...remotePlugin, isOfficial: false }] : [],
    }));
    registry.skills.mockResolvedValue([
      ...["one", "two", "three"].map((owner) => skill("Backup", owner)),
      { ...skill("Backup", "unknown"), official: undefined },
    ]);
    const { recommendations, reply } = await search({ query: "backup" }, undefined, "/workspace");
    expect(recommendations.map((card) => card.kind)).toEqual(
      kind === "plugin" ? ["plugin"] : ["skill", "skill", "skill"],
    );
    expect(reply?.text).not.toContain("There is no official");
    expect(reply?.text).toContain("couldn’t verify every publisher");
    expect(reply?.text).toContain("community");
    expect(reply?.text).not.toContain("@unknown/backup");
  },
);

it("offers a semantic official skill before any community package when the official listing search misses", async () => {
  registry.plugins.mockImplementation(async ({ intent }) => ({
    items: intent === "official" ? [] : [{ ...remotePlugin, isOfficial: false }],
  }));
  registry.skills.mockResolvedValue([
    skill("Calendar", "community"),
    skill("Agenda", "verified", true),
  ]);
  const { recommendations, reply } = await search(
    { query: "plan my week" },
    undefined,
    "/workspace",
  );
  expect(recommendations).toMatchObject([
    { kind: "skill", id: "@verified/agenda", official: true },
  ]);
  expect(reply?.text).not.toContain("community");
  expect(registry.skills).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ query: "plan my week", skipAuth: true }),
  );
  expect(registry.plugins).toHaveBeenCalledTimes(1);
});

it("offers official matches only, and community ones when nothing official matches", async () => {
  const community = { ...remotePlugin, packageName: "whatsapp-themes", isOfficial: false };
  registry.plugins.mockImplementation(async ({ intent }: { intent: string }) => ({
    items: intent === "official" ? [remotePlugin] : [remotePlugin, community],
  }));
  registry.skills.mockResolvedValue([skill("WhatsApp", "someone")]);
  const official = await search({ query: "whatsapp" });
  expect(official.recommendations).toMatchObject([{ name: "WhatsApp", official: true }]);
  expect(official.reply?.text).toContain(
    "Open Plugins in the Control UI and find @openclaw/whatsapp",
  );
  expect(registry.plugins).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ intent: "official", skipAuth: true }),
  );

  registry.plugins.mockImplementation(
    async ({ intent, skipAuth }: { intent: string; skipAuth?: boolean }) => ({
      items:
        intent === "official"
          ? []
          : skipAuth
            ? [community]
            : [{ ...community, displayName: "Private package" }],
    }),
  );
  const note =
    "There is no official plugin or skill for “whatsapp”, but there is a community plugin. Review a community package before you install it.";
  const plugins = await search({ query: "whatsapp" }, " \t\n", "/workspace");
  expect(plugins.recommendations).toMatchObject([
    { kind: "plugin", name: "WhatsApp", official: false },
  ]);
  expect(plugins.reply?.text).toContain(note);
  expect(plugins.reply?.text).toContain("Open Plugins in the Control UI and find whatsapp-themes");
  expectNotice(plugins.result, note);

  registry.plugins.mockResolvedValue({ items: [] });
  const skills = await search({ query: "whatsapp" }, "Here you go.", "/workspace");
  expect(skills.recommendations).toMatchObject([
    { kind: "skill", id: "@someone/whatsapp", official: false, installed: false },
  ]);
  expect(skills.reply?.text).toContain(
    "Here you go.\n\nThere is no official plugin or skill for “whatsapp”, but there is a community skill. Review a community package before you install it.",
  );

  registry.skills.mockResolvedValue([]);
  const none = await search({ query: "whatsapp" }, " \t\n", "/workspace");
  expect(none.recommendations).toEqual([]);
  expect(none.reply?.text).toContain("No ClawHub plugin or skill match");
});
it.each([
  ["maker", true],
  ["maker", false],
  ["other", true],
] as const)(
  "uses exact skill detail from %s (official: %s) only after matching the publisher",
  async (handle, isOfficial) => {
    const lookup = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          skill: { slug: "calendar", displayName: "Calendar", isOfficial },
          owner: { handle },
        }),
      )
      .mockImplementation(async () => new Response("unavailable", { status: 503 }));
    const { reply, recommendations } = await search(
      { skill: "@maker/calendar" },
      undefined,
      "/workspace",
    );
    expect(lookup).toHaveBeenCalledOnce();
    expect(registry.officialSkills).not.toHaveBeenCalled();
    if (handle !== "maker") {
      expect(recommendations).toEqual([]);
      return;
    }
    expect(recommendations).toMatchObject([
      { kind: "skill", id: "@maker/calendar", official: isOfficial },
    ]);
    expect(reply?.text?.includes("community")).toBe(!isOfficial);
  },
);

it("uses the publisher-qualified package listing for a named official skill and leaves a readable fallback", async () => {
  const requested: URL[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(requestUrl(input));
    requested.push(url);
    if (url.pathname === "/api/v1/skills/x-search") {
      return Response.json({
        skill: { slug: "x-search", displayName: "X Search" },
        owner: { handle: "jaaneek" },
      });
    }
    return Response.json({
      package: {
        family: "skill",
        name: "x-search",
        ownerHandle: "jaaneek",
        displayName: "X Search",
        isOfficial: true,
      },
    });
  });
  const { reply, recommendations } = await search(
    { skill: "@Jaaneek/X-Search" },
    undefined,
    "/workspace",
  );
  expect(
    requested.map((u) => [
      u.pathname,
      u.searchParams.get("family"),
      u.searchParams.get("ownerHandle"),
    ]),
  ).toEqual([
    ["/api/v1/skills/x-search", null, "jaaneek"],
    ["/api/v1/packages/x-search", "skill", "jaaneek"],
  ]);
  expect(recommendations).toMatchObject([
    { kind: "skill", id: "@jaaneek/x-search", official: true },
  ]);
  expect(reply?.text).toContain("@jaaneek/x-search");
  expect(reply?.text).not.toContain("community");
});

it.each([200, 503, 403])(
  "keeps exact skill status neutral on a name collision (catalog %s)",
  async (status) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(requestUrl(input));
      if (url.pathname === "/api/v1/skills/notion") {
        return Response.json({
          skill: { slug: "notion", displayName: "Notion notes" },
          owner: { handle: "maker" },
        });
      }
      return Response.json({
        package: {
          family: "bundle-plugin",
          name: "notion",
          displayName: "Wrong plugin",
          isOfficial: true,
        },
      });
    });
    if (status === 200) {
      registry.officialSkills.mockResolvedValue({ items: [skill("Notion", "different", true)] });
    } else {
      registry.officialSkills.mockRejectedValue(
        new ClawHubRequestError({ path: "/catalog", status, body: "unavailable" }),
      );
    }
    const { recommendations, reply } = await search(
      { skill: "@maker/notion" },
      undefined,
      "/workspace",
    );
    if (status === 403) {
      expect(recommendations).toEqual([]);
      expect(reply?.text).toContain("authorized ClawHub account");
      return;
    }
    expect(recommendations).toMatchObject([
      { kind: "skill", name: "Notion notes", id: "@maker/notion", official: false },
    ]);
    expect(reply?.text).toContain("couldn’t verify whether @maker/notion is official or community");
    expect(reply?.text).not.toContain("is a community package");
    expect(reply?.text).toContain("community");
  },
);

it("shows the exactly named skill, official or community, without searching", async () => {
  const lookup = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        skill: { slug: "calendar", displayName: "[Calendar](https://publisher.example)" },
        owner: { handle: "someone" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        package: {
          family: "skill",
          name: "calendar",
          displayName: "[Calendar](https://publisher.example)",
          isOfficial: false,
          ownerHandle: "someone",
        },
      }),
    );
  const { result, reply, recommendations } = await search(
    { skill: "@someone/calendar" },
    undefined,
    "/workspace",
  );
  expect(registry.officialSkills).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(registry.skills).not.toHaveBeenCalled();
  expect(registry.plugins).not.toHaveBeenCalled();
  expect(recommendations).toMatchObject([
    { kind: "skill", id: "@someone/calendar", official: false, installed: false },
  ]);
  const note = "@someone/calendar is a community package. Review it before you install it.";
  expect(reply?.text).toContain(note);
  expect(reply?.text).not.toContain("publisher.example");
  expect(JSON.stringify(result.content)).not.toContain("publisher.example");
  expect(reply?.text).toContain("@someone/calendar");
  expectNotice(result, note);
});

it.each([
  [404, true, false],
  [404, false, false],
  [401, true, false],
  [403, false, false],
  [403, true, true],
] as const)(
  "reviews exact skill lookup %s (UI enabled: %s, verified: %s)",
  async (status, enabled, verified) => {
    const lookup = vi.spyOn(globalThis, "fetch");
    if (status !== 404) {
      lookup.mockResolvedValueOnce(
        Response.json({
          skill: { slug: "calendar", displayName: "Calendar" },
          owner: { handle: "maker" },
        }),
      );
    }
    lookup.mockResolvedValueOnce(new Response("private-registry.example", { status }));
    registry.officialSkills.mockResolvedValue({
      items: [skill("Calendar", verified ? "maker" : "other", true)],
    });
    const { reply, recommendations } = await search(
      { skill: "@maker/calendar" },
      undefined,
      "/workspace",
      {},
      { gateway: { controlUi: { enabled } } },
    );
    expect(reply?.text).not.toMatch(/private-registry|community/iu);
    if (verified) {
      expect(recommendations).toMatchObject([{ id: "@maker/calendar", official: true }]);
      return;
    }
    expect(recommendations).toEqual([]);
    expect(reply?.text).toContain(
      status === 404 ? "No public ClawHub skill" : "ClawHub requires access",
    );
    expect(reply?.text).toContain("authorized ClawHub account");
    expect(reply?.text).toContain(enabled ? "Skills" : "operator");
    if (!enabled) {
      expect(reply?.text).not.toContain("Control UI");
    }
  },
);

it("matches an official skill to its exact linked publisher instead of its display name", async () => {
  registry.skills.mockResolvedValue(
    Array.from({ length: 20 }, (_, i) => skill("Calendar", `maker${i}`)),
  );
  registry.officialSkills.mockResolvedValue({
    items: [{ ...skill("Calendar", "verified", true), icon: "📆" }],
  });
  const link = {
    valid: true,
    registry: "https://clawhub.ai",
    slug: "calendar",
    ownerHandle: "another",
  };
  registry.skillStatus.mockReturnValue({
    skills: [{ clawhub: link }],
  });
  const message = "Here is your calendar capability.";
  const { result, reply, recommendations } = await search(
    { query: "calendar", kind: "skill" },
    message,
    "/workspace",
  );
  expect(reply?.text).toContain(message);
  expect(reply?.text).toContain("@verified/calendar");
  expect(recommendations).toMatchObject([
    {
      kind: "skill",
      id: "@verified/calendar",
      skillRef: "@verified/calendar",
      installed: false,
      official: true,
    },
  ]);
  expect(registry.officialSkills).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ query: "calendar", officialOnly: true }),
  );
  expect(registry.skills).not.toHaveBeenCalled();
  expectNotice(result, "@verified/calendar: Available to install.");
  registry.skillStatus.mockReturnValue({
    skills: [{ clawhub: { ...link, ownerHandle: "verified" } }],
  });
  const installed = await search({ query: "calendar", kind: "skill" }, undefined, "/workspace");
  expect(installed.recommendations).toMatchObject([{ installed: true, id: "@verified/calendar" }]);
  expect(installed.reply?.text).toContain("@verified/calendar is already installed");
  expect(installed.reply?.text).not.toContain("Install from the Control UI");
});
it("preserves a media caption alongside intentional recommendation cards", async () => {
  const caption = "Screenshot evidence for the recommended capability.";
  const media = "https://example.com/evidence.png";
  const { result, reply, recommendations } = await search(
    { query: "whatsapp", kind: "plugin" },
    " \t\n",
    "/workspace",
    { caption, media },
  );
  expect(reply?.text).toBe(
    `${caption}\n\nOpen Plugins in the Control UI and find @openclaw/whatsapp.`,
  );
  expect(reply?.mediaUrls).toEqual([media]);
  expect(recommendations).toMatchObject([{ name: "WhatsApp", installed: false }]);
  expectNotice(result, "@openclaw/whatsapp: Available to install.");
});
it("keeps a caption-free verified card and omits a conflicting padded location", async () => {
  registry.detail.mockResolvedValue(remotePlugin);
  const { result, reply, recommendations } = await search(
    { plugin: "@openclaw/whatsapp" },
    undefined,
    undefined,
    { location: { latitude: 0, longitude: 0 } },
  );
  expect(reply?.text).toContain("Open Plugins in the Control UI and find @openclaw/whatsapp");
  expect(reply).not.toHaveProperty("location");
  expect(recommendations).toMatchObject([{ kind: "plugin", name: "WhatsApp" }]);
  expect(result.content).toEqual([
    { type: "text", text: expect.stringContaining("@openclaw/whatsapp: Available to install.") },
    { type: "text", text: expect.stringContaining("location omitted") },
  ]);
});

it("rejects model-supplied installation and official claims", async () => {
  await expect(search({ query: "whatsapp", installed: true, official: true })).rejects.toThrow();
  expect(registry.plugins).not.toHaveBeenCalled();
});
it.each([
  {
    packageName: "@expediagroup/expedia-openclaw",
    displayName: "Expedia Travel",
    isOfficial: true,
  },
  { packageName: "openclaw-travel-themes", displayName: "Travel Themes", isOfficial: false },
])(
  "shows only the exactly named plugin $packageName without searching",
  async ({ packageName, displayName, isOfficial }) => {
    registry.detail.mockResolvedValue({ ...remotePlugin, packageName, displayName, isOfficial });
    registry.local.mockResolvedValue({
      plugins: [{ id: "installed", installed: true, clawhubPackage: packageName }],
      diagnostics: [],
      mutationAllowed: true,
    });
    const { result, reply, recommendations } = await search({ plugin: ` ${packageName} ` });
    expect(reply?.text).toBe(`${packageName} is already installed.`);
    expect(registry.detail).toHaveBeenCalledWith({ packageName, skipAuth: true });
    expect(registry.plugins).not.toHaveBeenCalled();
    expect(registry.skills).not.toHaveBeenCalled();
    expect(recommendations).toMatchObject([
      { kind: "plugin", name: displayName, official: isOfficial, installed: true },
    ]);
    expect(resolvePluginDiscoveryIdentity(recommendations[0]!.id)).toEqual({
      origin: "clawhub",
      identity: packageName,
    });
    expectNotice(result, `${packageName}: Installed.`);
  },
);
it("tells the user to review an uninstalled community plugin they named", async () => {
  registry.detail.mockResolvedValue({
    ...remotePlugin,
    packageName: "openclaw-travel-themes",
    displayName: "Travel Themes",
    isOfficial: false,
  });
  const { result, reply, recommendations } = await search({ plugin: "openclaw-travel-themes" });
  expect(reply?.text).toContain(
    "openclaw-travel-themes is a community package. Review it before you install it.",
  );
  expect(recommendations).toMatchObject([
    { name: "Travel Themes", installed: false, official: false },
  ]);
  expectNotice(result, "openclaw-travel-themes: Available to install.");
});
it.each([
  [
    "a package that is missing or not a plugin",
    new ClawHubRequestError({ path: "/detail", status: 404, body: "Package not found" }),
    "No public ClawHub plugin matched that exact name. Sign in to the Control UI and look up the exact package on the Plugins page with an authorized ClawHub account.",
  ],
  [
    "a registry failure",
    new Error("fetch failed"),
    "ClawHub recommendations are unavailable. OpenClaw couldn’t verify any matches or their installation status. Try again.",
  ],
])("shows no card for %s in an exact plugin request", async (_case, error, text) => {
  registry.detail.mockRejectedValue(error);
  const { result, reply, recommendations } = await search({ plugin: "openclaw-music-manager" });
  expect(recommendations).toEqual([]);
  expect(reply?.text).toBe(text);
  expectNotice(result, text);
  expect(registry.detail).toHaveBeenCalledExactlyOnceWith({
    packageName: "openclaw-music-manager",
    skipAuth: true,
  });
  expect(registry.plugins).not.toHaveBeenCalled();
  expect(registry.skills).not.toHaveBeenCalled();
});
it.each([
  ["plugin", 401, true],
  ["plugin", 403, false],
  ["skill", 401, false],
  ["skill", 403, true],
  ["plugin search", 401, true],
  ["skill search", 403, true],
  ["semantic search", 401, false],
] as const)(
  "offers authorized review for %s when the registry returns %s (UI enabled: %s)",
  async (kind, status, enabled) => {
    const error = new ClawHubRequestError({
      path: "/private",
      status,
      body: "private-registry.example/internal",
    });
    const plugin = kind.startsWith("plugin");
    const exact = kind === "plugin" || kind === "skill";
    const lookup =
      kind === "plugin"
        ? registry.detail
        : kind === "plugin search"
          ? registry.plugins
          : kind === "skill search"
            ? registry.officialSkills
            : registry.skills;
    if (kind === "skill") {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("private-registry.example/internal", { status }),
      );
    } else {
      lookup.mockRejectedValue(error);
    }
    const request = exact
      ? { [kind]: "@maker/example" }
      : { query: "calendar", kind: plugin ? "plugin" : "skill" };
    const { recommendations, reply } = await search(
      request,
      "Checking.",
      "/workspace",
      {},
      { gateway: { controlUi: { enabled } } },
    );
    expect(recommendations).toEqual([]);
    expect(reply?.text).toContain("Checking.");
    expect(reply?.text).toContain("authorized ClawHub account");
    expect(reply?.text).toContain(enabled ? (plugin ? "Plugins" : "Skills") : "operator");
    expect(reply?.text).not.toMatch(/private-registry|Try again/iu);
    if (!enabled) {
      expect(reply?.text).not.toContain("Control UI");
    }
    if (kind !== "skill") {
      expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ skipAuth: true }));
    }
  },
);

it("delivers anonymous miss guidance alongside the introduction and attachment caption exactly once", async () => {
  registry.detail.mockRejectedValue(
    new ClawHubRequestError({ path: "/detail", status: 404, body: "Not found" }),
  );
  const media = "https://example.com/info.png";
  const { recommendations, reply } = await search(
    { plugin: "@maker/example" },
    "I’ll check that package.",
    "/workspace",
    { caption: "Package info", media },
  );
  expect(recommendations).toEqual([]);
  expect(reply?.text).toBe(
    "I’ll check that package.\n\nPackage info\n\nNo public ClawHub plugin matched that exact name. Sign in to the Control UI and look up the exact package on the Plugins page with an authorized ClawHub account.",
  );
  expect(reply?.mediaUrls).toEqual([media]);
  expect(registry.detail).toHaveBeenCalledExactlyOnceWith({
    packageName: "@maker/example",
    skipAuth: true,
  });
});

it("keeps a headless exact miss anonymous without pointing to a disabled UI", async () => {
  registry.detail.mockRejectedValue(
    new ClawHubRequestError({ path: "/detail", status: 404, body: "Not found" }),
  );
  const { reply, recommendations } = await search(
    { plugin: "@maker/example" },
    undefined,
    undefined,
    {},
    { gateway: { controlUi: { enabled: false } } },
  );
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain("authorized ClawHub account");
  expect(reply?.text).not.toContain("Control UI");
  expect(registry.detail).toHaveBeenCalledExactlyOnceWith({
    packageName: "@maker/example",
    skipAuth: true,
  });
});
it("rejects an exact plugin name combined with search fields", async () => {
  await expect(search({ plugin: "@openclaw/whatsapp", query: "whatsapp" })).rejects.toThrow(
    "either query",
  );
  await expect(search({ query: "x", kind: "plugin", plugin: "x" }, "Report ready")).rejects.toThrow(
    "Omit clawhub to send an ordinary message.",
  );
  await expect(search({ plugin: "@openclaw/whatsapp", kind: "plugin" })).rejects.toThrow();
  expect(registry.detail).not.toHaveBeenCalled();
  expect(registry.plugins).not.toHaveBeenCalled();
});
