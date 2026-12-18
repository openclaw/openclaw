export {
  DEFAULT_SECRET_FILE_MAX_BYTES,
  PRIVATE_SECRET_DIR_MODE,
  PRIVATE_SECRET_FILE_MODE,
  loadSecretFileSync,
  readSecretFileSync,
  writePrivateSecretFileAtomic,
  tryReadSecretFileSync,
} from "../infra/secret-file.js";
export type { SecretFileReadResult } from "../infra/secret-file.js";
export {
  GCP_VERTEX_ADC_FILE_MAX_BYTES,
  GCP_VERTEX_CREDENTIALS_MARKER,
  readGcpVertexAdcCredentialsFile,
  resolveGcpVertexAdcPath,
} from "../infra/gcp-vertex-adc.js";
