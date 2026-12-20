import { describe, expect, it } from "vitest";
import { buildDocumentationSection } from "./system-prompt-documentation.js";

const RELEASE_COMMIT = "012a4574c4f1eb233ebdcdf75fc0b4fcd9786c76";
const RELEASE_DOCS = `https://github.com/openclaw/openclaw/tree/${RELEASE_COMMIT}/docs`;

describe("buildDocumentationSection", () => {
  it.each([
    ["with installed docs", { docsPath: "/opt/openclaw/docs" }, `(this build: ${RELEASE_DOCS})`],
    ["without installed docs", {}, `Docs: ${RELEASE_DOCS}`],
  ])("points a release build at its own docs %s", (_name, paths, docsLine) => {
    const section = buildDocumentationSection({
      ...paths,
      availableTools: new Set(["session_status", "web_fetch"]),
      sandboxed: false,
      buildCommit: RELEASE_COMMIT,
    }).join("\n");

    expect(section).toContain(docsLine);
    expect(section).toContain(
      "check `session_status` with `capabilities=true`, then this build's online docs above.",
    );
    expect(section).not.toContain("mirror: https://docs.openclaw.ai");
    expect(section).not.toContain("llms.txt");
  });

  it("does not call the development site a mirror when the build commit is unknown", () => {
    const section = buildDocumentationSection({
      docsPath: "/opt/openclaw/docs",
      availableTools: new Set(["web_fetch"]),
      sandboxed: false,
      buildCommit: null,
    }).join("\n");

    expect(section).not.toContain("mirror: https://docs.openclaw.ai");
  });
});
