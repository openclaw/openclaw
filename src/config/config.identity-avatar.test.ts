import path from "node:path";
import { expect, it } from "vitest";
import { withTempHome } from "./test-helpers.js";
import { validateConfigObject } from "./validation.js";

it("rejects avatar paths outside the agent workspace", async () => {
  await withTempHome(async (home) => {
    expect(
      validateConfigObject({
        agents: {
          entries: {
            main: {
              workspace: path.join(home, "openclaw"),
              identity: { avatar: "../oops.png" },
            },
          },
        },
      }),
    ).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          path: "agents.entries.main.identity.avatar",
          pathSegments: ["agents", "entries", "main", "identity", "avatar"],
        }),
      ],
    });
  });
});

it("accepts an explicit public PNG and rejects paths, remote URLs and invalid colors", () => {
  const validate = (backgroundColor: string, artwork?: string) =>
    validateConfigObject({
      agents: { entries: { main: { publicCard: { backgroundColor, artwork } } } },
    }).ok;
  expect(validate("#234567")).toBe(true);
  const icon =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=";
  expect(validateConfigObject({ agents: { entries: { main: { publicCard: { icon } } } } }).ok).toBe(
    true,
  );
  expect(
    validate(
      "#abcdef",
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=",
    ),
  ).toBe(true);
  expect(validate("url(https://example.test)")).toBe(false);
  for (const artwork of [
    "private.png",
    "https://example.test/art.png",
    "data:image/svg+xml;base64,AAAA",
    "data:image/png;base64,AAAA",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8",
  ]) {
    expect(validate("#234567", artwork)).toBe(false);
  }
});
