import { describe, expect, it, vi } from "vitest";
import { resolvePluginDependencyGraph, type PluginDependencyNode } from "./dependency-graph.js";

function node(
  id: string,
  dependencies: PluginDependencyNode[] = [],
  overrides: Partial<PluginDependencyNode> = {},
): PluginDependencyNode {
  return {
    id,
    ref: `@publisher/${id}`,
    version: "1.2.3",
    ...(dependencies.length > 0
      ? {
          pluginDependencies: Object.fromEntries(
            dependencies.map(({ id: dependencyId, ref, version }) => [
              dependencyId,
              { ref, version },
            ]),
          ),
        }
      : {}),
    ...overrides,
  };
}

function dependencyChain(length: number) {
  const root = node("node-0");
  const nodes = [root];
  let parent = root;
  for (let index = 1; index < length; index += 1) {
    const child = node(`node-${index}`);
    parent.pluginDependencies = { [child.id]: { ref: child.ref, version: child.version } };
    nodes.push(child);
    parent = child;
  }
  return { root, nodes };
}

function fixture(
  nodes: PluginDependencyNode[],
  installed: Parameters<typeof resolvePluginDependencyGraph>[0]["installed"] = [],
) {
  const load = vi.fn(async (ref: string, version: string) => {
    const found = nodes.find((entry) => entry.ref === ref && entry.version === version);
    if (!found) {
      throw new Error("Metadata unavailable");
    }
    return found;
  });
  return { load, installed };
}

