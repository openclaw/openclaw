import path from "node:path";
import { expect, it } from "vitest";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { listSecretsFileProviderPaths } from "./storage-paths.js";

it("projects every declared file provider using the runtime home and user-path base", async () => {
  const home = path.resolve("synthetic-home");
  const base = path.resolve("synthetic-user-base");
  const absolute = path.resolve("synthetic-file-store");
  await withEnvAsync({ HOME: home, USERPROFILE: home, OPENCLAW_HOME: home }, async () => {
    withUserPathBaseDirectory(base, () => {
      expect(
        listSecretsFileProviderPaths({
          secrets: {
            providers: {
              absolute: { source: "file", path: absolute, mode: "json" },
              home: { source: "file", path: "~/unused-store", mode: "singleValue" },
              relative: { source: "file", path: "relative-store" },
              environment: { source: "env" },
              command: { source: "exec", command: path.resolve("unused-command") },
            },
          },
        }),
      ).toEqual([absolute, path.join(home, "unused-store"), path.join(base, "relative-store")]);
    });
  });
});
