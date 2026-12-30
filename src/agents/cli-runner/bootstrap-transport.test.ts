import { describe, expect, it } from "vitest";
import { hashCliSessionText, resolveCliSessionReuse } from "../cli-session.js";
import { resolveCliBootstrapPromptHash } from "./bootstrap-transport.js";

describe("personal CLI prompt refresh", () => {
  const baseHash = hashCliSessionText("stable instructions");
  const personal = (id: string, content = "preferences") => [
    { path: "/workspace/users/" + id + "/USER.md", content, personalUser: true as const },
  ];
  const hash = (
    contextFiles: Parameters<typeof resolveCliBootstrapPromptHash>[0]["contextFiles"],
  ) => resolveCliBootstrapPromptHash({ baseHash, bootstrapMode: "none", contextFiles });
  it("does not refresh personal context for a shared USER file under a users directory", () => {
    expect(hash([{ path: "/srv/users/arbitrary/USER.md", content: "Shared preferences" }])).toBe(
      baseHash,
    );
  });

  it("refreshes a resumable CLI prompt on person changes, edits and removal", () => {
    const firstHash = hash(personal("alice"));
    for (const files of [personal("bob"), personal("alice", "updated preferences"), []]) {
      expect(
        resolveCliSessionReuse({
          authEpochVersion: 1,
          binding: { sessionId: "native-session", extraSystemPromptHash: firstHash },
          extraSystemPromptHash: hash(files),
        }),
      ).toMatchObject({ mode: "reuse-with-drift", drift: { reasons: ["system-prompt"] } });
    }
    expect(
      resolveCliSessionReuse({
        authEpochVersion: 1,
        binding: { sessionId: "native-session", extraSystemPromptHash: firstHash },
        extraSystemPromptHash: hash(personal("alice")),
      }),
    ).toMatchObject({ mode: "reuse" });
    expect(hash([])).toBe(baseHash);
  });
});

describe("CLI profile prompt identity", () => {
  const baseHash = hashCliSessionText("ordinary instructions");
  const hash = (
    promptContribution?: Parameters<typeof resolveCliBootstrapPromptHash>[0]["promptContribution"],
  ) =>
    resolveCliBootstrapPromptHash({
      baseHash,
      bootstrapMode: "none",
      contextFiles: [],
      promptContribution,
    });

  it("retains the pre-profile hash when no effective prompt remains", () => {
    expect(hash()).toBe(baseHash);
    expect(hash({ sectionOverrides: {} })).toBe(baseHash);
    expect(hash({ stablePrefix: "  ", dynamicSuffix: "\n" })).toBe(baseHash);
  });

  it("tracks the location of each normalized block independently of key order", () => {
    const style = { interaction_style: "style", execution_bias: "bias" };
    expect(hash({ stablePrefix: " text ", sectionOverrides: style })).toBe(
      hash({
        sectionOverrides: { execution_bias: "bias", interaction_style: " style " },
        stablePrefix: "text",
      }),
    );
    expect(
      new Set([
        hash(),
        hash({ stablePrefix: "text" }),
        hash({ dynamicSuffix: "text" }),
        hash({ sectionOverrides: { execution_bias: "text" } }),
        hash({ sectionOverrides: { interaction_style: "text" } }),
        hash({ sectionOverrides: { tool_call_style: "text" } }),
      ]).size,
    ).toBe(6);
  });
});
