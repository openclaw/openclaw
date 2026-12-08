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
  clawhub: Record<string, unknown>,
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

// Supply the mixed wire response: public search finds Upsy by description; a
// registry with app connections also knows that Composio can connect Gmail.
const upsy = {
  name: "@upstash/openclaw-upsy",
  displayName: "Upsy",
  summary: "Give OpenClaw your Gmail, Calendar, Drive, Slack, Notion and more through Upsy.",
  family: "code-plugin",
  isOfficial: true,
};
const composio = { ...upsy, name: "@composio/composio", displayName: "Composio" };
const gmailConnection = {
  app: { slug: "gmail", name: "Gmail" },
  connectors: [{ id: "composio", name: "Composio", packageName: composio.name, appId: "GMAIL" }],
};

async function serveAppRegistry(
  items: (typeof upsy)[],
  enrichment: Record<string, unknown> = { connections: [gmailConnection] },
  detail = composio,
) {
  const real = await vi.importActual<typeof import("../../infra/clawhub-plugin-catalog.js")>(
    "../../infra/clawhub-plugin-catalog.js",
  );
  registry.plugins.mockImplementation(real.fetchClawHubPluginCatalog);
  registry.detail.mockImplementation(real.fetchClawHubPluginDetail);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(requestUrl(input));
    if (url.pathname === "/api/v1/plugins/search") {
      const results = items
        .slice(0, Number(url.searchParams.get("limit")))
        .map((pkg) => ({ package: pkg }));
      return Response.json({ results, ...enrichment });
    }
    if (decodeURIComponent(url.pathname) === "/api/v1/packages/@composio/composio/detail") {
      return Response.json({ package: detail, versions: { items: [] } });
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  });
}

it("offers the verified Gmail connector, not Upsy's description-only hit", async () => {
  await serveAppRegistry([upsy]);
  const report = "Deployment complete.\nAll requested checks passed.";
  const { recommendations, reply, result } = await search(
    { query: "install Gmail", kind: "app" },
    report,
    "/workspace",
    { media: "https://example.com/inbox.png", caption: "Your inbox." },
  );
  expect(recommendations.map(({ name }) => name)).toEqual(["Composio"]);
  expect(resolvePluginDiscoveryIdentity(recommendations[0]!.id)?.identity).toBe(
    "@composio/composio",
  );
  expect(recommendations[0]).toMatchObject({ kind: "plugin", official: true, installed: false });
  const outcome =
    "No official plugin with “Gmail” in its title was returned. Composio can connect Gmail. Install it to continue.";
  const delivered = `${report}\n\nYour inbox.\n\n${outcome}`;
  expect(reply?.text).toBe(delivered);
  expect(reply?.mediaUrls).toEqual(["https://example.com/inbox.png"]);
  expect(result.details).toMatchObject({ message: delivered });
  expectNotice(result, `${outcome}\nComposio: Available to install.`);
});

