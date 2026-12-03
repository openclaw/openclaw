import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";
import type { SkillStatusEntry } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { registerSkillsBrowserEnglish } from "../../i18n/locales/en-skills-browser.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  computeSkillMissing,
  computeSkillReasons,
  isSkillAvailable,
} from "../../lib/skills-shared.ts";
import { clawhubVerdictKey, type ClawHubSkillSecurityVerdict } from "../../lib/skills/index.ts";

registerSkillsBrowserEnglish();

/** A skill's own mark: its image, else its emoji, else the default skill icon. */
export function SkillTile(props: {
  emoji?: string;
  imageUrl?: string;
  class?: JSX.HTMLAttributes<HTMLElement>["class"];
}) {
  return (
    <span
      class={[
        "skill-tile",
        props.class,
        { "skill-tile--default": !props.imageUrl && !props.emoji },
      ]}
      aria-hidden="true"
    >
      <Show
        when={props.imageUrl}
        fallback={
          <Show when={props.emoji} fallback={<Icon name="bookOpenText" />}>
            {props.emoji}
          </Show>
        }
      >
        {(url) => <img src={url()} alt="" loading="lazy" />}
      </Show>
    </span>
  );
}

export function missingSkillFilesNotice(skill: SkillStatusEntry) {
  const missing = skill.missingFiles;
  if (!missing || skill.disabled || !isSkillAvailable(skill)) {
    return undefined;
  }
  return t(
    missing.count > 1 ? "skillsPage.moreMissingFilesNotice" : "skillsPage.missingFileNotice",
    {
      file: skill.filePath.split(/[\\/]/u).pop() ?? "",
      line: String(missing.first.line),
      target: missing.first.target,
      count: String(missing.count - 1),
    },
  );
}

export function SkillStatusChips(props: { skill: SkillStatusEntry; showBundledBadge?: boolean }) {
  const notice = createMemo(() => missingSkillFilesNotice(props.skill));
  return (
    <div class="chip-row" style={{ "margin-top": "6px" }}>
      <span class="chip">{props.skill.source}</span>
      <Show when={props.showBundledBadge}>
        <span class="chip">{t("skillStatus.bundled")}</span>
      </Show>
      <Show
        when={notice()}
        fallback={
          <span class={["chip", isSkillAvailable(props.skill) ? "chip-ok" : "chip-warn"]}>
            {t(isSkillAvailable(props.skill) ? "skillStatus.eligible" : "skillStatus.blocked")}
          </span>
        }
      >
        {(message) => (
          <>
            <span class="chip chip-warn">{t("skillsPage.missingFiles")}</span>
            <span class="settings-row__desc">{message()}</span>
          </>
        )}
      </Show>
      <Show when={props.skill.disabled}>
        <span class="chip chip-warn">{t("skillStatus.disabled")}</span>
      </Show>
    </div>
  );
}

/** The registry reference an installed ClawHub skill was added from, as search results name it. */
export function installedReference(skill: SkillStatusEntry): string | null {
  const link = skill.clawhub;
  if (!link?.valid) {
    return null;
  }
  return link.requestedReference ?? (link.ownerHandle ? `@${link.ownerHandle}/${link.slug}` : null);
}

export function verdictForSkill(
  skill: SkillStatusEntry,
  verdicts: Record<string, ClawHubSkillSecurityVerdict>,
) {
  const link = skill.clawhub;
  if (!link?.valid) {
    return null;
  }
  return (
    verdicts[
      clawhubVerdictKey({
        registry: link.registry,
        slug: link.slug,
        ownerHandle: link.ownerHandle,
        version: link.installedVersion,
      })
    ] ?? null
  );
}

type SkillStateProps = {
  skill: SkillStatusEntry | { disabled: boolean };
  verdict?: ClawHubSkillSecurityVerdict | null;
};

function skillStateStatus({ skill, verdict }: SkillStateProps) {
  const invalid =
    "clawhub" in skill && skill.clawhub?.status === "invalid" ? skill.clawhub.reason : null;
  const available = "eligible" in skill ? isSkillAvailable(skill) : !skill.disabled;
  const flagged = verdict && (!verdict.ok || verdict.decision !== "pass");
  const blocked = flagged && verdict.securityStatus === "malicious";
  const missingFiles = "missingFiles" in skill && skill.missingFiles;
  const tone: "danger" | "warn" | "muted" | "ok" =
    invalid || blocked
      ? "danger"
      : flagged
        ? "warn"
        : skill.disabled
          ? "muted"
          : available && !missingFiles
            ? "ok"
            : "warn";
  const label = flagged
    ? t(blocked ? "skillsPage.verdict.blocked" : "skillsPage.verdict.review")
    : invalid
      ? t("skillsPage.invalidLink")
      : t(
          skill.disabled
            ? "skillsPage.tabs.disabled"
            : available
              ? missingFiles
                ? "skillsPage.missingFiles"
                : "eligible" in skill
                  ? "skillsPage.tabs.ready"
                  : "skillsPage.enabled"
              : "skillsPage.tabs.needsSetup",
        );
  const details =
    "missing" in skill
      ? [...computeSkillReasons(skill), ...computeSkillMissing(skill)]
      : [t("skillDiscovery.libraryStatus")];
  return {
    label,
    tone,
    tooltip: [label, invalid, ...(flagged ? (verdict.reasons ?? []) : []), ...details]
      .filter(Boolean)
      .join(" · "),
  };
}

export function SkillStateStatus(props: SkillStateProps & { showLabel?: boolean }) {
  const status = createMemo(() => skillStateStatus(props));
  return (
    <span
      class={[
        "settings-status",
        {
          "plugin-catalog-card__status": !props.showLabel,
          "skill-row-status": props.showLabel,
          "settings-status--danger": status().tone === "danger",
          "settings-status--warn": status().tone === "warn",
          "settings-status--muted": status().tone === "muted",
          "settings-status--ok": status().tone === "ok",
        },
      ]}
      role="img"
      tabindex="0"
      aria-label={status().tooltip}
      title={status().tooltip}
    >
      <span class="settings-status__dot" aria-hidden="true" />
      {props.showLabel || status().tone === "warn" || status().tone === "danger" ? (
        status().label
      ) : (
        <span class="plugin-catalog-card__status-label">{status().label}</span>
      )}
    </span>
  );
}

export function verdictStatus(
  verdict: ClawHubSkillSecurityVerdict | null | undefined,
  loading: boolean,
): { label: string; kind: "ok" | "warn" | "muted"; chipClass: string } {
  if (!verdict) {
    return loading
      ? { label: t("skillsPage.refreshing"), kind: "muted", chipClass: "chip" }
      : { label: t("skillsPage.verdict.unavailable"), kind: "warn", chipClass: "chip-warn" };
  }
  const status = verdict.securityStatus?.trim() || null;
  if (verdict.ok && verdict.decision === "pass") {
    return {
      label: status === "clean" || !status ? t("skillsPage.verdict.clean") : status,
      kind: "ok",
      chipClass: "chip-ok",
    };
  }
  if (status === "pending" || status === "not-run") {
    return { label: t("skillsPage.verdict.pending"), kind: "muted", chipClass: "chip" };
  }
  const label =
    status === "malicious"
      ? t("skillsPage.verdict.blocked")
      : status === "suspicious"
        ? t("skillsPage.verdict.review")
        : t("skillsPage.verdict.unavailable");
  return { label, kind: "warn", chipClass: "chip-warn" };
}
