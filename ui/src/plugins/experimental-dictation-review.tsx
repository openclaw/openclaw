import { createMemo, createSignal, For, Show } from "solid-js";
import type { DeveloperDiagnostic } from "../../../src/shared/dictation-developer-types.ts";
import { createDeveloperPlan } from "../../../src/shared/dictation-developer.ts";
import { t } from "../lib/reactive/i18n.ts";
import type { ComposerDeveloperSyntax } from "../pages/chat/composer-developer-syntax.ts";

/**
 * Experimental and browser-only. The bundled UI review plugin prepares exact edits;
 * microphone access, insertion, and undo are not part of this hook. Not an SDK API.
 */
export type ExperimentalDictationReview = {
  prepare: typeof createDeveloperPlan;
};

export const experimentalDictationReview: ExperimentalDictationReview = {
  prepare: createDeveloperPlan,
};

function diagnosticLabel(code: DeveloperDiagnostic["code"]) {
  switch (code) {
    case "incomplete":
      return t("chat.dictation.developer.incompleteDiagnostic");
    case "ambiguous":
      return t("chat.dictation.developer.ambiguousDiagnostic");
    case "syntax":
      return t("chat.dictation.developer.syntaxDiagnostic");
    case "unsupported":
      return t("chat.dictation.developer.unsupportedDiagnostic");
    case "invalid":
      return t("chat.dictation.developer.invalidDiagnostic");
    case "limit":
      return t("chat.dictation.developer.limitDiagnostic");
  }
  return t("chat.dictation.developer.invalidDiagnostic");
}

function alternativeLabel(label: string) {
  switch (label) {
    case "Hyphen-minus (-)":
      return t("chat.dictation.developer.hyphenMinus");
    case "Minus sign (−)":
      return t("chat.dictation.developer.minusSign");
    case "Em dash (—)":
      return t("chat.dictation.developer.emDash");
    default:
      return label; // Authored profile labels are data, not application copy.
  }
}

const exactStyle = { "font-family": "var(--mono)", "font-variant-ligatures": "none" };

function SyntaxPreview(props: {
  text: string;
  label: string;
  rows: number;
  direction: "auto" | "ltr";
}) {
  return (
    <Show
      when={props.text.includes("\r")}
      fallback={
        <label class="field">
          {props.label}
          <textarea
            readonly
            rows={props.rows}
            dir={props.direction}
            value={props.text}
            style={{ ...exactStyle, "min-height": "0", "min-width": "0" }}
          />
        </label>
      }
    >
      <div>
        <p>{props.label}</p>
        <pre
          aria-label={props.label}
          dir={props.direction}
          style={{
            ...exactStyle,
            "white-space": "pre-wrap",
            "overflow-wrap": "anywhere",
            "unicode-bidi": "isolate",
          }}
        >
          {props.text}
        </pre>
      </div>
    </Show>
  );
}

type ReviewControls = Pick<
  ComposerDeveloperSyntax,
  | "review"
  | "notice"
  | "canCopy"
  | "canAccept"
  | "cancel"
  | "choose"
  | "useOriginal"
  | "undoLast"
  | "copy"
  | "accept"
>;

