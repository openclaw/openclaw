---
summary: "TypeBox schemas as the single source of truth for the gateway protocol"
read_when:
  - Updating protocol schemas or codegen
title: "TypeBox"
---

[TypeBox](https://github.com/sinclairzx81/typebox) schemas define the **Gateway WebSocket protocol**: handshake, requests, responses, and events. Runtime validation, the JSON Schema export, and the Swift and Kotlin models are all generated from them. This page is for people who write clients or change the protocol.

For the protocol overview, start with [Gateway architecture](/concepts/architecture).

<a id="mental-model-30-seconds" />

## Frames

Every Gateway WS message is one of three frames:

- **Request**: `{ type: "req", id, method, params }`
- **Response**: `{ type: "res", id, ok, payload | error }`
- **Event**: `{ type: "event", event, payload, seq?, stateVersion? }`

The first frame **must** be a `connect` request. After that, clients call methods (e.g. `health`, `send`, `chat.send`) and subscribe to events (e.g. `presence`, `tick`, `agent`).

Connection flow (minimal):

```text
Client                    Gateway
  |---- req:connect -------->|
  |<---- res:hello-ok --------|
  |<---- event:tick ----------|
  |---- req:health ---------->|
  |<---- res:health ----------|
```

Common methods and events:

| Category   | Examples                                                   | Notes                                        |
| ---------- | ---------------------------------------------------------- | -------------------------------------------- |
| Core       | `connect`, `health`, `status`                              | `connect` must be first                      |
| Messaging  | `send`, `agent`, `agent.wait`, `system-event`, `logs.tail` | side-effecting methods need `idempotencyKey` |
| Chat       | `chat.history`, `chat.send`, `chat.abort`                  | WebChat uses these                           |
| Sessions   | `sessions.list`, `sessions.patch`, `sessions.delete`       | session admin                                |
| Automation | `wake`, `cron.list`, `cron.run`, `cron.runs`               | wake and cron control                        |
| Nodes      | `node.list`, `node.invoke`, `node.pair.*`                  | Gateway WS plus node actions                 |
| Events     | `tick`, `presence`, `agent`, `chat`, `health`, `shutdown`  | server push                                  |

`hello-ok` lists methods and events in `features.methods` and `features.events`. That list is conservative: some helper methods work without being advertised.

Every inbound frame is validated against its schema.

## Example frames

Connect (first message):

```json
{
  "type": "req",
  "id": "c1",
  "method": "connect",
  "params": {
    "minProtocol": 3,
    "maxProtocol": 4,
    "client": {
      "id": "openclaw-macos",
      "displayName": "macos",
      "version": "1.0.0",
      "platform": "macos 15.1",
      "mode": "ui",
      "instanceId": "A1B2"
    }
  }
}
```

Hello-ok response:

```json
{
  "type": "res",
  "id": "c1",
  "ok": true,
  "payload": {
    "type": "hello-ok",
    "protocol": 4,
    "server": { "version": "dev", "connId": "ws-1" },
    "features": { "methods": ["health"], "events": ["tick"] },
    "snapshot": {
      "presence": [],
      "health": {},
      "stateVersion": { "presence": 0, "health": 0 },
      "uptimeMs": 0
    },
    "auth": { "role": "operator", "scopes": ["operator.read"] },
    "policy": { "maxPayload": 1048576, "maxBufferedBytes": 1048576, "tickIntervalMs": 30000 }
  }
}
```

Request and response:

```json
{ "type": "req", "id": "r1", "method": "health" }
```

```json
{ "type": "res", "id": "r1", "ok": true, "payload": { "ok": true } }
```

Event:

```json
{ "type": "event", "event": "tick", "payload": { "ts": 1730000000 }, "seq": 12 }
```

## Minimal client (Node.js)

Smallest useful flow: connect + health.

```ts
import { WebSocket } from "ws";

const ws = new WebSocket("ws://127.0.0.1:18789");

ws.on("open", () => {
  ws.send(
    JSON.stringify({
      type: "req",
      id: "c1",
      method: "connect",
      params: {
        minProtocol: 4,
        maxProtocol: 4,
        client: {
          id: "cli",
          displayName: "example",
          version: "dev",
          platform: "node",
          mode: "cli",
        },
      },
    }),
  );
});

ws.on("message", (data) => {
  const msg = JSON.parse(String(data));
  if (msg.type === "res" && msg.id === "c1" && msg.ok) {
    ws.send(JSON.stringify({ type: "req", id: "h1", method: "health" }));
  }
  if (msg.type === "res" && msg.id === "h1") {
    console.log("health:", msg.payload);
    ws.close();
  }
});
```

## Versioning and compatibility

- The current protocol version is `4` (`PROTOCOL_VERSION` in `packages/gateway-protocol/src/version.ts`).
- Clients send `minProtocol` and `maxProtocol`. The server rejects ranges that do not include its version.
- Clients should tolerate unknown frame types.

## Schema conventions

<a id="schema-patterns-and-conventions" />

- Most objects use `additionalProperties: false`, so unknown fields are rejected.
- IDs and method or event names use `NonEmptyString`.
- Methods with side effects usually require an `idempotencyKey` (for example `send`, `poll`, `agent`, and `chat.send`).
- The `internalEvents` field on `agent` is internal. Do not use it from clients.

## JSON Schema

<a id="live-schema-json" />

The export uses JSON Schema draft-07. The published beta schema is at [`protocol.schema.json`](https://unpkg.com/@openclaw/gateway-protocol@beta/protocol.schema.json). To build it from a checkout, run `pnpm protocol:gen`; the output is `dist/protocol.schema.json`.

<a id="how-the-schemas-are-used-at-runtime" />

## Where the schemas live

| What                                         | Path                                                                |
| -------------------------------------------- | ------------------------------------------------------------------- |
| Schemas                                      | `packages/gateway-protocol/src/schema/*.ts`                         |
| Shared export list                           | `packages/gateway-protocol/src/schema-modules.ts`                   |
| Schemas excluded from the generated protocol | `packages/gateway-protocol/src/schema/protocol-schema-selection.ts` |
| Runtime validators                           | `packages/gateway-protocol/src/validator-registry.ts`               |
| Advertised methods and events                | `src/gateway/server-methods-list.ts`, `src/gateway/events.ts`       |
| Method scopes                                | `src/gateway/method-scopes.ts`                                      |
| Node client                                  | `src/gateway/client.ts`                                             |

## Add a method

<a id="worked-example-add-a-method-end-to-end" />
<a id="when-you-change-schemas" />

This example adds a `system.echo` request that returns `{ ok: true, text }`.

1. Add the schemas and their types to the closest module, here `packages/gateway-protocol/src/schema/system-info.ts`:

   ```ts
   export const SystemEchoParamsSchema = Type.Object(
     { text: NonEmptyString },
     { additionalProperties: false },
   );

   export const SystemEchoResultSchema = Type.Object(
     { ok: Type.Boolean(), text: NonEmptyString },
     { additionalProperties: false },
   );

   export type SystemEchoParams = Static<typeof SystemEchoParamsSchema>;
   export type SystemEchoResult = Static<typeof SystemEchoResultSchema>;
   ```

   Every `*Schema` export in `schema-modules.ts` joins the generated protocol. Export new modules there, and add helper-only schemas to `EXCLUDED_SCHEMA_EXPORTS`.

2. Export a validator from `packages/gateway-protocol/src/validator-registry.ts`:

   ```ts
   export const validateSystemEchoParams = compile(S.SystemEchoParamsSchema);
   ```

3. Add the handler in `src/gateway/server-methods/system.ts`:

   ```ts
   export const systemHandlers: GatewayRequestHandlers = {
     "system.echo": ({ params, respond }) => {
       const text = String(params.text ?? "");
       respond(true, { ok: true, text });
     },
   };
   ```

   `src/gateway/server-methods.ts` already merges `systemHandlers`. Register a new handler group there.

4. Add `"system.echo"` to `listGatewayMethods` in `src/gateway/server-methods-list.ts`. For an event, use `src/gateway/events.ts`.
5. If operators or nodes can call the method, classify it in `src/gateway/method-scopes.ts`.
6. Run `pnpm protocol:check`.
7. Add a server test in `src/gateway/server.*.test.ts` and document the method.

Commit the schema and generator changes together. Do not commit generated output.

## Generate the models

<a id="current-pipeline" />
<a id="swift-codegen-behavior" />

`pnpm install`, `pnpm build`, and the native app builds generate the models for you.

| Command                                                   | Does                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `pnpm protocol:gen`                                       | Writes the JSON Schema.                                                          |
| `pnpm protocol:gen:swift`                                 | Writes Swift models under `apps/shared/OpenClawKit/.build/protocol`.             |
| `pnpm protocol:gen:kotlin`                                | Writes Kotlin models under `apps/android/app/build/generated/openclaw-protocol`. |
| `pnpm protocol:check`                                     | Checks the schemas and all generated output.                                     |
| `pnpm protocol:check:swift`, `pnpm protocol:check:kotlin` | Checks one platform.                                                             |

When you change schemas, review the generated Swift declarations for renamed types.

## Related

- [Rich output protocol](/reference/rich-output-protocol)
- [RPC adapters](/reference/rpc)
