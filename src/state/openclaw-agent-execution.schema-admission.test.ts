import fs from "node:fs";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { readSqliteDatabaseCleanClose } from "../infra/sqlite-database-admission.js";
import { OptionalSessionPeerCapacityError } from "../infra/sqlite-worker-error.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import * as workerStore from "../infra/sqlite-worker-store.js";
import { AgentDatabaseSchemaAdmissionInvalidError } from "./agent-database-admission-error.js";
import { invalidateOpenClawAgentDatabaseValidation } from "./openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabaseByPath,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { AgentDatabaseExecutionLifetime } from "./openclaw-agent-execution-authority.js";
import type { AgentDatabaseExecutionFileIdentity } from "./openclaw-agent-execution-contract.js";
import { createAgentDatabaseNativeGeneration as createNative } from "./openclaw-agent-execution-native.js";
import {
  createAgentCreationWitnessFixture,
  createAgentCreationWitnessSource as createSource,
} from "./openclaw-agent-execution.creation-fixture.test-support.js";
import { captureOpenClawAgentDatabaseExecution } from "./openclaw-agent-execution.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";

function fixture() {
  const options = createAgentCreationWitnessFixture();
  const { env } = options;
  const { path } = openOpenClawAgentDatabase(options);
  const generation = (identity?: AgentDatabaseExecutionFileIdentity) => {
    const context = captureOpenClawStateWorkerContext({ env });
    const lifetime = new AgentDatabaseExecutionLifetime().state;
    const noop = () => {};
    const native = createNative(
      "main",
      path,
      context,
      captureGatewayStateOwner(context.admission.databasePath),
      lifetime,
      noop,
      noop,
      identity,
      noop,
      noop,
    );
    return Object.assign(native, { [Symbol.asyncDispose]: () => native.close() });
  };
  return { env, options, path, generation };
}

it.each([false, true])(
  "preserves clean restart proof on refused worker admission (prepared: %s)",
  async (prepared) => {
    const { env, path, generation: createGeneration } = fixture();
    closeOpenClawAgentDatabaseByPath(path);
    const seal = fs.readFileSync(`${path}.seal`, "utf8");
    const identity = readDatabasePathIdentitySync(path);
    await using generation = createGeneration(
      prepared
        ? {
            kind: "file",
            physicalIdentity: identity.key.slice("file:".length),
            birthtime: identity.birthtime,
            nativeLocation: identity.canonicalPath,
          }
        : undefined,
    );
    let refused = false;
    const refusalError = new Error("Synthetic shutdown refused late admission");
    const operation = vi.fn(async () => "forbidden");
    using refusal = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
      if (
        request.stage === "prepare" &&
        isRecord(request.facts) &&
        request.facts.kind === "agent-validation-start"
      ) {
        refused = true;
        throw refusalError;
      }
      admit(request, grant);
    });
    await expect(generation.run(createSource(), operation)).rejects.toBe(refusalError);
    await generation.close();
    refusal.mockRestore();
    expect(refused).toBe(true);
    expect(operation).not.toHaveBeenCalled();
    const state = openOpenClawStateDatabase({ env }).db;
    expect(state.prepare("SELECT lease_id FROM agent_database_leases").all()).toEqual([]);
    expect(fs.readFileSync(`${path}.seal`, "utf8")).toBe(seal);
    expect(readSqliteDatabaseCleanClose(path)).toBe(true);
  },
);

it("rejects malformed native schema receipts without replaying caller work", async () => {
  const { options, path } = fixture();
  closeOpenClawAgentDatabaseByPath(path);
  const execution = captureOpenClawAgentDatabaseExecution(options);
  let publications = 0;
  const malformed = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
    const facts = request.facts;
    if (
      request.stage === "prepare" &&
      isRecord(facts) &&
      isRecord(facts.identity) &&
      facts.identity.nativeLocation === path &&
      facts.validation !== undefined
    ) {
      publications += 1;
      request.facts = { ...facts, validation: {} };
    }
    admit(request, grant);
  });
  const source = { ...createSource(), assertCurrent: () => execution.assertCurrent() };
  const operation = vi.fn(async () => "not admitted");
  try {
    await expect(execution.runExisting(source, operation)).rejects.toBeInstanceOf(
      AgentDatabaseSchemaAdmissionInvalidError,
    );
    expect(publications).toBe(1);
    expect(operation).not.toHaveBeenCalled();
  } finally {
    malformed.mockRestore();
    await execution.release();
  }
});

it("admits schema and integrity once, then warm turns request only their writes", async () => {
  const { path, generation: createGeneration } = fixture();
  invalidateOpenClawAgentDatabaseValidation(path, "a maintenance write");
  await using generation = createGeneration();
  const requests: string[] = [];
  const source = createSource((request) => {
    const kind = isRecord(request.facts) ? request.facts.kind : undefined;
    requests.push(typeof kind === "string" ? `${request.stage}:${kind}` : request.stage);
  });
  const turn = (sessionId: string) =>
    generation.run(
      source,
      (scope) =>
        scope.execute({
          type: "session.transcript.initialize",
          input: { sessionKey: `agent:main:${sessionId}`, sessionId },
        }),
      undefined,
      true,
    );
  await turn("first-turn");
  expect(requests).toEqual(
    expect.arrayContaining(["open", "prepare:agent-validation-start", "commit"]),
  );
  expect(requests.filter((request) => request === "open")).toHaveLength(3);
  requests.length = 0;
  await turn("second-turn");
  await turn("third-turn");
  const write = ["prepare", "transaction", "commit"];
  expect(requests).toEqual([...write, ...write]);
});

