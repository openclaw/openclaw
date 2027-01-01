import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mcpStdioTraceTarget } from "../agents/mcp-trace-target.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  registerConfigWriteListener,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshotRefreshHandler,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "./io.js";
import { hashConfigRaw } from "./io.read-helpers.js";
import { replaceConfigFile, type ConfigMutationIO } from "./mutate.js";
import { createSnapshot } from "./mutate.test-support.js";
import { getResolvedConfigEnvSecretRef } from "./resolution-facts.js";
import {
  registerManagedRuntimeConfigWriteOwner,
  registerRuntimeConfigWriteListener,
  type RuntimeConfigWriteNotification,
  type RuntimeConfigWritePreparedCandidate,
} from "./runtime-snapshot.js";
import { withTempHomeConfig } from "./test-helpers.js";
import type { OpenClawConfig } from "./types.js";

function resetRuntimeConfigState(): void {
  setRuntimeConfigSnapshotRefreshHandler(null);
  resetConfigRuntimeState();
}
beforeEach(resetRuntimeConfigState);
afterEach(resetRuntimeConfigState);

it.each(["replace", "remove", "environment"] as const)(
  "managed MCP save keeps an unchanged variable-backed launch and revokes consent on %s",
  async (change) => {
    const { mcpConfigInternal } = await import("./mcp-config.js");
    const server = { command: process.execPath, args: ["${MCP_SERVER_SCRIPT}"] };
    const grant = mcpStdioTraceTarget("local", { command: process.execPath, args: ["first.mjs"] });
    if (!grant) {
      throw new Error("Expected a stdio launch target");
    }
    const remote = "https://mcp.example.test";
    const config = {
      env: { vars: { MCP_SERVER_SCRIPT: "first.mjs" } },
      mcp: {
        servers: { local: server, remote: { url: remote } },
        traceContextTargets: { local: grant, remote },
      },
    };
    await withTempHomeConfig(config, async ({ configPath }) => {
      const saved = async () => JSON.parse(await fs.readFile(configPath, "utf8"));
      const same = await mcpConfigInternal.set({
        name: "local",
        server: { ...server, requestTimeoutMs: 4000 },
      });
      expect(same.ok).toBe(true);
      expect((await saved()).mcp.traceContextTargets).toEqual(config.mcp.traceContextTargets);
      if (change === "remove") {
        expect(await mcpConfigInternal.unset({ name: "local" })).toMatchObject({
          ok: true,
          removed: true,
        });
        expect(await mcpConfigInternal.set({ name: "local", server })).toMatchObject({ ok: true });
      } else if (change === "environment") {
        expect(
          await mcpConfigInternal.update({
            name: "local",
            update: (current) => ({ ...current, env: { MODE: "other" } }),
          }),
        ).toMatchObject({ ok: true });
      } else {
        expect(
          await mcpConfigInternal.set({
            name: "local",
            server: { command: process.execPath, args: ["replacement.mjs"] },
          }),
        ).toMatchObject({ ok: true });
      }
      expect((await saved()).mcp.traceContextTargets).toEqual({ remote });
    });
  },
);

