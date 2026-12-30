import type {
  ApprovalScope,
  PluginApprovalRequest,
  PluginApprovalRequestPayload,
} from "openclaw/plugin-sdk/approval-runtime";
import { expectTypeOf, it } from "vitest";

type PublishedScopeKind = "message-send" | "payment" | "external-post" | "standing-grant";

it("keeps plugin approval request scopes to the published scope kinds", () => {
  expectTypeOf<ApprovalScope["kind"]>().toEqualTypeOf<PublishedScopeKind>();
  expectTypeOf<PluginApprovalRequestPayload["scope"]>().toEqualTypeOf<
    ApprovalScope | null | undefined
  >();
  expectTypeOf<PluginApprovalRequest["request"]["scope"]>().toEqualTypeOf<
    ApprovalScope | null | undefined
  >();
});
