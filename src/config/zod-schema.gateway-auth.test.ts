import { expect, test } from "vitest";
import { validateConfigObject, validateConfigObjectRaw } from "./validation-core.js";
import { ModelsConfigSchema } from "./zod-schema.core.js";
import { OpenClawSchema } from "./zod-schema.js";
import { SessionSchema } from "./zod-schema.session.js";

const accepts = (raw: unknown) => OpenClawSchema.safeParse(raw).success;

test("accepts opt-in proxy credit headers without changing the user principal header", () => {
  expect(
    accepts({
      gateway: {
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-occ-identity",
            gitCoauthor: { nameHeader: "x-credit-name", emailHeader: "x-credit-email" },
          },
        },
      },
    }),
  ).toBe(true);
});

test.each([
  { nameHeader: "", emailHeader: "x-email" },
  { nameHeader: "x-name\r\ninjected", emailHeader: "x-email" },
  { nameHeader: "x-name" },
])("rejects invalid or incomplete proxy credit mapping %j", (gitCoauthor) => {
  expect(
    accepts({
      gateway: {
        auth: {
          trustedProxy: {
            userHeader: "x-user",
            gitCoauthor,
          },
        },
      },
    }),
  ).toBe(false);
});

function expectSchemaIssue(raw: unknown, path: string[], message?: string) {
  const result = OpenClawSchema.safeParse(raw);
  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({
      path,
      ...(message ? { message: expect.stringContaining(message) } : {}),
    }),
  );
}

function validated(raw: unknown) {
  const result = validateConfigObject(raw);
  if (!result.ok) {
    throw new Error("Expected valid config");
  }
  return result.config;
}

const trusted = {
  issuer: "https://example.cloudflareaccess.com",
  providerId: "verified-provider",
  githubAccountIdClaim: "https://openclaw.ai/github-account-id",
};

test.each([
  ["non-Access issuer", { ...trusted, issuer: "https://example.test" }],
  ["HTTP issuer", { ...trusted, issuer: "http://example.cloudflareaccess.com" }],
  ["blank provider", { ...trusted, providerId: " " }],
  ["blank claim", { ...trusted, githubAccountIdClaim: " " }],
  ["incomplete mapping", { issuer: trusted.issuer }],
])("rejects %s", (_name, mapping) => {
  const trustedProxy = {
    userHeader: "cf-access-authenticated-user-email",
    cloudflareAccessOidc: mapping,
  };
  expect(accepts({ gateway: { auth: { mode: "trusted-proxy", trustedProxy } } })).toBe(false);
});

const validRole = {
  sessions: { others: "view" },
  agents: ["guest-agent"],
  scopes: ["operator.read", "operator.write"],
};
const rolesConfig = (overrides: Record<string, unknown>) => ({
  gateway: { roles: { default: "guest", definitions: { guest: validRole }, ...overrides } },
});
const modelConfig = (modelPolicy: unknown, extraRoles = {}) => ({
  agents: { entries: { shared: { models: { "fixture/fallback": { alias: "backup" } } } } },
  ...rolesConfig({ definitions: { guest: { ...validRole, modelPolicy }, ...extraRoles } }),
});

test.each(["none", "view", "invited"])("preserves explicit session access mode %s", (others) => {
  const config = validated(
    rolesConfig({
      definitions: { guest: { ...validRole, sessions: { others } } },
    }),
  );
  expect(config.gateway?.roles?.definitions.guest?.sessions.others).toBe(others);
});

test("does not enable invitation-only access in an unconfigured Gateway", () => {
  expect(validated({}).gateway?.roles).toBeUndefined();
  expect(validated(rolesConfig({})).gateway?.roles?.definitions.guest?.sessions.others).toBe(
    "view",
  );
});

test("accepts a conversation-scoped automation role without operator.write", () => {
  const scopes = ["operator.sessions.write", "operator.cron"];
  const config = validated(rolesConfig({ definitions: { guest: { ...validRole, scopes } } }));
  expect(config.gateway?.roles?.definitions.guest?.scopes).toEqual(scopes);
});

test.each([
  [{ octocat: "missing" }, "octocat", "must name a configured role definition"],
  [{ octo_cat: "guest" }, "octo_cat", "Invalid GitHub login"],
  [{ Octocat: "guest", octocat: "guest" }, "octocat", "Duplicate GitHub login"],
] as const)("rejects GitHub assignment %j", (byGithubLogin, login, message) => {
  expectSchemaIssue(
    rolesConfig({ assignments: { byGithubLogin } }),
    ["gateway", "roles", "assignments", "byGithubLogin", login],
    message,
  );
});

