import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
type MatrixCryptoNodePackage = typeof import("@matrix-org/matrix-sdk-crypto-nodejs");

type MatrixCryptoNodeBindings = Pick<MatrixCryptoNodePackage, "Attachment" | "EncryptedAttachment">;

export function loadMatrixCryptoNodeBindings(): MatrixCryptoNodeBindings {
  const { Attachment, EncryptedAttachment } =
    require("@matrix-org/matrix-sdk-crypto-nodejs") as MatrixCryptoNodePackage;
  return { Attachment, EncryptedAttachment };
}
