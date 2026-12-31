import { z } from "zod";
import { VisitorAccessError } from "./errors.js";
import { VISITOR_NOTE_MAX_CHARS, visitorNoteSchema } from "./grant-record.js";

const emailSchema = z
  .string()
  .trim()
  .max(254)
  .pipe(z.email())
  .transform((email) => email.toLowerCase());
const identityFields = {
  github: z
    .string()
    .trim()
    .min(1)
    .transform((login) => login.toLowerCase())
    .optional(),
  email: emailSchema.optional(),
};
export const revokeSchema = z.strictObject({
  ...identityFields,
  profileId: z.string().trim().min(1).max(128).optional(),
  grantId: z.uuid().optional(),
});
const invitationOptions = {
  days: z.number().int().min(1).max(3650).optional(),
  forever: z.boolean().optional(),
  note: visitorNoteSchema.optional(),
};
const renewalRecipientSchema = z.union([
  z.strictObject({ email: emailSchema }),
  z.strictObject({ githubAccountId: z.number().int().positive().safe() }),
]);
export type VisitorRenewalRecipient = z.infer<typeof renewalRecipientSchema>;
export const renewalSchema = z.union([
  z.strictObject({ grantId: z.uuid(), ...invitationOptions }),
  z
    .strictObject({
      grantId: z.uuid(),
      selectedRecipient: renewalRecipientSchema,
      ...identityFields,
      ...invitationOptions,
    })
    .refine((input) => (input.email !== undefined) !== (input.github !== undefined)),
]);
export type VisitorRenewalInput = z.infer<typeof renewalSchema>;
export const inviteSchema = z
  .strictObject({ ...identityFields, ...invitationOptions })
  .refine((input) => (input.email !== undefined) !== (input.github !== undefined));
export const listSchema = z.strictObject({
  cursor: z
    .string()
    .regex(/^v1:[a-f0-9]{64}:[1-9]\d{0,7}$/)
    .optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export const grantIdSchema = z.uuid();
export function parseVisitorInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new VisitorAccessError(
      `Invalid visitor input. Use a valid email or GitHub login, days from 1 to 3650, or forever: true. A note must be a string of at most ${VISITOR_NOTE_MAX_CHARS} characters.`,
    );
  }
  return result.data;
}
