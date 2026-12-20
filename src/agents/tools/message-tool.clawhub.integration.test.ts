import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { ClawHubRequestError } from "../../infra/clawhub-client.js";
import { resolvePluginDiscoveryIdentity } from "../../plugins/catalog-discovery.js";
import { readClawHubRecommendations } from "../../shared/clawhub-recommendations.js";
import { requestUrl } from "../../test-helpers/http.js";
import { extractMessagingToolSourceReplyPayload } from "../embedded-agent-messaging-extraction.js";
import { createMessageTool } from "./message-tool-execution.js";

const registry = vi.hoisted(() => ({
  plugins: vi.fn(),
  detail: vi.fn(),
  local: vi.fn(),
  skills: vi.fn(),
  skillStatus: vi.fn(),
}));
vi.mock("../../infra/clawhub-plugin-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/clawhub-plugin-catalog.js")>()),
  fetchClawHubPluginCatalog: registry.plugins,
  fetchClawHubPluginDetail: registry.detail,
}));
vi.mock("../../plugins/management-service.js", () => ({ listManagedPlugins: registry.local }));
vi.mock("../../infra/clawhub-skills.js", () => ({ searchClawHubSkills: registry.skills }));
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
  clawhub: unknown,
  message?: string,
  workspaceDir?: string,
  sendParams: Record<string, unknown> = {},
) {
  setRuntimeConfigSnapshot({});
  const result = await createMessageTool({
    config: {},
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
  expect(reply?.text).toBeUndefined();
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
    "No official plugin with “Gmail” in its title was returned. Search by capability instead, or name the exact plugin package.";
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
  expect(reply?.text).toBeUndefined();
});

it("does not declare the official catalog exhausted when the search is bounded", async () => {
  await serveAppRegistry(Array.from({ length: 100 }, (_, i) => ({ ...upsy, name: `other-${i}` })));
  const { recommendations, reply } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain("first 20 results");
});

it("excludes unverified publishers and replaces a blank reply with the no-match outcome", async () => {
  registry.plugins.mockResolvedValue({ items: [{ ...remotePlugin, isOfficial: false }] });
  registry.skills.mockResolvedValue([skill("WhatsApp", "openclaw")]);
  const { result, reply, recommendations } = await search({ query: "whatsapp" }, " \t\n");
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain("No official ClawHub plugin or skill match");
  expectNotice(result, "No official ClawHub plugin or skill match");
});
it("matches an official skill to its exact linked publisher instead of its display name", async () => {
  registry.skills.mockResolvedValue([{ ...skill("Calendar", "verified", true), icon: "📆" }]);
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
  expect(reply?.text).toBe(message);
  expect(recommendations).toMatchObject([
    {
      kind: "skill",
      id: "@verified/calendar",
      skillRef: "@verified/calendar",
      installed: false,
      official: true,
    },
  ]);
  expectNotice(result, "Calendar: Available to install.");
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
  expect(reply?.text).toBe(caption);
  expect(reply?.mediaUrls).toEqual([media]);
  expect(recommendations).toMatchObject([{ name: "WhatsApp", installed: false }]);
  expectNotice(result, "WhatsApp: Available to install.");
});
it("keeps a caption-free verified card and omits a conflicting padded location", async () => {
  registry.detail.mockResolvedValue(remotePlugin);
  const { result, reply, recommendations } = await search(
    { plugin: "@openclaw/whatsapp" },
    undefined,
    undefined,
    { location: { latitude: 0, longitude: 0 } },
  );
  expect(reply?.text).toBeUndefined();
  expect(reply).not.toHaveProperty("location");
  expect(recommendations).toMatchObject([{ kind: "plugin", name: "WhatsApp" }]);
  expect(result.content).toEqual([
    { type: "text", text: expect.stringContaining("WhatsApp: Available to install.") },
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
    expect(reply?.text).toBeUndefined();
    expect(registry.detail).toHaveBeenCalledWith({ packageName });
    expect(registry.plugins).not.toHaveBeenCalled();
    expect(registry.skills).not.toHaveBeenCalled();
    expect(recommendations).toMatchObject([
      { kind: "plugin", name: displayName, official: isOfficial, installed: true },
    ]);
    expect(resolvePluginDiscoveryIdentity(recommendations[0]!.id)).toEqual({
      origin: "clawhub",
      identity: packageName,
    });
    expectNotice(result, `${displayName}: Installed.`);
  },
);
it("shows an uninstalled community card without redundant status text", async () => {
  registry.detail.mockResolvedValue({
    ...remotePlugin,
    packageName: "openclaw-travel-themes",
    displayName: "Travel Themes",
    isOfficial: false,
  });
  const { result, reply, recommendations } = await search({ plugin: "openclaw-travel-themes" });
  expect(reply?.text).toBeUndefined();
  expect(recommendations).toMatchObject([
    { name: "Travel Themes", installed: false, official: false },
  ]);
  expectNotice(result, "Travel Themes: Available to install.");
});
it.each([
  [
    "a package that is missing or not a plugin",
    new ClawHubRequestError({ path: "/detail", status: 404, body: "Package not found" }),
    "No ClawHub plugin named “openclaw-music-manager” was found, so no card is shown. Check the exact package name, or search by capability instead.",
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
  expect(registry.plugins).not.toHaveBeenCalled();
  expect(registry.skills).not.toHaveBeenCalled();
});
it("rejects an exact plugin name combined with search fields", async () => {
  await expect(search({ plugin: "@openclaw/whatsapp", query: "whatsapp" })).rejects.toThrow(
    "either query",
  );
  await expect(search({ plugin: "@openclaw/whatsapp", kind: "plugin" })).rejects.toThrow();
  expect(registry.detail).not.toHaveBeenCalled();
  expect(registry.plugins).not.toHaveBeenCalled();
});

const OFF_ROUTE_CLAWHUB_ERROR =
  'ClawHub recommendation cards only work in the current Control UI chat. For a regular message, remove "clawhub" and keep the intended channel and target. Other WebChat sessions cannot be targeted through message.';
const NON_SEND_CLAWHUB_ERROR =
  'ClawHub recommendation cards require action="send". Remove "clawhub" for other actions.';

it.each([
  { query: "x", kind: "plugin", plugin: "x" },
  { query: "placeholder", kind: "plugin" },
])(
  "tells explicit other-session WebChat sends with %j to remove clawhub instead of dropping destination",
  async (clawhub) => {
    const err = await search(clawhub, "Hello", undefined, {
      channel: "webchat",
      target: "agent:main:dashboard:other",
    }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(OFF_ROUTE_CLAWHUB_ERROR);
    expect((err as Error).message).not.toMatch(/omit channel and target/i);
    expect(registry.plugins).not.toHaveBeenCalled();
    expect(registry.detail).not.toHaveBeenCalled();
    expect(registry.skills).not.toHaveBeenCalled();
  },
);

it.each([{ threadId: "other-thread" }, { replyTo: "other-msg" }, { accountId: "acct-1" }])(
  "rejects same-session explicit WebChat sends with route override %j and clawhub",
  async (override) => {
    await expect(
      search({ plugin: "@openclaw/whatsapp" }, "Hello", undefined, {
        channel: "webchat",
        target: "agent:main:webchat:dm:clawhub-proof",
        ...override,
      }),
    ).rejects.toThrow(OFF_ROUTE_CLAWHUB_ERROR);
    expect(registry.plugins).not.toHaveBeenCalled();
    expect(registry.detail).not.toHaveBeenCalled();
    expect(registry.skills).not.toHaveBeenCalled();
  },
);

it("keeps same-session explicit WebChat clawhub routing and validation unchanged", async () => {
  const currentSessionRoute = {
    channel: "webchat",
    target: "agent:main:webchat:dm:clawhub-proof",
  };
  registry.detail.mockResolvedValue(remotePlugin);
  const { recommendations } = await search(
    { plugin: "@openclaw/whatsapp" },
    undefined,
    undefined,
    currentSessionRoute,
  );
  expect(recommendations).toMatchObject([{ kind: "plugin", name: "WhatsApp" }]);
  expect(registry.detail).toHaveBeenCalledTimes(1);

  await expect(
    search({ query: "x", kind: "plugin", plugin: "x" }, "Hello", undefined, currentSessionRoute),
  ).rejects.toThrow("either query");
  expect(registry.detail).toHaveBeenCalledTimes(1);
  expect(registry.plugins).not.toHaveBeenCalled();
  expect(registry.skills).not.toHaveBeenCalled();
});

it.each([
  { label: "null", clawhub: null, extra: {} },
  { label: "empty string", clawhub: "", extra: {} },
  { label: "empty object", clawhub: {}, extra: {} },
  { label: "null-prototype object", clawhub: Object.create(null), extra: {} },
  {
    label: "throwing getter object",
    clawhub: {
      get query(): string {
        throw new Error("boom");
      },
    },
    extra: { idempotencyKey: "hostile-clawhub" },
  },
])("rejects off-route $label clawhub shapes without dereferencing", async ({ clawhub, extra }) => {
  await expect(
    search(clawhub, "Hello", undefined, {
      channel: "webchat",
      target: "agent:main:dashboard:other",
      ...extra,
    }),
  ).rejects.toThrow(OFF_ROUTE_CLAWHUB_ERROR);
  expect(registry.plugins).not.toHaveBeenCalled();
  expect(registry.detail).not.toHaveBeenCalled();
  expect(registry.skills).not.toHaveBeenCalled();
});

it.each(["read", "broadcast"])("tells non-send action %s to remove clawhub", async (action) => {
  await expect(search({ query: "whatsapp" }, undefined, undefined, { action })).rejects.toThrow(
    NON_SEND_CLAWHUB_ERROR,
  );
  expect(registry.plugins).not.toHaveBeenCalled();
  expect(registry.detail).not.toHaveBeenCalled();
  expect(registry.skills).not.toHaveBeenCalled();
});
