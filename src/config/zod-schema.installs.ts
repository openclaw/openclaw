import { z } from "zod";
import { normalizeCatalogIconUrl } from "../shared/catalog-icon-url.js";
import { RecommendedPromptsSchema } from "./zod-schema.recommended-prompts.js";

const presentationText = (max: number) =>
  z.string().trim().min(1).max(max).optional().catch(undefined);

export const ClawHubReleasePresentationSchema = z.object({
  packageName: z.string().min(1),
  version: z.string().min(1),
  displayName: presentationText(256),
  shortDescription: presentationText(2_048),
  longDescription: presentationText(16_384),
  iconUrl: z.string().transform(normalizeCatalogIconUrl).optional().catch(undefined),
  recommendedPrompts: RecommendedPromptsSchema.optional().catch(undefined),
});

const InstallSourceSchema = z.union([
  z.literal("npm"),
  z.literal("archive"),
  z.literal("path"),
  z.literal("clawhub"),
  z.literal("git"),
]);

const InstallRecordShape = {
  source: InstallSourceSchema,
  spec: z.string().optional(),
  sourcePath: z.string().optional(),
  installPath: z.string().optional(),
  version: z.string().optional(),
  resolvedName: z.string().optional(),
  resolvedVersion: z.string().optional(),
  resolvedSpec: z.string().optional(),
  integrity: z.string().optional(),
  shasum: z.string().optional(),
  resolvedAt: z.string().optional(),
  installedAt: z.string().optional(),
  clawhubUrl: z.string().optional(),
  clawhubPackage: z.string().optional(),
  clawhubFamily: z.union([z.literal("code-plugin"), z.literal("bundle-plugin")]).optional(),
  clawhubChannel: z
    .union([z.literal("official"), z.literal("community"), z.literal("private")])
    .optional(),
  clawhubTrustDisposition: z
    .union([
      z.literal("clean"),
      z.literal("review-recommended"),
      z.literal("review-required"),
      z.literal("blocked"),
    ])
    .optional(),
  clawhubTrustScanStatus: z.string().optional(),
  clawhubTrustModerationState: z.string().optional(),
  clawhubTrustReasons: z.array(z.string()).optional(),
  clawhubTrustPending: z.boolean().optional(),
  clawhubTrustStale: z.boolean().optional(),
  clawhubTrustCheckedAt: z.string().optional(),
  clawhubTrustAcknowledgedAt: z.string().optional(),
  artifactKind: z.union([z.literal("legacy-zip"), z.literal("npm-pack")]).optional(),
  artifactFormat: z.union([z.literal("zip"), z.literal("tgz")]).optional(),
  npmIntegrity: z.string().optional(),
  npmShasum: z.string().optional(),
  npmTarballName: z.string().optional(),
  clawpackSha256: z.string().optional(),
  clawpackSpecVersion: z.number().int().nonnegative().optional(),
  clawpackManifestSha256: z.string().optional(),
  clawpackSize: z.number().int().nonnegative().optional(),
  gitUrl: z.string().optional(),
  gitRef: z.string().optional(),
  gitCommit: z.string().optional(),
} as const;

const InstallRecordSchema = z.object(InstallRecordShape);
export type InstallRecordBase = z.infer<typeof InstallRecordSchema>;

const SourceSnapshotDigestSchema = z.strictObject({
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  dependencyClosureDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const SourceSnapshotDigestRecordShape = z.record(z.string(), z.unknown());
const SourceSnapshotDigestsSchema = z
  .custom<Record<string, unknown>>(
    (value) => SourceSnapshotDigestRecordShape.safeParse(value).success,
  )
  .transform((value) => Object.entries(value))
  .pipe(z.array(z.tuple([z.string().min(1), SourceSnapshotDigestSchema])))
  .transform((entries) => Object.fromEntries(entries));

export const StrictPluginInstallRecordSchema = z.object({
  ...InstallRecordShape,
  clawhubBundleManifestVersion: z.string().min(1).nullable().optional().catch(undefined),
  clawhubReleasePresentation: ClawHubReleasePresentationSchema.optional().catch(undefined),
  source: z.union([InstallSourceSchema, z.literal("marketplace")]),
  contextEngineIdsByPlugin: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
  marketplaceName: z.string().optional(),
  marketplaceSource: z.string().optional(),
  marketplacePlugin: z.string().optional(),
  acceptedSurface: z
    .strictObject({
      channels: z.array(z.string().min(1)),
      providers: z.array(z.string().min(1)),
      tools: z.array(z.string().min(1)),
      contracts: z.array(z.string().min(1)),
      hooks: z.array(z.string().min(1)),
      mcpServers: z.array(z.string().min(1)),
      cliCommands: z.array(z.string().min(1)),
      cliBackends: z.array(z.string().min(1)),
      skills: z.array(z.string().min(1)),
      dangerousConfigFlags: z.array(z.string().min(1)),
    })
    .optional(),
  acceptedSurfaceHash: z.string().optional(),
  acceptedSurfaceAt: z.string().optional(),
  acceptedSurfaceIntegrity: z.string().optional(),
  sourceSnapshotDigests: SourceSnapshotDigestsSchema.optional(),
} as const);
export type PluginInstallRecord = z.infer<typeof StrictPluginInstallRecordSchema>;
export type PluginAcceptedDeclaredSurface = NonNullable<PluginInstallRecord["acceptedSurface"]>;
