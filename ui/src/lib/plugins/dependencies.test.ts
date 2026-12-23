import { expect, it, vi } from "vitest";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { createClient, createGateway } from "../../pages/plugins/plugins-page.test-support.ts";
import { createSkill } from "../../pages/skills/view.test-support.ts";
import { registeredSkillDependencies } from "../skills/dependency-plan.ts";
import {
  readPluginDependencies,
  pluginDependencyOperations,
  mergePluginDependencies,
  pluginDependencyRow,
  type PluginDependency,
} from "./dependencies.ts";

registerPluginManagementEnglish();
const source = {
  source: "catalog",
  catalogId: "ch_fixture",
  version: "1.0.0",
  skillName: "mail",
} as const;
const row: PluginDependency = {
  id: "cli",
  name: "Example CLI",
  bins: ["example"],
  installed: false,
  source,
  digest: "a".repeat(64),
  installId: "node",
};

it("blocks conflicting runtime identities across batch roots before any installation", async () => {
  const rows = mergePluginDependencies(
    ["@alpha/storage", "@beta/storage"].map((ref) =>
      pluginDependencyRow({
        id: "storage",
        ref,
        version: "1.0.0",
        name: "Storage",
        installed: false,
      }),
    ),
  );
  expect(rows.some((dependency) => dependency.kind === "blocked")).toBe(true);
  const { client, request } = createClient(async () => ({ ok: true, message: "Installed" }));
  const { gateway } = createGateway(client);
  const install = vi.fn(async () => ({}));
  expect(
    await pluginDependencyOperations(gateway).run("conflicting-roots", rows, undefined, install),
  ).toBe(false);
  expect(install).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("shares CLI row selection while preserving native skill targets, bin order, and missing installers", () => {
  const skill = createSkill({
    name: "fixture",
    skillKey: "fixture",
    missing: {
      bins: ["second", "first", "manual"],
      anyBins: ["other", "choice"],
      env: [],
      config: [],
      os: [],
    },
    install: [
      { id: "both", kind: "node", label: "Both", bins: ["first", "second"] },
      { id: "duplicate", kind: "node", label: "Duplicate", bins: ["first"] },
      { id: "choice", kind: "node", label: "Choice", bins: ["choice"] },
    ],
  });
  expect(registeredSkillDependencies(skill)).toMatchObject([
    {
      kind: "skill-cli",
      id: JSON.stringify(["fixture", "both"]),
      skillName: "fixture",
      installId: "both",
      bins: ["first", "second"],
    },
    { kind: "skill-cli", installId: "choice", bins: ["choice"] },
    { kind: "blocked", id: "missing:manual", bins: ["manual"], blocked: expect.any(String) },
  ]);
});

it("shows installed binaries and blocks missing binaries without a declared installer", async () => {
  const { client } = createClient(async () => ({
    name: "mail",
    rootPath: "skills/mail",
    entryPath: "SKILL.md",
    inventoryComplete: true,
    files: [],
    directories: [],
    dependencies: {
      digest: row.digest,
      binaries: [
        { name: "node", installed: true },
        { name: "example", installed: false },
      ],
      installers: [],
    },
  }));
  const rows = await readPluginDependencies(
    client,
    source.catalogId,
    source.version,
    [{ name: source.skillName }],
    new AbortController().signal,
  );
  expect(rows).toEqual([
    expect.objectContaining({ bins: ["node"], installed: true, blocked: undefined }),
    expect.objectContaining({ bins: ["example"], installed: false, blocked: expect.any(String) }),
  ]);
});

it("serializes dependency installation, shares repeated clicks, and retains completed items on failure", async () => {
  const first = Promise.withResolvers<{ ok: boolean; message: string }>();
  const { client, request } = createClient(async () => ({ ok: true, message: "Installed" }));
  request.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("CLI install failed"));
  const { gateway } = createGateway(client);
  const owner = pluginDependencyOperations(gateway);
  const notify = vi.fn();
  const stop = owner.subscribe(notify);
  const rows = [row, { ...row, id: "second", installId: "second" }];
  const pending = owner.run("fixture", rows, "research");
  expect(owner.run("fixture", rows, "research")).toBe(pending);
  expect(request).toHaveBeenCalledExactlyOnceWith("skills.install", {
    source: "plugin",
    plugin: source,
    installId: "node",
    digest: row.digest,
    agentId: "research",
  });
  first.resolve({ ok: true, message: "Installed" });
  expect(await pending).toBe(false);
  expect(owner.progress.get("fixture")).toMatchObject({
    running: false,
    error: "CLI install failed",
    completed: new Set(["cli"]),
  });
  expect(notify).toHaveBeenCalled();
  expect(await owner.run("fixture", rows, "research")).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2]?.[1]).toMatchObject({ installId: "second" });
  expect(await owner.run("fixture", rows, "research")).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
  stop();
});

it("does not install present binaries or continue after the connection changes", async () => {
  const first = Promise.withResolvers<{ ok: boolean; message: string }>();
  const { client, request } = createClient(async () => first.promise);
  const harness = createGateway(client);
  const owner = pluginDependencyOperations(harness.gateway);
  const pending = owner.run("fixture", [
    { ...row, installed: true },
    { ...row, id: "second" },
    { ...row, id: "third" },
  ]);
  harness.emit(client, false);
  first.resolve({ ok: true, message: "Installed" });
  expect(await pending).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  expect(owner.progress.size).toBe(0);
});

it("compares verified runtime claims across different package-level rows", () => {
  const rows = mergePluginDependencies([
    pluginDependencyRow({
      id: "pack",
      ref: "@alpha/pack",
      version: "1.0.0",
      name: "Pack",
      installed: false,
      runtimeIds: ["pack/storage"],
    }),
    pluginDependencyRow({
      id: "pack/storage",
      ref: "@beta/storage",
      version: "1.0.0",
      name: "Storage",
      installed: false,
    }),
  ]);
  expect(rows.some((dependency) => dependency.kind === "blocked")).toBe(true);
});

it("reads installed skills by runtime entry but installs by package owner", async () => {
  const { client, request } = createClient(async () => ({
    name: "mail",
    rootPath: "skills/mail",
    entryPath: "SKILL.md",
    inventoryComplete: true,
    files: [],
    directories: [],
    dependencies: { digest: row.digest, binaries: [], installers: [] },
  }));
  const rows = await readPluginDependencies(
    client,
    source.catalogId,
    source.version,
    [],
    new AbortController().signal,
    {
      blockers: [],
      plugins: [
        {
          id: "pack",
          ref: "@example/pack",
          version: "1.0.0",
          name: "Pack",
          installed: true,
          enabled: true,
          installedPluginId: "pack/storage",
          runtimeIds: ["pack/storage", "pack/search"],
          skills: [{ name: "mail" }],
          path: ["root", "pack/storage"],
        },
      ],
    },
  );
  expect(request).toHaveBeenCalledWith(
    "plugins.skills.read",
    expect.objectContaining({ source: "installed", pluginId: "pack/storage" }),
    expect.anything(),
  );
  expect(rows).toMatchObject([{ kind: "plugin", request: { expectedPluginId: "pack" } }]);
});