export function ExperimentalDictationReviewPanel(props: {
  readOwner: () => ReviewControls | null;
}) {
  const [inspect, setInspect] = createSignal(false);
  const owner = () => props.readOwner();
  const review = () => owner()?.review;
  const characters = createMemo(() => {
    const text = review()?.text ?? "";
    if (!inspect()) {
      return "";
    }
    return Array.from(text)
      .slice(0, 4096)
      .map((character) => {
        const name =
          character === "\r"
            ? t("chat.dictation.developer.carriageReturn")
            : character === "\n"
              ? t("chat.dictation.developer.newline")
              : character === "\t"
                ? t("chat.dictation.developer.tab")
                : character === " "
                  ? t("chat.dictation.developer.space")
                  : character;
        return `${name} (U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")})`;
      })
      .join(" · ");
  });
  return (
    <>
      <Show when={review()}>
        <section
          aria-label={t("chat.dictation.developer.review")}
          class="developer-syntax__review"
          style={{
            display: "grid",
            gap: "8px",
            "padding-block": "10px",
            "border-top": "1px solid var(--border)",
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              owner()?.cancel();
            }
          }}
        >
          <h3>{t("chat.dictation.developer.review")}</h3>
          <SyntaxPreview
            label={t("chat.dictation.developer.raw")}
            text={review()?.raw ?? ""}
            rows={2}
            direction="auto"
          />
          <Show
            when={review()?.text !== null}
            fallback={<p role="status">{t("chat.dictation.developer.unresolved")}</p>}
          >
            <SyntaxPreview
              label={t("chat.dictation.developer.candidate")}
              text={review()?.text ?? ""}
              rows={4}
              direction="ltr"
            />
          </Show>
          <For each={review()?.plan?.diagnostics ?? []}>
            {(diagnostic) => (
              <div role={diagnostic.severity === "blocking" ? "alert" : "status"}>
                <p>{diagnosticLabel(diagnostic.code)}</p>
                <code
                  dir="ltr"
                  style={{
                    "overflow-wrap": "anywhere",
                    "white-space": "pre-wrap",
                    "unicode-bidi": "isolate",
                  }}
                >
                  {review()?.raw.slice(diagnostic.start, diagnostic.end)}
                </code>
                <Show when={diagnostic.alternatives}>
                  <fieldset class="row" style={{ "flex-wrap": "wrap" }}>
                    <legend>{t("chat.dictation.developer.alternatives")}</legend>
                    <For each={diagnostic.alternatives}>
                      {(alternative) => (
                        <button
                          class="btn btn--sm"
                          type="button"
                          onClick={() => owner()?.choose(diagnostic.id, alternative.text)}
                        >
                          {alternativeLabel(alternative.label)}
                        </button>
                      )}
                    </For>
                  </fieldset>
                </Show>
              </div>
            )}
          </For>
          <button class="btn btn--sm" type="button" onClick={() => owner()?.useOriginal()}>
            {t("chat.dictation.developer.useOriginal")}
          </button>
          <button
            class="btn btn--sm"
            type="button"
            disabled={!review()?.plan?.edits.length}
            onClick={() => owner()?.undoLast()}
          >
            {t("chat.dictation.developer.undoLast")}
          </button>
          <label class="field checkbox">
            <input
              type="checkbox"
              checked={inspect()}
              onChange={(event) => setInspect(event.currentTarget.checked)}
            />
            {t("chat.dictation.developer.inspect")}
          </label>
          <Show when={inspect()}>
            <p
              dir="ltr"
              style={{ "unicode-bidi": "isolate" }}
              aria-label={t("chat.dictation.developer.characters")}
            >
              {characters()}
            </p>
            <Show when={Array.from(review()?.text ?? "").length > 4096}>
              <p>{t("chat.dictation.developer.characterLimit")}</p>
            </Show>
          </Show>
          <p>{t("chat.dictation.developer.copyOnly")}</p>
          <Show when={owner()?.canCopy && !owner()?.canAccept}>
            <p role="status">{t("chat.dictation.developer.copyRequired")}</p>
          </Show>
          <div
            class="developer-syntax__actions row"
            style={{ "flex-wrap": "wrap", "justify-content": "flex-end" }}
          >
            <button class="btn btn--sm" type="button" onClick={() => owner()?.cancel()}>
              {t("chat.dictation.developer.cancel")}
            </button>
            <button
              class="btn btn--sm"
              type="button"
              disabled={!owner()?.canCopy}
              onClick={() => void owner()?.copy()}
            >
              {t("chat.dictation.developer.copy")}
            </button>
            <button
              class="btn btn--sm"
              type="button"
              disabled={!owner()?.canAccept}
              onClick={() => owner()?.accept()}
            >
              {t("chat.dictation.developer.insert")}
            </button>
          </div>
        </section>
      </Show>
      <Show when={owner()?.notice}>
        <p role="status">{owner()?.notice}</p>
      </Show>
    </>
  );
}
