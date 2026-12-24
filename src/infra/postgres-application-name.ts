import type { Client, ClientConfig } from "pg";

export const APPLICATION_NAME_BYTES = 63;

export function createNamedPostgresClient(
  ClientClass: typeof Client,
  config: ClientConfig & { connectionString: string },
) {
  const client = new ClientClass(config);
  const query = /^[^?#]+\?([^#]*)/u.exec(config.connectionString)?.[1];
  if (!config.application_name && !new URLSearchParams(query).getAll("application_name").at(-1)) {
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