test("validates model source, scoped aliases, empty membership and future-family exclusions", () => {
  const modelPolicy = {
    sourceAgent: " SHARED ",
    allow: ["backup"],
    deny: ["fixture/restricted-*"],
  };
  const config = validated(
    modelConfig(modelPolicy, { paused: { ...validRole, modelPolicy: { allow: [] } } }),
  );
  expect(config.gateway?.roles?.definitions.guest?.modelPolicy).toEqual({
    ...modelPolicy,
    sourceAgent: "shared",
  });
});

test("resolves role model aliases from a mixed-case source agent", () => {
  const models = {
    "fixture/fallback": { alias: "backup" },
    "fixture/blocked": { alias: "blocked" },
  };
  const validate = (alias: string) => {
    const modelPolicy = { sourceAgent: "Shared", allow: [alias], deny: ["blocked"] };
    return validateConfigObject({
      agents: { entries: { Shared: { models } } },
      ...rolesConfig({ definitions: { guest: { ...validRole, modelPolicy } } }),
    });
  };
  const result = validate("backup");
  expect(result.ok ? [] : result.issues).toEqual([]);
  expect(validate("nonexistent-alias")).toMatchObject({
    ok: false,
    issues: [{ path: "gateway.roles.definitions.guest.modelPolicy.allow.0" }],
  });
});

test("accepts only explicit nonstandard Access grants independently of model policy", () => {
  const config = validated(
    rolesConfig({
      definitions: {
        guest: {
          ...validRole,
          accessPrograms: { cyber: ["daybreak_red", "daybreak_blue", "daybreak_red"] },
        },
      },
    }),
  );
  expect(config.gateway?.roles?.definitions.guest?.accessPrograms).toEqual({
    cyber: ["daybreak_red", "daybreak_blue"],
  });
});

test("accepts project grants as every project or trimmed unique project IDs", () => {
  const project = (projects: unknown) =>
    validated(rolesConfig({ definitions: { guest: { ...validRole, projects } } })).gateway?.roles
      ?.definitions.guest?.projects;
  expect(project("*")).toBe("*");
  expect(project([" handbook ", "handbook", "site"])).toEqual(["handbook", "site"]);
  expect(project([])).toEqual([]);
  expect(
    validated(rolesConfig({ definitions: { guest: validRole } })).gateway?.roles?.definitions.guest,
  ).not.toHaveProperty("projects");
});

test.each([
  { sourceAgent: "missing", deny: ["fixture/restricted-*"] },
  { sourceAgent: "shared", deny: ["fixture/restricted-**"] },
  { sourceAgent: "shared", deny: ["fixture/restricted- *"] },
])("rejects model exclusions that cannot be applied as configured: %j", (modelPolicy) => {
  expect(validateConfigObject(modelConfig(modelPolicy))).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([
      expect.objectContaining({
        path: expect.stringContaining("gateway.roles.definitions.guest.modelPolicy"),
      }),
    ]),
  });
});

test.each([
  ["unknown session permission", { sessions: { others: "edit" } }],
  ["unknown sandbox policy", { sandbox: "optional" }],
  ["wildcard Access grant", { accessPrograms: { cyber: ["*"] } }],
  ["implicit standard Access grant", { accessPrograms: { cyber: ["standard"] } }],
  ["unknown Access grant", { accessPrograms: { cyber: ["blue"] } }],
  ["unknown operator scope", { scopes: ["operator.superuser"] }],
  ["leading whitespace in an operator scope", { scopes: [" operator.read"] }],
  ["trailing whitespace in an operator scope", { scopes: ["operator.write "] }],
  ["blank operator scope", { scopes: [" \t"] }],
  ["wildcard in an agent allowlist", { agents: ["*"] }],
  ["blank access-policy plugin", { accessPolicyPlugin: " " }],
  ["blank project grant", { projects: [" "] }],
  ["non-wildcard project grant string", { projects: "handbook" }],
  ["missing session policy", { sessions: undefined, agents: "*", scopes: ["operator.read"] }],
  ["freeform capability", { capability: "sessions.delete" }],
] as const)("rejects %s", (_name, overrides) => {
  const definitions = { guest: { ...validRole, ...overrides } };
  expect(accepts(rolesConfig({ definitions }))).toBe(false);
});

test.each([
  [{ default: "missing", definitions: { guest: validRole } }, "default"],
  [{ definitions: {} }, "definitions"],
] as const)("requires a role %s", (roles, field) => {
  expectSchemaIssue({ gateway: { roles } }, ["gateway", "roles", field]);
});

test.each([
  ["tenant.ghe.com", "https://api.tenant.ghe.com", true],
  ["ghe.example.test", "https://api.other.example.test", false],
  ["ghe.example.test", "http://ghe.example.test/api/v3", false],
  ["ghe.example.test", "https://ghe.example.test/other", false],
  ["ghe.example.test", undefined, false],
])("validates GitHub credential endpoint %s %s", (host, apiBaseUrl, expected) => {
  expect(accepts({ gateway: { github: { host, apiBaseUrl } } })).toBe(expected);
});

