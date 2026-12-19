import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { readSecretFile } from "openclaw/plugin-sdk/secret-file";
import type { MSTeamsCloudName } from "../runtime-api.js";
import type { MSTeamsAccessTokenProvider } from "./attachments/types.js";
import { normalizeBotFrameworkServiceUrl } from "./bot-framework-service-url.js";
import { resolveMSTeamsMediaAuthHosts } from "./microsoft-hosts.js";
import { resolveMSTeamsPrivateQaRuntime } from "./qa/private-runtime.js";
import { MSTEAMS_REQUEST_TIMEOUT_MS } from "./request-timeout.js";
import {
  msteamsConnectorEffectMiddleware,
  msteamsConnectorHandoffInterceptor,
} from "./send-handoff.js";
import type { MSTeamsCredentials } from "./token-config.js";
import { buildOpenClawUserAgentFragment } from "./user-agent.js";

type MSTeamsHttpServerAdapter =
  import("@microsoft/teams.apps/dist/http/adapter.js").IHttpServerAdapter;

// Borrow route inference without the SDK method's nominal `this: App<TPlugin>` binding.
type MSTeamsRoutes = import("@microsoft/teams.apps/dist/routes/index.js").IRoutes;

export type MSTeamsCardActionResponse =
  import("@microsoft/teams.api/dist/models/adaptive-card/adaptive-card-action-response.js").AdaptiveCardActionResponse;

type SigninEventCtx = import("@microsoft/teams.apps/dist/contexts/index.js").IActivitySignInContext;
type MSTeamsProcess = import("@microsoft/teams.apps").App["process"];
type MSTeamsProcessEvent = Parameters<MSTeamsProcess>[0];

type MSTeamsAppOn = <Name extends keyof MSTeamsRoutes>(
  name: Name,
  cb: Exclude<MSTeamsRoutes[Name], undefined>,
) => MSTeamsApp;

/** Teams SDK surface consumed by the plugin, with SDK-owned route and token contracts. */
export type MSTeamsApp = {
  send(conversationId: string, activity: unknown): Promise<{ id?: string }>;
  /** The SDK owns the threaded conversation ID and reply quoting. */
  reply(conversationId: string, messageId: string, activity: unknown): Promise<{ id?: string }>;
  on: MSTeamsAppOn;
  event(name: "signin", cb: (ctx: SigninEventCtx) => void | Promise<void>): MSTeamsApp;
  /** Bot Framework supplies the provider namespace after SDK token validation. */
  process(
    event: MSTeamsProcessEvent & {
      body: MSTeamsProcessEvent["body"] & { channelId?: string };
    },
  ): ReturnType<MSTeamsProcess>;
  initialize(): Promise<void>;
  tokenProvider: Pick<import("@microsoft/teams.api").ITokenProvider, "getAppToken">;
  credentials?: Pick<import("@microsoft/teams.api").Credentials, "tenantId">;
  cloud?: {
    botScope?: string;
    graphScope?: string;
  };
  api: {
    serviceUrl?: string;
    fromServiceUrl(options: { serviceUrl: string }): MSTeamsApp["api"];
    teams: {
      getById(teamId: string): Promise<{ aadGroupId?: string }>;
    };
    conversations: {
      create(params: {
        isGroup: boolean;
        members: Array<{ id: string }>;
        tenantId: string;
        channelData: { tenant: { id: string } };
      }): Promise<{ id: string }>;
      activities(conversationId: string): {
        create(activity: unknown): Promise<{ id?: string }>;
        createTargeted(activity: unknown): Promise<{ id?: string }>;
        update(activityId: string, activity: unknown): Promise<unknown>;
        updateTargeted(activityId: string, activity: unknown): Promise<unknown>;
        delete(activityId: string): Promise<unknown>;
      };
    };
  };
};

type AzureTokenCredential = Pick<import("@azure/identity").ClientCertificateCredential, "getToken">;
type AzureIdentityModule = Pick<typeof import("@azure/identity"), "ClientCertificateCredential">;

const AZURE_IDENTITY_MODULE = "@azure/identity";

const loadAzureIdentity = createLazyRuntimeModule(
  () => import(AZURE_IDENTITY_MODULE) as Promise<AzureIdentityModule>,
);

const loadSdkModules = createLazyRuntimeModule(() =>
  Promise.all([import("@microsoft/teams.apps"), import("@microsoft/teams.api")]).then(
    ([apps, api]) => ({
      App: apps.App,
      ExpressAdapter: apps.ExpressAdapter,
      cloudFromName: api.cloudFromName,
    }),
  ),
);

/** Keep the SDK off disabled-channel startup paths. */
export async function createMSTeamsExpressAdapter(
  serverOrApp: ConstructorParameters<
    typeof import("@microsoft/teams.apps/dist/http/express-adapter.js").ExpressAdapter
  >[0],
): Promise<MSTeamsHttpServerAdapter> {
  const { ExpressAdapter } = await loadSdkModules();
  return new ExpressAdapter(serverOrApp);
}

type CreateMSTeamsAppOptions = {
  /** The SDK registers routes and JWT validation on this adapter without starting a listener. */
  httpServerAdapter?: MSTeamsHttpServerAdapter;
  /** Defaults to /api/messages. */
  messagingEndpoint?: `/${string}`;
  /** Defaults to graph. */
  oauthDefaultConnectionName?: string;
  /** Teams SDK cloud environment. Defaults to Public. */
  cloud?: MSTeamsCloudName;
  /** Bot Connector service URL for SDK app-level proactive operations. */
  serviceUrl?: string;
  /** Injectable SDK HTTP client. Used by focused tests; production uses SDK defaults. */
  httpClient?: unknown;
};

