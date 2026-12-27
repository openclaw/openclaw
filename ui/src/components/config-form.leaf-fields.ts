import { resolveStructuredDraftInitialValue } from "./config-form-structured-draft.ts";
import { resolveConfigObjectFields } from "./config-form.node.collection.ts";
import { isSecretRefObject, type ConfigNodeRenderParams } from "./config-form.node.shared.ts";
import { resolveConfigFieldMeta } from "./config-form.search.ts";
import { pathKey, schemaType } from "./config-form.shared.ts";

export type ConfigLeafField = ConfigNodeRenderParams & {
  label: string;
  help?: string;
  property: string;
};

export function flattenConfigLeafFields(
  params: ConfigNodeRenderParams,
  rootProperty: string,
  ancestors: string[] = [],
): ConfigLeafField[] {
  const { label, help } = resolveConfigFieldMeta(params.path, params.schema, params.hints);
  const labels = [...ancestors, label];
  const initial = resolveStructuredDraftInitialValue(params);
  if (
    schemaType(params.schema) === "object" &&
    params.schema.properties &&
    Object.keys(params.schema.properties).length > 0 &&
    params.schema.additionalProperties === false &&
    !params.schema.anyOf &&
    !params.schema.oneOf &&
    !params.schema.enum &&
    !isSecretRefObject(params.value) &&
    !params.unsupported.has(pathKey(params.path)) &&
    initial === undefined
  ) {
    return resolveConfigObjectFields(params).fields.flatMap((field) =>
      flattenConfigLeafFields(field, rootProperty, labels),
    );
  }
  return [{ ...params, property: rootProperty, label: labels.join(": "), help }];
}
