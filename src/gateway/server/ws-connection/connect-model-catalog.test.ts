import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type { ModelsSnapshotEvent } from "../../../../packages/gateway-protocol/src/index.js";
import {
  STARTUP_UNAVAILABLE_GATEWAY_METHODS,
  resolveCoreOperatorGatewayMethodScope,
} from "../../methods/core-method-policy.js";
import { modelsSnapshotReleaseHandlers } from "../../server-methods/models-snapshot-release.js";
import type { GatewayRequestContext } from "../../server-methods/types.js";
import { gatewayConnect } from "../client-fixtures.test-support.js";
import type { GatewayWsClient } from "../ws-types.js";
import {
  deferConnectModelCatalog,
  takeConnectModelCatalogRelease,
} from "./connect-model-catalog-release.js";
import { publishConnectModelCatalog } from "./connect-model-catalog.js";

const target = { agentId: "main", sessionKey: "agent:main:example" };
const catalog = { models: [{ id: "fixed", name: "Fixed", provider: "fixture", available: true }] };

it("makes conditional publication a consequence of the current authorized wire response", async () => {
  const run = async ({
    known,
    recoveryScope = "reader",
    scopes = ["operator.read"],
    available = true,
    denied = false,
    suppressed = false,
    legacy = false,
    deferred = false,
    stablePrincipal = true,
  }: {
    known?: string;
    recoveryScope?: string;
    scopes?: string[];
    available?: boolean;
    denied?: boolean;
    suppressed?: boolean;
    legacy?: boolean;
    deferred?: boolean;
    stablePrincipal?: boolean;
  } = {}) => {
    const client: GatewayWsClient = {
      // This boundary uses the dispatcher to own transport and authorization.
      socket: {
        readyState: 1,
        bufferedAmount: 0,
        send: vi.fn(),
        close: vi.fn(),
        terminate: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        once: vi.fn(),
      },
      connId: "fixture",
      usesSharedGatewayAuth: false,
      authenticatedUserId: stablePrincipal ? recoveryScope : undefined,
      recoveryScope,
      connect: {
        ...gatewayConnect(scopes),
        caps: [
          GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT,
          ...(deferred ? [GATEWAY_CLIENT_CAPS.MODEL_CATALOG_RELEASE] : []),
          ...(!legacy ? [GATEWAY_CLIENT_CAPS.MODEL_CATALOG_REVISION] : []),
        ],
        modelCatalog: target,
        knownModelCatalogRevision: known,
      },
    };
    const send = vi.fn((_frame: unknown) => ({ kind: "sent" as const }));
    type Dispatch = Parameters<typeof publishConnectModelCatalog>[1]["dispatch"];
    const dispatch = vi.fn<Dispatch>(async (_request, _client, _bytes, _admission, respond) => {
      if (!suppressed) {
        respond?.({
          type: "res",
          id: "catalog:fixture",
          ok: !denied,
          ...(denied
            ? { error: { code: "INVALID_REQUEST", message: "denied" } }
            : { payload: { models: [{ ...catalog.models[0], available }] } }),
        });
      }
    });
    let publication: Promise<void> | undefined;
    const schedule = vi.fn(() => {
      publication = publishConnectModelCatalog(
        { getClient: () => client, connId: client.connId, send, buildRequestContext: vi.fn() },
        { dispatch },
      );
    });
    const held = deferConnectModelCatalog(client, schedule);
    expect(held).toBe(deferred);
    if (held) {
      expect(dispatch).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(takeConnectModelCatalogRelease({ ...client })).toBeUndefined();
      const method = "models.snapshot.release";
      const request = { type: "req" as const, method, id: "release" };
      const respond = vi.fn();
      const handler = modelsSnapshotReleaseHandlers[method]!;
      const options = {
        client,
        isWebchatConnect: () => true,
        context: {} as GatewayRequestContext,
        params: {},
        respond,
      };
      await handler({ ...options, req: { ...request, params: { sessionKey: "other" } } });
      expect(respond).toHaveBeenLastCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "INVALID_REQUEST" }),
      );
      expect(schedule).not.toHaveBeenCalled();
      await handler({ ...options, req: request });
      expect(respond).toHaveBeenLastCalledWith(true, { released: true });
      await handler({ ...options, req: request });
      expect(respond).toHaveBeenLastCalledWith(true, { released: false });
      expect(STARTUP_UNAVAILABLE_GATEWAY_METHODS).not.toContain(method);
      expect(resolveCoreOperatorGatewayMethodScope(method)).toBe("operator.read");
      expect(takeConnectModelCatalogRelease(client)).toBeUndefined();
    } else {
      schedule();
    }
    expect(schedule).toHaveBeenCalledOnce();
    await publication;
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      {
        type: "req",
        id: "catalog:fixture",
        method: "models.list",
        params: { ...target, view: "configured" },
      },
      client,
      expect.any(Number),
      undefined,
      expect.any(Function),
    );
    return send.mock.calls[0]?.[0];
  };

  const full = (await run()) as { payload: ModelsSnapshotEvent };
  expect(full.payload).toEqual({
    target,
    scope: target,
    catalog,
    revision: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
  });
  const known = full.payload.revision;
  if (!known) {
    throw new Error("expected a full snapshot revision");
  }
  const ack = await run({ known, deferred: true });
  expect(ack).toEqual({
    type: "event",
    event: "models.snapshot",
    payload: { target, scope: target, revision: known, unchanged: true },
  });
  expect(JSON.stringify(ack).length).toBeLessThan(JSON.stringify(full).length);

  for (const change of [
    { recoveryScope: "other" },
    { scopes: ["operator.admin"] },
    { available: false },
  ]) {
    expect(await run({ known, ...change })).toMatchObject({
      payload: { catalog: expect.any(Object), revision: expect.not.stringMatching(known) },
    });
  }
  expect(await run({ known, denied: true })).toMatchObject({ type: "res", ok: false });
  expect(await run({ known, suppressed: true })).toBeUndefined();
  for (const fallback of [{ legacy: true }, { stablePrincipal: false }]) {
    expect(await run({ known, ...fallback })).toEqual({
      type: "event",
      event: "models.snapshot",
      payload: { target, scope: target, catalog },
    });
  }
});
