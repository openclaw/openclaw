import { afterAll, vi } from "vitest";

vi.mock("./external-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./external-auth.js")>()),
  syncPersistedExternalCliAuthProfiles: <T>(store: T) => store,
  createExternalAuthRuntime: () => ({
    listRuntimeExternalAuthProfiles: () => [],
    overlayExternalAuthProfiles: <T>(store: T) => store,
  }),
}));

afterAll(() => {
  vi.doUnmock("./external-auth.js");
  vi.resetModules();
});