test("accepts a provider neutral repository default", () => {
  const defaultRepository = { url: "https://ghe.example.test/acme/private-repo.git", ref: "main" };
  const projectProfiles = { "ghe.example.test/acme/private-repo": "example-worker" };
  expect(
    accepts({
      gateway: { projects: { defaultRepository } },
      cloudWorkers: { projectProfiles },
    }),
  ).toBe(true);
});

test("preserves a SecretRef-only bundled overlay without custom provider fields", () => {
  const apiKey = { source: "file", provider: "x", id: "/runway" };
  const parsed = ModelsConfigSchema.parse({ providers: { runway: { apiKey } } });
  expect(parsed?.providers?.runway?.apiKey).toEqual(apiKey);
});

test.each([
  [{ timeoutSeconds: 600 }, false],
  [
    {
      api: "anthropic-messages",
      baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
      models: [{ id: "qwen3.7-plus", name: "qwen3.7-plus" }],
    },
    true,
  ],
])("requires bailian-token-plan to remain an exact custom provider: %j", (provider, expected) => {
  expect(
    ModelsConfigSchema.safeParse({ providers: { "bailian-token-plan": provider } }).success,
  ).toBe(expected);
});

test("keeps session transcript storage optional and accepts only v1 or v2", () => {
  expect(SessionSchema.parse({})).not.toHaveProperty("transcriptStorage");
  for (const transcriptStorage of ["v1", "v2"]) {
    expect(SessionSchema.parse({ transcriptStorage })?.transcriptStorage).toBe(transcriptStorage);
  }
  expectSchemaIssue({ session: { transcriptStorage: "v3" } }, ["session", "transcriptStorage"]);
});

test.each([
  ["preserveRecent", "forever"],
  ["resetArchiveRetention", "0d"],
  ["maxDiskBytes", "big"],
  ["trajectoryMaxBytes", "big"],
  ["trajectoryMaxBytes", "0b"],
  ["trajectoryMaxBytes", -1],
  ["trajectoryMaxBytes", false],
])("reports invalid %s maintenance values", (key, value) => {
  const result = SessionSchema.safeParse({ maintenance: { [key]: value } });
  expect(result.success).toBe(false);
  expect(result.error?.issues[0]?.path).toContain(key);
});

test.each(["2gb", 2 ** 31])("accepts trajectory byte budgets of %s", (value) => {
  expect(SessionSchema.parse({ maintenance: { trajectoryMaxBytes: value } })).toEqual({
    maintenance: { trajectoryMaxBytes: value },
  });
});

test("keeps trajectory archive protection opt-in and rejects non-boolean values", () => {
  expect(
    SessionSchema.parse({ maintenance: {} })?.maintenance?.trajectoryArchiveGuard,
  ).toBeUndefined();
  expect(
    SessionSchema.parse({ maintenance: { trajectoryArchiveGuard: true } })?.maintenance
      ?.trajectoryArchiveGuard,
  ).toBe(true);
  expect(() => SessionSchema.parse({ maintenance: { trajectoryArchiveGuard: "true" } })).toThrow();
});

test("rejects inherited realtime provider keys", () => {
  expectSchemaIssue(
    { talk: { realtime: { provider: "constructor", providers: { elevenlabs: {} } } } },
    ["talk", "realtime", "provider"],
  );
});

test("requires an explicit selection when multiple providers are configured", () => {
  const providers = { acme: { voiceId: "voice-acme" }, elevenlabs: { voiceId: "voice-eleven" } };
  expect(() => OpenClawSchema.parse({ talk: { providers } })).toThrow(/talk\.provider|required/i);
});

test("rejects a blank certPath", () => {
  const result = validateConfigObject({ gateway: { tls: { enabled: true, certPath: "" } } });
  expect(result.ok ? undefined : result.issues[0]?.path).toContain("certPath");
});

test("preserves exact non-empty cert and key path bytes", () => {
  const tls = {
    enabled: true,
    certPath: "  /etc/ssl/cert.pem  ",
    keyPath: "  /etc/ssl/private/server.key  ",
  };
  expect(validated({ gateway: { tls } }).gateway?.tls).toEqual(tls);
});

test.each([
  [{ visibleReplies: true }, { visibleReplies: "automatic" }],
  [{ groupChat: { visibleReplies: false } }, { groupChat: { visibleReplies: "message_tool" } }],
])("normalizes boolean visible replies %#", (messages, expected) => {
  expect(validateConfigObjectRaw({ messages })).toMatchObject({
    ok: true,
    config: { messages: expected },
  });
});

