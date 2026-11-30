import path from "node:path";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchQaFixtureJson } from "./fixture-utils.js";
import {
  QA_MOCK_PROVIDER_REQUESTS_ARTIFACT,
  publishQaSuiteArtifactFiles,
} from "./suite-artifacts.js";

export async function captureQaMockProviderRequests(outputDir: string, baseUrl: string) {
  let payload: unknown;
  try {
    // The suite owns this loopback mock. Do not follow redirects or read unbounded bodies.
    payload = await fetchQaFixtureJson(new URL("/debug/request-metadata", baseUrl).href, {
      redirect: "error",
    });
  } catch {
    // The fixture helper's HTTP errors can include raw response content.
    throw new Error("QA Matrix mock request diagnostics could not be read");
  }
  if (!Array.isArray(payload)) {
    throw new Error("QA Matrix mock request diagnostics did not return an array");
  }
  const requests = payload.flatMap((entry: unknown) => {
    const { cursor, outcome, rawByteLength } = asNullableRecord(entry) ?? {};
    if (
      typeof cursor !== "number" ||
      !Number.isSafeInteger(cursor) ||
      cursor <= 0 ||
      (outcome !== "success" && outcome !== "error") ||
      typeof rawByteLength !== "number" ||
      !Number.isSafeInteger(rawByteLength) ||
      rawByteLength < 0
    ) {
      return [];
    }
    // Matrix artifacts can be uploaded: retain request facts, not message or tool contents.
    return [{ cursor, outcome, rawByteLength }];
  });
  const filePath = path.join(outputDir, QA_MOCK_PROVIDER_REQUESTS_ARTIFACT);
  await publishQaSuiteArtifactFiles({
    outputDir: path.dirname(filePath),
    files: [{ filePath, content: JSON.stringify({ status: "diagnostic-only", requests }) + "\n" }],
  });
}
