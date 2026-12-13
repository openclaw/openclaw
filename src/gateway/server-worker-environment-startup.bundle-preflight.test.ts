import { afterEach, describe, expect, it, vi } from "vitest";
import * as metadataState from "../plugins/current-plugin-metadata-state.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import * as version from "../version.js";
import { createWorkerStartupRuntime } from "./server-worker-environment-startup.runtime.test-support.js";
import * as bundles from "./worker-environments/bundle.js";
import * as bootstrapArtifacts from "./worker-environments/node-bootstrap-artifact.js";
import * as bootstrapDependencies from "./worker-environments/node-bootstrap-dependencies.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import * as support from "./worker-environments/service.test-support.js";

describe("cloud bundle target preflight", () => {
  support.setupWorkerEnvironmentServiceSuite((config) => {
    config.gateway = { publicOrigin: "https://gateway.example.test" };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    {
      name: "missing OS",
      install: "bundle",
      platforms: [{ platform: "darwin", arch: "arm64" }],
      refused: true,
      arch: "x64",
      reserve: false,
    },
    {
      name: "missing CPU",
      install: "bundle",
      platforms: [{ platform: "linux", arch: "arm64" }],
      refused: true,
      arch: "x64",
      reserve: false,
    },
    {
      name: "prepared target",
      install: "bundle",
      platforms: [{ platform: "linux", arch: "x64" }],
      refused: false,
      arch: "x64",
      reserve: false,
    },
    {
      name: "explicit npm",
      install: "npm",
      platforms: [],
      refused: false,
      arch: "x64",
      reserve: false,
    },
    {
      name: "missing OS with unresolved CPU",
      install: "bundle",
      platforms: [{ platform: "darwin", arch: "arm64" }],
      refused: true,
      arch: undefined,
      reserve: false,
    },
    {
      name: "missing image target",
      install: "bundle",
      platforms: [{ platform: "darwin", arch: "arm64" }],
      refused: true,
      arch: "x64",
      reserve: true,
    },
  ] as const)(
    "checks $name before preparing artifacts or running provider commands",
    async ({ install, platforms, refused, arch, reserve }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", support.testState.root);
      support.getDevelopmentProfile().install = install;
      const providerCommand = vi.fn(async () => {
        throw new Error("provider command reached");
      });
      const provider = support.createProvider({
        requiresNodeEnrollment: true,
        provisionBeforeInstallation: true,
        resolveNodeRuntimeTarget: () => ({ platform: "linux", arch }),
        supportsProjectPreparation: () => true,
        resolvePreparationTarget: () => ({ platform: "linux", machineClass: "small" }),
        prepareProvision: providerCommand,
        provision: providerCommand,
      });
      const registry = createEmptyPluginRegistry();
      registry.workerProviders.set(provider.id, {
        pluginId: "fixture",
        source: "/synthetic/fixture/index.js",
        provider,
      });
      vi.spyOn(metadataState, "getGatewayPluginMetadataSnapshot").mockReturnValue(
        createPluginMetadataSnapshotFixture(),
      );
      vi.spyOn(version, "resolveRuntimeServiceBuildId").mockReturnValue("fixture");
      vi.spyOn(bootstrapDependencies, "collectNodeBootstrapDependencyTargets").mockResolvedValue(
        platforms.map((target) => ({ ...target, root: "/synthetic", prefix: "" })),
      );
      const prepareBootstrap = vi.fn(async () => {
        if (refused) {
          throw new Error("bootstrap archive preparation reached");
        }
        return {
          tarballPath: "/synthetic/node.tgz",
          tarballSha256: "a".repeat(64),
          tarballBytes: 1,
          openclawVersion: "2026.8.1",
          buildId: "fixture",
          install,
          platforms,
          enabledPluginIds: [],
        };
      });
      vi.spyOn(bootstrapArtifacts, "createNodeBootstrapArtifactProvider").mockReturnValue({
        prepare: prepareBootstrap,
        close: async () => {},
      });
      const prepareBundle = vi.fn(async () => support.BUNDLE_ARTIFACT);
      vi.spyOn(bundles, "createWorkerBundleProducer").mockReturnValue({
        prepare: prepareBundle,
        prune: async () => {},
      });
      const runtime = await createWorkerStartupRuntime(
        {
          store: support.testState.store,
          placementStore: createWorkerSessionPlacementStore({
            database: support.testState.stateDb,
          }),
          durableProviderIds: [],
          listDurableProviderIds: () => [],
        },
        () => registry,
      );
      const service = runtime.workerEnvironmentService!;
      support.testState.service = service;
      const dispatch = async () => {
        const admittedIntent = reserve
          ? await service.prepareProjectIntent("development", { imageReserve: true })
          : undefined;
        return service.createWithRequest({
          profileId: "development",
          idempotencyKey: "target-preflight",
          admittedIntent,
        });
      };
      await expect(dispatch()).rejects.toThrow(
        refused
          ? `Cloud worker runtime has no prepared dependencies for ${arch ? "linux/x64" : "linux"}; prepare the matching runtime on the Gateway before provisioning`
          : "provider command reached",
      );
      if (refused) {
        expect(prepareBootstrap).not.toHaveBeenCalled();
        expect(prepareBundle).not.toHaveBeenCalled();
        expect(providerCommand).not.toHaveBeenCalled();
        expect(support.testState.store.list()).toMatchObject(
          reserve ? [] : [{ state: "failed", leaseId: null }],
        );
      } else {
        expect(providerCommand).toHaveBeenCalledOnce();
      }
    },
  );
});
