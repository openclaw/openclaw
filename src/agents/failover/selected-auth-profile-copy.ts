import type { RunFailurePresentation } from "../../shared/run-failure-notice.js";

export const SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION = {
  title: "This saved login isn't available.",
  description: "Choose another login under Models in the OpenClaw app or run `openclaw configure`.",
  recoveries: ["open_models"],
} satisfies RunFailurePresentation;

export const SELECTED_AUTH_PROFILE_UNAVAILABLE_USER_TEXT = `${SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION.title} ${SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION.description}`;
