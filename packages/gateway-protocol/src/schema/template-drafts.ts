import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";

const DraftId = Type.String({
  pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$",
});
const Text = Type.String({ maxLength: 64_000 });
const Revision = Type.String({ pattern: "^[a-f0-9]{64}$" });
const Target = { agentId: Type.String({ minLength: 1, maxLength: 64 }), draftId: DraftId };

export const TemplateDraftScopeSchema = closedObject({
  input: Text,
  job: Text,
  output: Text,
  authority: Text,
});
export const TemplateDraftDocumentSchema = closedObject({
  name: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" }),
  description: Type.Optional(Text),
  version: Type.String({ minLength: 1, maxLength: 128 }),
  scope: Type.Union([TemplateDraftScopeSchema, Type.Null()]),
  manifest: Type.String({ maxLength: 256_000 }),
  files: Type.Array(
    closedObject({
      path: Type.String({ minLength: 1, maxLength: 512 }),
      content: Type.String({ maxLength: 256_000 }),
      executable: Type.Optional(Type.Literal(true)),
    }),
    { maxItems: 64 },
  ),
  /** Workspace-relative path of the source agent's avatar image; the only non-text draft input. */
  avatar: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  skippedBinaryFiles: Type.Optional(Type.Integer({ minimum: 1 })),
});
export const TemplatesDraftsCreateParamsSchema = closedObject({
  agentId: Target.agentId,
  sourceSessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
});
export const TemplatesDraftsReadParamsSchema = closedObject(Target);
const SignInTarget = { ...Target, sourceSessionKey: Type.String({ minLength: 1, maxLength: 512 }) };
export const TemplatesDraftsSignInParamsSchema = Type.Union([
  closedObject({ ...SignInTarget, action: Type.Literal("status") }),
  closedObject({ ...SignInTarget, action: Type.Literal("start") }),
  closedObject({ ...SignInTarget, action: Type.Literal("poll"), requestId: DraftId }),
  closedObject({ ...SignInTarget, action: Type.Literal("cancel"), requestId: DraftId }),
]);
export type TemplatesDraftsSignInParams = Static<typeof TemplatesDraftsSignInParamsSchema>;
export type TemplatesDraftsSignInResult =
  | {
      status:
        | "connected"
        | "required"
        | "expired"
        | "denied"
        | "cancelled"
        | "failed"
        | "finishing";
    }
  | {
      status: "pending";
      requestId: string;
      verificationUrl: string;
      userCode: string;
      expiresAt: number;
      pollAfterMs: number;
    };
export const TemplatesDraftsSaveParamsSchema = closedObject({
  ...Target,
  content: Type.String({ maxLength: 1_000_000 }),
  expectedRevision: Revision,
});
const ReviewChoices = closedObject({
  name: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" }),
  displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  description: Text,
  excluded: Type.Array(Type.String({ minLength: 1, maxLength: 640 }), { maxItems: 128 }),
});
export const TemplatesDraftsReviewParamsSchema = closedObject({
  ...Target,
  choices: Type.Optional(ReviewChoices),
  /** Observe ClawHub only; never submit or retry publication. */
  checkPublication: Type.Optional(Type.Boolean()),
  reviewToken: Type.Optional(Revision),
  attemptId: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" })),
});
export const TemplatesDraftsPublishParamsSchema = closedObject({
  ...Target,
  reviewToken: Revision,
  choices: Type.Optional(ReviewChoices),
});

export type TemplateDraftDocument = Static<typeof TemplateDraftDocumentSchema>;
export type TemplatesDraftsCreateParams = Static<typeof TemplatesDraftsCreateParamsSchema>;
export type TemplatesDraftsReadParams = Static<typeof TemplatesDraftsReadParamsSchema>;
export type TemplatesDraftsSaveParams = Static<typeof TemplatesDraftsSaveParamsSchema>;
export type TemplatesDraftsReviewParams = Static<typeof TemplatesDraftsReviewParamsSchema>;
export type TemplatesDraftsPublishParams = Static<typeof TemplatesDraftsPublishParamsSchema>;
export type TemplateDraftReviewChoices = Static<typeof ReviewChoices>;
export type TemplateDraftReviewItem = {
  id: string;
  kind: "file" | "skill" | "plugin" | "mcp" | "automation";
  label: string;
  detail: string;
  included: boolean;
  requirement?:
    | { source: "clawhub"; ref: string; version: string }
    | { source: "bundled"; path: string };
  automation?: {
    message: string;
    schedule: { cron: string; timezone: string };
    session: "main" | "isolated";
    enabled: boolean;
  };
};
export type TemplatesDraftsReadResult = { content: string; revision: string };
export type TemplatesDraftsCreateResult = { draftId: string; prompt: string };
export type TemplatesDraftsReviewResult = {
  revision: string;
  reviewToken: string;
  publisher: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  items: TemplateDraftReviewItem[];
  /** Binary archive files, such as the avatar, are listed without `content`. */
  files: Array<{ path: string; content?: string; workspacePaths?: string[] }>;
  /** The packaged avatar as a PNG data URL, when the draft carries one. */
  iconUrl?: string;
  scope: TemplateDraftDocument["scope"];
  skippedBinaryFiles?: number;
  publicationState?:
    | { status: "pending" | "published"; publication: TemplatesDraftsPublishResult }
    | { status: "failed"; reason: "blocked" | "failed" | "expired" }
    | { status: "unconfirmed" };
};
export type TemplatesDraftsPublishResult = {
  name: string;
  version: string;
  url: string;
  publicationStatus: "pending" | "published";
  attemptId?: string;
};
