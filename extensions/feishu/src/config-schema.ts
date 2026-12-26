import { buildChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { FeishuConfigSchema } from "./config-validator.js";

export * from "./config-validator.js";

export const FeishuChannelConfigSchema = buildChannelConfigSchema(FeishuConfigSchema, {
  jsonSchemaMode: "input",
});
