import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { AgyCatalog } from "./catalog.js";
import {
  acquireAgyProfile,
  AgyEnrollmentBusyError,
  agyGenerationPattern,
  managedAgyProfile,
} from "./native-process.js";
import { checkAgySetup, loadAgyCatalog, loginAgyProfile } from "./native-setup.js";

export type AgyEnrollment = Readonly<{
  generation: string;
  agentDir: string;
  models: AgyCatalog;
  fileTokenStorage?: true;
}>;

type Store = Pick<
  PluginStateKeyedStore<AgyEnrollment, 2>,
  "lookup" | "observe" | "compareAndApply"
>;
export type OpenAgyEnrollmentStore = (assertCurrent?: () => void) => Store;
type Identity = { agentId: string; agentDir: string };
type Admission = Identity & { signal: AbortSignal; assertCurrent: () => void };

// A test receipt covers one staged profile/model and expires when its wizard settles.
const setupProofs = new Map<string, { fileTokenStorage?: true; model?: string }>();

export function createAgyEnrollmentOwner(openStore: OpenAgyEnrollmentStore) {
  return {
    async begin(
      params: Admission & {
        promptCode: (url: string) => Promise<string>;
        stage: (id: string, release: (disposition: "discard" | "retain") => Promise<void>) => void;
      },
    ) {
      const generation = randomUUID();
      const profile = managedAgyProfile(params.agentId, generation);
      const fileTokenStorage = process.platform === "darwin" ? true : undefined;
      params.assertCurrent();
      await mkdir(dirname(profile), { recursive: true, mode: 0o700 });
      await mkdir(profile, { mode: 0o700 });
      try {
        await mkdir(join(profile, "home"), { mode: 0o700 });
        params.assertCurrent();
        setupProofs.set(profile, { fileTokenStorage });
        params.stage(generation, async (disposition) => {
          setupProofs.delete(profile);
          if (disposition === "retain") {
            return;
          }
          const release = await acquireAgyProfile(profile, true, AbortSignal.timeout(5000));
          try {
            await rm(profile, { recursive: true, force: true });
          } finally {
            release();
          }
        });
      } catch (error) {
        setupProofs.delete(profile);
        await rm(profile, { recursive: true, force: true });
        throw error;
      }
      await loginAgyProfile(
        profile,
        params.signal,
        params.assertCurrent,
        params.promptCode,
        fileTokenStorage,
      );
      const models = await loadAgyCatalog(
        profile,
        params.signal,
        params.assertCurrent,
        fileTokenStorage,
      );
      if (!models.length) {
        throw new Error("This Antigravity account did not list any available models.");
      }
      return { model: models[0]!.id, generation };
    },
    async checkSetup(
      params: Admission & { generation: string; model: string },
      mode: "startup" | "inference",
    ) {
      const profile = managedAgyProfile(params.agentId, params.generation);
      const proof = setupProofs.get(profile);
      const outcome = await checkAgySetup(
        { ...params, fileTokenStorage: proof?.fileTokenStorage },
        mode,
      );
      if (proof && outcome.ready && mode === "inference") {
        proof.model = params.model;
      }
      return outcome;
    },
    async lookup({ agentId, agentDir }: Identity, assertCurrent?: () => void) {
      const value = await openStore(assertCurrent).lookup(agentId);
      return value?.agentDir === agentDir && agyGenerationPattern.test(value.generation)
        ? value
        : undefined;
    },
    async refresh({ agentId, agentDir }: Identity, signal: AbortSignal) {
      const store = openStore(() => signal.throwIfAborted());
      const before = await store.observe(agentId);
      if (!before.value || before.value.agentDir !== agentDir) {
        throw new Error("No managed Antigravity enrollment to refresh.");
      }
      let models: AgyCatalog;
      try {
        models = await loadAgyCatalog(
          managedAgyProfile(agentId, before.value.generation),
          signal,
          () => signal.throwIfAborted(),
          before.value.fileTokenStorage,
        );
      } catch (error) {
        if (!(error instanceof AgyEnrollmentBusyError)) {
          throw error;
        }
        // Busy prevents a fresh discovery process; it does not invalidate the
        // verified catalog for this exact enrollment.
        models = before.value.models;
      }
      signal.throwIfAborted();
      const update = await store.compareAndApply(
        agentId,
        before.comparison,
        isDeepStrictEqual(models, before.value.models)
          ? { operation: "update", action: "keep" }
          : { operation: "update", action: "set", value: { ...before.value, models } },
      );
      if (update.status === "conflict") {
        throw new Error("The Antigravity enrollment changed during model discovery.");
      }
      return models;
    },
    async verify(params: Admission & { generation: string; modelId: string }) {
      const profile = managedAgyProfile(params.agentId, params.generation);
      const proof = setupProofs.get(profile);
      if (proof?.model !== params.modelId) {
        throw new Error(
          "Antigravity did not complete a setup test on this model. Start setup again.",
        );
      }
      const { fileTokenStorage } = proof;
      const models = await loadAgyCatalog(
        profile,
        params.signal,
        params.assertCurrent,
        fileTokenStorage,
      );
      if (!models.some((item) => item.id === params.modelId)) {
        throw new Error("This Antigravity enrollment does not offer the selected model.");
      }
      return { models, fileTokenStorage };
    },
    async promote(
      params: Admission & { generation: string; models: AgyCatalog; fileTokenStorage?: true },
    ) {
      const { agentId, agentDir, generation, models, fileTokenStorage, assertCurrent } = params;
      const store = openStore(assertCurrent);
      const before = await store.observe(agentId);
      assertCurrent();
      const promoted = structuredClone({
        agentDir,
        generation,
        models,
        ...(fileTokenStorage && { fileTokenStorage }),
      });
      const result = await store.compareAndApply(agentId, before.comparison, {
        operation: "update",
        action: "set",
        value: promoted,
      });
      if (result.status !== "applied") {
        throw new Error(
          "Could not activate this Antigravity enrollment. Restart setup to verify the selected account.",
        );
      }
      let active = true;
      return {
        assertCurrent() {
          if (!active) {
            throw new Error("The Antigravity enrollment activation is no longer current.");
          }
        },
        async rollback() {
          // Roll back only the exact row we wrote, not a later refresh or enrollment.
          const recovery = openStore();
          const current = await recovery.observe(agentId);
          if (!isDeepStrictEqual(current.value, promoted)) {
            throw new Error("A newer Antigravity enrollment is active; it was not changed.");
          }
          const restored = await recovery.compareAndApply(
            agentId,
            current.comparison,
            before.value
              ? { operation: "update", action: "set", value: before.value }
              : { operation: "delete", action: "delete" },
          );
          if (restored.status !== "applied") {
            throw new Error("A newer Antigravity enrollment is active; it was not changed.");
          }
          active = false;
        },
      };
    },
  };
}

export type AgyEnrollmentOwner = ReturnType<typeof createAgyEnrollmentOwner>;
