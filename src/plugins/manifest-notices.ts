import { valid as validVersion } from "semver";
import { z } from "zod";

const line = (max: number) =>
  z
    .string()
    .transform((value) =>
      value
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .pipe(z.string().min(1).max(max));

const note = {
  title: line(120),
  body: line(280).optional(),
  page: z.strictObject({
    id: z.string().min(1).max(256),
    params: z
      .record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().max(256))
      .refine((value) => Object.keys(value).length <= 8, "must have at most 8 entries")
      .optional(),
  }),
};

const noticesSchema = z.strictObject({
  setup: z.strictObject(note).optional(),
  whatsNew: z
    .array(
      z.strictObject({
        version: z.string().refine((value) => validVersion(value) !== null, "must be a version"),
        ...note,
      }),
    )
    .max(20)
    .optional(),
});

export type PluginManifestNotices = z.infer<typeof noticesSchema>;

export function validatePluginManifestNotices(
  value: unknown,
): { ok: true; notices?: PluginManifestNotices } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true };
  }
  const result = noticesSchema.safeParse(value);
  if (result.success) {
    return { ok: true, notices: result.data };
  }
  const [issue] = result.error.issues;
  return {
    ok: false,
    error: `${issue?.path.join(".") || "notices"}: ${issue?.message ?? "invalid value"}`,
  };
}
