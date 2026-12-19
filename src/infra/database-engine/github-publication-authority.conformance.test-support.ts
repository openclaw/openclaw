import { createHash } from "node:crypto";
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { expect, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.js";
import { insertRepositoryGitHubPublicationAsync } from "../../gateway/github-publication-request-async.js";
import { admitGitHubPublicationRequester } from "../../gateway/github-publication-requester.js";
import * as publicationSource from "../../gateway/github-publication-source.js";
import { publishOperatorRoleConfigChange } from "../../gateway/operator-role-policy.js";
import { SESSION_READ_SCOPE, SESSION_WRITE_SCOPE } from "../../gateway/operator-scopes.js";
import { createOperatorWsClient } from "../../gateway/server/ws-connection/authenticated-request-dispatch.test-support.js";
import { prepareGatewayConnectOperatorAccess } from "../../gateway/server/ws-connection/connect-operator-access.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureCanonicalUserProfileForEmail } from "../../state/user-profile-writes.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { GatewayOperatorAccessDeniedError } from "../operator-authority-error.js";
import { resolveRuntimeProcessEntrypointUrl } from "../runtime-process-url.js";
import { withRuntimeWorkerGeneration } from "../runtime-worker-generation.js";
import { resolveRuntimeWorkerUrl } from "../runtime-worker-url.js";
import { storageProcessTestEntrypoints } from "../storage-process-runtime.test-support.js";
import { mixedAgentConnection } from "./mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFactsForPath } from "./physical-facts.js";

export async function preparePublicationAuthority(
  session: { agentId: string; sessionKey: string },
  signal: AbortSignal,
) {
  const profile = await ensureCanonicalUserProfileForEmail("publication-authorized@example.test");
  const foreign = await ensureCanonicalUserProfileForEmail("publication-foreign@example.test");
  onTestFinished((await prepareUserProfileCatalog()).release);
  const scopes = [SESSION_READ_SCOPE, SESSION_WRITE_SCOPE];
  const config = getRuntimeConfig();
  const authorizedConfig: OpenClawConfig = {
    ...config,
    gateway: {
      ...config.gateway,
      roles: {
        default: "guest",
        definitions: {
          guest: { sessions: { others: "view" }, agents: [session.agentId], scopes },
        },
      },
    },
  };
  const contexts = new Set<object>();
  const publish = (committed: OpenClawConfig) => {
    setRuntimeConfigSnapshot(committed);
    for (const context of contexts) {
      publishOperatorRoleConfigChange(context);
    }
  };
  publish(authorizedConfig);
  let stopped = new AbortController();
  let hostAdmissionCheck: (() => void) | undefined;
  const prepareSource = publicationSource.prepareGitHubPublicationSource;
  const observeSource = vi
    .spyOn(publicationSource, "prepareGitHubPublicationSource")
    .mockImplementation((params) =>
      prepareSource({
        ...params,
        assertCurrent() {
          params.assertCurrent();
          const check = hostAdmissionCheck;
          hostAdmissionCheck = undefined;
          check?.();
        },
      }),
    );
  onTestFinished(() => observeSource.mockRestore());
  const capture = async (profileId: string) => {
    const client = createOperatorWsClient({ connId: profileId, scopes });
    client.authenticatedUserProfile = {
      profileId,
      displayName: null,
      avatarRevision: "fixture",
      hasAvatar: false,
      updatedAt: 1,
    };
    prepareGatewayConnectOperatorAccess(client);
    const context = {
      getRuntimeConfig,
      getCommittedRuntimeConfig: getRuntimeConfig,
    };
    contexts.add(context);
    const captured = await admitGitHubPublicationRequester(session, {
      request: { client, context, signal: AbortSignal.any([signal, stopped.signal]) },
    });
    onTestFinished(captured.release);
    return captured.requester;
  };
  return {
    profileId: profile.id,
    capture: () => capture(profile.id),
    rejectForeign: () => expect(capture(foreign.id)).rejects.toThrow(/unavailable|authoriz/i),
    restore() {
      stopped = new AbortController();
      publish(authorizedConfig);
    },
    stop: () => stopped.abort(),
    observeHostAdmission(check: () => void) {
      hostAdmissionCheck = check;
    },
    revoke: () =>
      publish({
        ...authorizedConfig,
        gateway: {
          ...authorizedConfig.gateway,
          roles: {
            default: "guest",
            definitions: { guest: { sessions: { others: "none" }, agents: [], scopes: [] } },
          },
        },
      }),
  };
}

export async function denyWhileSourceReserved(
  row: Parameters<typeof insertRepositoryGitHubPublicationAsync>[0],
  source: Parameters<typeof insertRepositoryGitHubPublicationAsync>[1],
  authority: Awaited<ReturnType<typeof preparePublicationAuthority>>,
  retry: PublicationRetryProbe,
) {
  const sourcePath = resolveOpenClawAgentSqlitePath({ agentId: row.agent_id });
  const facts = getPostgresPhysicalFactsForPath(sourcePath);
  const postgres = facts ? new Client({ connectionString: mixedAgentConnection }) : undefined;
  const sqlite = facts ? undefined : openNodeSqliteDatabase(sourcePath);
  let inserting: ReturnType<typeof insertRepositoryGitHubPublicationAsync> | undefined;
  let settled = false;
  try {
    if (postgres) {
      await postgres.connect();
      const key = createHash("sha256").update(facts!.storeId).digest().readBigInt64BE();
      await postgres.query("SELECT pg_advisory_lock($1::bigint)", [key.toString()]);
    } else {
      sqlite!.exec("BEGIN IMMEDIATE");
    }
    retry.arm();
    let hostAdmissionObserved = false;
    authority.observeHostAdmission(() => {
      hostAdmissionObserved = true;
      expect(retry.hasRetried()).toBe(false);
    });
    inserting = insertRepositoryGitHubPublicationAsync(row, source);
    void inserting.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await retry.reached(inserting);
    expect(hostAdmissionObserved).toBe(true);
    expect(retry.hasRetried()).toBe(true);
    expect(settled).toBe(false);
    authority.revoke();
    await expect(authority.capture()).rejects.toThrow(
      new GatewayOperatorAccessDeniedError("access-record-inactive"),
    );
    authority.stop();
    retry.release();
    if (postgres) {
      await postgres.query("SELECT pg_advisory_unlock_all()");
    } else {
      sqlite!.exec("ROLLBACK");
    }
    await expect(inserting).rejects.toThrow(/changed|expired|closed|authoriz|unavailable|revoked/);
  } finally {
    retry.release();
    if (postgres) {
      await postgres.query("SELECT pg_advisory_unlock_all()");
    }
    if (sqlite?.isTransaction) {
      sqlite.exec("ROLLBACK");
    }
    await inserting?.catch(() => {});
    sqlite?.close();
    await postgres?.end();
  }
}

type PublicationRetryProbe = {
  arm(): void;
  hasRetried(): boolean;
  reached(operation: Promise<unknown>): Promise<void>;
  release(): void;
};

export async function withPublicationRetryProbe<T>(
  signal: AbortSignal,
  run: (retry: PublicationRetryProbe) => Promise<T>,
): Promise<T> {
  const key = "openclaw.test.publicationSourceRetry";
  const previous = getEnvironmentData(key);
  const barrier = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  setEnvironmentData(key, barrier.buffer);
  const release = () => {
    Atomics.store(barrier, 2, 1);
    Atomics.notify(barrier, 2);
    Atomics.notify(barrier, 1);
  };
  try {
    const source = resolveRuntimeProcessEntrypointUrl("sharedStateStore");
    return await withRuntimeWorkerGeneration(
      async (bind) => {
        bind((url) =>
          url.href === source.href
            ? resolveRuntimeWorkerUrl(storageProcessTestEntrypoints.publicationSourceRetry)
            : url,
        );
        try {
          return await run({
            arm() {
              Atomics.store(barrier, 1, 0);
              Atomics.store(barrier, 2, 0);
              Atomics.store(barrier, 0, 1);
            },
            hasRetried: () => Atomics.load(barrier, 1) === 1,
            reached: (operation) =>
              withinTest(
                awaitGateBeforeSettlement(
                  (async () => {
                    while (Atomics.load(barrier, 1) === 0) {
                      if (Atomics.load(barrier, 2) === 1) {
                        throw new Error("Native source reservation never retried");
                      }
                      await Atomics.waitAsync(barrier, 1, 0).value;
                    }
                  })(),
                  operation,
                  "Native source reservation never retried",
                ),
                signal,
              ),
            release,
          });
        } finally {
          release();
        }
      },
      async () => {},
    );
  } finally {
    release();
    setEnvironmentData(key, previous);
  }
}
