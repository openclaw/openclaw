import { isValidAgentId, normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { uniqueValues } from "@openclaw/normalization-core/string-normalization";
import { z } from "zod";
import {
  ADMIN_SCOPE,
  APPROVALS_SCOPE,
  CRON_SCOPE,
  PAIRING_SCOPE,
  QUESTIONS_SCOPE,
  READ_SCOPE,
  SESSION_READ_SCOPE,
  PUBLICATION_READ_SCOPE,
  PUBLICATION_STEER_SCOPE,
  SESSION_WRITE_SCOPE,
  TALK_CONTEXT_SCOPE,
  TALK_SCOPE,
  TALK_SECRETS_SCOPE,
  WRITE_SCOPE,
} from "../gateway/operator-scopes.js";

export const OperatorScopeSchema = z.enum([
  ADMIN_SCOPE,
  READ_SCOPE,
  WRITE_SCOPE,
  CRON_SCOPE,
  SESSION_READ_SCOPE,
  PUBLICATION_READ_SCOPE,
  PUBLICATION_STEER_SCOPE,
  SESSION_WRITE_SCOPE,
  APPROVALS_SCOPE,
  QUESTIONS_SCOPE,
  PAIRING_SCOPE,
  TALK_SCOPE,
  TALK_SECRETS_SCOPE,
  TALK_CONTEXT_SCOPE,
]);

export const GatewayOperatorRoleDefinitionSchema = z.strictObject({
  sessions: z
    .strictObject({
      others: z.enum(["none", "invited", "view", "suggest", "write"]),
      maxInvitedAccess: z.enum(["read", "suggest", "send"]).optional(),
      invitedPermission: z.enum(["read-only", "guarded", "workspace", "full"]).optional(),
      invitedTools: z.array(z.string().trim().min(1)).transform(uniqueValues).optional(),
      invitedAlsoAllow: z.array(z.string().trim().min(1)).transform(uniqueValues).optional(),
    })
    .refine(
      (sessions) =>
        sessions.invitedPermission === undefined ||
        sessions.others === "invited" ||
        sessions.maxInvitedAccess !== undefined,
      {
        message:
          'invitedPermission requires sessions.others "invited" or sessions.maxInvitedAccess',
        path: ["invitedPermission"],
      },
    )
    .refine(
      (sessions) =>
        sessions.maxInvitedAccess === undefined ||
        sessions.others === "invited" ||
        sessions.others === "view" ||
        sessions.others === "suggest",
      {
        message: 'maxInvitedAccess requires sessions.others to be "invited", "view", or "suggest"',
        path: ["maxInvitedAccess"],
      },
    )
    .refine(
      (sessions) => sessions.invitedTools === undefined || sessions.maxInvitedAccess !== undefined,
      {
        message: "invitedTools requires sessions.maxInvitedAccess",
        path: ["invitedTools"],
      },
    )
    .refine(
      (sessions) =>
        sessions.invitedAlsoAllow === undefined || sessions.maxInvitedAccess !== undefined,
      {
        message: "invitedAlsoAllow requires sessions.maxInvitedAccess",
        path: ["invitedAlsoAllow"],
      },
    )
    .refine(
      (sessions) => sessions.invitedTools === undefined || sessions.invitedAlsoAllow === undefined,
      {
        message:
          "sessions policy cannot set both invitedTools and invitedAlsoAllow in the same scope (merge invitedAlsoAllow into invitedTools, or remove invitedTools and use defaults + invitedAlsoAllow)",
      },
    ),
  sandbox: z.enum(["inherit", "required"]).optional(),
  agents: z.union([
    z.literal("*"),
    z
      .array(z.string().trim().min(1).refine(isValidAgentId, "Invalid agent id"))
      .transform((agents) => uniqueValues(agents.map(normalizeAgentId))),
  ]),
  projects: z
    .union([z.literal("*"), z.array(z.string().trim().min(1)).transform(uniqueValues)])
    .optional(),
  workerProfiles: z.array(z.string().trim().min(1)).transform(uniqueValues).optional(),
  modelPolicy: z
    .strictObject({
      sourceAgent: z
        .string()
        .trim()
        .min(1)
        .refine(isValidAgentId, "Invalid agent id")
        .transform(normalizeAgentId)
        .optional(),
      allow: z.array(z.string().trim().min(1)).optional(),
      deny: z.array(z.string().trim().min(1)).optional(),
    })
    .optional(),
  accessPrograms: z
    .strictObject({
      cyber: z
        .array(z.enum(["daybreak_blue", "daybreak_red"]))
        .transform((programs) => uniqueValues(programs)),
    })
    .optional(),
  scopes: z.array(OperatorScopeSchema).transform((scopes) => uniqueValues(scopes)),
  accessPolicyPlugin: z.string().trim().min(1).max(128).optional(),
});
