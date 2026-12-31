import { compile, parse, postprocess, preprocess } from "micromark";

export function renderCommonMarkHtml(text: string): string {
  const chunks = preprocess()(text, undefined, true);
  return compile({ allowDangerousHtml: true })(postprocess(parse().document().write(chunks)));
}