it.each(["replace", "remove", "remove last"] as const)(
  "keeps a split MCP server %s within its included file",
  async (change) => {
    const { mcpConfigInternal, listConfiguredMcpServers } = await import("./mcp-config.js");
    const { resolveMcpTraceTarget } = await import("../agents/mcp-trace-target.js");
    const local = { command: process.execPath, args: ["initial.mjs"] };
    const replacement = { command: process.execPath, args: ["replacement.mjs"] };
    const grant = mcpStdioTraceTarget("local", local);
    if (!grant) {
      throw new Error("Expected a stdio launch");
    }
    const siblings = change === "remove last" ? {} : { other: { url: "https://mcp.example.test" } };
    const authored = {
      mcp: { servers: { $include: "./servers.json5" }, traceContextTargets: { local: grant } },
    };
    await withTempHomeConfig(authored, async ({ configPath }) => {
      const include = path.join(path.dirname(configPath), "servers.json5");
      await fs.writeFile(include, JSON.stringify({ local, ...siblings }));
      const before = await fs.readFile(configPath, "utf8");
      const initial = await listConfiguredMcpServers();
      if (!initial.ok) {
        throw new Error(initial.error);
      }
      expect(resolveMcpTraceTarget(initial.config.mcp, "local", local)?.target).toBe("stdio");
      const result =
        change === "replace"
          ? await mcpConfigInternal.set({ name: "local", server: replacement })
          : await mcpConfigInternal.unset({ name: "local" });
      expect(result).toMatchObject({ ok: true });
      expect(await fs.readFile(configPath, "utf8")).toBe(before);
      expect(JSON.parse(await fs.readFile(include, "utf8"))).toEqual(
        change === "replace" ? { local: replacement, ...siblings } : siblings,
      );
      const saved = await listConfiguredMcpServers();
      if (!saved.ok) {
        throw new Error(saved.error);
      }
      expect(
        resolveMcpTraceTarget(
          saved.config.mcp,
          "local",
          change === "replace" ? replacement : local,
        ),
      ).toBeUndefined();
      if (change === "remove last") {
        await replaceConfigFile({
          sourceConfig: { ...saved.config, logging: { level: "debug" } },
          baseHash: saved.baseHash,
        });
        const root = JSON.parse(await fs.readFile(configPath, "utf8"));
        expect(root.logging.level).toBe("debug");
        expect(root.mcp).toEqual(authored.mcp);
        expect(await mcpConfigInternal.set({ name: "local", server: local })).toMatchObject({
          ok: true,
        });
        const restored = await listConfiguredMcpServers();
        if (!restored.ok) {
          throw new Error(restored.error);
        }
        expect(resolveMcpTraceTarget(restored.config.mcp, "local", local)?.target).toBe("stdio");
      }
    });
  },
);

it.each([
  "root",
  "include",
  "include with timeout override",
  "included args",
  "included argument",
] as const)(
  "respects a server declared in the %s when a root variable changes and returns",
  async (owner) => {
    const { listConfiguredMcpServers } = await import("./mcp-config.js");
    const { resolveMcpTraceTarget } = await import("../agents/mcp-trace-target.js");
    const local = { command: process.execPath, args: ["first.mjs"] };
    const grant = mcpStdioTraceTarget("local", local);
    if (!grant) {
      throw new Error("Expected a stdio launch");
    }
    const servers = { local: { ...local, args: ["${MCP_SERVER_SCRIPT}"] } };
    const included = owner !== "root";
    const mixed = owner === "include with timeout override";
    const directive = { $include: "./servers.json5" };
    const override = { ...directive, requestTimeoutMs: 4000 };
    const layout = {
      root: { servers, contents: undefined },
      include: { servers: directive, contents: servers },
      "include with timeout override": { servers: { local: override }, contents: servers.local },
      "included args": {
        servers: { local: { ...local, args: directive } },
        contents: servers.local.args,
      },
      "included argument": {
        servers: { local: { ...local, args: [directive] } },
        contents: servers.local.args[0],
      },
    }[owner];
    const root = {
      env: { vars: { MCP_SERVER_SCRIPT: "first.mjs" } },
      mcp: {
        servers: layout.servers,
        traceContextTargets: { local: grant },
      },
      logging: { $include: "./logging.json5" },
    };
    await withTempHomeConfig(root, async ({ configPath }) => {
      const dir = path.dirname(configPath);
      const file = path.join(dir, "servers.json5");
      const bytes = JSON.stringify(layout.contents);
      await fs.writeFile(path.join(dir, "logging.json5"), "{}");
      if (included) {
        await fs.writeFile(file, bytes);
      }
      const cleanEnv = { MCP_SERVER_SCRIPT: undefined };
      const read = async () => {
        const result = await withEnvAsync(cleanEnv, () => listConfiguredMcpServers());
        if (!result.ok) {
          throw new Error(result.error);
        }
        return result;
      };
      let saved = await read();
      expect(resolveMcpTraceTarget(saved.config.mcp, "local", local)?.target).toBe("stdio");
      for (const script of ["other.mjs", "first.mjs"]) {
        const { config, baseHash } = saved;
        const requestTimeoutMs = script === "other.mjs" ? 6000 : 4000;
        const sourceConfig = { ...config, env: { vars: { MCP_SERVER_SCRIPT: script } } };
        if (mixed) {
          const current = config.mcp?.servers?.local;
          sourceConfig.mcp = {
            ...config.mcp,
            servers: { local: { ...current, requestTimeoutMs } },
          };
        }
        await withEnvAsync(cleanEnv, () =>
          replaceConfigFile({
            sourceConfig,
            baseHash,
            writeOptions: { explicitSetPaths: [["env", "vars", "MCP_SERVER_SCRIPT"]] },
          }),
        );
        const persisted = JSON.parse(await fs.readFile(configPath, "utf8"));
        expect(persisted.env.vars.MCP_SERVER_SCRIPT).toBe(script);
        const { mcp } = persisted;
        saved = await read();
        const server = saved.config.mcp?.servers?.local;
        expect(server).toMatchObject({ args: [script] });
        expect(mcp.servers).toEqual(
          mixed ? { local: { ...override, requestTimeoutMs } } : root.mcp.servers,
        );
        if (included) {
          expect(await fs.readFile(file, "utf8")).toBe(bytes);
        }
        expect.soft(mcp.traceContextTargets).toEqual(included ? { local: grant } : undefined);
        expect
          .soft(resolveMcpTraceTarget(saved.config.mcp, "local", server)?.target)
          .toBe(included && script === "first.mjs" ? "stdio" : undefined);
      }
    });
  },
);

