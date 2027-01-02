import type { Client, ClientConfig } from "pg";

export const APPLICATION_NAME_BYTES = 63;
export const POSTGRES_APPLICATION_NAME_IF_EMPTY =
  "CASE WHEN current_setting('application_name') = '' THEN set_config('application_name', $1, false) END";

function hasPostgresApplicationName(connectionString: string) {
  if (connectionString.startsWith("/")) {
    return false;
  }
  const query = /^[^?#]*(\?[^#]*)/u.exec(connectionString)?.[1];
  if (!query) {
    return false;
  }
  // pg-connection-string 2.14.1 escapes the whole URI before parsing when it contains spaces or invalid escapes.
  const normalized = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/iu.test(connectionString)
    ? encodeURI(query).replace(/%25(\d\d)/gu, "%$1")
    : query;
  return Boolean(
    new URL(normalized, "postgres://base").searchParams.getAll("application_name").at(-1),
  );
}

export function createNamedPostgresClient(
  ClientClass: typeof Client,
  config: ClientConfig & { connectionString: string },
) {
  const client = new ClientClass(config);
  if (!config.application_name && !hasPostgresApplicationName(config.connectionString)) {
    return { client, startupName: "" };
  }
  if (
    !("connectionParameters" in client) ||
    !client.connectionParameters ||
    typeof client.connectionParameters !== "object" ||
    !("application_name" in client.connectionParameters)
  ) {
    throw new Error("PostgreSQL client did not expose its startup application name");
  }
  const parsed = client.connectionParameters.application_name;
  const startupName =
    config.application_name ??
    (typeof parsed === "string" ? parsed : "")
      .replace(/[^ -~]/gu, encodeURIComponent)
      .slice(0, APPLICATION_NAME_BYTES);
  client.connectionParameters.application_name = startupName;
  return { client, startupName };
}
