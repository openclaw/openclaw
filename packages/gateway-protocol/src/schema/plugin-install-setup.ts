import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const PLUGIN_INSTALL_SETUP_EVENT = "plugin.install-setup";

const label = Type.String({ minLength: 1, maxLength: 512 });
export const PluginInstallSetupSchema = closedObject({
  serviceId: Type.String({ minLength: 1, maxLength: 128 }),
  description: Type.String({ minLength: 1, maxLength: 1024 }),
  downloads: Type.Array(
    closedObject({
      label,
      url: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https?://" }),
      bytes: Type.Integer({ minimum: 0 }),
    }),
    { maxItems: 16 },
  ),
  resources: Type.Array(label, { maxItems: 16 }),
  configChanges: Type.Array(closedObject({ path: label, description: label }), { maxItems: 16 }),
});
export type PluginInstallSetup = Static<typeof PluginInstallSetupSchema>;

export const PluginInstallSetupReviewSchema = closedObject({
  reviewToken: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  plugins: Type.Array(
    closedObject({ pluginId: label, name: label, setup: PluginInstallSetupSchema }),
    { minItems: 1, maxItems: 128 },
  ),
});
export type PluginInstallSetupReview = Static<typeof PluginInstallSetupReviewSchema>;

export const PluginInstallSetupStatusSchema = closedObject({
  requestId: label,
  status: stringLiteralUnion([
    "pending",
    "running",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  message: Type.Optional(label),
});
export type PluginInstallSetupStatus = Static<typeof PluginInstallSetupStatusSchema>;

export const PluginInstallSetupEventSchema = closedObject({
  pluginId: label,
  setup: PluginInstallSetupStatusSchema,
});
