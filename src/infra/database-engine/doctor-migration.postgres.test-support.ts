import type { Client } from "pg";
import { postgresCatalogQuery, readPostgresCatalog } from "./postgres-catalog.js";

export async function readAgentCatalog(client: Client, schema: string): Promise<string[]> {
  const { rows } = await client.query(postgresCatalogQuery(schema, true));
  return readPostgresCatalog(rows[0].catalog)
    .map((fact) => JSON.stringify(fact).replaceAll(schema, "fixture_namespace"))
    .toSorted();
}
