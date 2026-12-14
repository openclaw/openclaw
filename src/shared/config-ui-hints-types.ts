import type { ConfigSchemaResponse } from "../../packages/gateway-protocol/src/schema/config.js";

export type ConfigUiGroup = NonNullable<ConfigUiHint["groups"]>[number];

export type ConfigUiHint = ConfigUiHints[string];

export type ConfigUiHints = ConfigSchemaResponse["uiHints"];
