import { RegistrationRejectedError } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveMcpOAuthLinkRedirectUrl, startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import {
  createMcpOAuthSignInError,
  describeMcpOAuthSignInFailure,
} from "./mcp-oauth-sign-in-failure.js";

describe("shared MCP sign-in links", () => {
  it.each([
    [400, '{"error":"invalid_scope"}', "HTTP 400, invalid_scope", "which permissions"],
    [403, '{"error":"private-detail"}', "HTTP 403", "whether it accepts OpenClaw"],
    [429, "private-detail", "HTTP 429", "Try again later"],
    [503, "", "HTTP 503", "Try again later"],
  ] as const)(
    "explains a registration failure with status %i",
    async (status, body, detail, action) => {
      const error = new RegistrationRejectedError({
        status,
        body,
        submittedMetadata: { redirect_uris: ["https://private.example/callback"] },
      });
      const failure = await describeMcpOAuthSignInFailure(error);
      expect(failure).toMatchObject({
        reason: "registration-rejected",
        detail,
        message: expect.stringContaining(action),
      });
      expect(failure?.message).not.toMatch(/private-detail|private\.example/);
      const publicError = await createMcpOAuthSignInError(error, "Sign-in failed.");
      expect(publicError.message).toBe(failure?.message);
      expect(publicError).not.toHaveProperty("cause");
    },
  );

  it("discards unrecognized errors and their causes at the public link boundary", async () => {
    const error = new Error("private response", { cause: new Error("private metadata") });
    const publicError = await createMcpOAuthSignInError(error, "Start a new sign-in.");
    expect(publicError.message).toBe("Start a new sign-in.");
    expect(publicError).not.toHaveProperty("cause");
  });

  it.each([
    {},
    { mcp: { servers: { docs: { url: "https://mcp.example.com" } } } },
    {
      mcp: {
        servers: {
          docs: {
            url: "https://mcp.example.com",
            auth: "oauth",
            oauth: { identity: "per-requester" },
          },
        },
      },
    },
  ] satisfies OpenClawConfig[])(
    "rejects servers without a shared OAuth connection: %j",
    async (cfg) => {
      await expect(startOperatorMcpOAuthLink({ cfg, serverName: "docs" })).rejects.toThrow(
        "This MCP server has no shared OAuth sign-in.",
      );
    },
  );
});

describe("shared MCP sign-in redirect scheme", () => {
  it.each([
    { tls: undefined, expected: "http://127.0.0.1:" },
    { tls: { enabled: false }, expected: "http://127.0.0.1:" },
    { tls: { enabled: true }, expected: "https://127.0.0.1:" },
  ])("follows the Gateway listener scheme for %j", ({ tls, expected }) => {
    const cfg = { gateway: tls === undefined ? {} : { tls } } satisfies OpenClawConfig;
    expect(resolveMcpOAuthLinkRedirectUrl(cfg)).toMatch(
      new RegExp(`^${expected.replace(/[.]/g, "\\.")}\\d+/oauth/mcp/callback$`),
    );
  });

  it("keeps an explicit public origin ahead of the listener scheme", () => {
    const cfg = {
      gateway: { tls: { enabled: true }, publicOrigin: "https://gateway.example.com" },
    } satisfies OpenClawConfig;
    expect(resolveMcpOAuthLinkRedirectUrl(cfg)).toBe(
      "https://gateway.example.com/oauth/mcp/callback",
    );
  });
});