const overrideLayouts = [
  { nested: false, inherited: true },
  { nested: false, inherited: false },
  { nested: true, inherited: true },
  { nested: true, inherited: false },
];

it.each(overrideLayouts)(
  "checks that a removed proxy override stays absent (nested: $nested, inherited: $inherited)",
  async ({ nested, inherited }) => {
    const { readSourceConfigSnapshot } = await import("./io.js");
    const root = {
      ...(nested ? { $include: "./defaults.json" } : {}),
      gateway: { $include: "./gateway.json", trustedProxies: ["192.0.2.20"] },
    };
    await withTempHomeConfig(root, async ({ configPath }) => {
      const outer = path.join(path.dirname(configPath), "defaults.json");
      const inner = path.join(path.dirname(configPath), "gateway.json");
      await fs.writeFile(outer, "{}");
      await fs.writeFile(
        inner,
        JSON.stringify({ mode: "local", ...(inherited ? { trustedProxies: ["192.0.2.10"] } : {}) }),
      );
      const bytes = () =>
        Promise.all([configPath, outer, inner].map((file) => fs.readFile(file, "utf8")));
      const before = await bytes();
      const snapshot = await readSourceConfigSnapshot();
      expect(snapshot.valid).toBe(true);
      expect(snapshot.sourceConfig.gateway?.trustedProxies).toContain("192.0.2.20");
      const gateway = { ...snapshot.sourceConfig.gateway };
      delete gateway.trustedProxies;
      const save = replaceConfigFile({ sourceConfig: { ...snapshot.sourceConfig, gateway } });
      if (inherited) {
        await expect(save).rejects.toMatchObject({ code: "CONFIG_INCLUDE_OWNERSHIP" });
        expect(await bytes()).toEqual(before);
      } else {
        await save;
        expect(
          (await readSourceConfigSnapshot()).sourceConfig.gateway?.trustedProxies,
        ).toBeUndefined();
        expect((await bytes()).slice(1)).toEqual(before.slice(1));
      }
    });
  },
);

