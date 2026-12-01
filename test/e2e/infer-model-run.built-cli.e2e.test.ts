import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { createTrackedProvider } from "../../src/gateway/test-helpers.tracked-provider.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  nativeModel,
  writeNativeCompletion,
} from "./qa-lab/runtime/native-provider-proof-fixture.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("distinguishes temporary rate limits from exhausted billing on a local model run", async () => {
  const root = tempDirs.make("openclaw-infer-model-run-");
  const configPath = path.join(root, "openclaw.json");
  const modelId = "fixture-model";
  let errorCode: string | undefined;
  const requests: Array<string | undefined> = [];
  const provider = createTrackedProvider((raw, response, request) => {
    expect([request.method, request.url]).toEqual(["POST", "/v1/chat/completions"]);
    expect(JSON.parse(raw)).toMatchObject({ model: modelId });
    requests.push(errorCode);
    if (errorCode) {
      response.writeHead(429, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { code: errorCode, type: "rate_limit_error", message: "Request limit exceeded." },
        }),
      );
      return;
    }
    writeNativeCompletion(response, "fixture-reply", modelId, "fixture-ok");
  });
  const run = () =>
    runCliProcessChild({
      nodeArgs: [
        path.resolve("dist/entry.js"),
        "infer",
        "model",
        "run",
        "--local",
        "--model",
        `fixture/${modelId}`,
        "--prompt",
        "fixture probe",
        "--json",
      ],
      cwd: root,
      env: {
        PATH: path.dirname(process.execPath),
        HOME: root,
        USERPROFILE: root,
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_NO_RESPAWN: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
        NO_COLOR: "1",
      },
    });
  try {
    const baseUrl = await provider.listen();
    await writeFile(
      configPath,
      JSON.stringify({
        models: {
          mode: "replace",
          providers: {
            fixture: {
              api: "openai-completions",
              apiKey: "fixture-local",
              baseUrl,
              models: [nativeModel(modelId)],
            },
          },
        },
      }),
    );

    const failures = [
      ["rate_limit_exceeded", "Retry after the provider's rate limit resets."],
      ["insufficient_quota", "Check the provider's billing and available quota before retrying."],
    ] as const;
    for (const [code, hint] of failures) {
      errorCode = code;
      const result = await run();
      expect(result.code, result.stderr).toBe(1);
      expect(result.signal).toBeNull();
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        error: {
          type: "cli_error",
          message: expect.stringContaining("429 Request limit exceeded."),
        },
      });
      expect.soft(JSON.parse(result.stdout).error.message).toContain(hint);
      expect.soft(result.stderr).toContain(hint);
    }

    errorCode = undefined;
    const recovered = await run();
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      ok: true,
      capability: "model.run",
      transport: "local",
      outputs: [{ text: "fixture-ok" }],
    });
    expect(requests).toEqual(["rate_limit_exceeded", "insufficient_quota", undefined]);
  } finally {
    await provider.close();
  }
});
