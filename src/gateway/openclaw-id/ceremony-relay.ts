import {
  isIrohEndpointKey,
  type ClientRecoveryRequest,
  type BrowserDeviceKeys,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { EnrollmentSelection } from "./client-recovery.js";
import type { JoinMail, JoinResult } from "./live-membership.js";
import type { CeremonyRelay } from "./reset-relay.js";
export type EnrollRelay = {
  listJoins?(clawId: string, holder: string, signal: AbortSignal): Promise<JoinMail[]>;
  postJoinResult?(
    clawId: string,
    holder: string,
    requestId: string,
    result: JoinResult,
    signal: AbortSignal,
  ): Promise<void>;
  listEnrollments(
    clawId: string,
    holder: string,
    signal: AbortSignal,
  ): Promise<
    Array<
      {
        requestId: string;
        accountId: string;
        keys: BrowserDeviceKeys;
        operationId?: string;
      } & EnrollmentSelection
    >
  >;
  postChallenge(
    clawId: string,
    holder: string,
    requestId: string,
    request: ClientRecoveryRequest,
    gatewaySignature: string,
    signal: AbortSignal,
  ): Promise<void>;
  readProof(
    clawId: string,
    holder: string,
    requestId: string,
    signal: AbortSignal,
    operationId?: string,
  ): Promise<unknown>;
  postResult(
    clawId: string,
    holder: string,
    requestId: string,
    result: { ok: boolean; route?: string; reason?: string },
    signal: AbortSignal,
  ): Promise<void>;
};

const HOLDER_HEADER = "x-openclaw-registration-holder";

/** Discovery's v2 ceremony routes over fetch. Responses are parsed, never trusted beyond shape. */
export function createCeremonyRelay(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): CeremonyRelay & EnrollRelay {
  const url = (path: string) => new URL(path, baseUrl).href;
  const claw = (clawId: string) => `/v2/claws/${encodeURIComponent(clawId)}`;
  async function call(
    method: string,
    path: string,
    signal: AbortSignal,
    holder?: string,
    body?: unknown,
  ) {
    const headers: Record<string, string> = {};
    if (holder) {
      headers[HOLDER_HEADER] = holder;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await fetchImpl(url(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      // Only the status of a failed call is used, so its body is dropped unread.
      void response.body?.cancel().catch(() => {});
      return { status: response.status, json: null };
    }
    const text = await response.text();
    return { status: response.status, json: text ? (JSON.parse(text) as unknown) : null };
  }
  function expect(result: { status: number; json: unknown }, ok: number[], what: string) {
    if (!ok.includes(result.status)) {
      throw new Error(`Discovery ${what} failed: ${result.status}`);
    }
    return result.json;
  }
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};

  return {
    async createReset(clawId, holder, body, signal) {
      const {
        members,
        ownerDevices,
        memberDevices,
        nodes,
        openInvites,
        pendingApprovals,
        scheduledWork,
      } = body.impact;
      const impact = {
        members,
        ownerDevices,
        memberDevices,
        nodes,
        openInvites,
        pendingApprovals,
        scheduledWork,
      };
      const json = record(
        expect(
          await call("POST", `${claw(clawId)}/reset-requests`, signal, holder, { ...body, impact }),
          [201],
          "reset request",
        ),
      );
      if (typeof json.requestId !== "string" || typeof json.code !== "string") {
        throw new Error("Discovery returned an invalid reset request");
      }
      return { requestId: json.requestId, code: json.code };
    },
    async readReset(clawId, holder, requestId, signal) {
      const json = record(
        expect(
          await call(
            "GET",
            `${claw(clawId)}/reset-requests/${encodeURIComponent(requestId)}`,
            signal,
            holder,
          ),
          [200],
          "reset read",
        ),
      );
      if (typeof json.state !== "string") {
        throw new Error("Discovery returned an invalid reset state");
      }
      const keys = record(json.keys);
      const acknowledged = record(keys.acknowledged);
      const approval = record(json.approval);
      return {
        state: json.state,
        ...(typeof keys.ownerKey === "string" &&
        typeof keys.rootPin === "string" &&
        typeof keys.recoveryKey === "string" &&
        typeof keys.generation === "string"
          ? {
              keys: {
                generation: keys.generation,
                ownerKey: keys.ownerKey,
                rootPin: keys.rootPin,
                recoveryKey: keys.recoveryKey,
                acknowledged: {
                  impact: acknowledged.impact === true,
                  savedKit: acknowledged.savedKit === true,
                },
              },
            }
          : {}),
        ...(typeof approval.operationId === "string" &&
        typeof approval.resetDigest === "string" &&
        typeof approval.owner === "string"
          ? {
              approval: {
                operationId: approval.operationId,
                resetDigest: approval.resetDigest,
                owner: approval.owner,
              },
            }
          : {}),
      };
    },
    async postPlan(clawId, holder, requestId, body, signal) {
      expect(
        await call(
          "POST",
          `${claw(clawId)}/reset-requests/${encodeURIComponent(requestId)}/plan`,
          signal,
          holder,
          body,
        ),
        [204],
        "reset plan",
      );
    },
    async publish(clawId, holder, requestId, body, signal) {
      expect(
        await call(
          "POST",
          `${claw(clawId)}/reset-requests/${encodeURIComponent(requestId)}/publish`,
          signal,
          holder,
          body,
        ),
        [201],
        "reset publication",
      );
    },
    async readOutcome(operationId, signal) {
      const result = await call(
        "GET",
        `/v2/reset-outcomes/${encodeURIComponent(operationId)}`,
        signal,
      );
      if (result.status === 404) {
        return null;
      }
      const json = record(expect(result, [200], "reset outcome"));
      const checkpoints = record(json.checkpoints);
      if (typeof json.resetDigest !== "string" || !checkpoints.projection || !checkpoints.route) {
        throw new Error("Discovery returned an invalid reset outcome");
      }
      return {
        resetDigest: json.resetDigest,
        checkpoints: { projection: checkpoints.projection, route: checkpoints.route },
      };
    },
    async listJoins(clawId, holder, signal) {
      const rows = expect(
        await call("GET", `${claw(clawId)}/join-requests`, signal, holder),
        [200],
        "join list",
      );
      if (!Array.isArray(rows)) {
        throw new Error("Invalid join list");
      }
      return rows.filter(
        (row): row is JoinMail =>
          typeof row?.requestId === "string" &&
          row.requestId.length > 0 &&
          row.requestId.length <= 256 &&
          Number.isSafeInteger(row.expiresAtMs) &&
          typeof row?.join?.request?.inviteId === "string" &&
          typeof row.join.request.target?.role === "string" &&
          (typeof row.email === "string" || row.email === null),
      );
    },
    async postJoinResult(clawId, holder, requestId, result, signal) {
      expect(
        await call(
          "POST",
          `${claw(clawId)}/join-requests/${encodeURIComponent(requestId)}/result`,
          signal,
          holder,
          result,
        ),
        [204],
        "join result",
      );
    },
    async listEnrollments(clawId, holder, signal) {
      const json = expect(
        await call("GET", `${claw(clawId)}/enroll-requests`, signal, holder),
        [200],
        "enrollment list",
      );
      if (!Array.isArray(json)) {
        throw new Error("Invalid enrollment list");
      }
      return json.map((entry) => {
        const item = record(entry);
        const keys = record(item.keys);
        if (
          typeof item.requestId !== "string" ||
          !item.requestId ||
          typeof item.accountId !== "string" ||
          !item.accountId ||
          !isIrohEndpointKey(item.peerKey) ||
          (item.method !== "kit" && item.method !== "approval") ||
          (item.askOwner !== undefined && (item.askOwner !== true || item.method !== "approval")) ||
          (item.operationId !== undefined &&
            (typeof item.operationId !== "string" || !item.operationId)) ||
          typeof keys.ed25519 !== "string" ||
          typeof keys.mlDsa87 !== "string"
        ) {
          throw new Error("Invalid enrollment list");
        }
        return {
          requestId: item.requestId,
          peerKey: item.peerKey,
          method: item.method,
          askOwner: item.askOwner,
          operationId: item.operationId,
          accountId: item.accountId,
          keys: { ed25519: keys.ed25519, mlDsa87: keys.mlDsa87 },
        };
      });
    },
    async postChallenge(clawId, holder, requestId, request, gatewaySignature, signal) {
      expect(
        await call(
          "POST",
          `${claw(clawId)}/enroll-requests/${encodeURIComponent(requestId)}/challenge`,
          signal,
          holder,
          { request, gatewaySignature },
        ),
        [204],
        "enrollment challenge",
      );
    },
    async readProof(clawId, holder, requestId, signal, operationId) {
      const path = `${claw(clawId)}/enroll-requests/${encodeURIComponent(requestId)}`;
      const json = record(
        expect(
          operationId
            ? await call("POST", `${path}/claim`, signal, holder, { operationId })
            : await call("GET", path, signal, holder),
          [200],
          "enrollment read",
        ),
      );
      return json.proof ?? null;
    },
    async postResult(clawId, holder, requestId, result, signal) {
      const path = `${claw(clawId)}/enroll-requests/${encodeURIComponent(requestId)}/result`;
      const { reason, ...plain } = result;
      let answer = await call("POST", path, signal, holder, result);
      // An older Discovery accepts a refusal only without its reason.
      if (answer.status === 400 && reason !== undefined) {
        answer = await call("POST", path, signal, holder, plain);
      }
      expect(answer, [204], "enrollment result");
    },
  };
}