it.each(["joined-capacity", "lookalike-capacity", "unrelated-error"] as const)(
  "settles both writers awaiting the same optional peer refusal: %s",
  async (mode) => {
    const { generation: createGeneration } = fixture();
    await using generation = createGeneration();
    await generation.run(createSource(), async () => undefined, undefined, true);
    const entered = createDeferred();
    const release = createDeferred();
    const stopped = Promise.resolve();
    const refusal =
      mode === "joined-capacity"
        ? OptionalSessionPeerCapacityError.afterJoinedUnpostedOpen(new Error("capacity"), stopped)
        : mode === "lookalike-capacity"
          ? new OptionalSessionPeerCapacityError("capacity")
          : new Error("unrelated peer failure");
    const realOpen = workerStore.openAgentDatabaseSqliteWorkerStore;
    let peerOpens = 0;
    using capacity = vi.spyOn(workerStore, "canOpenPostgresSessionPeer").mockReturnValue(true);
    using open = vi
      .spyOn(workerStore, "openAgentDatabaseSqliteWorkerStore")
      .mockImplementation(async (options, custody) => {
        if (!custody.sessionPeerOf) {
          return realOpen(options, custody);
        }
        peerOpens++;
        custody.onNativeStopped?.(
          stopped,
          () => undefined,
          () => true,
        );
        entered.resolve();
        await release.promise;
        throw refusal;
      });
    const operation = vi.fn(async (scope: Parameters<Parameters<typeof generation.run>[1]>[0]) => {
      return scope.execute({
        type: "session.transcript.initialize",
        input: { sessionKey: "agent:main:shared-refusal", sessionId: "shared-refusal" },
      });
    });
    const writes = ["one", "two"].map((sessionId) =>
      generation.run(
        {
          ...createSource(),
          sessionWrite: { kind: "append", sessionKey: `agent:main:${sessionId}`, sessionId },
        },
        operation,
        undefined,
        true,
      ),
    );
    const settled = Promise.allSettled(writes);
    try {
      await entered.promise;
      expect(peerOpens).toBe(1);
      release.resolve();
      const outcomes = await settled;
      if (mode === "joined-capacity") {
        expect(outcomes.map((value) => value.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(operation).toHaveBeenCalledTimes(2);
      } else {
        expect(outcomes).toEqual([
          { status: "rejected", reason: refusal },
          { status: "rejected", reason: refusal },
        ]);
        expect(operation).not.toHaveBeenCalled();
      }
      expect(capacity).toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
      await expect(generation.run(createSource(), async () => "healthy")).resolves.toBe("healthy");
    } finally {
      release.resolve();
      await settled;
    }
  },
);

it.each(["signal", "source"] as const)(
  "keeps shared peer preparation current when one caller loses %s authority",
  async (cancellation) => {
    const { generation: createGeneration } = fixture();
    await using generation = createGeneration();
    await generation.run(createSource(), async () => undefined, undefined, true);
    const entered = createDeferred();
    const release = createDeferred();
    const stopped = Promise.resolve();
    const refused = OptionalSessionPeerCapacityError.afterJoinedUnpostedOpen(
      new Error("capacity"),
      stopped,
    );
    const cancelled = new Error("first writer cancelled");
    const controller = new AbortController();
    let current = true;
    const realOpen = workerStore.openAgentDatabaseSqliteWorkerStore;
    using capacity = vi.spyOn(workerStore, "canOpenPostgresSessionPeer").mockReturnValue(true);
    using open = vi
      .spyOn(workerStore, "openAgentDatabaseSqliteWorkerStore")
      .mockImplementation(async (options, custody) => {
        if (!custody.sessionPeerOf) {
          return realOpen(options, custody);
        }
        custody.onNativeStopped?.(
          stopped,
          () => undefined,
          () => true,
        );
        entered.resolve();
        await release.promise;
        throw refused;
      });
    const firstSource = {
      ...createSource(),
      assertCurrent() {
        if (!current) {
          throw cancelled;
        }
      },
      sessionWrite: { kind: "append" as const, sessionKey: "agent:main:first", sessionId: "first" },
    };
    const secondSource = {
      ...createSource(),
      sessionWrite: {
        kind: "append" as const,
        sessionKey: "agent:main:second",
        sessionId: "second",
      },
    };
    const firstOperation = vi.fn(async () => "must not write");
    const secondOperation = vi.fn(
      async (scope: Parameters<Parameters<typeof generation.run>[1]>[0]) => {
        await scope.execute({
          type: "session.transcript.initialize",
          input: {
            sessionKey: "agent:main:second",
            sessionId: "second",
          },
        });
        return "written";
      },
    );
    const first = generation.run(firstSource, firstOperation, undefined, true, controller.signal);
    const second = generation.run(secondSource, secondOperation, undefined, true);
    const settled = Promise.allSettled([first, second]);
    try {
      await entered.promise;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (cancellation === "signal") {
        controller.abort(cancelled);
      } else {
        current = false;
      }
      release.resolve();
      expect(await settled).toEqual([
        { status: "rejected", reason: cancelled },
        { status: "fulfilled", value: "written" },
      ]);
      expect(firstOperation).not.toHaveBeenCalled();
      expect(secondOperation).toHaveBeenCalledTimes(1);
      expect(capacity).toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
      await expect(generation.run(createSource(), async () => "healthy")).resolves.toBe("healthy");
    } finally {
      release.resolve();
      await settled;
    }
  },
);
