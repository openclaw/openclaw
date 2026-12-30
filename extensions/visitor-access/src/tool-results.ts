import { Type, type Static } from "typebox";

const expiresAtSchema = Type.Union([Type.String(), Type.Null()], {
  description: "Null means an explicit forever grant.",
});

const visitorAccountSeatsSchema = Type.Object(
  {
    status: Type.Union([Type.Literal("available"), Type.Literal("full"), Type.Literal("unknown")]),
    capacity: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    occupied: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    remaining: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    diagnostics: Type.Array(Type.String()),
  },
  {
    additionalProperties: false,
    description:
      "Fresh account-wide seat observation, not reserved capacity or a login guarantee. Null means unavailable, never zero inferred from failure.",
  },
);
export type VisitorAccountSeats = Static<typeof visitorAccountSeatsSchema>;

const invitationSetupSchema = Type.Union([Type.Literal("configured"), Type.Literal("blocked")], {
  description: "Setup for a new target, not a test of write permissions or sign-in.",
});
export const visitorCheckDetailsSchema = Type.Object(
  {
    email: invitationSetupSchema,
    github: invitationSetupSchema,
    role: Type.Optional(Type.String()),
    roleError: Type.Optional(Type.String()),
    githubMappingError: Type.Optional(Type.String()),
    policy: Type.Union([
      Type.Literal("present"),
      Type.Literal("missing"),
      Type.Literal("unavailable"),
    ]),
    policyError: Type.Optional(Type.String()),
    usedVisitors: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    maxVisitors: Type.Integer(),
    defaultTtlDays: Type.Union([Type.Integer(), Type.Null()]),
    accountSeats: visitorAccountSeatsSchema,
    signInUrl: Type.Optional(Type.String()),
    sandbox: Type.Literal("unverified"),
  },
  { additionalProperties: false },
);
export type VisitorCheckDetails = Static<typeof visitorCheckDetailsSchema>;

export const visitorInviteDetailsSchema = Type.Object(
  {
    outcome: Type.Union([Type.Literal("invited"), Type.Literal("renewed")]),
    accountSeats: visitorAccountSeatsSchema,
    grantId: Type.String(),
    email: Type.Optional(Type.String()),
    githubAccountId: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    githubLogin: Type.Optional(Type.String()),
    expiresAt: expiresAtSchema,
    gatewayAccess: Type.String(),
    signInUrl: Type.Optional(
      Type.String({
        description: "Absent without gateway.publicOrigin or when the Control UI is disabled.",
      }),
    ),
    noteStored: Type.Boolean({ description: "Whether the grant now carries an inviter note." }),
    invitationText: Type.String({
      description: "Plain text for the inviter to hand to the visitor; contains no credentials.",
    }),
  },
  {
    additionalProperties: false,
    oneOf: [{ required: ["email"] }, { required: ["githubAccountId"] }],
  },
);

export const visitorRevokeDetailsSchema = Type.Object(
  {
    outcome: Type.Union([Type.Literal("revoked"), Type.Literal("not_found")]),
    stop: Type.Union(
      [
        Type.Object({ status: Type.Literal("stopped") }, { additionalProperties: false }),
        Type.Object(
          {
            status: Type.Literal("unconfirmed"),
            workerIds: Type.Optional(Type.Array(Type.String())),
          },
          { additionalProperties: false },
        ),
      ],
      {
        description:
          "Whether started work settled; an unconfirmed result does not undo committed access revocation.",
      },
    ),
    emails: Type.Array(Type.String()),
    githubAccountIds: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    ),
    githubLogin: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const visitorListDetailsSchema = Type.Object(
  {
    accountSeats: visitorAccountSeatsSchema,
    counts: Type.Object(
      {
        recorded: Type.Integer(),
        inPolicy: Type.Integer(),
        unmanaged: Type.Integer(),
        missingFromPolicy: Type.Integer(),
      },
      { additionalProperties: false },
    ),
    grants: Type.Array(
      Type.Object(
        {
          email: Type.Optional(
            Type.String({ description: "Grant selector; pass this email to visitor_revoke." }),
          ),
          githubAccountId: Type.Optional(
            Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          ),
          grantId: Type.Optional(
            Type.String({ description: "Stable selector for canceling this invitation." }),
          ),
          profileId: Type.Optional(Type.String({ description: "Person ID for visitor_revoke." })),
          githubLogin: Type.Optional(
            Type.String({
              description:
                "Current verified GitHub identity selected by the Gateway profile, when available. Use grantId to cancel one invitation; GitHub input selects its immutable account and the person's recorded grants.",
            }),
          ),
          invitedAt: Type.String(),
          expiresAt: expiresAtSchema,
          state: Type.Union(
            [Type.Literal("managed"), Type.Literal("expired"), Type.Literal("missing_from_policy")],
            {
              description:
                "Missing policy membership takes precedence; expired grants await provider cleanup.",
            },
          ),
          welcome: Type.Optional(
            Type.Object(
              {
                state: Type.Union([
                  Type.Literal("pending"),
                  Type.Literal("ready"),
                  Type.Literal("failed"),
                ]),
                sessionKey: Type.Optional(
                  Type.String({
                    description:
                      "This invitation's welcome session, once reserved. A deleted session is not recreated.",
                  }),
                ),
              },
              {
                additionalProperties: false,
                description:
                  "Welcome-session progress for this invitation; absent on grants recorded before onboarding.",
              },
            ),
          ),
          gatewayAccess: Type.String(),
        },
        {
          additionalProperties: false,
          oneOf: [{ required: ["email"] }, { required: ["githubAccountId"] }],
        },
      ),
    ),
    unmanaged: Type.Array(
      Type.Object(
        {
          email: Type.Optional(Type.String()),
          githubAccountId: Type.Optional(
            Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          ),
          gatewayAccess: Type.String(),
        },
        {
          additionalProperties: false,
          oneOf: [{ required: ["email"] }, { required: ["githubAccountId"] }],
        },
      ),
    ),
    omitted: Type.Integer({
      minimum: 0,
      description: "Rows remaining after this page; counts describe the whole inventory.",
    }),
    nextCursor: Type.Union([Type.String(), Type.Null()], {
      description:
        "Pass as cursor to visitor_list for the next page. Null means complete. A changed inventory requires restarting without cursor; access and metadata are read fresh on each page.",
    }),
  },
  { additionalProperties: false },
);

export const visitorToolErrorSchema = Type.Object(
  { error: Type.Literal(true) },
  { additionalProperties: false },
);

export type VisitorInviteDetails = Static<typeof visitorInviteDetailsSchema>;
export type VisitorRevokeDetails = Static<typeof visitorRevokeDetailsSchema>;
export type VisitorListDetails = Static<typeof visitorListDetailsSchema>;
