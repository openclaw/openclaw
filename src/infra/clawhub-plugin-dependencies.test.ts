import { expect, it, vi } from "vitest";
import { fetchClawHubPluginDependencies } from "./clawhub-plugin-dependencies.js";
import { sha256Hex } from "./crypto-digest.js";

const io = vi.hoisted(() => ({ json: vi.fn(), bytes: vi.fn(), response: vi.fn() }));
// mock-isolation: Only registry HTTP is replaced; exact-version and integrity validation stay real.
vi.mock("./clawhub-client.js", () => ({
  fetchClawHubJson: io.json,
  readClawHubBytes: io.bytes,
  withClawHubResponse: io.response,
}));

it.each([
  JSON.stringify({
    id: "reporting",
    requiresPlugins: ["storage"],
    pluginDependencies: { storage: { ref: "@example/storage", version: "1.2.3" } },
  }),
  "{ // Native manifests allow JSON5.\n id: 'reporting', requiresPlugins: ['storage'], pluginDependencies: { storage: { ref: '@example/storage', version: '1.2.3' } }, }",
])(
  "reads dependency references only from the exact integrity-verified manifest %#",
  async (content) => {
    const bytes = Buffer.from(content);
    io.json.mockResolvedValue({
      package: { name: "@example/reporting" },
      version: {
        version: "2.0.0",
        files: [{ path: "openclaw.plugin.json", size: bytes.length, sha256: sha256Hex(bytes) }],
      },
    });
    io.response.mockImplementation(async (_params, read) => read({ response: { ok: true } }));
    io.bytes.mockResolvedValue(bytes);
    expect(
      await fetchClawHubPluginDependencies({ packageName: "@example/reporting", version: "2.0.0" }),
    ).toEqual({
      id: "reporting",
      ref: "@example/reporting",
      version: "2.0.0",
      requiresPlugins: ["storage"],
      pluginDependencies: { storage: { ref: "@example/storage", version: "1.2.3" } },
    });
    io.bytes.mockResolvedValue(Buffer.from("changed"));
    await expect(
      fetchClawHubPluginDependencies({ packageName: "@example/reporting", version: "2.0.0" }),
    ).rejects.toThrow("integrity verification");
    io.json.mockResolvedValue({
      package: { name: "@example/reporting" },
      version: { version: "3.0.0", files: [] },
    });
    await expect(
      fetchClawHubPluginDependencies({ packageName: "@example/reporting", version: "2.0.0" }),
    ).rejects.toThrow("selected plugin version");
  },
);