describe("resolvePluginDependencyGraph", () => {
  it("resolves verified sibling runtime entries with one package load and installation", async () => {
    const leaf = node("leaf");
    const pack = node("pack", [leaf], { runtimeIds: ["pack/storage", "pack/search"] });
    const input = fixture([pack, leaf]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], {
        pluginDependencies: Object.fromEntries(
          pack.runtimeIds!.map((id) => [id, { ref: pack.ref, version: pack.version }]),
        ),
      }),
      ...input,
    });
    expect(result.blockers).toEqual([]);
    expect(result.plugins.map(({ id }) => id)).toEqual(["leaf", "pack"]);
    expect(input.load.mock.calls).toEqual([
      [pack.ref, pack.version],
      [leaf.ref, leaf.version],
    ]);
  });

  it("reuses installed sibling entries without confusing their package owner", async () => {
    const pack = node("pack", [], { runtimeIds: ["pack/storage", "pack/search"] });
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], {
        pluginDependencies: { "pack/storage": { ref: pack.ref, version: pack.version } },
      }),
      ...fixture(
        [pack],
        pack.runtimeIds!.map((id) => ({ id, ref: pack.ref, version: pack.version, enabled: true })),
      ),
    });
    expect(result.blockers).toEqual([]);
    expect(result.plugins).toMatchObject([
      { id: "pack", installed: true, installedPluginId: "pack/storage" },
    ]);
  });
  it("rejects an unprovided runtime before following its package dependencies", async () => {
    const leaf = node("leaf");
    const pack = node("pack", [leaf], { runtimeIds: ["pack/storage", "pack/search"] });
    const input = fixture([pack, leaf]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], {
        pluginDependencies: { "pack/missing": { ref: pack.ref, version: pack.version } },
      }),
      ...input,
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "pack/missing"],
        message: expect.stringContaining("does not match declared identity"),
      },
    ]);
    expect(input.load.mock.calls).toEqual([[pack.ref, pack.version]]);
  });

  it.each(["missing", "disabled"] as const)(
    "does not hide a %s required runtime behind its installed sibling",
    async (problem) => {
      const pack = node("pack", [], { runtimeIds: ["pack/storage", "pack/search"] });
      const installed = pack.runtimeIds!.map((id) => ({
        id,
        ref: pack.ref,
        version: pack.version,
        enabled: true,
      }));
      if (problem === "missing") {
        installed.pop();
      } else {
        installed[1]!.enabled = false;
      }
      const result = await resolvePluginDependencyGraph({
        root: node("root", [], {
          pluginDependencies: Object.fromEntries(
            pack.runtimeIds!.map((id) => [id, { ref: pack.ref, version: pack.version }]),
          ),
        }),
        ...fixture([pack], installed),
      });
      expect(
        result.blockers.some((blocker) =>
          blocker.message.includes(problem === "missing" ? "missing required runtime" : "disabled"),
        ),
      ).toBe(true);
    },
  );

  it("excludes a dependency-free root without loading it", async () => {
    const input = fixture([]);
    expect(await resolvePluginDependencyGraph({ root: node("root"), ...input })).toEqual({
      plugins: [],
      blockers: [],
    });
    expect(input.load).not.toHaveBeenCalled();
  });

  it("does not treat an explicitly selected root's installed state as a dependency blocker", async () => {
    const input = fixture([], [{ id: "root", version: "0.1.0", enabled: false }]);
    expect(await resolvePluginDependencyGraph({ root: node("root"), ...input })).toEqual({
      plugins: [],
      blockers: [],
    });
  });

  it("preserves legacy root IDs independently from new dependency metadata keys", async () => {
    const result = await resolvePluginDependencyGraph({
      root: node("LegacyRoot!", [], { ref: "@publisher/root", requiresPlugins: ["legacy"] }),
      ...fixture([], [{ id: "legacy", enabled: true }]),
    });
    expect(result).toEqual({
      plugins: [{ id: "legacy", enabled: true, installed: true, path: ["LegacyRoot!", "legacy"] }],
      blockers: [],
    });
  });

  it("orders dependencies before dependents and deduplicates diamonds by runtime and exact package", async () => {
    const shared = node("shared");
    const left = node("left", [shared]);
    const right = node("right", [shared]);
    const root = node("root", [left, right]);
    const snapshot = structuredClone({ root, shared, left, right });
    const input = fixture([left, right, shared]);
    const result = await resolvePluginDependencyGraph({ root, ...input });
    expect(result).toEqual({
      plugins: [
        {
          id: "shared",
          ref: shared.ref,
          version: shared.version,
          installed: false,
          enabled: false,
          path: ["root", "left", "shared"],
        },
        {
          id: "left",
          ref: left.ref,
          version: left.version,
          installed: false,
          enabled: false,
          path: ["root", "left"],
        },
        {
          id: "right",
          ref: right.ref,
          version: right.version,
          installed: false,
          enabled: false,
          path: ["root", "right"],
        },
      ],
      blockers: [],
    });
    expect(input.load.mock.calls).toEqual([
      [left.ref, left.version],
      [shared.ref, shared.version],
      [right.ref, right.version],
    ]);
    expect({ root, shared, left, right }).toEqual(snapshot);
  });

  it("reports cycles with their complete root path", async () => {
    const alpha = node("alpha", [node("beta")]);
    const beta = node("beta", [alpha]);
    const input = fixture([alpha, beta]);
    const result = await resolvePluginDependencyGraph({ root: node("root", [alpha]), ...input });
    expect(result.blockers).toEqual([
      {
        path: ["root", "alpha", "beta", "alpha"],
        message: "Plugin dependency cycle: root -> alpha -> beta -> alpha",
      },
    ]);
    expect(input.load).toHaveBeenCalledTimes(2);
  });

  it("reports root cycles without returning the root as a dependency", async () => {
    const root = node("root", [node("child")]);
    const child = node("child", [root]);
    const result = await resolvePluginDependencyGraph({ root, ...fixture([child]) });
    expect(result.plugins.map(({ id }) => id)).toEqual(["child"]);
    expect(result.blockers[0]?.path).toEqual(["root", "child", "root"]);
  });

  it.each([{ version: "2.0.0" }, { ref: "@other/shared" }])(
    "reports conflicting declarations for the same runtime identity: %j",
    async (override) => {
      const shared = node("shared");
      const left = node("left", [shared]);
      const right = node("right", [node("shared", [], override)]);
      const input = fixture([left, right, shared]);
      const result = await resolvePluginDependencyGraph({
        root: node("root", [left, right]),
        ...input,
      });
      expect(result.blockers).toEqual([
        {
          path: ["root", "right", "shared"],
          message: "Conflicting identity or version for plugin shared",
        },
      ]);
      expect(result.plugins.filter(({ id }) => id === "shared")).toHaveLength(1);
      expect(input.load).toHaveBeenCalledTimes(3);
    },
  );

  it("rejects one package claimed under different runtime identities before loading the conflict", async () => {
    const first = node("first");
    const alias = node("alias", [], { ref: first.ref });
    const input = fixture([first]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [first, alias]),
      ...input,
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "alias"],
        message: "Conflicting identity or version for package @publisher/first (via root -> first)",
      },
    ]);
    expect(input.load.mock.calls).toEqual([[first.ref, first.version]]);
  });

  it("reuses enabled legacy IDs without package guesses or metadata reads", async () => {
    const installed = [{ id: "legacy", enabled: true }];
    const input = fixture([], installed);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: [" legacy ", "legacy"] }),
      ...input,
    });
    expect(result).toEqual({
      plugins: [{ id: "legacy", enabled: true, installed: true, path: ["root", "legacy"] }],
      blockers: [],
    });
    expect(installed).toEqual([{ id: "legacy", enabled: true }]);
    expect(input.load).not.toHaveBeenCalled();
  });

  it("preserves installed legacy scoped runtime IDs", async () => {
    const input = fixture([], [{ id: "@runtime/legacy", enabled: true }]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: ["@runtime/legacy"] }),
      ...input,
    });
    expect(result).toEqual({
      plugins: [
        {
          id: "@runtime/legacy",
          enabled: true,
          installed: true,
          path: ["root", "@runtime/legacy"],
        },
      ],
      blockers: [],
    });
    expect(input.load).not.toHaveBeenCalled();
  });

  it("preserves legacy identity spelling without requiring new metadata syntax", async () => {
    const input = fixture([], [{ id: "LegacyPlugin!", enabled: true }]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: [" LegacyPlugin! "] }),
      ...input,
    });
    expect(result).toEqual({
      plugins: [
        { id: "LegacyPlugin!", enabled: true, installed: true, path: ["root", "LegacyPlugin!"] },
      ],
      blockers: [],
    });
    expect(input.load).not.toHaveBeenCalled();
  });

  it("does not interpret inherited object properties as legacy package references", async () => {
    const input = fixture([], [{ id: "toString", enabled: true }]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: ["toString"] }),
      ...input,
    });
    expect(result).toEqual({
      plugins: [{ id: "toString", enabled: true, installed: true, path: ["root", "toString"] }],
      blockers: [],
    });
    expect(input.load).not.toHaveBeenCalled();
  });

  it("can satisfy legacy edges from exact references discovered on another branch", async () => {
    const dependency = node("legacy");
    const branch = node("branch", [dependency]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [branch], { requiresPlugins: ["legacy"] }),
      ...fixture([branch, dependency]),
    });
    expect(result.blockers).toEqual([]);
    expect(result.plugins.map(({ id }) => id)).toEqual(["legacy", "branch"]);
  });

  it("reports known package conflicts between installed legacy runtime identities", async () => {
    const input = fixture(
      [],
      [
        { id: "first", ref: "@publisher/shared", version: "1.2.3", enabled: true },
        { id: "second", ref: "@publisher/shared", version: "2.0.0", enabled: true },
      ],
    );
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: ["first", "second"] }),
      ...input,
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "second"],
        message:
          "Conflicting identity or version for package @publisher/shared (via root -> first)",
      },
    ]);
    expect(input.load).not.toHaveBeenCalled();
  });

  it("reports all unsatisfied legacy requirements instead of guessing packages", async () => {
    const input = fixture([]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: ["first", "second"] }),
      ...input,
    });
    expect(result.blockers).toEqual([
      { path: ["root", "first"], message: "Missing package reference for required plugin first" },
      { path: ["root", "second"], message: "Missing package reference for required plugin second" },
    ]);
    expect(result.plugins).toEqual([]);
    expect(input.load).not.toHaveBeenCalled();
  });

  it("does not autoenable a disabled legacy dependency", async () => {
    const input = fixture([], [{ id: "legacy", enabled: false }]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [], { requiresPlugins: ["legacy"] }),
      ...input,
    });
    expect(result.plugins).toEqual([
      { id: "legacy", enabled: false, installed: true, path: ["root", "legacy"] },
    ]);
    expect(result.blockers).toEqual([
      {
        path: ["root", "legacy"],
        message: "Installed plugin legacy is disabled; enable it explicitly",
      },
    ]);
    expect(input.load).not.toHaveBeenCalled();
  });

  it("loads exact installed metadata to discover transitive requirements", async () => {
    const leaf = node("leaf");
    const dependency = node("dependency", [leaf]);
    const installed = [
      { id: dependency.id, ref: dependency.ref, version: dependency.version, enabled: true },
    ];
    const input = fixture([dependency, leaf], installed);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [dependency]),
      ...input,
    });
    expect(result.blockers).toEqual([]);
    expect(
      result.plugins.map(({ id, installed: isInstalled, enabled }) => ({
        id,
        installed: isInstalled,
        enabled,
      })),
    ).toEqual([
      { id: "leaf", installed: false, enabled: false },
      { id: "dependency", installed: true, enabled: true },
    ]);
    expect(input.load).toHaveBeenCalledTimes(2);
    expect(installed[0]?.enabled).toBe(true);
  });

  it.each([
    { ref: "@other/dependency", version: "1.2.3", enabled: true, message: /does not match/ },
    { ref: "@publisher/dependency", version: "2.0.0", enabled: true, message: /does not match/ },
    { enabled: true, message: /does not match/ },
    { ref: "@publisher/dependency", version: "1.2.3", enabled: false, message: /disabled/ },
  ])(
    "blocks installed mismatches or disablement without changing installed state: %j",
    async ({ message, ...row }) => {
      const dependency = node("dependency");
      const installed = [{ id: dependency.id, ...row }];
      const before = structuredClone(installed);
      const result = await resolvePluginDependencyGraph({
        root: node("root", [dependency]),
        ...fixture([dependency], installed),
      });
      expect(result.blockers).toEqual([
        { path: ["root", "dependency"], message: expect.stringMatching(message) },
      ]);
      expect(installed).toEqual(before);
      expect(result.plugins[0]?.installed).toBe(true);
    },
  );

  it("blocks installed packages with a different runtime ID", async () => {
    const dependency = node("dependency");
    const result = await resolvePluginDependencyGraph({
      root: node("root", [dependency]),
      ...fixture(
        [dependency],
        [{ id: "other", ref: dependency.ref, version: dependency.version, enabled: true }],
      ),
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "dependency"],
        message: "Installed package @publisher/dependency has a different runtime identity: other",
      },
    ]);
  });

  it("does not treat differently spelled installed runtime IDs as exact identities", async () => {
    const dependency = node("dependency");
    const result = await resolvePluginDependencyGraph({
      root: node("root", [dependency]),
      ...fixture(
        [dependency],
        [{ id: "Dependency", ref: dependency.ref, version: dependency.version, enabled: true }],
      ),
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "dependency"],
        message:
          "Installed package @publisher/dependency has a different runtime identity: Dependency",
      },
    ]);
  });

  it("blocks ambiguous installed runtime identities", async () => {
    const dependency = node("dependency");
    const installed = {
      id: dependency.id,
      ref: dependency.ref,
      version: dependency.version,
      enabled: true,
    };
    const result = await resolvePluginDependencyGraph({
      root: node("root", [dependency]),
      ...fixture([dependency], [installed, installed]),
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "dependency"],
        message: "Multiple installed plugins claim identity dependency",
      },
    ]);
  });

  it.each([{ id: "other" }, { ref: "@other/dependency" }, { version: "2.0.0" }])(
    "validates returned loader identity before following any transitive metadata: %j",
    async (override) => {
      const dependency = node("dependency");
      const load = vi.fn(async () => node("dependency", [node("unexpected")], override));
      const result = await resolvePluginDependencyGraph({
        root: node("root", [dependency]),
        installed: [],
        load,
      });
      expect(result.blockers).toEqual([
        {
          path: ["root", "dependency"],
          message:
            "Loaded plugin does not match declared identity dependency (@publisher/dependency@1.2.3)",
        },
      ]);
      expect(load).toHaveBeenCalledTimes(1);
    },
  );

  it("reports metadata failures and continues independent branches without exposing loader errors", async () => {
    const root = node("root", [node("missing"), node("working")]);
    const result = await resolvePluginDependencyGraph({ root, ...fixture([node("working")]) });
    expect(result.blockers).toEqual([
      {
        path: ["root", "missing"],
        message: "Unable to load dependency metadata for @publisher/missing@1.2.3",
      },
    ]);
    expect(result.plugins.some(({ id }) => id === "working")).toBe(true);
  });

  it("validates root and loaded declarations without following malformed references", async () => {
    const bad = node("bad", [], {
      pluginDependencies: { child: { ref: "unqualified", version: "latest" } },
    });
    const input = fixture([bad]);
    const result = await resolvePluginDependencyGraph({ root: node("root", [bad]), ...input });
    expect(result.blockers).toEqual([
      { path: ["root", "bad"], message: expect.stringMatching(/@publisher\/package/) },
    ]);
    expect(input.load).toHaveBeenCalledTimes(1);
    const invalidRoot = await resolvePluginDependencyGraph({
      root: node("root", [], { ref: "unqualified" }),
      ...input,
    });
    expect(invalidRoot.plugins).toEqual([]);
    expect(invalidRoot.blockers).toHaveLength(1);
    expect(input.load).toHaveBeenCalledTimes(1);
  });

  it("bounds the complete graph to 32 nodes including root before additional metadata reads", async () => {
    const dependencies = Array.from({ length: 32 }, (_, index) => node(`dependency-${index}`));
    const input = fixture(dependencies);
    const result = await resolvePluginDependencyGraph({
      root: node("root", dependencies),
      ...input,
    });
    expect(result.plugins).toHaveLength(31);
    expect(input.load).toHaveBeenCalledTimes(31);
    expect(result.blockers).toEqual([
      {
        path: ["root", "dependency-31"],
        message: "Plugin dependency graph exceeds the maximum of 32 nodes",
      },
    ]);
  });

  it("bounds depth at 16 edges without loading the seventeenth dependency", async () => {
    const { root, nodes } = dependencyChain(18);
    const input = fixture(nodes.slice(1));
    const result = await resolvePluginDependencyGraph({ root, ...input });
    expect(result.plugins).toHaveLength(16);
    expect(input.load).toHaveBeenCalledTimes(16);
    expect(result.blockers).toEqual([
      {
        path: nodes.map(({ id }) => id),
        message: "Plugin dependency graph exceeds the maximum depth of 16",
      },
    ]);
  });

  it("detects excessive depth through already-discovered diamond branches", async () => {
    const { root: chainRoot, nodes } = dependencyChain(16);
    const branch = node("branch", [chainRoot]);
    const input = fixture([...nodes, branch]);
    const result = await resolvePluginDependencyGraph({
      root: node("root", [chainRoot, branch]),
      ...input,
    });
    expect(result.blockers).toEqual([
      {
        path: ["root", "branch", ...nodes.map(({ id }) => id)],
        message: "Plugin dependency graph exceeds the maximum depth of 16",
      },
    ]);
    expect(input.load).toHaveBeenCalledTimes(17);
  });
});
