import { createRouter } from "@openclaw/uirouter";
import { createComponent } from "solid-js";
import { vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../../packages/gateway-client/src/protocol-request.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { AgentIdentityResult, AgentsListResult } from "../../api/types.ts";
import type { RouteId } from "../../app-route-paths.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { i18n } from "../../i18n/index.ts";
import { createAgentIdentityCapability } from "../../lib/agents/identity.ts";
import { createAgentCapability } from "../../lib/agents/index.ts";
import { createSessionCapability } from "../../lib/sessions/index.ts";
import { createContext } from "../../test-helpers/app-sidebar.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { TemplatesPage } from "../templates/page.tsx";

const roster: AgentsListResult = {
  defaultId: "harbor",
  mainKey: "team-room",
  scope: "per-sender",
  agents: [
    { id: "harbor", name: "Harbor", identity: { theme: "Keeps the team organized", emoji: "⚓" } },
  ],
};

export const workflowOperator = {
  packageName: "@openclaw/workflow-operator",
  displayName: "Workflow Operator",
  summary: "Runs approved work across your tools.",
  latestVersion: "1.2.0",
  channel: "official",
  official: true,
  ownerHandle: "openclaw",
  downloads: 12,
  installs: 12,
  updatedAtMs: 1_000,
} as const;

type PageOptions = {
  templatesEnabled?: boolean;
  pathname?: string;
  templateIconUrl?: string;
  detailPackageName?: string;
  workspaceFileNames?: string[];
  riskConsentRequired?: boolean;
  clawHubTrustWarning?: string;
  applyWait?: Promise<void>;
};

const disposers: Array<() => void> = [];

export function createPage(options: PageOptions = {}) {
  const ensureConfigLoaded = vi.fn(async () => undefined);
  const addedAgents: Array<{ id: string; name: string }> = [];
  const lifetime = new AbortController();
  const runtimeConfigListeners = new Set<() => void>();
  const runtimeConfig = {
    state: {
      configSnapshot: {
        sourceConfig: {
          gateway: {
            controlUi: { experimental: { templates: options.templatesEnabled ?? false } },
          },
        },
      },
    },
    ensureLoaded: ensureConfigLoaded,
    subscribe: (listener: () => void) => {
      runtimeConfigListeners.add(listener);
      return () => runtimeConfigListeners.delete(listener);
    },
  };
  const request = createGatewayRequestMock(async (method, params) => {
    const args = params && typeof params === "object" ? params : {};
    if (method === "agents.list") {
      return {
        ...roster,
        agents: [...roster.agents, ...addedAgents],
      };
    }
    if (method === "agent.identity.get") {
      const agentId = "agentId" in args ? String(args.agentId) : "";
      return {
        agentId,
        name: agentId === "ember" ? "Ember" : "Harbor",
        avatar: "",
        emoji: agentId === "harbor" ? "⚓" : "",
      } satisfies AgentIdentityResult;
    }
    if (method === "sessions.subscribe") {
      return { subscribed: true };
    }
    if (method === "templates.catalog.search") {
      if ("overview" in args && args.overview) {
        return {
          entries: [],
          overview: {
            featured: [],
            sections: [
              {
                category: "productivity",
                entries: [{ ...workflowOperator, iconUrl: options.templateIconUrl }],
              },
            ],
          },
        };
      }
      const query = "query" in args ? String(args.query).trim().toLowerCase() : "";
      const category = "category" in args ? String(args.category) : "";
      const featured = "featured" in args ? Boolean(args.featured) : false;
      return {
        entries:
          featured ||
          (category && category !== "productivity") ||
          (query &&
            !workflowOperator.displayName.toLowerCase().includes(query) &&
            !workflowOperator.packageName.toLowerCase().includes(query))
            ? []
            : [{ ...workflowOperator, iconUrl: options.templateIconUrl }],
      };
    }
    if (method === "templates.catalog.detail") {
      const instructions = (options.workspaceFileNames ?? ["AGENTS.md", "SOUL.md", "USER.md"]).map(
        (name) => ({
          name,
          source: `workspace/${name}`,
          excerpt: name === "SOUL.md" ? "Keep the owner informed." : undefined,
        }),
      );
      return {
        detail: {
          ...workflowOperator,
          packageName: options.detailPackageName ?? workflowOperator.packageName,
          iconUrl: options.templateIconUrl,
          version: "1.2.0",
          agentId: "workflow-operator",
          agentName: "Workflow Operator",
          workspaceFiles: instructions.length,
          skills: 1,
          plugins: 1,
          mcpServers: 0,
          scheduledJobs: 0,
          contents: {
            instructions,
            skills: [
              {
                name: "@openclaw/research",
                source: "clawhub",
                ref: "@openclaw/research",
                version: "1.2.0",
              },
            ],
            integrations: [
              {
                name: "@openclaw/workflow-tools",
                kind: "plugin",
                source: "clawhub",
                ref: "@openclaw/workflow-tools",
                version: "1.2.0",
              },
            ],
            automations: [],
          },
        },
      };
    }
    if (method === "templates.catalog.preview") {
      const name = "name" in args ? String(args.name) : "";
      return { preview: { kind: "instruction", name, content: `# ${name}` } };
    }
    if (method === "plugins.list") {
      return { plugins: [], diagnostics: [], mutationAllowed: true };
    }
    if (method === "templates.add.apply") {
      // The Gateway answers with the id it chose; here the requested one is always free.
      const agentId = "agentId" in args ? String(args.agentId) : "";
      await options.applyWait;
      const acknowledged = "acknowledgeClawHubRisk" in args && args.acknowledgeClawHubRisk === true;
      if (options.riskConsentRequired && !acknowledged) {
        const refusal = new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Explicit acknowledgement is required for this ClawHub release.",
          details: {
            code: "CLAWHUB_RISK_ACKNOWLEDGEMENT_REQUIRED",
            warning: options.clawHubTrustWarning ?? "Review this ClawHub release before adding it.",
          },
        });
        // A correlated Gateway answer, not a lost request.
        retainGatewayResponsePayload(refusal, undefined);
        throw refusal;
      }
      addedAgents.push({ id: agentId, name: "Workflow Operator" });
      return {
        agentId,
        sessionKey: `agent:${agentId}:team-room`,
        status: "complete",
        readiness: { ready: true },
      };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
  const client = createTestGatewayClient(request);
  const source = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client,
      phase: "connected",
      hello: {
        ...gatewayHelloForMethods(
          [
            "openclaw.chat",
            "templates.catalog.search",
            "templates.catalog.detail",
            "templates.add.apply",
          ],
          ["operator.read", "operator.admin"],
        ),
        auth: {
          role: "operator",
          scopes: ["operator.read", "operator.admin"],
          recoveryScope: "test-recovery-scope",
        },
      },
      assistantAgentId: "harbor",
      sessionKey: "agent:harbor:team-room",
    }),
  );
  source.gateway.setSessionKey = vi.fn((sessionKey: string) => {
    source.publish({ ...source.gateway.snapshot, sessionKey });
  });
  const agents = createAgentCapability(source.gateway);
  const agentSelection = createAgentSelectionCapability(source.gateway, agents);
  const agentIdentity = createAgentIdentityCapability(source.gateway);
  const sessionCapability = createSessionCapability(source.gateway, agentSelection);
  const router = createRouter<RouteId, ApplicationContext>({
    routes: [
      { id: "templates", path: "/templates", component: () => ({}) },
      { id: "chat", path: "/chat", component: () => ({}) },
    ],
  });
  const navigate = vi.fn<ApplicationContext["navigate"]>((route, routeOptions) => {
    void router.navigate(route, context, {}, { ...router.getState().location, ...routeOptions });
  });
  const replace = vi.fn<ApplicationContext["replace"]>((route, routeOptions) => {
    void router.navigate(
      route,
      context,
      { history: "replace" },
      {
        ...router.getState().location,
        ...routeOptions,
      },
    );
  });
  const context = {
    ...createContext(source.gateway, sessionCapability, roster, [], agentIdentity),
    basePath: "",
    router,
    lifecycleAbortSignal: lifetime.signal,
    replace,
    agents,
    agentSelection,
    runtimeConfig: runtimeConfig as unknown as ApplicationContext["runtimeConfig"],
    navigate,
  };
  void router.navigate(
    "templates",
    context,
    {},
    { pathname: options.pathname ?? "/templates", search: "", hash: "" },
  );
  void agents.ensureList();
  const solidProvider = createSolidApplicationContextProvider(context);
  const view = mountSolid(
    () =>
      createComponent(TemplatesPage, {
        routeData: {
          basePath: "",
          location: { pathname: options.pathname ?? "/templates", search: "", hash: "" },
        },
      }),
    { wrapper: solidProvider.wrapper },
  );
  disposers.push(() => {
    lifetime.abort();
    context.chatSubmissions.clear();
    view.unmount();
    agentSelection.dispose();
    agents.dispose();
    sessionCapability.dispose();
  });
  return {
    page: view.container,
    unmountPage: view.unmount,
    wrapper: solidProvider.wrapper,
    context,
    request,
    navigate,
    replace,
    publishEvent: source.publishEvent,
    ensureConfigLoaded,
    setPhase: (phase: ApplicationGatewaySnapshot["phase"]) =>
      source.publish({ ...source.gateway.snapshot, phase }),
    setRecoveryScope: (recoveryScope: string) => {
      const snapshot = source.gateway.snapshot;
      if (!snapshot.hello?.auth) {
        throw new Error("Expected a connected Gateway");
      }
      source.publish({
        ...snapshot,
        hello: { ...snapshot.hello, auth: { ...snapshot.hello.auth, recoveryScope } },
      });
    },
    setTemplatesEnabled: (enabled: boolean) => {
      runtimeConfig.state.configSnapshot.sourceConfig.gateway.controlUi.experimental.templates =
        enabled;
      for (const listener of runtimeConfigListeners) {
        listener();
      }
    },
  };
}

export async function setupAgentsHomePageTest() {
  await i18n.setLocale("en");
}

export function cleanupAgentsHomePageTest() {
  document.body.replaceChildren();
  for (const dispose of disposers.splice(0)) {
    dispose();
  }
  vi.useRealTimers();
}
