import { z } from "zod";
import {
  githubOAuthTimestamp as timestamp,
  githubOAuthSecret as secret,
  githubOAuthProfileId as profileId,
  githubOAuthScopes as scopes,
  githubOAuthRefreshFields,
  githubOAuthDeviceFields,
  validGitHubDeviceTiming,
} from "../shared/github-oauth-values.js";

const tokenPair = z.strictObject({
  accessToken: secret,
  refreshToken: secret,
  tokenType: z.literal("bearer"),
  scopes,
  expiresInSeconds: z
    .number()
    .int()
    .positive()
    .max(366 * 86400),
  refreshTokenExpiresInSeconds: z
    .number()
    .int()
    .positive()
    .max(366 * 86400),
});
const deviceFields = {
  requestId: z.string().uuid(),
  createdAtMs: timestamp,
  expiresAtMs: timestamp,
};
const device = z.strictObject({
  ...deviceFields,
  kind: z.literal("device"),
  ...githubOAuthDeviceFields,
  candidate: z.strictObject({ profileId, tokens: tokenPair, receivedAtMs: timestamp }).optional(),
});
const connected = z.strictObject({
  kind: z.literal("connected"),
  profileId,
  ...githubOAuthRefreshFields,
  refreshFailure: z.enum(["expired", "failed"]).optional(),
  refresh: z
    .strictObject({
      operationId: z.string().uuid(),
      tokens: tokenPair.optional(),
      receivedAtMs: timestamp.optional(),
    })
    .optional(),
});
export const userGitHubConnectionSchema = z
  .strictObject({
    version: z.literal(1),
    generation: z.string().uuid(),
    allowConversationalPublishing: z.boolean().optional(),
    selection: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("disconnected") }),
      connected,
    ]),
    pending: z
      .discriminatedUnion("kind", [
        z.strictObject({ ...deviceFields, kind: z.literal("starting") }),
        device,
      ])
      .optional(),
  })
  .superRefine((record, ctx) => {
    const pending = record.pending;
    if (pending && !validGitHubDeviceTiming(pending)) {
      ctx.addIssue({ code: "custom", message: "Invalid device timing" });
    }
    const selection = record.selection;
    if (
      selection.kind === "connected" &&
      (selection.refreshExpiresAtMs <= selection.accessExpiresAtMs ||
        Boolean(selection.refresh?.tokens) !== (selection.refresh?.receivedAtMs !== undefined))
    ) {
      ctx.addIssue({ code: "custom", message: "Invalid refresh state" });
    }
  });

export type UserGitHubConnection = z.infer<typeof userGitHubConnectionSchema>;
export type UserGitHubConnected = z.infer<typeof connected>;
export type UserGitHubDevice = z.infer<typeof device>;
export type UserGitHubTokenPair = z.infer<typeof tokenPair>;

export function requirePendingUserGitHubConnection(
  record: UserGitHubConnection | undefined,
  generation: string,
  requestId: string,
): UserGitHubConnection & { pending: NonNullable<UserGitHubConnection["pending"]> } {
  if (
    !record?.pending ||
    record.generation !== generation ||
    record.pending.requestId !== requestId ||
    record.pending.expiresAtMs <= Date.now()
  ) {
    throw new Error("My GitHub authorization changed or expired; start again.");
  }
  return { ...record, pending: record.pending };
}

export type UserGitHubConnectionAuthority = {
  generation: string;
  selection:
    | { kind: "disconnected" }
    | (Omit<UserGitHubConnected, "refreshToken" | "refresh"> & { refreshing: boolean });
};
const connectionCommitSchema = z.strictObject({
  kind: z.literal("user-github-connection"),
  changedOwners: z.array(z.string()),
  retiredProfileIds: z.array(z.string()),
});
export type UserGitHubConnectionCommit = z.infer<typeof connectionCommitSchema>;

/** Source snapshots carry only the connection facts needed for publication authority. */
export function projectUserGitHubConnectionAuthority(
  connection: UserGitHubConnection | undefined,
): UserGitHubConnectionAuthority | null {
  if (!connection) {
    return null;
  }
  const selected = connection.selection;
  return {
    generation: connection.generation,
    selection:
      selected.kind === "disconnected"
        ? { kind: "disconnected" }
        : {
            kind: selected.kind,
            profileId: selected.profileId,
            accountId: selected.accountId,
            login: selected.login,
            accessExpiresAtMs: selected.accessExpiresAtMs,
            refreshExpiresAtMs: selected.refreshExpiresAtMs,
            refreshFailure: selected.refreshFailure,
            scopes: [...selected.scopes],
            refreshing: Boolean(selected.refresh),
          },
  };
}

export function isUserGitHubConnectionCommit(value: unknown): value is UserGitHubConnectionCommit {
  return connectionCommitSchema.safeParse(value).success;
}

export type UserGitHubConnectionMutation =
  | { kind: "publishingPreference"; enabled: boolean }
  | { kind: "start"; requestId: string; createdAtMs: number; expiresAtMs: number }
  | { kind: "device"; generation: string; requestId: string; device: UserGitHubDevice }
  | {
      kind: "poll";
      generation: string;
      requestId: string;
      deviceCode: string;
      result:
        | { kind: "terminal" }
        | { kind: "candidate"; candidate: NonNullable<UserGitHubDevice["candidate"]> }
        | { kind: "pending"; pollIntervalMs: number; nextPollAtMs: number };
    }
  | {
      kind: "connect";
      generation: string;
      requestId: string;
      profileId: string;
      accountId: number;
      login: string;
    }
  | { kind: "cancel"; requestId: string }
  | { kind: "expire"; nowMs: number }
  | { kind: "beginRefresh"; generation: string; profileId: string; operationId: string }
  | { kind: "disconnect" };

export type UserGitHubRefreshMutation = {
  owner: string;
  profileId: string;
  operationId: string;
  result:
    | { kind: "rotated"; tokens: UserGitHubTokenPair; receivedAtMs: number }
    | { kind: "materialized"; login: string }
    | { kind: "failed"; failure: "failed" | "expired"; restore?: boolean };
};

export type UserGitHubConnectionEntry = { owner: string; connection: UserGitHubConnection };