it("considers official titles after the first three broad matches and before connector cards", async () => {
  await serveAppRegistry([
    upsy,
    // ClawHub uses the package name as displayName when no title was published.
    { ...upsy, name: "@gmail/gmail", displayName: "@gmail/gmail" },
    { ...upsy, name: "prefix", displayName: "SuperGmailer" },
    { ...upsy, name: "dedicated", displayName: "Gmail for OpenClaw" },
  ]);
  const { recommendations } = await search({ query: "GMAIL", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Gmail for OpenClaw"]);
  expect(registry.detail).not.toHaveBeenCalled();
});

it("prefers official Notion even when its alternative connector is installed", async () => {
  await serveAppRegistry(
    [upsy, { ...upsy, name: "@openclaw/notion", displayName: "Notion", family: "bundle-plugin" }],
    {
      connections: [{ ...gmailConnection, app: { slug: "notion", name: "Notion" } }],
    },
  );
  registry.local.mockResolvedValue({
    plugins: [{ id: "composio", installed: true, clawhubPackage: composio.name }],
    diagnostics: [],
    mutationAllowed: true,
  });
  const { recommendations } = await search({ query: "Notion", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Notion"]);
  expect(registry.detail).not.toHaveBeenCalled();
});

it("keeps a verified connector when other app lookups were incomplete", async () => {
  await serveAppRegistry([upsy], { connections: [gmailConnection], connectionsIncomplete: true });
  const { recommendations, reply } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Composio"]);
  expect(reply?.text).toContain("could not check all app connections");
});

it("keeps a general discovery request broad even when the registry also resolved an app", async () => {
  await serveAppRegistry([upsy]);
  const { recommendations, reply } = await search({ query: "Gmail" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Upsy"]);
  expect(reply?.text).toBeUndefined();
  expect(registry.detail).not.toHaveBeenCalled();
});

it("reports an installed connector without offering another install", async () => {
  await serveAppRegistry([upsy]);
  registry.local.mockResolvedValue({
    plugins: [{ id: "composio", installed: true, clawhubPackage: composio.name }],
    diagnostics: [],
    mutationAllowed: true,
  });
  const { recommendations, reply } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain("Composio is already installed");
});

it("keeps legacy capability search broad without treating its results as named app matches", async () => {
  await serveAppRegistry([upsy], {});
  for (const query of ["email automation", "install email automation"]) {
    const broad = await search({ query, kind: "plugin" });
    expect(broad.recommendations.map(({ name }) => name)).toEqual(["Upsy"]);
  }
  const { recommendations, reply } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain("title");
  expect(reply?.text).not.toContain("No verified connector");
});

it.each([
  { connections: [], connectionsIncomplete: true, partial: true },
  { connections: [], connectionsIncomplete: false, partial: false },
])(
  "distinguishes an incomplete connection lookup from no matches: partial=$partial",
  async ({ partial, ...enrichment }) => {
    await serveAppRegistry([upsy], enrichment);
    const report = "I checked your workspace.";
    const outcome =
      "No official plugin with “Gmail” in its title was returned. " +
      (partial
        ? "ClawHub could not check all app connections; try again."
        : "No verified connector was returned.");
    const delivered = `${report}\n\n${outcome}`;
    const { recommendations, reply, result } = await search(
      { query: "Gmail", kind: "app" },
      partial ? report : delivered,
      "/workspace",
      { media: "https://example.com/status.png", caption: report },
    );
    expect(recommendations).toEqual([]);
    expect(reply?.text).toBe(delivered);
    expect(result.details).toMatchObject({ message: delivered });
    expectNotice(result, outcome);
  },
);

it("does not declare the official catalog exhausted when the search is bounded", async () => {
  await serveAppRegistry(
    Array.from({ length: 100 }, (_, i) => ({ ...upsy, name: `other-${i}` })),
    { connections: [gmailConnection] },
  );
  const { recommendations, reply } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toMatchObject([{ name: "Composio" }]);
  expect(reply?.text).toContain("first 20 results");
});

it.each([
  ["an unofficial package", { ...composio, isOfficial: false }],
  ["a different package", { ...composio, name: "@another/composio" }],
  ["a non-plugin package", { ...composio, family: "template" }],
] as const)("does not offer a connector corroborated only by %s", async (_reason, detail) => {
  await serveAppRegistry([upsy], { connections: [gmailConnection] }, detail);
  const { recommendations } = await search({ query: "Gmail", kind: "app" });
  expect(recommendations).toEqual([]);
});

it("uses the registry's canonical app for an alias rather than rejecting its connector", async () => {
  await serveAppRegistry([upsy], {
    connections: [
      {
        app: { name: "Google Calendar", slug: "googlecalendar" },
        connectors: [{ ...gmailConnection.connectors[0], appId: "GOOGLECALENDAR" }],
      },
    ],
  });
  const { recommendations, reply } = await search({ query: "gcal", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Composio"]);
  expect(reply?.text).toContain("Composio can connect Google Calendar");
});

it("prefers an official title for the app resolved from an alias", async () => {
  await serveAppRegistry(
    [upsy, { ...upsy, name: "drive", displayName: "Google Drive for OpenClaw" }],
    {
      connections: [
        {
          app: { name: "Google Drive", slug: "googledrive" },
          connectors: [{ ...gmailConnection.connectors[0], appId: "GOOGLEDRIVE" }],
        },
      ],
    },
  );
  const { recommendations } = await search({ query: "gdrive", kind: "app" });
  expect(recommendations.map(({ name }) => name)).toEqual(["Google Drive for OpenClaw"]);
  expect(registry.detail).not.toHaveBeenCalled();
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
  await expect(search({ query: "Gmail", connections: [gmailConnection] })).rejects.toThrow();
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
  // Status remains in the private tool receipt so the agent knows what was sent.
  expectNotice(result, "Travel Themes: Available to install.");
});
it.each([
  [
    "a package that is missing or not a plugin",
    new ClawHubRequestError({ path: "/detail", status: 404, body: "Package not found" }),
    "No ClawHub plugin named “openclaw-music-manager” was found",
  ],
  ["a registry failure", new Error("fetch failed"), "ClawHub recommendations are unavailable"],
])("shows no card for %s in an exact plugin request", async (_case, error, text) => {
  registry.detail.mockRejectedValue(error);
  const { result, reply, recommendations } = await search({ plugin: "openclaw-music-manager" });
  expect(recommendations).toEqual([]);
  expect(reply?.text).toContain(text);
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
