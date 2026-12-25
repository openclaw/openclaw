import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateAgentsFilesListParams,
  validateTemplatesCatalogDetailParams,
  validateTemplatesCatalogPreviewParams,
  validateTemplatesCatalogSearchParams,
  validateTemplatesScriptsReviewParams,
  validateTemplatesScriptsEnableParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope-config.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { ClawHubRequestError } from "../../infra/clawhub-client.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isTemplatesEnabled,
  assertTemplatesEnabled,
  TemplatesDisabledError,
} from "../../templates/availability.js";
import {
  ClawHubSourceError,
  listClawHubTemplates,
  readClawHubTemplateDetail,
  readClawHubTemplatePreview,
  readClawHubTemplatesOverview,
  searchClawHubTemplates,
} from "../../templates/clawhub-source.js";
import { readTemplateScripts, reviewTemplateScript } from "../../templates/script-review.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

const log = createSubsystemLogger("gateway/templates");

function mapClawHubError(error: unknown) {
  if (error instanceof TemplatesDisabledError) {
    return errorShape(ErrorCodes.FORBIDDEN, error.message);
  }
  const message =
    error instanceof ClawHubSourceError
      ? error.message
      : error instanceof ClawHubRequestError && error.status === 404
        ? error.requestPath.includes("/versions/")
          ? "This Template version is not on ClawHub. Choose another version."
          : "This Template is not on ClawHub. Check the name or browse the catalog."
        : "ClawHub catalog is unavailable.";
  log.error(
    `ClawHub Template request failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  return errorShape(ErrorCodes.UNAVAILABLE, message);
}

export const templatesHandlers: GatewayRequestHandlers = {
  "templates.scripts.list": defineValidatedGatewayHandler(
    "templates.scripts.list",
    validateAgentsFilesListParams,
    async ({ params, context, client, respond }) => {
      const config = context.getRuntimeConfig();
      const agentId = resolveConfiguredAgentIdOrRespondError(
        params.agentId,
        config,
        respond,
        client,
      );
      if (!agentId) {
        return;
      }
      const workspace = resolveAgentWorkspaceDir(config, agentId);
      const scripts =
        isTemplatesEnabled(config) && !getAgentWorkspaceAccess(workspace)
          ? await readTemplateScripts(config, agentId, workspace)
          : undefined;
      respond(true, { paths: scripts?.files.map((file) => file.path) ?? [] });
    },
    () =>
      errorShape(ErrorCodes.UNAVAILABLE, "Couldn’t load optional scripts. Refresh and try again."),
  ),
  "templates.scripts.review": defineValidatedGatewayHandler(
    "templates.scripts.review",
    validateTemplatesScriptsReviewParams,
    async ({ params, context, client, respond }) => {
      const config = context.getRuntimeConfig();
      assertTemplatesEnabled(config);
      const agentId = resolveConfiguredAgentIdOrRespondError(
        params.agentId,
        config,
        respond,
        client,
      );
      if (agentId) {
        respond(true, await reviewTemplateScript(config, agentId, params.path));
      }
    },
    () => errorShape(ErrorCodes.UNAVAILABLE, "Couldn’t open this script. Refresh and try again."),
  ),
  "templates.scripts.enable": defineValidatedGatewayHandler(
    "templates.scripts.enable",
    validateTemplatesScriptsEnableParams,
    async (request) => {
      const { params, context, client, respond } = request;
      const config = context.getRuntimeConfig();
      assertTemplatesEnabled(config);
      const agentId = resolveConfiguredAgentIdOrRespondError(
        params.agentId,
        config,
        respond,
        client,
      );
      if (agentId) {
        respond(
          true,
          await reviewTemplateScript(config, agentId, params.path, {
            reviewToken: params.reviewToken,
            assertCurrent: readGatewayRequestMutationAuthority(request).assertCurrent,
          }),
        );
      }
    },
    () => errorShape(ErrorCodes.UNAVAILABLE, "Couldn’t turn on this script. Review it again."),
  ),
  "templates.catalog.search": defineValidatedGatewayHandler(
    "templates.catalog.search",
    validateTemplatesCatalogSearchParams,
    async ({ params, respond, context }) => {
      assertTemplatesEnabled(context.getRuntimeConfig());
      if (params.overview && !params.query?.trim() && !params.category && !params.featured) {
        const overview = await readClawHubTemplatesOverview({
          limit: params.limit ?? 8,
          includeCategoryEntries: params.includeCategoryEntries,
        });
        assertTemplatesEnabled(context.getRuntimeConfig());
        respond(true, { entries: [], ...(overview ? { overview } : {}) });
        return;
      }
      const entries = params.query?.trim()
        ? await searchClawHubTemplates({
            query: params.query,
            ...(params.category ? { category: params.category } : {}),
            ...(params.limit ? { limit: params.limit } : {}),
          })
        : await listClawHubTemplates({
            ...(params.category ? { category: params.category } : {}),
            ...(params.featured ? { featured: true } : {}),
          });
      assertTemplatesEnabled(context.getRuntimeConfig());
      respond(true, { entries: entries.slice(0, params.limit ?? entries.length) });
    },
    mapClawHubError,
  ),
  "templates.catalog.detail": defineValidatedGatewayHandler(
    "templates.catalog.detail",
    validateTemplatesCatalogDetailParams,
    async ({ params, respond, context, client }) => {
      assertTemplatesEnabled(context.getRuntimeConfig());
      const detail = await readClawHubTemplateDetail({
        ...params,
        includeScripts: hasGatewayClientCap(
          client?.connect?.caps,
          GATEWAY_CLIENT_CAPS.TEMPLATE_SCRIPTS,
        ),
      });
      assertTemplatesEnabled(context.getRuntimeConfig());
      respond(true, { detail });
    },
    mapClawHubError,
  ),
  "templates.catalog.preview": defineValidatedGatewayHandler(
    "templates.catalog.preview",
    validateTemplatesCatalogPreviewParams,
    async ({ params, respond, context }) => {
      assertTemplatesEnabled(context.getRuntimeConfig());
      const preview = await readClawHubTemplatePreview(params);
      assertTemplatesEnabled(context.getRuntimeConfig());
      respond(true, { preview });
    },
    mapClawHubError,
  ),
};
