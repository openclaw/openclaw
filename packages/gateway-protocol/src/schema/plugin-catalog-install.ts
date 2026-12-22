import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { ChatSendSessionKeyString, NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const PluginCatalogClawHubInstallSchema = closedObject({
  source: Type.Literal("clawhub"),
  packageName: NonEmptyString,
});

export const PluginCatalogOfficialInstallSchema = closedObject({
  source: Type.Literal("official"),
  pluginId: NonEmptyString,
});

// Branches stay named schemas: the Swift generator only emits discriminated
// unions whose branches resolve to registered types (see PluginsSessionActionResult).
export const PluginCatalogInstallActionSchema = Type.Union([
  PluginCatalogClawHubInstallSchema,
  PluginCatalogOfficialInstallSchema,
]);

export const PluginCapabilityAcknowledgmentSchema = closedObject({
  reviewToken: NonEmptyString,
});

export const PluginInstallOptions = {
  /** Chat card that requested the install; resume its conversation after activation. */
  sessionKey: Type.Optional(ChatSendSessionKeyString),
  agentId: Type.Optional(NonEmptyString),
  /** False preserves existing enablement policy while installing the source. */
  enable: Type.Optional(Type.Boolean()),
  mode: Type.Optional(stringLiteralUnion(["install", "update"])),
  acknowledgeInstallPolicyWarning: Type.Optional(Type.Literal(true)),
  acknowledgeCapabilities: Type.Optional(PluginCapabilityAcknowledgmentSchema),
};
