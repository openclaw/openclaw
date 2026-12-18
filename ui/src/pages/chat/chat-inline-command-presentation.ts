import { lazyModule } from "solid-js";

export type InlineCommandPresentation =
  typeof import("./components/chat-inline-command-presentation.tsx");

export type InlineCommandDisclosurePolicy = Pick<
  InlineCommandPresentation,
  "readInlineToolExpansion"
>;

const presentationModule = lazyModule(
  () => import("./components/chat-inline-command-presentation.tsx"),
);

export async function inlineCommandPresentation(): Promise<InlineCommandPresentation> {
  const presentation = await presentationModule();
  await presentation.ToolCardBody.preload();
  return presentation;
}
