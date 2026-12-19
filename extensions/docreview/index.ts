import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { docReviewConfigSchema } from "./src/config.js";
import { registerDocReviewMethods } from "./src/rpc.js";
import { DocReviewService, REVIEW_UI_PATH } from "./src/service.js";
import { createDocReviewTools } from "./src/tools.js";
import { createReviewHttpHandler } from "./src/ui/router.js";

export default definePluginEntry({
  id: "docreview",
  name: "OpenReview",
  description:
    "Review documents in place: annotations with agent pre-annotation, per-remark triage, speech mapping and a versioned edited revision.",
  configSchema: docReviewConfigSchema,
  register(api) {
    const config = docReviewConfigSchema.parse(api.pluginConfig);
    let service: DocReviewService | undefined;
    const requireService = (): DocReviewService => {
      if (!service) {
        throw new Error("OpenReview is not started yet; the plugin service has not been admitted");
      }
      return service;
    };

    api.registerService({
      id: "docreview",
      apiVersion: 2,
      start: async (ctx) => {
        const next = new DocReviewService({
          dataDir: config.dataDir ?? path.join(ctx.stateDir, "docreview"),
          fileRoots: config.fileRoots,
          controlUiBasePath: ctx.config.gateway?.controlUi?.basePath,
          defaultAuthor: config.defaultAuthor,
          preAnnotationRequired: config.preAnnotationRequired,
          preAnnotation: config.preAnnotation,
          log: (message) => api.logger?.warn?.(`docreview: ${message}`),
          // The pre-review reads the document as data and answers JSON; the runtime gives it no tools.
          complete: async (input) => {
            const result = await api.runtime.llm.complete({
              ...(input.model === undefined ? {} : { model: input.model }),
              reasoning: input.thinking as Parameters<
                typeof api.runtime.llm.complete
              >[0]["reasoning"],
              systemPrompt: input.systemPrompt,
              messages: [{ role: "user", content: input.prompt }],
              maxTokens: input.maxTokens,
              signal: input.signal,
              purpose: "docreview.preannotation",
            });
            return {
              text: result.text,
              model:
                result.provider && result.model
                  ? `${result.provider}/${result.model}`
                  : result.model,
            };
          },
        });
        await next.init();
        service = next;
      },
      stop: async () => {
        service = undefined;
      },
    });

    api.registerTool((context) => createDocReviewTools(requireService, context), {
      names: createDocReviewTools(requireService).map((tool) => tool.name),
    });
    registerDocReviewMethods(api, requireService);

    // The browser entry owns the tab. A path would advertise a fallback frame.
    api.session.controls.registerControlUiDescriptor({
      surface: "tab",
      id: "docreview",
      label: "OpenReview",
      slug: "openreview",
      description:
        "Review documents in place: agent pre-annotation, per-remark triage and versioned write-back.",
      icon: "file-text",
      group: "control",
      requiredScopes: ["operator.read"],
    });
    // Keep authenticated standalone bookmarks independent of the native tab.
    api.registerHttpRoute({
      path: REVIEW_UI_PATH,
      match: "prefix",
      auth: "gateway",
      handler: createReviewHttpHandler({
        service: requireService,
        editorPath: api.rootDir ? path.join(api.rootDir, "src/ui/editor.js") : undefined,
      }),
    });
  },
});