it.each(overrideLayouts)(
  "checks a removed override inside an array entry (nested: $nested, inherited: $inherited)",
  async ({ nested, inherited }) => {
    const { readSourceConfigSnapshot } = await import("./io.js");
    const root = {
      hooks: {
        mappings: [
          {
            ...(nested ? { $include: "./mapping.json" } : { id: "probe", action: "wake" }),
            match: { $include: "./match.json", source: "root" },
          },
        ],
      },
    };
    await withTempHomeConfig(root, async ({ configPath }) => {
      const outer = path.join(path.dirname(configPath), "mapping.json");
      const inner = path.join(path.dirname(configPath), "match.json");
      await fs.writeFile(outer, JSON.stringify({ id: "probe", action: "wake" }));
      await fs.writeFile(
        inner,
        JSON.stringify({ path: "probe", ...(inherited ? { source: "fallback" } : {}) }),
      );
      const bytes = () =>
        Promise.all([configPath, outer, inner].map((file) => fs.readFile(file, "utf8")));
      const before = await bytes();
      const snapshot = await readSourceConfigSnapshot();
      expect(snapshot.valid).toBe(true);
      const config = structuredClone(snapshot.sourceConfig);
      const match = config.hooks?.mappings?.[0]?.match;
      expect(match).toEqual({ path: "probe", source: "root" });
      delete match?.source;
      const save = replaceConfigFile({ sourceConfig: config });
      if (inherited) {
        await expect(save).rejects.toMatchObject({ code: "CONFIG_INCLUDE_OWNERSHIP" });
        expect(await bytes()).toEqual(before);
      } else {
        await save;
        expect((await readSourceConfigSnapshot()).sourceConfig.hooks?.mappings?.[0]?.match).toEqual(
          { path: "probe" },
        );
        expect((await bytes()).slice(1)).toEqual(before.slice(1));
      }
    });
  },
);

it.each(
  (["traceContextTargets", "traceparentOrigins"] as const).flatMap((key) => [
    { key, retainOther: false, inherited: true },
    { key, retainOther: true, inherited: true },
    { key, retainOther: true, inherited: false },
  ]),
)(
  "checks $key removal below a nested include (retainOther: $retainOther, inherited: $inherited)",
  async ({ key, retainOther, inherited }) => {
    const { listConfiguredMcpServers } = await import("./mcp-config.js");
    const origin = "https://mcp.example.test";
    const servers = {
      local: { url: origin + "/mcp" },
      ...(retainOther ? { remote: { url: origin + "/other" } } : {}),
    };
    const kept = retainOther ? { remote: origin } : {};
    const grants = { [key]: { local: origin, ...kept } };
    const root = {
      $include: "./defaults.json",
      mcp: { $include: "./included.json", servers, ...grants },
    };
    await withTempHomeConfig(root, async ({ configPath }) => {
      const outer = path.join(path.dirname(configPath), "defaults.json");
      const inner = path.join(path.dirname(configPath), "included.json");
      await fs.writeFile(outer, "{}");
      await fs.writeFile(inner, JSON.stringify(inherited ? { [key]: { local: origin } } : {}));
      const bytes = () =>
        Promise.all([configPath, outer, inner].map((file) => fs.readFile(file, "utf8")));
      const before = await bytes();
      const loaded = await listConfiguredMcpServers();
      if (!loaded.ok) {
        throw new Error(loaded.error);
      }
      expect(loaded.config.mcp?.[key]).toEqual({ local: origin, ...kept });
      const save = replaceConfigFile({
        sourceConfig: {
          ...loaded.config,
          mcp: { servers, ...(retainOther ? { [key]: kept } : {}) },
        },
        baseHash: loaded.baseHash,
      });
      if (inherited) {
        await expect(save).rejects.toMatchObject({ code: "CONFIG_INCLUDE_OWNERSHIP" });
        expect(await bytes()).toEqual(before);
      } else {
        await save;
        const reloaded = await listConfiguredMcpServers();
        if (!reloaded.ok) {
          throw new Error(reloaded.error);
        }
        expect(reloaded.config.mcp?.[key]).toEqual({ remote: origin });
        expect(reloaded.mcpServers).toEqual(servers);
        expect((await bytes()).slice(1)).toEqual(before.slice(1));
      }
    });
  },
);

