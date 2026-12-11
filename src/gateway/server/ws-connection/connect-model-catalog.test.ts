import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type { ModelsSnapshotEvent } from "../../../../packages/gateway-protocol/src/index.js";
import { gatewayConnect } from "../client-fixtures.test-support.js";
import type { GatewayWsClient } from "../ws-types.js";
import { publishConnectModelCatalog } from "./connect-model-catalog.js";

const target = { agentId: "main", sessionKey: "agent:main:example" };
const catalog = {
  models: [{ id: "fixed", name: "Fixed ".repeat(48), provider: "fixture", available: true }],
};

it("makes conditional publication a consequence of the current authorized wire response", async () => {
  const run = async ({
    known = "",
    recoveryScope = "reader",
    scopes = ["operator.read"],
    available = true,
    denied = false,
    suppressed = false,
    legacy = false,
    reorder = false,
    stablePrincipal = true,
    unavailableUntil,
  }: {
    known?: string;
    recoveryScope?: string;
    scopes?: string[];
    available?: boolean;
    denied?: boolean;
    suppressed?: boolean;
    legacy?: boolean;
    reorder?: boolean;
    stablePrincipal?: boolean;
    unavailableUntil?: number;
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
        caps: [GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT],
        modelCatalog: target,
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
            : {
                payload: {
                  models: [
                    {
                      ...(reorder
                        ? { provider: "fixture", name: catalog.models[0]!.name, id: "fixed" }
                        : catalog.models[0]),
                      available,
                      ...(unavailableUntil === undefined ? {} : { unavailableUntil }),
                    },
                  ],
                },
              }),
        });
      }
    });
    await publishConnectModelCatalog(
      { getClient: () => client, connId: client.connId, send, buildRequestContext: vi.fn() },
      { dispatch },
      legacy ? undefined : known,
    );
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
  const ack = await run({ known, reorder: true });
  expect(ack).toEqual({
    type: "event",
    event: "models.snapshot",
    payload: { target, scope: target, revision: known, unchanged: true },
  });
  const legacy = await run({ legacy: true });
  // Compare to the old full frame, budgeting the added challenge and masked
  // connect fields plus header growth. This is not a compressed wire benchmark.
  const negotiationBytes =
    Buffer.byteLength(JSON.stringify("model-catalog-revision")) +
    Buffer.byteLength(JSON.stringify({ knownModelCatalogRevision: known })) +
    16;
  expect(Buffer.byteLength(JSON.stringify(ack)) + negotiationBytes).toBeLessThan(
    Buffer.byteLength(JSON.stringify(legacy)),
  );
  expect(await run()).toEqual(full);
  const deadline = 2_000_000_000_000;
  const cooling = (await run({ available: false, unavailableUntil: deadline })) as {
    payload: ModelsSnapshotEvent;
  };
  expect(cooling.payload.revision).toBeDefined();
  expect(await run({ available: false, unavailableUntil: deadline })).toEqual(cooling);
  expect(
    await run({
      available: false,
      unavailableUntil: deadline + 1,
      known: cooling.payload.revision,
    }),
  ).toMatchObject({
    payload: { catalog: { models: [{ unavailableUntil: deadline + 1 }] } },
  });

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
