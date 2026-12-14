import type { WebSearchTestResult } from "../../../../packages/gateway-protocol/src/schema/web-search.ts";
import { SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";

export type SearchTestOutcome = WebSearchTestResult | { status: "no-result" };

const statusLabel = {
  pending: "searchPage.testing",
  ok: "searchPage.success",
  error: "searchPage.testFailed",
  "no-result": "searchPage.testNoResult",
  untested: "searchPage.untested",
} as const;

export type SearchTestOutcomeProps = {
  pending?: boolean;
  result?: SearchTestOutcome | null;
  route: string;
  providerLabel: (id: string) => string;
};

export function SearchTestStatus(props: SearchTestOutcomeProps) {
  const status = () => (props.pending ? "pending" : (props.result?.status ?? "untested"));
  return (
    <span role="status" class="search-test-status">
      <SettingsStatus
        kind={status() === "ok" ? "ok" : status() === "error" ? "danger" : "muted"}
        label={t(statusLabel[status()])}
      />
    </span>
  );
}

export function SearchTestDetail(props: SearchTestOutcomeProps) {
  const text = () => {
    const last = props.pending ? null : props.result;
    if (!last || last.status === "no-result") {
      return props.route;
    }
    if (last.status === "ok" && !last.content && !last.results?.length && !last.citations?.length) {
      return t("searchPage.noResults");
    }
    return [
      props.providerLabel(last.provider),
      t("searchPage.duration", { ms: String(last.latencyMs) }),
      ...(last.cached ? [t("searchPage.cached")] : []),
    ].join(" · ");
  };
  return <>{text()}</>;
}
