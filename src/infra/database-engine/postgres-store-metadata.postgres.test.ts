import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { assert, expect, it, vi } from "vitest";
import { withPostgresConnection } from "./postgres-store-metadata.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;

it.skipIf(!connection)(
  "names both maintenance sessions unless the caller supplies a name",
  async () => {
    const dsn = new URL(connection!);
    dsn.searchParams.delete("application_name");
    dsn.searchParams.delete("fallback_application_name");
    vi.stubEnv("PGAPPNAME", undefined);
    try {
      const names = async () => {
        using connect = vi.spyOn(Client.prototype, "connect");
        return await withPostgresConnection(
          { connection: dsn.href, schemaPrefix: "fixture" },
          async (client) => {
            const control = connect.mock.contexts[1];
            assert(control instanceof Client);
            return Promise.all(
              [client, control].map(async (session) => {
                const result = await session.query<{ application_name: string }>(
                  "SHOW application_name",
                );
                return result.rows[0]!.application_name;
              }),
            );
          },
          { signal: new AbortController().signal },
        );
      };
      const defaults = await names();
      vi.stubEnv("PGAPPNAME", "inherited");
      expect(await names()).toEqual(["inherited", "inherited"]);
      dsn.searchParams.set("application_name", "configured");
      expect(await names()).toEqual(["configured", "configured"]);
      expect(defaults).toEqual([`openclaw:cli:${process.pid}`, `openclaw:cli:${process.pid}`]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
