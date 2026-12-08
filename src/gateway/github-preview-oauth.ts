import { randomUUID } from "node:crypto";
import type {
  PersonalGitHubStatus,
  UsersGitHubAuthorizePollResult,
  UsersGitHubAuthorizeStartResult,
} from "../../packages/gateway-protocol/src/schema/users.js";
import {
  refreshGitHubOAuthToken,
  verifyGitHubCredential,
  type GitHubAppDeviceClient,
  type GitHubOAuthTokenPair,
} from "../agents/github-oauth-client.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { isRecoverableOAuthRefreshFailure } from "../shared/oauth-refresh-outcome.js";
import {
  prepareGitHubPreviewConnection,
  type GitHubPreviewConnection,
  type PreparedGitHubPreviewConnection,
} from "../state/user-github-preview-connections.js";
import {
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
  type GitHubDeviceFlow,
} from "./github-oauth-device-flow.js";

type Viewer = { owner: string; signal: AbortSignal; assertCurrent: () => void };
type Authorization = {
  requestId: string;
  clientId: string;
  expectedGeneration?: string;
  prepared?: PreparedGitHubPreviewConnection;
  flow?: GitHubDeviceFlow;
  busy: boolean;
  settlement?: Promise<boolean>;
};
type ReadGrant = { token: string; assertCurrent: () => void };
const MAX_PENDING = 64;
const API_ORIGIN = "https://api.github.com";
const RECONNECT = "GitHub previews authorization changed; reconnect and retry.";

function projectAuthorization(record: Authorization): UsersGitHubAuthorizeStartResult | null {
  const flow = record.flow;
  if (!flow || flow.expiresAtMs <= Date.now()) {
    return null;
  }
  return {
    requestId: record.requestId,
    userCode: flow.userCode,
    verificationUri: flow.verificationUri,
    expiresInMs: flow.expiresAtMs - Date.now(),
    pollAfterMs: Math.max(1, flow.nextPollAtMs - Date.now()),
  };
}

function projectStatus(
  state: PersonalGitHubStatus["state"],
  selection?: GitHubPreviewConnection,
  pending: UsersGitHubAuthorizeStartResult | null = null,
): PersonalGitHubStatus {
  return {
    state,
    generation: selection?.generation ?? null,
    account: selection ? { accountId: selection.accountId, login: selection.login } : null,
    accessExpiresAtMs: selection?.accessExpiresAtMs ?? null,
    refreshState: selection
      ? selection.refreshExpiresAtMs > Date.now()
        ? "available"
        : "expired"
      : "not_applicable",
    pending,
  };
}

function tokenFields(tokens: GitHubOAuthTokenPair, receivedAt: number) {
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    accessExpiresAtMs: receivedAt + tokens.expiresInSeconds * 1000,
    refreshExpiresAtMs: receivedAt + tokens.refreshTokenExpiresInSeconds * 1000,
  };
}

