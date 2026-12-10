import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Activity-only copy is registered when the lazy Activity page loads so the
// diagnostic inspector does not tax every Control UI startup.
const enActivity = {
  activity: {
    profile: {
      back: "Activity",
      breadcrumb: "Breadcrumb",
      manageAccess: "Manage access",
      online: "Online",
      onlineFor: "Online for {time}",
      idleFor: "Idle for {time}",
      offline: "Offline",
      localTime: "{time} local",
      usage: "Usage",
      tokens: "{count} tokens",
      sessionOne: "{count} session",
      sessions: "{count} sessions",
      usageInPeriod: "{tokens} and {sessions} in the last {days} days",
      usageSince: "{tokens} and {sessions} since {date}",
      usageUnavailable: "Usage unavailable",
      noSessions: "No sessions",
      joined: "Joined {date}",
      period: "Period",
      days: "{count} days",
      search: "Search {name}’s sessions…",
      running: "Running",
      recent: "Recent",
      viewing: "Viewing it now",
      notFound: "This person doesn’t appear in your Activity results.",
    },
    pulse: {
      title: "Sessions by last activity",
      lastYear: "Last 12 months",
      empty: "No recorded activity in this period.",
      descriptionEmpty: "{window}: no recorded activity.",
      sessionsOne: "session",
      sessions: "sessions",
      started: "started",
      peopleOne: "person",
      people: "people",
      running: "running now",
      bucketOne: "{period} · {count} session",
      bucket: "{period} · {count} sessions",
      descriptionOne: "{window}: {count} session by last activity; most sessions at {period}",
      description: "{window}: {count} sessions by last activity; most sessions at {period}",
    },
    git: {
      pullRequest: "{repository} pull request #{number}: {title} ({state})",
      branchDiff: "{branch}: changes against the default branch, including uncommitted work",
      stale: "Git status may be out of date",
      open: "Open",
      draft: "Draft",
      merged: "Merged",
      closed: "Closed",
    },
    currentWork: {
      title: "Active sessions",
      loading: "Loading active sessions…",
      empty: "No active sessions.",
      disconnected: "OpenClaw needs a Gateway connection to check for active sessions.",
      loadFailed: "Couldn’t load active sessions. Try again.",
      queued: "Queued",
      limit: "Showing {count} of {total} active sessions.",
    },
    status: {
      running: "Running",
      done: "Done",
    },
    runInspector: {
      activityView: "Activity view",
      liveMode: "Current work",
      mode: "Run inspector",
      intro:
        "Durable Gateway-backed identity evidence for one run. Reloading this page queries the Gateway again.",
      bestEffortWarning:
        "Best-effort audit warning: this view is for operational diagnostics, not a lossless compliance record. Absence of evidence does not prove that an action or run did not occur.",
      evidenceStateLabel: "Evidence state: {state}",
      evidenceState: {
        present: "Present",
        absent: "Absent",
        unknown: "Unknown",
        unsupported: "Unsupported",
      },
      coverageStatusLabel: "Inspection coverage: {state}",
      coverage: {
        enforced: {
          label: "Enforced",
          description:
            "A decision receipt proves identity-aware evaluation; it does not by itself mean the action was allowed.",
        },
        attributionOnly: {
          label: "Attribution only",
          description:
            "Identity facts were recorded, but no identity-aware policy or grant evaluation is proven.",
        },
        unattributed: {
          label: "Unattributed",
          description: "The supported path was observed without a usable invoker principal.",
        },
        unknown: {
          label: "Unknown",
          description: "OpenClaw doesn’t have enough verified evidence to classify this result.",
        },
        unsupported: {
          label: "Unsupported",
          description: "OpenClaw can’t assess identity coverage for this result.",
        },
      },
      facts: {
        trustDomain: "Trust domain",
        ingress: "Ingress",
        invoker: "Invoker",
        representedSubject: "Represented subject",
        sponsor: "Sponsor",
        agentPrincipal: "Agent principal",
        agentDefinition: "Agent definition",
        runtimeInstance: "Runtime instance",
        applicableGrants: "Applicable grants",
        applicableGrant: "Applicable grant {index}",
        assuranceEvidence: "Assurance evidence",
        assuranceEvidenceItem: "Assurance evidence {index}",
        lineage: "Lineage",
      },
      values: {
        label: "Label",
        kind: "Kind",
        operation: "Operation",
        principalReference: "Principal reference",
        domainReference: "Domain reference",
        owningBoundary: "Owning boundary",
        sourceReference: "Source reference",
        relationshipReference: "Relationship reference",
        definitionReference: "Definition reference",
        revisionReference: "Revision reference",
        runtimeReference: "Runtime reference",
        grantReference: "Grant reference",
        strength: "Strength",
        evidenceReference: "Evidence reference",
        depth: "Depth",
        parentRunReference: "Parent run reference",
        parentExecutionReference: "Parent execution reference",
        parentContextReference: "Parent context reference",
        delegationReference: "Delegation reference",
      },
      reasons: {
        absent: "No {label} was recorded at the owning boundary.",
        unknown: "The {label} was expected, but its evidence is unavailable or unreadable.",
        unsupported: "This execution path does not provide {label} evidence.",
        invokerAbsent: "The supported ingress boundary recorded no usable invoker principal.",
        noGrants: "No applicable grants were recorded for this run.",
        noAssurance: "No assurance evidence was recorded for this run.",
        noLineage: "No parent or subagent lineage was recorded for this run.",
      },
      identityHeading: "Identity and authority",
      missingEvidenceHeading: "Missing evidence",
      noMissingEvidence: "No missing evidence was reported for this projection.",
      nextStepsHeading: "Next steps",
      decisions: {
        heading: "Decision receipts",
        none: "No decision receipts were returned for this bounded page.",
        returned: "Showing {count} retained decision receipts.",
        listLabel: "Decision receipt list",
        inspectLabel: "{summary}. Outcome: {outcome}. Evidence classification: {classification}.",
        detailHeading: "Receipt detail",
        requestedHeading: "What was requested",
        outcomeHeading: "What happened",
        outcomeLabel: "Outcome",
        classificationLabel: "Evidence classification",
        reasonLabel: "Recorded reason",
        occurredAtLabel: "Recorded at",
        ownerHeading: "Display provenance",
        durableOwnerLabel: "Verified producer",
        representedSubjectHeading: "Recorded authority subject",
        representedSubjectNote:
          "This records whose authority the operation selected. It does not prove that the person requested or approved it, or that the operation was authorized.",
        boundaryLabel: "Decision boundary",
        ownerNote:
          "The Gateway exposes explanations only from a verified owning call path. Receipt-controlled explanations and next steps are hidden; OpenClaw does not infer trust from receipt metadata.",
        evidenceHeading: "Evidence limits",
        contextFieldsLabel: "Context fields used",
        noContextFields: "No context fields were recorded as used.",
        policyCountLabel: "Policy references used",
        grantCountLabel: "Grant references used",
        notFoundTitle: "Receipt not found on this page",
        notFoundDescription:
          "This page doesn’t show the selected receipt. Select Decision receipts to return to the first page, or open a current receipt link.",
        readOnly:
          "Decision receipts are read-only. This view cannot approve, edit, or repeat an action.",
        more: "Additional decision receipts are available.",
        loadMore: "Load more receipts",
        loadingMore: "Loading receipts…",
        loadMoreError:
          "Couldn’t load more receipts. You can still view the receipts already shown.",
        bounded: "Decision inspection is bounded to at most 50 records per request.",
        outcomes: {
          allowed: "Allowed",
          denied: "Denied",
          notApplicable: "Not applicable",
          unknown: "Unknown",
        },
      },
      diagnosticReason: "Diagnostic reason:",
      diagnostic: {
        notFound: {
          title: "No matching record found",
          description:
            "The Gateway couldn’t find a saved record for this run or execution. That doesn’t mean it didn’t happen.",
        },
        expired: {
          title: "Identity evidence expired",
          description:
            "The Gateway found the run, but its identity evidence is past the 30-day retention limit.",
        },
        corrupt: {
          title: "Identity evidence is corrupt",
          description:
            "The Gateway found a record for this run but couldn’t verify its identity evidence.",
        },
        ambiguous: {
          title: "Multiple executions match this run",
          description:
            "A run reference can correlate more than one execution. The inspector will not guess which execution you meant.",
        },
        unsupported: {
          title: "Identity evidence unavailable",
          description: "The Gateway found the run but can’t show identity evidence for it.",
        },
        unknown: {
          title: "Identity evidence unknown",
          description:
            "The Gateway couldn’t read or link the records it needs to show identity evidence.",
        },
      },
      candidates: {
        listLabel: "Matching executions",
        recorded: "Recorded {date}",
        executionReference: "Inspect execution",
        more: "More matching executions exist beyond this bounded page.",
        loadMore: "Load more executions",
        loadingMore: "Loading executions…",
        loadMoreError: "Couldn’t load more executions. Choose Load more executions to try again.",
      },
      panels: {
        empty: {
          title: "No run selected",
          description:
            "Open a link shaped like /activity?view=run&run=<run-id> to inspect durable identity evidence.",
        },
        waiting: {
          title: "Waiting for the Gateway",
          description: "The durable projection will load when this browser reconnects.",
        },
        loading: {
          title: "Loading run inspection…",
          description: "Reading the Gateway's retained identity projection…",
        },
        disconnected: {
          title: "Disconnected",
          description: "Reconnect to the Gateway to check for identity evidence for this run.",
        },
        unauthorized: {
          title: "Read access required",
          description: "You need read access to inspect this run.",
        },
        unsupported: {
          title: "Run inspection unavailable on this Gateway",
          description:
            "This Gateway does not offer audit.run.inspect. Upgrade the Gateway, enable execution identity collection, and record a new run.",
        },
        error: {
          title: "Couldn’t inspect this run",
          description:
            "The Gateway didn’t return the requested identity details. The Run inspector doesn’t infer identity from Activity.",
        },
      },
      restart: "Restart inspection",
      retry: "Retry inspection",
    },
  },
  activityFeed: {
    partialHistory:
      "People and counts describe visible recorded session associations; retained history and this people list may be incomplete.",
    partialHistoryTooltip:
      "Counts cover recorded sessions you can access. Older history and people may be missing.",
    sessionsMode: "Sessions",
    searchPlaceholder: "Search session titles…",
    time: "Time",
    time24h: "Last 24 hours",
    time7d: "Last 7 days",
    time15d: "Last 15 days",
    time30d: "Last 30 days",
    time90d: "Last 90 days",
    timeAll: "All time",
    everyone: "Everyone",
    peopleButtonLabel: "Filter sessions by person",
    unresolvedIdentities: "Unresolved identities",
    clearPersonFilter: "Clear person filter",
    showing: en.activityFeed.showing,
    today: "Today",
    yesterday: "Yesterday",
    unknownDate: "Unknown date",
    noSessions: "No sessions match these filters.",
    automationGroup: "{count} automation sessions",
    automation: "Automation",
    inspectRun: "Inspect run",
    recap: "Session recap",
    recapMissing: "No recap yet",
    recapUpdating: "Updating recap…",
    recapStale: "New activity since this recap",
    recapUnavailable: "Recap unavailable",
    recapRefreshFailed: "Couldn’t refresh the recap. Try again.",
    recapRetry: "Retry recap",
    recapUpdated: "Recap updated {time}",
    backToSessions: "Back to sessions",
    channelLabel: "Channel: {value}",
    agentLabel: "Agent: {value}",
    unknownConnection: "Unknown client",
    connectionDetails: "Connection details · {count}",
    connectionOne: "1 connection",
    connectionMany: "{count} connections",
    lastInput: "Last input {time} ago",
    notFoundTitle: "Person not found",
  },
} satisfies TranslationMap;

export const registerActivityEnglish = Object.assign(
  () => {
    en.activity = enActivity.activity;
    Object.assign(en.activityFeed, enActivity.activityFeed);
  },
  { catalog: enActivity },
);
