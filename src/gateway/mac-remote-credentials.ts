import { json } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { installDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { createSecretsConfigIO } from "../secrets/config-io.js";
import { resolveGatewayCredentialsWithSecretInputs } from "./credentials-secret-inputs.js";

async function resolveRemoteCredentials() {
  const expected = await json(process.stdin);
  installDatabaseProcessRole("cli-oneshot");
  const snapshot = await createSecretsConfigIO({ env: process.env }).readConfigFileSnapshot();
  const raw = snapshot.parsed;
  if (
    !snapshot.valid ||
    !isRecord(raw) ||
    !isRecord(raw.gateway) ||
    !isDeepStrictEqual(expected, [raw.gateway.remote, raw.secrets ?? null, raw.database ?? null])
  ) {
    return undefined;
  }
  return await resolveGatewayCredentialsWithSecretInputs({
    config: snapshot.config,
    modeOverride: "remote",
    remoteTokenFallback: "remote-only",
    remotePasswordFallback: "remote-only",
  });
}

const credentials = await resolveRemoteCredentials().catch(() => undefined);
if (credentials?.token || credentials?.password) {
  process.stdout.write(JSON.stringify(credentials));
} else {
  process.exitCode = 1;
}
