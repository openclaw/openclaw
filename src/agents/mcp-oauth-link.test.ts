import { RegistrationRejectedError } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import { describeMcpOAuthSignInFailure } from "./mcp-oauth-sign-in-failure.js";

describe("shared MCP sign-in links", () => {
  it.each([
    [400, '{"error":"invalid_scope"}', "HTTP 400, invalid_scope", "which permissions"],
    [403, '{"error":"private-detail"}', "HTTP 403", "whether it accepts OpenClaw"],
    [429, "private-detail", "HTTP 429", "Try again later"],
    [503, "", "HTTP 503", "Try again later"],
  ] as const)(
    "explains a registration failure with status %i",
    async (status, body, detail, action) => {
      const failure = await describeMcpOAuthSignInFailure(
        new RegistrationRejectedError({
          status,
          body,
          submittedMetadata: { redirect_uris: ["https://private.example/callback"] },
        }),
      );
      expect(failure).toMatchObject({
        reason: "registration-rejected",
        detail,
        message: expect.stringContaining(action),
      });
      expect(failure?.message).not.toMatch(/private-detail|private\.example/);
    },
  );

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