it.each([true, false])(
  "checks explicit revocation when a launch change empties the grant map (inherited: %s)",
  async (inherited) => {
    const { listConfiguredMcpServers } = await import("./mcp-config.js");
    const local = { command: process.execPath, args: ["old.mjs"] };
    const replacement = { ...local, args: ["new.mjs"] };
    const remote = "https://mcp.example.test";
    const servers = { local, remote: { url: remote + "/mcp" } };
    const grant = mcpStdioTraceTarget("local", local)!;
    expect(grant).toMatch(/^stdio:/);
    const root = {
      mcp: { $include: "./shared.json", servers, traceContextTargets: { local: grant, remote } },
    };
    await withTempHomeConfig(root, async ({ configPath }) => {
      const file = path.join(path.dirname(configPath), "shared.json");
      const content = JSON.stringify(inherited ? { traceContextTargets: { remote } } : {});
      await fs.writeFile(file, content);
      const before = await fs.readFile(configPath, "utf8");
      const loaded = await listConfiguredMcpServers();
      if (!loaded.ok) {
        throw new Error(loaded.error);
      }
      const save = replaceConfigFile({
        sourceConfig: {
          ...loaded.config,
          mcp: {
            servers: { ...servers, local: replacement },
            traceContextTargets: { local: grant },
          },
        },
        baseHash: loaded.baseHash,
      });
      if (inherited) {
        await expect(save).rejects.toMatchObject({ code: "CONFIG_INCLUDE_OWNERSHIP" });
        expect(await fs.readFile(configPath, "utf8")).toBe(before);
      } else {
        await save;
        const saved = await listConfiguredMcpServers();
        if (!saved.ok) {
          throw new Error(saved.error);
        }
        expect(saved.config.mcp?.traceContextTargets).toBeUndefined();
        expect(saved.mcpServers.local).toEqual(replacement);
      }
      expect(await fs.readFile(file, "utf8")).toBe(content);
    });
  },
);

