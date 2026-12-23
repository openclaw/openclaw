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

function registry(
  content: string,
  metadata: Record<string, unknown>,
  sources: string[],
  prefix = "",
) {
  const files = new Map([
    [prefix + "openclaw.plugin.json", Buffer.from(content)],
    [prefix + "package.json", Buffer.from(JSON.stringify(metadata))],
    ...sources.map((source): [string, Buffer] => [prefix + source, Buffer.from("export {};")]),
  ]);
  io.json.mockResolvedValue({
    package: { name: metadata.name },
    version: {
      version: metadata.version,
      files: [...files].map(([path, bytes]) => ({
        path,
        size: bytes.length,
        sha256: sha256Hex(bytes),
      })),
    },
  });
  io.response.mockImplementation(async (params, read) =>
    read({ response: { ok: true, filePath: params.search.path } }),
  );
  io.bytes.mockImplementation(async ({ response }) => files.get(response.filePath));
  return files;
}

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
    registry(
      content,
      { name: "@example/reporting", version: "2.0.0", openclaw: { extensions: ["./index.js"] } },
      ["index.js"],
    );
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

it.each([
  {
    extensions: ["./storage.js", "./search.js"],
    sources: ["storage.js", "search.js"],
    runtimeExtensions: undefined,
    prefix: "",
  },
  {
    extensions: ["./src/storage.ts", "./src/search.ts"],
    sources: ["dist/one.js", "dist/two.js"],
    runtimeExtensions: ["./dist/one.js", "./dist/two.js"],
    prefix: "",
  },
  {
    extensions: ["./src/storage.ts", "./src/search.ts"],
    sources: ["dist/storage.js", "dist/search.js"],
    runtimeExtensions: undefined,
    prefix: "",
  },
  {
    extensions: ["./storage.js", "./search.js"],
    sources: ["storage.js", "search.js"],
    runtimeExtensions: undefined,
    prefix: "package/",
  },
])(
  "resolves native multi-entry identities from verified package metadata %#",
  async ({ extensions, sources, runtimeExtensions, prefix }) => {
    registry(
      '{ id: "pack" }',
      { name: "@example/pack", version: "1.0.0", openclaw: { extensions, runtimeExtensions } },
      sources,
      prefix,
    );
    expect(
      await fetchClawHubPluginDependencies({ packageName: "@example/pack", version: "1.0.0" }),
    ).toMatchObject({ id: "pack", runtimeIds: ["pack/storage", "pack/search"] });
  },
);

it("verifies package.json integrity before using its runtime identities", async () => {
  const files = registry(
    '{ id: "pack" }',
    {
      name: "@example/pack",
      version: "1.0.0",
      openclaw: { extensions: ["./storage.js", "./search.js"] },
    },
    ["storage.js", "search.js"],
  );
  io.bytes.mockImplementation(async ({ response }) =>
    response.filePath === "package.json" ? Buffer.from("changed") : files.get(response.filePath),
  );
  await expect(
    fetchClawHubPluginDependencies({ packageName: "@example/pack", version: "1.0.0" }),
  ).rejects.toThrow("integrity verification");
});

it("rejects native runtime basename collisions instead of claiming their entries", async () => {
  registry(
    '{ id: "pack" }',
    {
      name: "@example/pack",
      version: "1.0.0",
      openclaw: {
        extensions: ["./src/storage.ts", "./src/search.ts"],
        runtimeExtensions: ["./one/index.js", "./two/index.js"],
      },
    },
    ["one/index.js", "two/index.js"],
  );
  await expect(
    fetchClawHubPluginDependencies({ packageName: "@example/pack", version: "1.0.0" }),
  ).rejects.toThrow("identities collide");
});
