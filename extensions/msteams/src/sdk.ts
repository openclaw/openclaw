import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { readSecretFile } from "openclaw/plugin-sdk/secret-file";
import type { MSTeamsCloudName } from "../runtime-api.js";
import type { MSTeamsAccessTokenProvider } from "./attachments/types.js";
import { normalizeBotFrameworkServiceUrl } from "./bot-framework-service-url.js";
import { resolveMSTeamsMediaAuthHosts } from "./microsoft-hosts.js";
import { resolveMSTeamsPrivateQaRuntime } from "./qa/private-runtime.js";
import { resolveMSTeamsRequestTimeoutMs, type MSTeamsTimeoutSettings } from "./request-timeout.js";
import {
  msteamsConnectorEffectMiddleware,
  msteamsConnectorHandoffInterceptor,
} from "./send-handoff.js";
import type { MSTeamsCredentials } from "./token-config.js";
import { buildOpenClawUserAgentFragment } from "./user-agent.js";

type MSTeamsHttpServerAdapter =
  import("@microsoft/teams.apps/dist/http/adapter.js").IHttpServerAdapter;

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

export type MSTeamsApp = {
  send(conversationId: string, activity: unknown): Promise<{ id?: string }>;
  reply(conversationId: string, messageId: string, activity: unknown): Promise<{ id?: string }>;
  on: MSTeamsAppOn;
  event(name: "signin", cb: (ctx: SigninEventCtx) => void | Promise<void>): MSTeamsApp;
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

const loadAzureIdentity = createLazyRuntimeModule(() => import("@azure/identity"));

const loadSdkModules = createLazyRuntimeModule(() =>
  Promise.all([import("@microsoft/teams.apps"), import("@microsoft/teams.api")]).then(
    ([apps, api]) => ({
      App: apps.App,
      ExpressAdapter: apps.ExpressAdapter,
      cloudFromName: api.cloudFromName,
    }),
  ),
);

export async function createMSTeamsExpressAdapter(
  serverOrApp: ConstructorParameters<
    typeof import("@microsoft/teams.apps/dist/http/express-adapter.js").ExpressAdapter
  >[0],
): Promise<MSTeamsHttpServerAdapter> {
  const { ExpressAdapter } = await loadSdkModules();
  return new ExpressAdapter(serverOrApp);
}

type CreateMSTeamsAppOptions = MSTeamsTimeoutSettings & {
  requestTimeoutMs?: number;
  httpServerAdapter?: MSTeamsHttpServerAdapter;
  messagingEndpoint?: `/${string}`;
  oauthDefaultConnectionName?: string;
  cloud?: MSTeamsCloudName;
  serviceUrl?: string;
  httpClient?: unknown;
};

export async function loadMSTeamsSdkWithAuth(
  creds: MSTeamsCredentials,
  options?: CreateMSTeamsAppOptions,
): Promise<{ app: MSTeamsApp }> {
  const { App, cloudFromName } = await loadSdkModules();
  const privateQaRuntime = resolveMSTeamsPrivateQaRuntime();
  const cloud = options?.cloud ?? "Public";
  const serviceUrl = options?.serviceUrl
    ? normalizeBotFrameworkServiceUrl(options.serviceUrl)
    : undefined;
  const appOptions: Record<string, unknown> = {
    client: privateQaRuntime?.client ??
      options?.httpClient ?? {
        headers: { "User-Agent": buildOpenClawUserAgentFragment() },
        timeout:
          options?.requestTimeoutMs ??
          resolveMSTeamsRequestTimeoutMs(undefined, options?.timeouts ? options : undefined),
        interceptors: [msteamsConnectorHandoffInterceptor],
        middlewares: [msteamsConnectorEffectMiddleware],
      },
    ...(privateQaRuntime
      ? {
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
  appOptions.clientSecret = "";
  if (creds.useManagedIdentity) {
    return createApp({ managedIdentityClientId: creds.managedIdentityClientId ?? "system" });
  }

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
