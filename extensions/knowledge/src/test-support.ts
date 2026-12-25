import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createFixtureLifetime } from "openclaw/plugin-sdk/test-env";
import { afterEach } from "vitest";
import { featurePrincipal, pinPrincipal, type Partition, type VaultAccess } from "./access.js";
import { sdkUrls } from "./storage-client.js";
import { StoreRegistry } from "./store-registry.js";

type Cleanup = () => unknown;

const lifetime = createFixtureLifetime();
const pendingCleanups: Cleanup[] = [];

export function afterTest(cleanup: Cleanup): void {
  pendingCleanups.push(cleanup);
}

export function stopAtTestEnd(service: { stop?: () => unknown }): void {
  afterTest(() => service.stop?.());
}

async function closeTestResources() {
  const failures: unknown[] = [];
  for (const cleanup of pendingCleanups.splice(0)) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    throw failures[0];
  }
}

export function useTestTempDirs() {
  afterEach(async () => {
    if (pendingCleanups.length) {
      void lifetime.verifyCleanup(closeTestResources);
    }
    await lifetime.cleanup();
  });
  return { make: lifetime.createTempDir };
}

export type TestStoreConfig = {
  root: string;
  statePath: string;
  vaultId: string;
  publicationId: string;
  writesEnabled: boolean;
  operatorRead?: boolean;
};

export async function createVault(
  base: string,
  { name = "vault", writesEnabled = true }: { name?: string; writesEnabled?: boolean } = {},
) {
  const root = path.join(base, name);
  await mkdir(path.join(root, "private"), { recursive: true });
  const manifest = {
    format: "knowledge-vault-v2",
    vaultId: randomUUID(),
    generation: 0,
    publicationId: randomUUID(),
  };
  await writeFile(path.join(root, "vault.json"), JSON.stringify(manifest));
  const config: TestStoreConfig = {
    root,
    statePath: path.join(base, `${name}.sqlite`),
    vaultId: manifest.vaultId,
    publicationId: manifest.publicationId,
    writesEnabled,
  };
  return { root, manifest, config };
}

export function adopt(
  stateRoot: string,
  binding: string,
  config: Pick<TestStoreConfig, "vaultId" | "publicationId" | "root" | "statePath">,
  label?: string,
): void {
  const registry = new StoreRegistry(stateRoot);
  try {
    registry.adopt(
      binding,
      {
        vaultId: config.vaultId,
        publicationId: config.publicationId,
        root: config.root,
        statePath: config.statePath,
      },
      label,
    );
  } finally {
    registry.close();
  }
}

export type HostApiOptions = {
  agents?: string[];
  stores?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  lag?: boolean;
  extra?: Record<string, unknown>;
  binding?: string;
  name?: string;
  writesEnabled?: boolean;
};

type HostConfig = {
  agents: { list: { id: string; default?: boolean }[] };
  plugins: { entries: { knowledge: { config: Record<string, unknown> } } };
};

export function hostApi(
  base: string,
  { agents = ["main"], stores = {}, policy = {}, lag = false, extra = {} }: HostApiOptions = {},
) {
  const stateDir = path.join(base, "state");
  const host: { config: HostConfig; pending?: HostConfig } = {
    config: {
      agents: { list: agents.map((id, i) => ({ id, ...(i === 0 ? { default: true } : {}) })) },
      plugins: { entries: { knowledge: { config: { ...policy, stores } } } },
    },
  };
  const writes: HostConfig[] = [];
  const api = {
    id: "knowledge",
    runtimeSource: fileURLToPath(new URL("../index.ts", import.meta.url)),
    pluginConfig: { ...policy },
    registerService: stopAtTestEnd,
    runtime: {
      state: { resolveStateDir: () => stateDir },
      agent: {
        resolveAgentIdentity: (_cfg: unknown, id: string) => ({
          name: id[0]!.toUpperCase() + id.slice(1),
        }),
      },
      config: {
        current: () => host.config,
        async mutateConfigFile({
          mutate,
          writeOptions,
        }: {
          mutate: (draft: HostConfig, context: unknown) => unknown;
          writeOptions?: { assertCurrent?: () => void };
        }) {
          const draft = structuredClone(host.pending ?? host.config);
          await mutate(draft, { snapshot: {}, previousHash: null });
          writeOptions?.assertCurrent?.();
          writes.push(draft);
          if (lag) {
            host.pending = draft;
          } else {
            host.config = draft;
          }
          return { nextConfig: draft, persistedHash: String(writes.length) };
        },
      },
    },
    ...extra,
  } as unknown as OpenClawPluginApi;
  return {
    api,
    host,
    writes,
    stateDir,
    stateRoot: path.join(stateDir, "knowledge"),
    publish() {
      if (host.pending) {
        host.config = host.pending;
        host.pending = undefined;
      }
    },
  };
}

