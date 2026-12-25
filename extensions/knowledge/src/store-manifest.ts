import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const uuid = Type.String({
  pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",
});
export const Manifest = Type.Object(
  {
    format: Type.Literal("knowledge-vault-v2"),
    vaultId: uuid,
    generation: Type.Integer({ minimum: 0 }),
    publicationId: uuid,
  },
  { additionalProperties: false },
);
export type Manifest = Static<typeof Manifest>;
export const checkpointKey = (vaultId: string) => `store:${vaultId}`;
export const isStoreManifest = (
  value: unknown,
  store: { vaultId: string; publicationId: string },
): value is Manifest =>
  Check(Manifest, value) &&
  value.vaultId === store.vaultId &&
  (value.generation !== 0 || value.publicationId === store.publicationId);
