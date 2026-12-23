import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { parseCLI, type Vitest } from "vitest/node";
import { parseVitestExecutionArgs } from "../../scripts/lib/vitest-cli.mts";
import { batchVitestWork, sendVitestWork } from "../../scripts/lib/vitest-work-progress.mts";
import {
  isVitestWorkerDeclaration,
  requestVitestWorkerArtifacts,
  resolveVitestWorkerDeclaration,
} from "../../scripts/lib/vitest-worker-artifacts.mts";
import {
  nativeSchtasksIntegrationEnabled,
  runtimeProcessDeclarationEntries,
  vitestWorkerDeclarationEntries,
} from "../../scripts/lib/vitest-worker-declarations.mts";
import { getVitestWorkerDescriptor } from "../../scripts/lib/vitest-worker-descriptor.mts";

const declarationName = (source: string) => path.basename(source).replace(/\.[cm]?[jt]s$/u, "");
const declarationNames = new Set(
  Object.values(vitestWorkerDeclarationEntries).map(declarationName),
);
const runtimeNames = new Set(Object.values(runtimeProcessDeclarationEntries).map(declarationName));
const fixtureNames = [...declarationNames].filter((name) => !runtimeNames.has(name));
const ownerKey = Symbol.for("openclaw.vitest.compiled-subprocess-owner");
const declarationPrefix = "\0openclaw:compiled-subprocess:";
type WorkerOwner = { acquire: (declaration: string) => Promise<string>; transformed: () => void };
type WorkerVitest = Vitest & { [ownerKey]?: WorkerOwner };

export function compiledSubprocessesPlugin(): Plugin {
  let owner: WorkerOwner | undefined;
  return {
    name: "openclaw:compiled-subprocesses",
    enforce: "pre",
    configureVitest({ vitest, defineCacheKeyGenerator }) {
      const supplied = getVitestWorkerDescriptor();
      if (
        !supplied ||
        vitest.config.watch ||
        !parseVitestExecutionArgs(process.argv.slice(2), parseCLI)
      ) {
        return;
      }
      defineCacheKeyGenerator(
        () =>
          (nativeSchtasksIntegrationEnabled
            ? "openclaw:compiled-subprocesses:native-schtasks"
            : "openclaw:compiled-subprocesses") + `:${supplied.preset ?? "full"}`,
      );
      const instance = vitest as WorkerVitest;
      if (!instance[ownerKey]) {
        const directory = supplied.directory;
        const transforms = batchVitestWork(sendVitestWork);
        let full: Promise<string> | undefined;
        let runtime: Promise<string> | undefined;
        let failure: unknown;
        const ownerDisconnected = () => {
          failure = new Error("Compiled subprocess owner disconnected before Vitest closed");
          process.exitCode = 1;
          console.error(failure);
          void vitest
            .cancelCurrentRun("keyboard-input")
            .catch((error: unknown) => console.error(error));
          void vitest.close();
        };
        process.once("disconnect", ownerDisconnected);
        process.channel?.unref();
        instance[ownerKey] = {
          transformed: transforms.record,
          acquire(declaration) {
            const request = async (runtimeOnly: boolean) =>
              (await requestVitestWorkerArtifacts(undefined, undefined, runtimeOnly).catch(
                (error: unknown) => {
                  failure = error;
                  throw error;
                },
              )) ?? directory;
            // A selected test that names a fixture needs the full generation anyway.
            const runtimeOnly =
              !full &&
              runtimeNames.has(declarationName(declaration)) &&
              (runtime !== undefined ||
                !vitest.state.getPaths().some((file) => {
                  const source = fs.readFileSync(file, "utf8");
                  return fixtureNames.some((name) => source.includes(`/${name}.`));
                }));
            return runtimeOnly
              ? (runtime ??= request(true))
              : (full ??= Promise.resolve(runtime).then(() => request(false)));
          },
        };
        process.once("exit", () => {
          if (failure) {
            process.exitCode = 1;
          }
        });
        vitest.onClose(() => {
          transforms.stop();
          process.off("disconnect", ownerDisconnected);
        });
      }
      owner = instance[ownerKey];
    },
    transform: {
      order: "post",
      handler() {
        owner?.transformed();
        return null;
      },
    },
    async resolveId(source, importer, options) {
      if (owner && source.startsWith(declarationPrefix)) {
        return source;
      }
      if (
        !owner ||
        !importer ||
        !declarationNames.has(path.basename(source).replace(/\.[cm]?[jt]s$/u, ""))
      ) {
        return null;
      }
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved || !isVitestWorkerDeclaration(resolved.id)) {
        return null;
      }
      if (
        importer.endsWith("/scripts/lib/managed-handoff-build-config.mts") ||
        importer.endsWith("/scripts/lib/runtime-process-build-entries.mts") ||
        importer.endsWith("/scripts/lib/runtime-process-core-build-entries.mts") ||
        importer.endsWith("/scripts/lib/vitest-worker-build-entries.mts")
      ) {
        return `${resolved.id}?openclaw-build-source`;
      }
      return declarationPrefix + resolved.id;
    },
    async load(id) {
      if (!owner || !id.startsWith(declarationPrefix)) {
        return null;
      }
      const declaration = id.slice(declarationPrefix.length);
      const compiled = resolveVitestWorkerDeclaration(
        declaration,
        await owner.acquire(declaration),
      );
      return `export * from ${JSON.stringify(compiled)};`;
    },
  };
}
