import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });
type GatewayHarness = Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
let harness: GatewayHarness;
let deviceSeq = 0;

beforeAll(async () => {
  harness = await createGatewaySuiteHarness({
    serverOptions: { auth: { mode: "token", token: "secret" } },
  });
});
afterAll(() => harness.close());

async function createRelaySession(scopes: string[], sessionContext?: string) {
  const ws = await harness.openWs();
  try {
    await connectOk(ws, {
      deviceIdentityPath: path.join(
        process.env.OPENCLAW_STATE_DIR!,
        `talk-session-context-device-${deviceSeq++}`,
        "client",
        "credentials.sqlite",
      ),
      scopes,
      token: "secret",
    });
    const { ok, error } = await rpcReq(
      ws,
      "talk.session.create",
      {
        sessionKey: "agent:main:main",
        mode: "realtime",
        transport: "gateway-relay",
        ...(sessionContext === undefined ? {} : { sessionContext }),
      },
      60_000,
    );
    return { ok, error };
  } finally {
    ws.close();
  }
}

it.each([
  { scopes: ["operator.talk"] },
  { scopes: ["operator.write"] },
  { scopes: ["operator.talk", "operator.talk.secrets"] },
])("refuses session context for a connection holding only $scopes", async ({ scopes }) => {
  expect(await createRelaySession(scopes, "Outbound call.")).toMatchObject({
    ok: false,
    error: {
      code: "FORBIDDEN",
      message: "missing scope: operator.talk.context",
      details: {
        code: "MISSING_SCOPE",
        missingScope: "operator.talk.context",
        requiredScopes: ["operator.talk", "operator.talk.context"],
      },
    },
  });
});

it("admits session context with the talk context grant like a request without it", async () => {
  const withoutContext = await createRelaySession(["operator.talk"]);
  const withGrant = await createRelaySession(
    ["operator.talk", "operator.talk.context"],
    "Outbound call.",
  );

  expect(withGrant.error?.code).not.toBe("FORBIDDEN");
  expect(withGrant).toEqual(withoutContext);
});