/** Device consent and renewal for github.com previews only; never a CLI or publishing identity. */
export function createGitHubPreviewOAuth(
  getConfig: () => OpenClawConfig,
  onConnectionChanged: (owner: string) => void,
) {
  const abort = new AbortController();
  const pending = new Map<string, Authorization>();
  const refreshes = new Map<object, Map<string, Promise<boolean>>>();
  const configuredClientId = () => getConfig().gateway?.controlUi?.github?.previewApp?.clientId;
  const signalFor = (viewer: Viewer) => AbortSignal.any([abort.signal, viewer.signal]);
  const assertApp = (clientId: string) => {
    abort.signal.throwIfAborted();
    if (configuredClientId() !== clientId) {
      throw new Error(RECONNECT);
    }
  };
  const verify = (token: string, signal: AbortSignal) =>
    verifyGitHubCredential(token, { apiBaseUrl: API_ORIGIN, signal });
  const currentPending = (owner: string) => {
    const record = pending.get(owner);
    if (
      record &&
      !record.settlement &&
      (record.clientId !== configuredClientId() || (record.flow && !projectAuthorization(record)))
    ) {
      pending.delete(owner);
      return undefined;
    }
    return record;
  };
  const rotate = (
    owner: string,
    selection: GitHubPreviewConnection,
    app: GitHubAppDeviceClient,
    prepared: PreparedGitHubPreviewConnection,
  ) => {
    const source = prepared.sourceIdentity;
    const bySelection = refreshes.get(source) ?? new Map<string, Promise<boolean>>();
    refreshes.set(source, bySelection);
    const key = JSON.stringify([owner, selection.generation]);
    const active = bySelection.get(key);
    if (active) {
      return active;
    }
    const work = (async () => {
      assertApp(app.clientId);
      // A completed or ambiguous refresh may have consumed the old refresh token.
      // Never replay it against GitHub after an unknown outcome.
      const retire = async () => {
        if (await prepared.write(selection.generation, undefined)) {
          onConnectionChanged(owner);
        }
      };
      const result = await refreshGitHubOAuthToken(
        { refreshToken: selection.refreshToken, signal: abort.signal },
        app,
      ).catch(async (error: unknown) => {
        if (!isRecoverableOAuthRefreshFailure(error)) {
          await retire();
        }
        return undefined;
      });
      if (result?.status !== "refreshed") {
        if (result?.status === "error" && !isRecoverableOAuthRefreshFailure(result.failure)) {
          await retire();
        }
        return false;
      }
      const fields = tokenFields(result.tokens, Date.now());
      const verified = await verify(fields.accessToken, abort.signal);
      assertApp(app.clientId);
      if (
        verified.status === "unavailable" ||
        (verified.status === "available" && verified.account.accountId !== selection.accountId)
      ) {
        await retire();
        return false;
      }
      // A transient identity-probe failure does not undo the provider's rotation.
      // Persist both new tokens, but admit no preview until a later fresh verification.
      const committed = await prepared.write(selection.generation, {
        ...selection,
        ...fields,
        login: verified.status === "available" ? verified.account.login : selection.login,
      });
      return committed && verified.status === "available";
    })()
      .catch(() => false)
      .finally(() => {
        bySelection.delete(key);
        if (bySelection.size === 0) {
          refreshes.delete(source);
        }
      });
    bySelection.set(key, work);
    return work;
  };

  async function prepareRead(viewer: Viewer): Promise<ReadGrant | undefined> {
    const clientId = configuredClientId();
    if (!clientId) {
      return undefined;
    }
    let prepared = await prepareGitHubPreviewConnection(viewer.owner);
    let selection = prepared.read();
    viewer.assertCurrent();
    assertApp(clientId);
    if (selection?.clientId !== clientId) {
      return undefined;
    }
    if (selection.accessExpiresAtMs <= Date.now()) {
      if (
        selection.refreshExpiresAtMs <= Date.now() ||
        !(await rotate(viewer.owner, selection, { clientId }, prepared))
      ) {
        return undefined;
      }
      const generation = selection.generation;
      const source = prepared.sourceIdentity;
      prepared = await prepareGitHubPreviewConnection(viewer.owner);
      selection = prepared.read();
      if (
        prepared.sourceIdentity !== source ||
        selection?.generation !== generation ||
        selection.clientId !== clientId
      ) {
        return undefined;
      }
    }
    const admitted = selection;
    const assertCurrent = () => {
      viewer.assertCurrent();
      assertApp(clientId);
      const current = prepared.read();
      if (
        current?.generation !== admitted.generation ||
        current.accessToken !== admitted.accessToken ||
        admitted.accessExpiresAtMs <= Date.now()
      ) {
        throw new Error(RECONNECT);
      }
    };
    assertCurrent();
    const verified = await verify(admitted.accessToken, signalFor(viewer));
    assertCurrent();
    return verified.status === "available" && verified.account.accountId === admitted.accountId
      ? { token: admitted.accessToken, assertCurrent }
      : undefined;
  }

  return {
    configured: () => Boolean(configuredClientId()),
    prepareRead,
    async status(viewer: Viewer): Promise<PersonalGitHubStatus> {
      const clientId = configuredClientId();
      if (!clientId) {
        return projectStatus("unavailable");
      }
      const selection = (await prepareGitHubPreviewConnection(viewer.owner)).read();
      const record = currentPending(viewer.owner);
      viewer.assertCurrent();
      assertApp(clientId);
      const projected = record ? projectAuthorization(record) : null;
      if (!selection) {
        return projectStatus("disconnected", undefined, projected);
      }
      const grant = await prepareRead(viewer);
      grant?.assertCurrent();
      // The read may have rotated the bearer; project the newly committed lifetime.
      const current = (await prepareGitHubPreviewConnection(viewer.owner)).read();
      viewer.assertCurrent();
      grant?.assertCurrent();
      return projectStatus(grant ? "connected" : "unavailable", current, projected);
    },
    async start(viewer: Viewer): Promise<UsersGitHubAuthorizeStartResult> {
      const clientId = configuredClientId();
      if (!clientId) {
        throw new Error("This Gateway has not configured a GitHub App for previews.");
      }
      viewer.assertCurrent();
      const existing = currentPending(viewer.owner);
      const projected = existing && projectAuthorization(existing);
      if (projected) {
        return projected;
      }
      if (existing) {
        throw new Error("GitHub preview authorization is already starting.");
      }
      for (const owner of pending.keys()) {
        currentPending(owner);
      }
      if (pending.size >= MAX_PENDING) {
        throw new Error("Too many GitHub preview authorizations are pending; retry later.");
      }
      const record: Authorization = { requestId: randomUUID(), clientId, busy: false };
      pending.set(viewer.owner, record);
      try {
        const prepared = await prepareGitHubPreviewConnection(viewer.owner);
        const selection = prepared.read();
        const signal = signalFor(viewer);
        const flow = await startGitHubDeviceFlow(signal, { clientId });
        viewer.assertCurrent();
        assertApp(clientId);
        if (pending.get(viewer.owner) !== record) {
          throw new Error(RECONNECT);
        }
        registerSecretValueForRedaction(flow.deviceCode);
        record.expectedGeneration = selection?.generation;
        record.prepared = prepared;
        record.flow = flow;
        const result = projectAuthorization(record);
        if (!result) {
          throw new Error("GitHub preview authorization expired; start again.");
        }
        return result;
      } catch (error) {
        if (pending.get(viewer.owner) === record) {
          pending.delete(viewer.owner);
        }
        throw error;
      }
    },
    async poll(viewer: Viewer, requestId: string): Promise<UsersGitHubAuthorizePollResult> {
      const record = currentPending(viewer.owner);
      if (!record?.flow || !record.prepared || record.requestId !== requestId) {
        return { status: "expired" };
      }
      if (record.busy) {
        return { status: "pending", retryAfterMs: 1000 };
      }
      viewer.assertCurrent();
      record.busy = true;
      let keepPending = false;
      try {
        const signal = signalFor(viewer);
        const result = await pollGitHubDeviceFlow(record.flow, signal, {
          clientId: record.clientId,
        });
        if (result.kind === "waiting") {
          record.flow.pollIntervalMs = result.pollIntervalMs;
          record.flow.nextPollAtMs = result.nextPollAtMs;
          keepPending = true;
          return result.result;
        }
        if (result.kind === "terminal") {
          return result.result;
        }
        const fields = tokenFields(result.tokens, Date.now());
        const verified = await verify(fields.accessToken, signal);
        viewer.assertCurrent();
        assertApp(record.clientId);
        if (
          verified.status !== "available" ||
          pending.get(viewer.owner) !== record ||
          record.flow.expiresAtMs <= Date.now()
        ) {
          return { status: "failed", reason: "setup_failed" };
        }
        const selection = {
          ...fields,
          clientId: record.clientId,
          generation: randomUUID(),
          accountId: verified.account.accountId,
          login: verified.account.login,
        };
        record.settlement = record.prepared.write(record.expectedGeneration, selection);
        if (!(await record.settlement)) {
          return { status: "failed", reason: "setup_failed" };
        }
        onConnectionChanged(viewer.owner);
        viewer.assertCurrent();
        assertApp(record.clientId);
        return { status: "success", personal: projectStatus("connected", selection) };
      } finally {
        record.busy = false;
        if (!keepPending && pending.get(viewer.owner) === record) {
          pending.delete(viewer.owner);
        }
      }
    },
    cancel(viewer: Viewer, requestId: string): boolean {
      viewer.assertCurrent();
      const record = currentPending(viewer.owner);
      return record?.requestId === requestId && !record.settlement && pending.delete(viewer.owner);
    },
    async disconnect(viewer: Viewer, generation: string) {
      const prepared = await prepareGitHubPreviewConnection(viewer.owner);
      viewer.assertCurrent();
      if (prepared.read()?.generation !== generation || pending.get(viewer.owner)?.settlement) {
        throw new Error(RECONNECT);
      }
      pending.delete(viewer.owner);
      if (!(await prepared.write(generation, undefined))) {
        throw new Error(RECONNECT);
      }
      onConnectionChanged(viewer.owner);
    },
    async stop() {
      abort.abort();
      const settlements = Array.from(pending.values(), (record) => record.settlement);
      pending.clear();
      await Promise.allSettled([
        ...Array.from(refreshes.values()).flatMap((active) => [...active.values()]),
        ...settlements,
      ]);
    },
  };
}
