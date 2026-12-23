import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { SKILL_LIBRARY_MAX_FILE_BYTES, SKILL_LIBRARY_MAX_FILES } from "./skill-library-schemas.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const name = Type.String({ minLength: 1, maxLength: 256 });
const filePath = Type.String({ minLength: 1, maxLength: 512 });

export const PluginsSkillsReadParamsSchema = Type.Union([
  closedObject({
    source: Type.Literal("installed"),
    pluginId: name,
    skillName: name,
    path: Type.Optional(filePath),
    version: Type.Optional(name),
    dependencies: Type.Optional(Type.Boolean()),
  }),
  closedObject({
    source: Type.Literal("catalog"),
    catalogId: name,
    version: name,
    skillName: name,
    path: Type.Optional(filePath),
    dependencies: Type.Optional(Type.Boolean()),
  }),
]);
export const PluginSkillFileSchema = closedObject({
  path: filePath,
  sizeBytes: Type.Integer({ minimum: 0 }),
  status: stringLiteralUnion(["ready", "deferred", "binary", "too-large", "unavailable"]),
  content: Type.Optional(
    Type.String({ maxLength: Math.ceil(SKILL_LIBRARY_MAX_FILE_BYTES / 3) * 4 }),
  ),
  encoding: Type.Optional(stringLiteralUnion(["utf8", "base64"])),
});
export const PluginsSkillsReadResultSchema = closedObject({
  name,
  rootPath: filePath,
  entryPath: filePath,
  version: Type.Optional(name),
  files: Type.Array(PluginSkillFileSchema, { maxItems: SKILL_LIBRARY_MAX_FILES }),
  directories: Type.Array(filePath, { maxItems: SKILL_LIBRARY_MAX_FILES * 2 }),
  inventoryComplete: Type.Boolean(),
  dependencies: Type.Optional(
    closedObject({
      digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
      binaries: Type.Array(closedObject({ name, installed: Type.Boolean() }), { maxItems: 128 }),
      installers: Type.Array(
        closedObject({
          id: name,
          kind: stringLiteralUnion(["brew", "node", "go", "uv", "download"]),
          label: name,
          specifier: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
          recipeDigest: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
          bins: Type.Array(name, { maxItems: 128 }),
          ready: Type.Boolean(),
          reason: Type.Optional(name),
        }),
        { maxItems: 128 },
      ),
    }),
  ),
});
export type PluginsSkillsReadParams = Static<typeof PluginsSkillsReadParamsSchema>;
export type PluginsSkillsReadResult = Static<typeof PluginsSkillsReadResultSchema>;
export type PluginSkillFile = Static<typeof PluginSkillFileSchema>;
