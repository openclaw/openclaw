import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { assert, expect, it, vi } from "vitest";
import { withPostgresConnection } from "./postgres-store-metadata.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;

it.skipIf(!connection).each([false, true])(
  "names only unnamed maintenance sessions (control=%s)",
  async (withControl) => {
    const dsn = new URL(connection!);
    dsn.searchParams.delete("application_name");
    dsn.searchParams.delete("fallback_application_name");
    const options = dsn.searchParams.get("options") ?? "";
    const checkName = async (expected: string) => {
      using connect = vi.spyOn(Client.prototype, "connect");
      await withPostgresConnection(
        { connection: dsn.href, schemaPrefix: "fixture" },
        async () => {
          expect(connect).toHaveBeenCalledTimes(withControl ? 2 : 1);
          for (const client of connect.mock.contexts) {
            assert(client instanceof Client);
            const result = await client.query("SHOW application_name");
            expect.soft(result.rows).toEqual([{ application_name: expected }]);
          }
        },
        withControl ? { signal: new AbortController().signal } : undefined,
      );
    };
    vi.stubEnv("PGAPPNAME", undefined);
    try {
      dsn.searchParams.set("options", `${options} -c application_name=`);
      await checkName(`openclaw:cli:${process.pid}`);
      dsn.searchParams.set("options", `${options} -c application_name=ops-maint`);
      await checkName("ops-maint");
      vi.stubEnv("PGAPPNAME", "inherited");
      await checkName("inherited");
      dsn.searchParams.set("application_name", "configured");
      await checkName("configured");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