test.each([
  [{ visibleReplies: "visible" }, "messages.visibleReplies"],
  [{ groupChat: { unmentionedInbound: true } }, "messages.groupChat.unmentionedInbound"],
])("rejects unsupported messages %j at %s", (messages, path) => {
  expect(validateConfigObjectRaw({ messages })).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([expect.objectContaining({ path })]),
  });
});

test("rejects a relative worktreeRoot", () => {
  expect(accepts({ worktreeRoot: "worktrees" })).toBe(false);
});

test("validates the realtime input transcription model as an optional string", () => {
  const providers = { openai: { inputTranscriptionModel: "transcribe-prod" } };
  expect(validated({ talk: { realtime: { providers } } }).talk?.realtime?.providers).toEqual(
    providers,
  );
  expectSchemaIssue(
    { talk: { realtime: { providers: { openai: { inputTranscriptionModel: 123 } } } } },
    ["talk", "realtime", "providers", "openai", "inputTranscriptionModel"],
  );
});

test("accepts role definitions without enabling named-role enforcement", () => {
  expect(accepts({ gateway: { roles: { definitions: { guest: validRole } } } })).toBe(true);
});

test("requires a default for GitHub role assignments, including an empty mapping", () => {
  for (const byGithubLogin of [{ octocat: "guest" }, {}]) {
    expectSchemaIssue(
      { gateway: { roles: { definitions: { guest: validRole }, assignments: { byGithubLogin } } } },
      ["gateway", "roles", "assignments", "byGithubLogin"],
      "gateway.roles.default",
    );
  }
});

test.each(["read", "suggest", "send"] as const)(
  "accepts the opt-in invited ceiling %s only on invited, view, and suggest roles",
  (maxInvitedAccess) => {
    for (const others of ["invited", "view", "suggest"]) {
      const definition = { ...validRole, sessions: { others, maxInvitedAccess } };
      expect(
        validated(rolesConfig({ definitions: { guest: definition } })).gateway?.roles?.definitions
          .guest?.sessions,
      ).toEqual(definition.sessions);
    }
    for (const others of ["none", "write"]) {
      expect(
        OpenClawSchema.safeParse(
          rolesConfig({
            definitions: { guest: { ...validRole, sessions: { others, maxInvitedAccess } } },
          }),
        ).success,
      ).toBe(false);
    }
  },
);

test.each(["invitedTools", "invitedAlsoAllow"] as const)(
  "validates %s invited tool policy syntax only with an invitation ceiling",
  (field) => {
    const sessions = { others: "invited", maxInvitedAccess: "send" };
    const config = (value: object) =>
      rolesConfig({ definitions: { guest: { ...validRole, sessions: value } } });
    for (const invitedTools of [
      [],
      ["read"],
      [" read ", "read"],
      ["*"],
      ["group:fs"],
      ["browser", "knowledge_*", "mcp:server:read", "plugins", "openclaw"],
      ["github_publish", "sessions_yield", "view_image", "progress_card"],
      ["tool_search", "tool_describe", "dispatch_action"],
    ]) {
      expect(
        validated(config({ ...sessions, [field]: invitedTools })).gateway?.roles?.definitions.guest
          ?.sessions,
      ).toEqual({ ...sessions, [field]: [...new Set(invitedTools.map((name) => name.trim()))] });
    }
    for (const invitedTools of [null, "read", [123], [""], ["  "]]) {
      expect(OpenClawSchema.safeParse(config({ ...sessions, [field]: invitedTools })).success).toBe(
        false,
      );
    }
    expect(OpenClawSchema.safeParse(config({ others: "invited", [field]: ["read"] })).success).toBe(
      false,
    );
  },
);

test.each([
  [[], []],
  [["read"], []],
  [[], ["web_fetch"]],
  [["read"], ["web_fetch"]],
])("rejects both invited tool policy fields %j / %j", (invitedTools, invitedAlsoAllow) => {
  expectSchemaIssue(
    rolesConfig({
      definitions: {
        guest: {
          ...validRole,
          sessions: { others: "invited", maxInvitedAccess: "send", invitedTools, invitedAlsoAllow },
        },
      },
    }),
    ["gateway", "roles", "definitions", "guest", "sessions"],
    "cannot set both invitedTools and invitedAlsoAllow",
  );
});

test("validates invited permission only on roles that accept invitations", () => {
  for (const invitedPermission of ["read-only", "guarded", "workspace", "full"]) {
    for (const others of ["none", "invited", "view", "suggest", "write"]) {
      for (const maxInvitedAccess of [undefined, "send"]) {
        const cfg = {
          gateway: {
            roles: {
              definitions: {
                guest: { ...validRole, sessions: { others, invitedPermission, maxInvitedAccess } },
              },
            },
          },
        };
        expect(OpenClawSchema.safeParse(cfg).success).toBe(
          others === "invited" ||
            (maxInvitedAccess !== undefined && (others === "view" || others === "suggest")),
        );
      }
    }
  }
});
