import { expect, it, vi } from "vitest";

vi.mock("../plugins/install-npm.js", () => {
  throw new Error("Empty plugin maintenance loaded the npm installer");
});
vi.mock("../plugins/clawhub.js", () => {
  throw new Error("Empty plugin maintenance loaded the ClawHub installer");
});
vi.mock("../plugins/git-install.js", () => {
  throw new Error("Empty plugin maintenance loaded the Git installer");
});
vi.mock("../plugins/marketplace.js", () => {
  throw new Error("Empty plugin maintenance loaded the marketplace installer");
});

it("loads the plugin maintenance command without importing an installer", async () => {
  const { maintainPlugins } = await import("./plugins.js");
  expect(maintainPlugins).toBeTypeOf("function");
});
