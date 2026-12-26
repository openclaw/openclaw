import { expect, it } from "vitest";
import { withEnv } from "../../test-utils/env.js";
import { resolveCliChildEnv } from "./execution-env.js";

it("uses the configured Docker directory instead of the launcher value", () => {
  withEnv({ DOCKER_CONFIG: "/launcher/docker", DOCKER_HOST: undefined }, () => {
    const { env } = resolveCliChildEnv({
      backend: {
        command: "fixture-cli",
        env: { DOCKER_CONFIG: "/backend/docker", DOCKER_HOST: "ignored" },
      },
    });
    expect(env.DOCKER_CONFIG).toBe("/backend/docker");
    expect(env.DOCKER_HOST).toBeUndefined();
  });
});
