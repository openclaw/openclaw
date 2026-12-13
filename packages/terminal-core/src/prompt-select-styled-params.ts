import { stylePromptHint, stylePromptMessage } from "./prompt-style.js";

type SelectParamsLike = {
  message: string;
  options: readonly object[];
};

export function styleSelectParams<TParams extends SelectParamsLike>(params: TParams): TParams {
  return {
    ...params,
    message: stylePromptMessage(params.message),
    options: params.options.map((opt) => {
      const hint = "hint" in opt && typeof opt.hint === "string" ? opt.hint : undefined;
      return hint === undefined ? opt : { ...opt, hint: stylePromptHint(hint) };
    }),
  } as TParams;
}
