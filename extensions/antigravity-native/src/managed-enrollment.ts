import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { AgyCatalog } from "./catalog.js";
import {
  agyGenerationPattern,
  openAgyService,
  readAgyServiceCatalog,
  type AgyLoginMethod,
} from "./service-client.js";

export type AgyEnrollment = Readonly<{
  generation: string;
  agentDir: string;
  models: AgyCatalog;
}>;

type Store = Pick<
  PluginStateKeyedStore<AgyEnrollment, 2>,
  "lookup" | "observe" | "compareAndApply"
>;
export type OpenAgyEnrollmentStore = (assertCurrent?: () => void) => Store;
type Identity = { agentId: string; agentDir: string };
type Admission = Identity & { signal: AbortSignal; assertCurrent: () => void };
type Viewer = (source: {
  openStream: (signal: AbortSignal) => Promise<Duplex>;
  confirm?: { message: string; label: string };
}) => { signal: AbortSignal; close: () => void; confirmed?: Promise<boolean> };

export function createAgyEnrollmentOwner(openStore: OpenAgyEnrollmentStore) {
  async function catalog(agentId: string, generation: string, signal: AbortSignal) {
    const connection = await openAgyService({ op: "catalog", agentId, generation }, signal);
    try {
      return connection.first;
    } finally {
      connection.close();
    }
  }

  return {
    async begin(
      params: Admission & {
        stage: (id: string, release: (disposition: "discard" | "retain") => Promise<void>) => void;
      } & (
          | { method: "terminal-login"; promptCode: (url: string) => Promise<string> }
          | { method: Exclude<AgyLoginMethod, "terminal-login">; present: Viewer }
        ),
    ) {
      const { agentId, signal } = params;
      const generation = randomUUID();
      let attempt: Awaited<ReturnType<typeof openAgyService>> | undefined;
      const release = async (disposition: "discard" | "retain") => {
        attempt?.close();
        // The original provider registration may have retired during config reload.
        // The setup transaction, not this callback, knows whether promotion can have written.
        if (disposition === "retain") {
          return;
        }
        const retired = await openAgyService(
          { op: "release", agentId, generation },
          AbortSignal.timeout(5_000),
        );
        retired.close();
      };
      const lifetime = new AbortController();
      const loginSignal = AbortSignal.any([signal, lifetime.signal]);
      let viewer: ReturnType<Viewer> | undefined;
      using listeners = new DisposableStack();
      params.assertCurrent();
      try {
        attempt = await openAgyService(
          { op: "login", agentId, generation, method: params.method },
          loginSignal,
        );
        params.stage(generation, release);
        if (params.method === "terminal-login") {
          const url = attempt.first.url;
          if (typeof url !== "string") {
            throw new Error("Antigravity did not provide a browser sign-in link.");
          }
          const code = (await params.promptCode(url)).trim();
          params.assertCurrent();
          const socket = attempt.socket;
          await new Promise<void>((resolve, reject) => {
            socket.write(JSON.stringify({ code }) + "\n", (error) =>
              error
                ? reject(new Error("Could not submit the Antigravity sign-in code."))
                : resolve(),
            );
          });
        } else {
          viewer = params.present({
            openStream: async (viewerSignal) => {
              params.assertCurrent();
              const view = await openAgyService(
                { op: "view", agentId, generation },
                AbortSignal.any([loginSignal, viewerSignal]),
              );
              return view.socket;
            },
          });
          listeners.use(
            addAbortListener(viewer.signal, () =>
              lifetime.abort(new Error("Antigravity sign-in viewer closed.")),
            ),
          );
        }
        const models = readAgyServiceCatalog(await attempt.read());
        viewer?.signal.throwIfAborted();
        params.assertCurrent();
        if (!models.length) {
          throw new Error("This Antigravity account did not list any available models.");
        }
        return { model: models[0]!.id, generation };
      } finally {
        viewer?.close();
        attempt?.close();
      }
    },
    async checkSetup(
      params: Admission & { generation: string; model: string },
      mode: "startup" | "inference",
    ) {
      params.assertCurrent();
      const connection = await openAgyService(
        {
          op: "setup-check",
          agentId: params.agentId,
          generation: params.generation,
          model: params.model,
          mode,
        },
        AbortSignal.any([params.signal, AbortSignal.timeout(50_000)]),
      );
      try {
        params.assertCurrent();
        const { readiness, canVerify } = connection.first;
        if (readiness === "verification-required") {
          return { ready: false, canVerify: canVerify === true } as const;
        }
        if (readiness !== (mode === "startup" ? "admitted" : "verified")) {
          throw new Error("The managed Antigravity service did not verify the selected model.");
        }
        return { ready: true } as const;
      } finally {
        connection.close();
      }
    },
    async verificationLink(params: Admission & { generation: string; model: string }) {
      params.assertCurrent();
      const { agentId, generation, model, signal } = params;
      const link = await openAgyService(
        { op: "setup-verification-link", agentId, generation, model },
        AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
      );
      try {
        params.assertCurrent();
        return typeof link.first.url === "string" ? link.first.url : undefined;
      } finally {
        link.close();
      }
    },
    async verifyInViewer(
      params: Admission & { generation: string; model: string; present: Viewer },
    ) {
      const { agentId, generation, model, signal } = params;
      params.assertCurrent();
      const connection = await openAgyService(
        { op: "setup-verify", agentId, generation, model },
        AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      );
      let viewer: ReturnType<Viewer> | undefined;
      try {
        if (connection.first.opened !== true) {
          return false;
        }
        params.assertCurrent();
        viewer = params.present({
          openStream: async (viewerSignal) => {
            params.assertCurrent();
            return (
              await openAgyService(
                { op: "view", agentId, generation },
                AbortSignal.any([signal, viewerSignal]),
              )
            ).socket;
          },
          confirm: {
            message:
              "Complete Google verification in the private viewer, then check the same sign-in. No account changes are submitted by OpenClaw.",
            label: "Check again",
          },
        });
        if (!(await viewer.confirmed)) {
          throw new Error("The private verification viewer closed before recheck.");
        }
        params.assertCurrent();
        await new Promise<void>((resolve, reject) => {
          connection.socket.write("finish\n", (error) =>
            error
              ? reject(new Error("Could not close the private verification browser."))
              : resolve(),
          );
        });
        if ((await connection.read()).finished !== true) {
          throw new Error("Could not finish the private verification browser.");
        }
        return true;
      } catch (error) {
        signal.throwIfAborted();
        params.assertCurrent();
        // The service’s private display can expire while the wizard still owns
        // the pending enrollment. Return to the verification choice, not OAuth.
        if (connection.socket.destroyed || connection.socket.readableEnded) {
          return false;
        }
        throw error;
      } finally {
        viewer?.close();
        connection.close();
      }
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
      const models = readAgyServiceCatalog(await catalog(agentId, before.value.generation, signal));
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
      const result = await catalog(params.agentId, params.generation, params.signal);
      const models = readAgyServiceCatalog(result);
      params.assertCurrent();
      if (!models.some((item) => item.id === params.modelId)) {
        throw new Error("This Antigravity enrollment does not offer the selected model.");
      }
      if (result.verifiedModel !== params.modelId) {
        throw new Error(
          "Antigravity did not complete a setup test on this model. Start setup again.",
        );
      }
      return models;
    },
    async promote(params: Admission & { generation: string; models: AgyCatalog }) {
      const { agentId, agentDir, generation, models, assertCurrent } = params;
      const store = openStore(assertCurrent);
      const before = await store.observe(agentId);
      assertCurrent();
      const promoted = structuredClone({ agentDir, generation, models });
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
