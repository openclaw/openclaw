import { z } from "zod";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";

const RedirectedGenerationSchema = z.object({
  root: z.string().min(1),
  directoryIdentity: z.string().min(1),
  tokenIdentity: z.string().min(1),
});

export const SourceAdmissionReceiptSchema = z.object({
  signature: z.string().min(1),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  nativeArtifacts: z.record(
    z.string(),
    z.object({
      sourceIdentity: z.string().min(1),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      sizeBytes: z.number().int().nonnegative().safe(),
      capturedPath: z.string().min(1),
      namespace: z.string().min(1),
      capturedIdentity: z.string().min(1),
    }),
  ),
  nativeNamespaces: z.record(
    z.string(),
    z.object({
      sourceDirectory: z.string().min(1),
      capturedRoot: z.string().min(1),
      managed: z.boolean(),
      referenceRoot: z.string().min(1).optional(),
      redirectedGeneration: RedirectedGenerationSchema.optional(),
      members: z.record(
        z.string(),
        z.object({
          source: z.string().min(1),
          sourceIdentity: z.string().min(1),
          capturedIdentity: z.string().min(1),
          boundaryChecked: z.boolean(),
          contentHash: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          sizeBytes: z.number().int().nonnegative().safe().optional(),
        }),
      ),
    }),
  ),
  priorGenerationOutputs: z.record(z.string(), RedirectedGenerationSchema).optional(),
});

export type PluginSourceAdmissionReceipt = SchemaContract<
  z.infer<typeof SourceAdmissionReceiptSchema>
>;
export type PluginNativeArtifactFact = PluginSourceAdmissionReceipt["nativeArtifacts"][string];
export type PluginNativeNamespaceFact = PluginSourceAdmissionReceipt["nativeNamespaces"][string];

export type PluginSourceAdmissionPublication = {
  pluginId: string;
  rootDir: string;
  installRecordHash?: string;
  key: string;
  receipt: PluginSourceAdmissionReceipt;
  collectedGenerationOutputs?: PluginSourceAdmissionReceipt["priorGenerationOutputs"];
};
