// The owning dispatch suite supplies the scoped session-store mocks this fixture needs.
import fs from "node:fs/promises";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import type { MsgContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import {
  createDispatcher,
  emptyConfig,
  mocks,
  replyMediaPathMocks,
  sessionStoreMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  firstRouteReplyCall,
  globalBeforeAll0,
  installThreadingTestPlugin,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);

describe("reply media delivery ownership", () => {
  beforeEach(describe0BeforeEach0);

  it("keeps dispatched media inside a direct chat's sandbox when history is shared with main", async () => {
    setNoAbort();
    const state = await createOpenClawTestState({ layout: "state-only" });
    try {
      const real =
        await vi.importActual<typeof import("./reply-media-paths.js")>("./reply-media-paths.js");
      using normalizer = vi
        .spyOn(await import("./reply-media-paths.js"), "createReplyMediaPathNormalizer")
        .mockImplementation(real.createReplyMediaPathNormalizer);
      void normalizer;
      const hostFile = path.join(state.workspaceDir, "notes.txt");
      await fs.writeFile(hostFile, "host workspace bytes");
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            workspace: state.workspaceDir,
            sandbox: {
              mode: "non-main",
              workspaceAccess: "none",
              workspaceRoot: state.path("sandboxes"),
            },
          },
        },
      };
      const dispatcher = createDispatcher();
      const ctx = buildTestCtx({
        SessionKey: "agent:main:main",
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "direct",
        AccountId: "default",
        SenderId: "900",
      });
      await dispatchReplyFromConfig({
        ctx,
        cfg,
        dispatcher,
        replyResolver: async () => ({ text: "hi", mediaUrls: [hostFile] }),
      });
      const delivered = vi.mocked(dispatcher.sendFinalReply).mock.calls.map(([payload]) => payload);
      expect(delivered).toHaveLength(1);
      expect(delivered.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([]);
      expect(delivered.some((payload) => Boolean(payload.mediaUrl))).toBe(false);
    } finally {
      await state.cleanup();
    }
  });

  it.each(["internal", "explicit", "inherited"] as const)(
    "keeps media staging with the actual %s reply owner",
    async (route) => {
      setNoAbort();
      mocks.routeReply.mockClear();
      installThreadingTestPlugin({ id: "imessage" });
      const dispatcher = createDispatcher();
      const original = "/workspace/chart.png";
      const staged = "/managed/chart.png";
      replyMediaPathMocks.createReplyMediaPathNormalizer.mockReturnValue(
        async (payload: ReplyPayload) => ({ ...payload, mediaUrls: [staged] }),
      );
      if (route === "inherited") {
        sessionStoreMocks.currentEntry = {
          sessionId: "media-owner",
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({
            context: { channel: "imessage", to: "imessage:+15550001111" },
          }),
        };
      }
      const ctx = buildTestCtx({
        SessionKey: "agent:main:media-owner",
        Provider: "webchat",
        Surface: "webchat",
        OriginatingChannel: route === "inherited" ? undefined : "imessage",
        OriginatingTo: route === "inherited" ? undefined : "imessage:+15550001111",
        ExplicitDeliverRoute: route === "explicit",
        ...(route === "inherited"
          ? {
              InputProvenance: {
                kind: "inter_session" as const,
                sourceTool: "sessions_send",
                sourceSessionKey: "agent:main:source",
              },
            }
          : {}),
      });
      const replyResolver = async (_ctx: MsgContext, opts?: InternalGetReplyOptions) => {
        expect(opts?.mediaNormalizationOwner).toBe(route === "internal" ? "gateway" : undefined);
        return { text: "hi", mediaUrls: [original] };
      };
      await dispatchReplyFromConfig({
        ctx,
        cfg: emptyConfig,
        dispatcher,
        replyResolver,
        replyOptions: { mediaNormalizationOwner: "gateway" },
      });
      if (route === "internal") {
        expect(mocks.routeReply).not.toHaveBeenCalled();
        expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(
          expect.objectContaining({ mediaUrls: [original] }),
        );
      } else {
        expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
        expect(firstRouteReplyCall()).toMatchObject({
          channel: "imessage",
          to: "imessage:+15550001111",
          payload: { mediaUrls: [staged] },
        });
      }
    },
  );
});