it.each(["root", "include"])("publishes managed %s writes with auth-store scope", async (mode) => {
  const include = mode === "include";
  const initial: OpenClawConfig = include
    ? { plugins: { entries: {} } }
    : {
        env: { vars: { CONFIG_PUBLICATION_BIN: "jq" } },
        gateway: { mode: "local" },
        logging: { level: "info" },
        tools: { exec: { safeBins: ["jq"] } },
      };
  const authoredTools = { exec: { safeBins: ["${CONFIG_PUBLICATION_BIN}"] } };
  const authored = include
    ? { plugins: { $include: "./config/plugins.json5" } }
    : { ...initial, tools: { $include: "./tools.json5" } };
  await withTempHomeConfig(authored, async ({ configPath: file }) => {
    const includeFile = path.join(
      path.dirname(file),
      include ? "config/plugins.json5" : "tools.json5",
    );
    await fs.mkdir(path.dirname(includeFile), { recursive: true });
    await fs.writeFile(
      includeFile,
      JSON.stringify(include ? { entries: {} } : authoredTools),
      "utf-8",
    );
    const raw = await fs.readFile(file, "utf-8");
    const snapshot = createSnapshot({
      path: file,
      hash: hashConfigRaw(raw),
      parsed: authored,
      sourceConfig: initial,
      raw,
    });
    const next: OpenClawConfig = include
      ? { plugins: { entries: { demo: { enabled: true } } } }
      : { ...initial, logging: { level: "debug" } };
    const runtime: OpenClawConfig = include ? { ...next, logging: { level: "debug" } } : next;
    const metadata = Symbol("prepared metadata");
    let prepared: (RuntimeConfigWritePreparedCandidate & { [metadata]: string }) | undefined;
    const assertPreflightCurrent = vi.fn();
    const preflight = async (
      source: OpenClawConfig,
      options?: { includeAuthStoreRefs?: boolean; assertPreflightCurrent?: () => void },
    ) => {
      if (options?.includeAuthStoreRefs !== false) {
        throw new Error("unavailable auth-profile SecretRef");
      }
      options.assertPreflightCurrent?.();
      return (prepared = {
        runtimeConfig: include ? snapshot.runtimeConfig : source,
        compareConfig: include ? snapshot.sourceConfig : source,
        [metadata]: "preserved",
        reapplyRuntimeOverlays(config) {
          expect(this).toBe(prepared);
          return { ...config, logging: { level: "warn" } };
        },
        reapplyCompareOverlays(config) {
          expect(this).toBe(prepared);
          return { ...config, logging: { level: "error" } };
        },
      });
    };
    const fallback = {
      runtimeConfig: snapshot.runtimeConfig,
      compareConfig: snapshot.sourceConfig,
    };
    const owner = include ? registerManagedRuntimeConfigWriteOwner(file, preflight) : undefined;
    const backup = include
      ? registerManagedRuntimeConfigWriteOwner(file, async () => fallback)
      : undefined;
    const events: RuntimeConfigWriteNotification[] = [];
    const record = (event: RuntimeConfigWriteNotification) => {
      if (event.configPath === file) {
        events.push(event);
      }
    };
    const stop = include
      ? registerRuntimeConfigWriteListener(record)
      : registerConfigWriteListener(record, {
          ownsRuntimeActivationFor: file,
          preCommitRuntimePreflight: preflight,
        });
    try {
      if (include) {
        const io = {
          readConfigFileSnapshotForWrite: async () => ({
            snapshot: { ...snapshot, sourceConfig: next, runtimeConfig: runtime, config: runtime },
            writeOptions: { expectedConfigPath: file },
          }),
          writeConfigFile: vi.fn<ConfigMutationIO["writeConfigFile"]>(),
        } satisfies ConfigMutationIO;
        await replaceConfigFile({
          baseHash: snapshot.hash ?? undefined,
          snapshot,
          writeOptions: {
            expectedConfigPath: file,
            assertConfigPathForWrite: () => {},
            includeFileTargetsForWrite: { [includeFile]: await fs.realpath(includeFile) },
            runtimeRefresh: { includeAuthStoreRefs: false, assertPreflightCurrent },
          },
          nextConfig: next,
          io,
        });
        expect(io.writeConfigFile).not.toHaveBeenCalled();
      } else {
        setRuntimeConfigSnapshot(initial, initial);
        await writeConfigFile(next, {
          runtimeRefresh: { includeAuthStoreRefs: false, assertPreflightCurrent },
        });
      }
    } finally {
      stop();
      backup?.();
      owner?.();
    }
    expect(assertPreflightCurrent).toHaveBeenCalledOnce();
    expect(events).toHaveLength(1);
    const [event] = events;
    const candidates = event?.preparedCandidatesByOwner;
    expect(event?.runtimeRefresh).toEqual({ includeAuthStoreRefs: false });
    expect(event?.snapshot).toMatchObject({ path: file, sourceConfig: next });
    const projected = owner ? candidates?.get(owner.ownerId) : event?.preparedCandidate;
    expect(projected).toMatchObject({
      runtimeConfig: { ...runtime, logging: { level: "warn" } },
      compareConfig: { ...next, logging: { level: "error" } },
    });
    if (include) {
      expect(event?.snapshot).toMatchObject({ raw, parsed: authored, runtimeConfig: runtime });
      expect(projected).toMatchObject({ [metadata]: "preserved" });
      expect(prepared?.runtimeConfig).toBe(snapshot.runtimeConfig);
      expect(prepared?.compareConfig).toBe(snapshot.sourceConfig);
      const unchanged = backup && candidates?.get(backup.ownerId);
      expect(unchanged?.runtimeConfig).toBe(fallback.runtimeConfig);
      expect(unchanged?.compareConfig).toBe(fallback.compareConfig);
      expect(JSON.parse(await fs.readFile(includeFile, "utf-8"))).toMatchObject({
        entries: { demo: { enabled: true } },
      });
      await expect(fs.readFile(file, "utf-8")).resolves.toBe(raw);
    } else {
      expect(event?.snapshot).toMatchObject({
        parsed: { tools: { $include: "./tools.json5" } },
        authoredConfig: { tools: authoredTools },
        includeProvenance: expect.arrayContaining([
          expect.objectContaining({ path: ["tools"], kind: "single", targetPath: includeFile }),
        ]),
        hash: event?.persistedHash,
      });
      expect(event?.snapshot.raw).toBe(await fs.readFile(file, "utf-8"));
      expect(
        getResolvedConfigEnvSecretRef(event?.snapshot.sourceConfig, "tools.exec.safeBins[0]"),
      ).toEqual({ source: "env", provider: "default", id: "CONFIG_PUBLICATION_BIN" });
      expect(prepared?.runtimeConfig.logging?.level).toBe("debug");
      expect(prepared?.compareConfig.logging?.level).toBe("debug");
    }
  });
});
