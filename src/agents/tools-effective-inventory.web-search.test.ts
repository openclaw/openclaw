import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as webSearch from "../plugins/web-search-providers.runtime.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withTemplateInstallSchemaVersionFacts } from "../templates/provenance-runtime-read.js";
import { createWebSearchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";
import * as authStore from "./auth-profiles/store-runtime.js";
import * as pluginTools from "./openclaw-plugin-tools.js";
import { resolveEffectiveToolInventory } from "./tools-effective-inventory.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.each<{
  label: string;
  cfg: OpenClawConfig;
  enabled?: boolean;
  available: boolean;
  sandbox?: { allow: string[] };
}>([
  {
    label: "restricted allowlist",
    cfg: { tools: { allow: ["session_status"] } },
    available: false,
  },
  {
    label: "agent restriction",
    cfg: {
      agents: {
        ownership: "explicit",
        entries: { main: { tools: { allow: ["session_status"] } } },
      },
    },
    available: false,
  },
  {
    label: "provider restriction",
    cfg: { tools: { byProvider: { fixture: { allow: ["session_status"] } } } },
    available: false,
  },
  {
    label: "sandbox restriction",
    cfg: {},
    sandbox: { allow: ["session_status"] },
    available: false,
  },
  {
    label: "web group",
    cfg: { tools: { allow: ["session_status", "group:web"] } },
    available: true,
  },
  { label: "wildcard", cfg: { tools: { allow: ["session_status", "web_*"] } }, available: true },
  {
    label: "deny over wildcard",
    cfg: { tools: { allow: ["*"], deny: ["web_search"] } },
    available: false,
  },
  { label: "alsoAllow alone", cfg: { tools: { alsoAllow: ["session_status"] } }, available: true },
  {
    label: "session opt-out",
    cfg: { tools: { allow: ["session_status", "web_search"] } },
    enabled: false,
    available: false,
  },
])(
  "applies $label before search setup in a session inventory",
  async ({ cfg, enabled, sandbox, available }) => {
    const agentDir = tempDirs.make("openclaw-search-inventory-");
    const provider = createWebSearchTestProvider({
      pluginId: "fixture-search",
      id: "fixture-search",
      credentialPath: "plugins.entries.fixture-search.config.webSearch.apiKey",
      getConfiguredCredentialValue: () => "synthetic",
    });
    const discover = vi.fn(() => [provider]);
    vi.spyOn(webSearch, "resolvePluginWebSearchProviders").mockImplementation(discover);
    vi.spyOn(webSearch, "resolvePluginWebSearchProvidersAsync").mockImplementation(async () =>
      discover(),
    );
    vi.spyOn(authStore, "ensureAuthProfileStoreWithoutExternalProfilesAsync").mockResolvedValue({
      version: 1,
      profiles: {},
    });
    vi.spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync").mockResolvedValue([]);
    const result = await withTemplateInstallSchemaVersionFacts(
      { path: resolveOpenClawStateSqlitePath(), snapshot: { kind: "ready", schemaVersions: [] } },
      () =>
        resolveEffectiveToolInventory({
          cfg,
          agentId: "main",
          sessionKey: "agent:main:inventory",
          workspaceDir: agentDir,
          agentDir,
          modelProvider: "fixture",
          modelId: "test",
          modelApi: null,
          webSearchEnabled: enabled,
          sandboxToolPolicy: sandbox,
        }),
    );
    const ids = result.groups.flatMap((group) => group.tools.map((tool) => tool.id));
    expect(ids).toContain("session_status");
    expect(ids.includes("web_search")).toBe(available);
    expect(discover.mock.calls.length > 0).toBe(available);
  },
);