export const sessionActions = (register: (action: any) => unknown = () => {}) => ({
  session: { controls: { registerSessionAction: register } },
});

export type TestAudience = { kind: string; agentId?: string; [key: string]: unknown };

export const toolContext = (
  api: OpenClawPluginApi,
  agentId = "main",
  audience: TestAudience = { kind: "owner-private", agentId },
): any => ({
  source: "tool" as const,
  api,
  tool: {
    agentId,
    memoryAudience: audience,
    assertInvocationCurrent() {},
    assertMemoryAudienceCurrent() {},
  },
});

export function withUserMessage(context: ReturnType<typeof toolContext>, message: string) {
  return {
    ...context,
    tool: {
      ...context.tool,
      resolveUserMessageExcerpt: (excerpt: string) =>
        message.includes(excerpt) ? excerpt : undefined,
    },
  };
}

export const operatorContext = (
  api: OpenClawPluginApi,
  scopes = ["operator.write"],
  assertCurrent = () => {},
): any => ({
  source: "session-action" as const,
  api,
  action: { client: { connId: "test", scopes, assertCurrent } },
});

export function accessFor(context: unknown, write = false, operatorAgent = "main"): VaultAccess {
  const pinned = pinPrincipal(
    featurePrincipal(
      context as Parameters<typeof featurePrincipal>[0],
      true,
      write,
      operatorAgent,
      () => undefined,
    ),
  );
  return { ...pinned.principal, assertCurrent: () => pinned.assertSame() };
}

export const plainAccess = (
  scope: Partition = { visibility: "private" },
  agentId = "main",
): VaultAccess => ({ scope, agentId, assertCurrent() {} });

export async function storeFixture(base: string, options: HostApiOptions = {}) {
  const vault = await createVault(base, options);
  const host = hostApi(base, options);
  adopt(host.stateRoot, options.binding ?? "agent:main", vault.config);
  return { ...vault, ...host };
}

export function apiFor(base: string, config: TestStoreConfig, options: HostApiOptions = {}) {
  const host = hostApi(base, {
    ...options,
    policy: {
      operatorRead: config.operatorRead ?? true,
      writesEnabled: config.writesEnabled ?? false,
      ...options.policy,
    },
  });
  adopt(host.stateRoot, options.binding ?? "agent:main", config);
  return host.api;
}

export const sourceModule = (name: string) => new URL(`./${name}.ts`, import.meta.url).href;

export function childEvalArgs(source: string): string[] {
  const loader: string[] = [];
  process.execArgv.forEach((arg, i) => {
    const value = process.execArgv[i + 1] ?? "";
    if (arg === "--conditions") {
      loader.push(arg, value);
    } else if (arg === "--import" && value.includes("/tsx/")) {
      loader.push(arg, value);
    }
  });
  const hooks = `import nodeModule from "node:module";
    const sdk = ${JSON.stringify(sdkUrls())};
    nodeModule.registerHooks({ resolve(specifier, context, next) {
      const url = sdk[specifier];
      return url ? { url, shortCircuit: true } : next(specifier, context);
    } });`;
  return [...loader, "--input-type=module", "--eval", `${hooks}\n${source}`];
}

export function defaultOrder(left: unknown, right: unknown): number {
  const a = String(left),
    b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function jsonRoundTrip<T>(value: T): T {
  const text = JSON.stringify(value);
  return JSON.parse(text) as T;
}
