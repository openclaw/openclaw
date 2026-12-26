import { z } from "zod";
import { isMemberRole } from "../../../packages/openclaw-id-protocol/src/statements/validate.js";

const listingLineageSchema = z.strictObject({
  clawId: z.string().min(1).max(256),
  rootPub: z.string().min(1).max(256),
});
const sourceFields = {
  peerKey: z.string().regex(/^iroh:[a-f0-9]{64}$/),
  authority: listingLineageSchema.extend({
    listedSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    ownerDevice: z.string().min(1).max(256).optional(),
  }),
};

const owner = z.strictObject({ kind: z.literal("owner"), ...sourceFields });
const member = z.strictObject({
  kind: z.literal("member"),
  ...sourceFields,
  accountId: z.string().min(1).max(256),
  role: z.string().refine(isMemberRole, "Invalid member role name"),
});
export const openClawIdRecoveryPrincipalSchema = z.discriminatedUnion("kind", [
  owner,
  z.strictObject({ kind: z.literal("node"), ...sourceFields }),
  member,
]);

const identity = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => Boolean(value.trim()) && value.isWellFormed());
export const generationLineageSchema = z.strictObject({
  v: z.literal(2),
  clawId: identity,
  generation: identity,
});
export const scheduleLineageSchema = z.union([listingLineageSchema, generationLineageSchema]);
const authority = z.union([
  sourceFields.authority,
  generationLineageSchema.extend({ grantId: identity }),
]);
export const operatorRecoveryPrincipalSchema = z.discriminatedUnion("kind", [
  owner.extend({ authority }),
  z.strictObject({ kind: z.literal("node"), ...sourceFields }),
  member.extend({ authority }),
]);

const grantAuthority = generationLineageSchema.extend({ grantId: identity });
export const openClawIdGrantPrincipalSchema = z.discriminatedUnion("kind", [
  owner.extend({ authority: grantAuthority }),
  member.extend({ authority: grantAuthority }),
]);
export type OpenClawIdGrantPrincipal = z.infer<typeof openClawIdGrantPrincipalSchema>;
