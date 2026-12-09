import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { prepareGitHubPreviewConnection } from "../state/user-github-preview-connections.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { useProfileState } from "../state/user-profiles-fixture.test-support.js";
import { createGitHubPreviewOAuth } from "./github-preview-oauth.js";

useProfileState();

it("withholds previews but preserves the rotated grant after a temporary account verification outage", async () => {
  const clientId = "Iv1.previewFixture";
  const { id: owner } = await ensureCanonicalUserProfileForEmail("preview-viewer@example.test");
  const generation = randomUUID();
  const prepared = await prepareGitHubPreviewConnection(owner);
  expect(
    await prepared.write(undefined, {
      clientId,
      generation,
      accountId: 42,
      login: "preview-viewer",
      accessToken: "ghu_fixtureOld",
      refreshToken: "ghr_fixtureOld",
      accessExpiresAtMs: Date.now() - 1,
      refreshExpiresAtMs: Date.now() + 90000,
    }),
  ).toBe(true);
  const oauth = createGitHubPreviewOAuth(
    () => ({ gateway: { controlUi: { github: { previewApp: { clientId } } } } }),
    () => {},
  );
  const viewer = { owner, signal: new AbortController().signal, assertCurrent() {} };
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        access_token: "ghu_fixtureNew",
        refresh_token: "ghr_fixtureNew",
        token_type: "bearer",
        scope: "",
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ id: 42, login: "preview-viewer" }));
  try {
    await expect(oauth.prepareRead(viewer)).resolves.toBeUndefined();
    expect((await prepareGitHubPreviewConnection(owner)).read()).toMatchObject({
      generation,
      accountId: 42,
      accessToken: "ghu_fixtureNew",
      refreshToken: "ghr_fixtureNew",
    });
    await expect(oauth.prepareRead(viewer)).resolves.toMatchObject({ token: "ghu_fixtureNew" });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://github.com/login/oauth/access_token",
      "https://api.github.com/user",
      "https://api.github.com/user",
    ]);
    expect(String(fetcher.mock.calls[0]?.[1]?.body)).toContain("refresh_token=ghr_fixtureOld");
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer ghu_fixtureNew",
    );
  } finally {
    await oauth.stop();
    fetcher.mockRestore();
  }
});
