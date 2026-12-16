import { Type, type Static } from "typebox";
export const AGENT_ID = "^[a-z][a-z0-9_-]{0,63}$";
export const STORE_KEY = "^[a-z][a-z0-9-]{0,47}$";
export const GRANT_SESSION_KEY = "^agent:[a-z][a-z0-9_-]{0,63}:\\S{1,440}$";

const agent = Type.String({ pattern: AGENT_ID });
const storeKey = Type.String({ pattern: STORE_KEY });
const revision = Type.String({ pattern: "^[a-f0-9]{64}$" });
const requestId = Type.String({
  pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",
});
const message = Type.String({ maxLength: 1000 });

export const StoreState = Type.Union([
  Type.Literal("unprovisioned"),
  Type.Literal("initializing"),
  Type.Literal("ready"),
  Type.Literal("unavailable"),
  Type.Literal("recovery-required"),
]);
export type StoreState = Static<typeof StoreState>;

export const StoreEntry = Type.Object(
  {
    binding: Type.String({ maxLength: 120 }),
    kind: Type.Union([Type.Literal("named"), Type.Literal("isolated")]),
    key: Type.Optional(storeKey),
    owner: Type.Optional(agent),
    label: Type.String({ maxLength: 120 }),
    members: Type.Array(agent, { maxItems: 100 }),
    retained: Type.Boolean(),
    state: StoreState,
    records: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type StoreEntry = Static<typeof StoreEntry>;

const AgentEntry = Type.Object(
  {
    id: Type.String({ maxLength: 120 }),
    name: Type.String({ maxLength: 120 }),
    supported: Type.Boolean(),
    binding: Type.Optional(Type.String({ maxLength: 120 })),
    issue: Type.Optional(message),
  },
  { additionalProperties: false },
);
type AgentEntry = Static<typeof AgentEntry>;

const grantAccess = Type.Union([Type.Literal("read"), Type.Literal("read-write")]);
export type GrantAccess = Static<typeof grantAccess>;
const grantSessionKey = Type.String({ pattern: GRANT_SESSION_KEY, maxLength: 512 });
const GrantEntry = Type.Object(
  { sessionKey: grantSessionKey, agent: Type.String({ maxLength: 120 }), access: grantAccess },
  { additionalProperties: false },
);
export type GrantEntry = Static<typeof GrantEntry>;

export const StoresSnapshot = Type.Object(
  {
    revision,
    grants: Type.Object(
      { revision, entries: Type.Array(GrantEntry, { maxItems: 500 }) },
      { additionalProperties: false },
    ),
    defaultAgent: Type.Optional(Type.String({ maxLength: 120 })),
    agents: Type.Array(AgentEntry, { maxItems: 200 }),
    stores: Type.Array(StoreEntry, { maxItems: 500 }),
    canChange: Type.Boolean(),
    changeUnavailable: Type.Optional(message),
    issues: Type.Array(message, { maxItems: 50 }),
  },
  { additionalProperties: false },
);
export type StoresSnapshot = Static<typeof StoresSnapshot>;

export const StoreChange = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("share_existing"),
      label: Type.String({ minLength: 1, maxLength: 80 }),
      agents: Type.Array(agent, { minItems: 1, maxItems: 99 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("use_named"), store: storeKey },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal("use_own") }, { additionalProperties: false }),
]);
export type StoreChange = Static<typeof StoreChange>;

export const StoresChangeInput = Type.Object(
  {
    requestId,
    expectedRevision: revision,
    agent,
    change: StoreChange,
  },
  { additionalProperties: false },
);
export type StoresChangeInput = Static<typeof StoresChangeInput>;

export const GrantChangeInput = Type.Object(
  {
    expectedRevision: revision,
    sessionKey: grantSessionKey,
    access: Type.Union([grantAccess, Type.Literal("none")]),
  },
  { additionalProperties: false },
);
export type GrantChangeInput = Static<typeof GrantChangeInput>;

const ChangeOutcome = Type.Union([
  Type.Literal("applied"),
  Type.Literal("not-applied"),
  Type.Literal("conflict"),
  Type.Literal("forbidden"),
  Type.Literal("invalid"),
  Type.Literal("pending"),
  Type.Literal("unknown"),
]);
export const StoresChangeOutput = Type.Object(
  {
    outcome: ChangeOutcome,
    message,
    snapshot: Type.Optional(StoresSnapshot),
  },
  { additionalProperties: false },
);
export type StoresChangeOutput = Static<typeof StoresChangeOutput>;

export const AgentProxyInput = Type.Object(
  {
    agent,
    operation: Type.String({ pattern: "^[a-z][a-z_]{0,40}$" }),
    input: Type.Unknown(),
  },
  { additionalProperties: false },
);
export type AgentProxyInput = Static<typeof AgentProxyInput>;
