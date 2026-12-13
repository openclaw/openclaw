import type { ConfigUiHint } from "../../shared/config-ui-hints-types.js";
import type { JsonSchemaObject } from "../../shared/json-schema.types.js";

export type ChannelConfigUiHint = Pick<
  ConfigUiHint,
  | "label"
  | "help"
  | "tags"
  | "advanced"
  | "sensitive"
  | "placeholder"
  | "presentation"
  | "directoryPicker"
  | "itemTemplate"
>;

export type ChannelConfigRuntimeIssue = {
  path?: Array<string | number>;
  message?: string;
  code?: string;
} & Record<string, unknown>;

export type ChannelConfigRuntimeSchema = {
  safeParse: (value: unknown) =>
    | {
        success: true;
        data: unknown;
      }
    | {
        success: false;
        issues: ChannelConfigRuntimeIssue[];
      };
};

export type ChannelConfigSchema = {
  schema: JsonSchemaObject;
  uiHints?: Record<string, ChannelConfigUiHint>;
  runtime?: ChannelConfigRuntimeSchema;
};