export async function loadMSTeamsSdkWithAuth(
  creds: MSTeamsCredentials,
  options?: CreateMSTeamsAppOptions,
): Promise<{ app: MSTeamsApp }> {
  const { App, cloudFromName } = await loadSdkModules();
  const privateQaRuntime = resolveMSTeamsPrivateQaRuntime();
  // SDK 2.0.11+ merges plain client headers with its own User-Agent identity.
  const cloud = options?.cloud ?? "Public";
  const serviceUrl = options?.serviceUrl
    ? normalizeBotFrameworkServiceUrl(options.serviceUrl)
    : undefined;
  const appOptions: Record<string, unknown> = {
    client: privateQaRuntime?.client ??
      options?.httpClient ?? {
        headers: { "User-Agent": buildOpenClawUserAgentFragment() },
        timeout: MSTEAMS_REQUEST_TIMEOUT_MS,
        interceptors: [msteamsConnectorHandoffInterceptor],
        middlewares: [msteamsConnectorEffectMiddleware],
      },
    ...(privateQaRuntime
      ? {
          // Teams SDK prefers clientSecret over token and falls back to CLIENT_SECRET.
          // Clear it explicitly so private QA cannot escape to real Azure auth.
          clientSecret: "",
          skipAuth: privateQaRuntime.skipAuth,
          token: privateQaRuntime.token,
        }
      : {}),
    ...(options?.httpServerAdapter ? { httpServerAdapter: options.httpServerAdapter } : {}),
    ...(options?.messagingEndpoint ? { messagingEndpoint: options.messagingEndpoint } : {}),
    cloud: cloudFromName(cloud),
    ...(serviceUrl ? { serviceUrl } : {}),
    ...(options?.oauthDefaultConnectionName
      ? { oauth: { defaultConnectionName: options.oauthDefaultConnectionName } }
      : {}),
  };

  const createApp = (
    auth: Pick<
      NonNullable<ConstructorParameters<typeof App>[0]>,
      "clientSecret" | "managedIdentityClientId" | "token"
    >,
  ) => ({
    app: new App({
      clientId: creds.appId,
      tenantId: creds.tenantId,
      ...auth,
      ...appOptions,
    } as ConstructorParameters<typeof App>[0]) as unknown as MSTeamsApp,
  });

  if (creds.type !== "federated") {
    return createApp({ clientSecret: creds.appPassword });
  }
  // Teams SDK otherwise lets ambient CLIENT_SECRET override both federated modes.
  appOptions.clientSecret = "";
  if (creds.useManagedIdentity) {
    // The SDK handles system MI, user MI, and FIC through this option.
    return createApp({ managedIdentityClientId: creds.managedIdentityClientId ?? "system" });
  }

  // Certificate-based auth — the SDK doesn't have built-in cert support,
  // so we use AppOptions.token with @azure/identity's ClientCertificateCredential.
  if (!creds.certificatePath) {
    throw new Error("Federated credentials require either a certificate path or managed identity.");
  }

  let privateKey: string;
  try {
    privateKey = await readSecretFile(creds.certificatePath, "Microsoft Teams certificate");
  } catch {
    throw new Error("Failed to read certificate file: the configured credential is unavailable.");
  }

  let credentialPromise: Promise<AzureTokenCredential> | null = null;

  const tokenProvider = async (scope: string | string[]): Promise<string> => {
    const credential = await (credentialPromise ??= loadAzureIdentity().then(
      (az) =>
        new az.ClientCertificateCredential(creds.tenantId, creds.appId, {
          certificate: privateKey,
        }),
    ));
    const token = await credential.getToken(scope);

    if (!token?.token) {
      throw new Error("Failed to acquire token via certificate credential.");
    }

    return token.token;
  };

  return createApp({ token: tokenProvider });
}

export function createMSTeamsTokenProvider(
  app: Pick<MSTeamsApp, "tokenProvider" | "credentials" | "cloud">,
): MSTeamsAccessTokenProvider {
  const graphScope = app.cloud?.graphScope ?? "https://graph.microsoft.com/.default";
  const botScope = app.cloud?.botScope ?? "https://api.botframework.com/.default";
  return {
    graphOrigin: new URL(graphScope).origin,
    mediaAuthHosts: resolveMSTeamsMediaAuthHosts({ botScope, graphScope }),
    async getAccessToken(scope: string): Promise<string> {
      if (
        scope.includes("graph.microsoft.com") ||
        scope.includes("graph.microsoft.us") ||
        scope.includes("microsoftgraph.chinacloudapi.cn")
      ) {
        if (graphScope.includes("microsoftgraph.chinacloudapi.cn")) {
          throw new Error(
            "Microsoft Teams Graph operations are not supported for channels.msteams.cloud=China until Graph requests are routed through the Azure China Graph endpoint.",
          );
        }
        const token = await app.tokenProvider.getAppToken(
          graphScope,
          app.credentials?.tenantId || "common",
        );
        return token?.toString() ?? "";
      }
      const token = await app.tokenProvider.getAppToken(botScope);
      return token?.toString() ?? "";
    },
  };
}
