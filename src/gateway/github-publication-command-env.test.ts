import { expect, it } from "vitest";
import { githubPublicationUnsafeConfigArgs } from "./github-publication-base.js";
import { publicationCommandEnv } from "./github-publication-command-env.js";

it("narrows allowed Git protocols to HTTPS without enabling it when disabled", () => {
  for (const [allowed, expected] of [
    ["https:ssh", "https"],
    ["https", "https"],
    ["ssh", ""],
    ["", ""],
  ] as const) {
    expect(publicationCommandEnv(["git", "status"], { GIT_ALLOW_PROTOCOL: allowed })).toMatchObject(
      {
        GIT_ALLOW_PROTOCOL: expected,
        GIT_NO_REPLACE_OBJECTS: "1",
      },
    );
  }
});

it("keeps ordinary named Git remotes available in each publication scope", () => {
  for (const scope of ["--local", "--worktree"] as const) {
    const args = githubPublicationUnsafeConfigArgs(scope);
    expect(args).toContain(scope);
    const guard = new RegExp(args.at(-1)!);
    expect(guard.test("remote.origin.url")).toBe(false);
    expect(guard.test("remote.origin.pushurl")).toBe(false);
    expect(guard.test("credential.helper")).toBe(true);
  }
});
