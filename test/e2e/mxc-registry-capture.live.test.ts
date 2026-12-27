import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { getSandboxBackendFactory } from "../../src/agents/sandbox/backend.js";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import { readConfigFileSnapshot } from "../../src/config/io.js";
import { createPluginCache } from "../../src/plugins/plugin-cache.js";
import { ensurePluginRegistryLoaded } from "../../src/plugins/runtime/runtime-registry-loader.js";
import { buildFakeProvider } from "../helpers/fake-model-transports.js";
import { closeHttpServer, listenLoopback } from "../helpers/gateway-integration-fixtures.js";
import {
  withMxcFixtureGateway,
  writeMxcFixtureConfig,
} from "./mxc-autoreview-gateway.test-support.js";
import { installMxcCandidate } from "./mxc-autoreview-install.test-support.js";
import {
  inspectFixtureCaptureRoots,
  observeFixtureClaimOwnership,
} from "./mxc-capture-owner.test-support.js";

const enabled = parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC_REGISTRY_CAPTURE) === true;
const journals = new Set<string>();
let observer: ReturnType<typeof observeFixtureClaimOwnership>;
let cache: ReturnType<typeof createPluginCache>;

async function observe(stage: string) {
  const { counts, pairs } = await inspectFixtureCaptureRoots(state.root);
  for (const [, journal] of pairs) {
    journals.add(journal);
  }
  const claims = pairs.slice(0, 8).map(([database]) => {
    const generation = path.dirname(database);
    const layout = path.basename(path.dirname(generation)) === "pg" ? "compact" : "ordinary";
    return { layout, ownership: observer.counts(generation, cache) };
  });
  console.info("[mxc-registry] capture claims", JSON.stringify({ stage, ...counts, claims }));
  return counts;
}

const state = useSandboxRegistryState("mxc-autoreview-duplex-", undefined, {
  async afterRuntimeTeardown() {
    const counts = await observe("after runtime teardown");
    expect(counts.capped).toBe(false);
    expect(counts.ordinary.journals + counts.compact.journals).toBe(0);
    for (const journal of journals) {
      await expect(fs.lstat(journal)).rejects.toMatchObject({ code: "ENOENT" });
    }
    console.info(
      "[mxc-registry] verified retired journals",
      JSON.stringify({ absent: journals.size }),
    );
  },
});
afterAll(() => observer?.[Symbol.dispose]());

let workspace: string;
const contact = vi.fn();
beforeEach(async () => {
  if (!enabled) {
    return;
  }
  expect(process.platform).toBe("win32");
  observer = observeFixtureClaimOwnership(state.root);
  cache = createPluginCache();

  const server = createServer((_request, response) => {
    contact();
    response.writeHead(503).end();
  });
  const origin = await listenLoopback(server);
  try {
    workspace = path.join(state.root, "agent");
    await writeMxcFixtureConfig(
      state.root,
      workspace,
      buildFakeProvider("openai-completions", origin),
    );
    await installMxcCandidate(
      state.root,
      state.make("mxc-release-archive-"),
      AbortSignal.timeout(420_000),
    );
    const installed = await observe("after installer readback");
    expect(installed.capped).toBe(false);
    expect(installed.ordinary.journals + installed.compact.journals).toBe(0);
  } catch (error) {
    await closeHttpServer(server);
    throw error;
  }
  return () => closeHttpServer(server);
}, 430_000);

it.runIf(enabled)(
  "retires the managed Windows MXC registry capture",
  async () => {
    expect(getSandboxBackendFactory("mxc")).toBeNull();
    await withMxcFixtureGateway(
      state.root,
      workspace,
      cache,
      {
        async beforeRetirement() {
          await observe("after registry release");
          expect(getSandboxBackendFactory("mxc")).toBeNull();
        },
        async afterRetirement(summary) {
          await observe("after case cache retirement");
          console.info("[mxc-registry] case cache retirement", JSON.stringify(summary));
        },
      },
      async (resources) => {
        const snapshot = await readConfigFileSnapshot();
        expect(snapshot.valid).toBe(true);
        resources.defer(
          await ensurePluginRegistryLoaded({
            scope: "local-agent",
            config: snapshot.runtimeConfig,
            workspaceDir: workspace,
          }),
        );
        expect(getSandboxBackendFactory("mxc")).toEqual(expect.any(Function));
        const activated = await observe("after plugin activation");
        expect(activated.capped).toBe(false);
        expect(activated.ordinary.journals).toBeGreaterThan(0);
        expect(journals.size).toBeGreaterThan(0);
      },
    );
    expect(contact).not.toHaveBeenCalled();
  },
  120_000,
);
