import { describe, expect, it } from "vitest";
import {
  buildOpenAICodexCredentialExtra,
  resolveOpenAICodexAccessTokenExpiry,
  resolveOpenAICodexAuthIdentity,
  resolveOpenAICodexImportProfileName,
} from "./provider-auth.js";

function jwt(payload: Record<string, unknown>): string {
  return [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
    "signature",
  ].join(".");
}

describe("OpenAI Codex provider auth helpers", () => {
  it("resolves identity metadata from OpenAI Codex OAuth JWT claims", () => {
    const identity = resolveOpenAICodexAuthIdentity({
      access: jwt({
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct_123",
          chatgpt_plan_type: "plus",
          chatgpt_user_id: "member_123",
        },
        "https://api.openai.com/profile": {
          email: "codex@example.com",
        },
      }),
      email: "credential@example.com",
    });

    expect(identity).toEqual({
      accountId: "acct_123",
      userId: "member_123",
      chatgptPlanType: "plus",
      email: "codex@example.com",
      profileName: "codex@example.com",
    });
    expect(resolveOpenAICodexImportProfileName(identity, "codex-import")).toBe("account-acct_123");
    expect(buildOpenAICodexCredentialExtra({ ...identity, idToken: "id-token" })).toEqual({
      accountId: "acct_123",
      chatgptPlanType: "plus",
      idToken: "id-token",
    });
  });

  it("only accepts unambiguous ChatGPT member claims for the account/read user ID", () => {
    const member = (auth: Record<string, unknown>) =>
      resolveOpenAICodexAuthIdentity({
        access: jwt({ sub: "oidc-subject", "https://api.openai.com/auth": auth }),
      }).userId;
    expect(member({ user_id: "member_123" })).toBe("member_123");
    expect(member({ chatgpt_user_id: "member_123", user_id: "other" })).toBeUndefined();
    expect(member({ chatgpt_account_user_id: "workspace-member" })).toBeUndefined();
  });

  it("falls back to credential email before synthetic ids", () => {
    expect(
      resolveOpenAICodexAuthIdentity({
        access: jwt({ sub: "jwt-subject" }),
        email: "credential@example.com",
      }),
    ).toEqual({
      email: "credential@example.com",
      profileName: "credential@example.com",
    });
  });

  it("uses the OIDC issuer pair without treating workspace ids as user subjects", () => {
    expect(
      resolveOpenAICodexAuthIdentity({
        access: jwt({ iss: "https://accounts.openai.com", sub: "user-abc" }),
      }),
    ).toEqual({
      profileName: `id-${Buffer.from("https://accounts.openai.com|user-abc").toString("base64url")}`,
    });

    expect(
      resolveOpenAICodexAuthIdentity({
        access: jwt({
          "https://api.openai.com/auth": { chatgpt_account_id: "workspace-only" },
        }),
      }),
    ).toEqual({ accountId: "workspace-only" });
  });

  it("resolves access-token expiry from numeric and string JWT exp claims", () => {
    expect(resolveOpenAICodexAccessTokenExpiry(jwt({ exp: 1234.9 }))).toBe(1_234_000);
    expect(resolveOpenAICodexAccessTokenExpiry(jwt({ exp: "1234" }))).toBe(1_234_000);
    expect(resolveOpenAICodexAccessTokenExpiry(jwt({ exp: 0 }))).toBeUndefined();
    expect(
      resolveOpenAICodexAccessTokenExpiry(jwt({ exp: Number.MAX_SAFE_INTEGER })),
    ).toBeUndefined();
    expect(resolveOpenAICodexAccessTokenExpiry("not-a-jwt")).toBeUndefined();
  });
});
