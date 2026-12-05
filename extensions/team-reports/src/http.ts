import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import { WORK_SESSIONS_PAGE_SIZE } from "./limits.js";
import { DAY_MS, describePeriod } from "./periods.js";
import {
  renderIndexPage,
  renderPeoplePage,
  renderPersonPage,
  renderReportPage,
  type PageContext,
  type PeriodIndex,
} from "./render/html.js";
import { renderWorkSessionsPage } from "./render/work-sessions.js";
import type { TeamReportsHealth } from "./scheduler.js";
import type { ReportPerson } from "./store-contract.js";
import type { TeamReportsStore } from "./store.js";
import type { Period, Person } from "./types.js";
import {
  createPersonWorkSessions,
  listMemberWorkSessions,
  type listWorkSessions,
} from "./work-sessions.js";

const assets = new Map<string, Buffer>();

function readAsset(assetsDir: string, name: "crab.avif" | "icon.png"): Buffer {
  let asset = assets.get(name);
  if (!asset) {
    asset = readFileSync(join(assetsDir, name));
    assets.set(name, asset);
  }
  return asset;
}

const KEY_PATTERNS: Record<Period, RegExp> = {
  day: /^\d{4}-\d{2}-\d{2}$/,
  week: /^\d{4}-W\d{2}$/,
  month: /^\d{4}-\d{2}$/,
};

function pathSegments(
  rawUrl: string,
  basePath: string,
): { path: string; segments: string[] } | undefined {
  // WHATWG URL normalization removes dot segments, so validate the request target first.
  const path = rawUrl.split("?")[0] ?? "";
  if (path !== basePath && !path.startsWith(`${basePath}/`)) {
    return undefined;
  }
  const relative = path.slice(basePath.length);
  const segments = relative.split("/").slice(1);
  if (segments.at(-1) === "") {
    segments.pop();
  }
  if (
    segments.some(
      (segment) => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === "." || segment === "..",
    )
  ) {
    return undefined;
  }
  return { path, segments };
}

function absolutePageUrl(req: IncomingMessage, path: string): string | undefined {
  const host = req.headers.host;
  if (!host || !/^(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::\d{1,5})?$/.test(host)) {
    return undefined;
  }
  const secure = req.socket instanceof TLSSocket || req.headers["x-forwarded-proto"] === "https";
  try {
    return new URL(path, `${secure ? "https" : "http"}://${host}`).href;
  } catch {
    return undefined;
  }
}

function personFromReport(member: ReportPerson): Person {
  return {
    github: [member.login, ...member.aliases],
    display: member.display,
    affiliation: member.affiliation,
    roleGroup: member.roleGroup,
    roleLabel: member.roleLabel,
    access: member.access,
    areas: member.areas,
  };
}

function visiblePeople(configured: Person[], recentReports: ReportPerson[]): Person[] {
  const aliases = new Set(
    configured.flatMap((person) => person.github.map((login) => login.toLowerCase())),
  );
  const result = [...configured];
  for (const member of recentReports) {
    if (aliases.has(member.login.toLowerCase())) {
      continue;
    }
    const person = personFromReport(member);
    result.push(person);
    for (const login of person.github) {
      aliases.add(login.toLowerCase());
    }
  }
  return result.toSorted((a, b) =>
    (a.display ?? a.github[0] ?? "").localeCompare(b.display ?? b.github[0] ?? ""),
  );
}

export function createTeamReportsHttpHandler(options: {
  basePath: string;
  displayTimezone: string;
  sessionRouting: () => Pick<PageContext, "controlUiBasePath" | "mainKey">;
  workSessions: typeof listWorkSessions;
  /** The plugin's shipped `assets` directory; the dist bundle flattens `src/`, so callers resolve it from the plugin root. */
  assetsDir: string;
  getStore: () => TeamReportsStore | undefined | Promise<TeamReportsStore | undefined>;
  status: () => Promise<unknown>;
  health: () => Promise<TeamReportsHealth>;
  orgs: () => string[];
  people: () => Person[];
}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const nonce = randomBytes(16).toString("base64url");
    const send = async (
      status: number,
      contentType: string,
      body: string | Buffer,
      headers: Record<string, string> = {},
    ) => {
      // Discovery and stored-report reads can outlive the admitted browser grant.
      await getPluginRuntimeGatewayRequestScope()?.revalidate?.();
      res.writeHead(status, {
        "Content-Type": typeof body === "string" ? `${contentType}; charset=utf-8` : contentType,
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self' https://avatars.githubusercontent.com data:; base-uri 'none'; form-action 'none'`,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        ...headers,
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    };
    const notFound = () => send(404, "text/plain", "Not found\n");
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(405, "text/plain", "Method not allowed\n", { Allow: "GET, HEAD" });
    }
    const scopes = getPluginRuntimeGatewayRequestScope()?.client?.connect?.scopes ?? [];
    if (
      !scopes.some(
        (scope) =>
          scope === "operator.read" || scope === "operator.write" || scope === "operator.admin",
      )
    ) {
      return send(403, "text/plain", "Forbidden: operator.read scope required.\n");
    }
    const route = pathSegments(req.url ?? "", options.basePath);
    if (!route) {
      return notFound();
    }
    const [first, key, format] = route.segments;
    if (first === "assets") {
      if (route.segments.length !== 2 || (key !== "crab.avif" && key !== "icon.png")) {
        return notFound();
      }
      return send(
        200,
        key === "crab.avif" ? "image/avif" : "image/png",
        readAsset(options.assetsDir, key),
        {
          "Cache-Control": "private, max-age=86400",
        },
      );
    }
    const store = await options.getStore();
    if (!store) {
      return send(
        503,
        "text/plain",
        "Team Reports is not running. Check plugin configuration and reload the plugin.\n",
      );
    }
    const json = (body: unknown) => send(200, "application/json", JSON.stringify(body));
    if (first === "status" && route.segments.length === 1) {
      return json(await options.status());
    }
    const index = async (): Promise<PeriodIndex> => ({
      day: await store.listPeriods({ period: "day", limit: 400 }),
      week: await store.listPeriods({ period: "week", limit: 60 }),
      month: await store.listPeriods({ period: "month", limit: 60 }),
    });
    if (first === "latest" && route.segments.length === 1) {
      const closed = (await store.listPeriods({ period: "day", status: "closed", limit: 1 }))[0];
      if (closed) {
        return send(302, "text/plain", "Redirecting to the latest closed day.\n", {
          Location: `${options.basePath}/day/${closed.key}/`,
        });
      }
      return notFound();
    }
    if (first === "index.json" && route.segments.length === 1) {
      const periods = await index();
      return json({
        latest: {
          day: periods.day[0]?.key ?? null,
          week: periods.week[0]?.key ?? null,
          month: periods.month[0]?.key ?? null,
        },
        periods,
      });
    }
    const absoluteUrl = absolutePageUrl(req, route.path);
    if (!absoluteUrl) {
      return send(400, "text/plain", "A valid Host header is required.\n");
    }
    const ctx: PageContext = {
      basePath: options.basePath,
      displayTimezone: options.displayTimezone,
      ...options.sessionRouting(),
      nonce,
      absoluteUrl,
    };
    const html = (body: string) => send(200, "text/html", body);
    const personWorkSessions = createPersonWorkSessions(options.workSessions);
    if (first === "sessions" && route.segments.length === 1) {
      const query = new URL(req.url ?? "", absoluteUrl).searchParams;
      const rawOffset = query.get("offset") ?? "0";
      const offset = Number(rawOffset);
      if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset)) {
        return send(400, "text/plain", "Invalid session page offset.\n");
      }
      const login = query.get("person");
      let person: Person | undefined;
      if (login) {
        const latest = await store.latestPeople();
        person = visiblePeople(options.people(), latest?.members ?? []).find((candidate) =>
          candidate.github.some((alias) => alias.toLowerCase() === login.toLowerCase()),
        ) ?? { github: [login] };
      }
      const pageUrl = new URL(absoluteUrl);
      const selectedLogin = person?.github[0];
      if (selectedLogin) {
        pageUrl.searchParams.set("person", selectedLogin);
      }
      if (offset > 0) {
        pageUrl.searchParams.set("offset", String(offset));
      }
      return html(
        renderWorkSessionsPage(
          { ...ctx, absoluteUrl: pageUrl.href },
          person
            ? await personWorkSessions(person, offset, WORK_SESSIONS_PAGE_SIZE)
            : await options.workSessions(offset, WORK_SESSIONS_PAGE_SIZE),
          offset,
          selectedLogin,
        ),
      );
    }
    if (route.segments.length === 0) {
      const periods = await index();
      const latest = periods.day[0];
      const stored = latest ? await store.getPeriodDocument("day", latest.key) : undefined;
      return html(
        renderIndexPage(ctx, periods, {
          orgs: stored?.report.orgs ?? options.orgs(),
          latest: stored,
          health: await options.health(),
          workSessions: await options.workSessions(0, 8),
        }),
      );
    }
    if (first === "people" && route.segments.length <= 2) {
      const latest = await store.latestPeople();
      const people = visiblePeople(options.people(), latest?.members ?? []);
      if (!key) {
        const endKey = latest?.key ?? new Date().toISOString().slice(0, 10);
        const since = new Date(Date.parse(`${endKey}T00:00:00Z`) - 27 * DAY_MS)
          .toISOString()
          .slice(0, 10);
        return html(renderPeoplePage(ctx, people, await store.listPersonDaysSince(since), endKey));
      }
      const person = people.find((candidate) =>
        candidate.github.some((login) => login.toLowerCase() === key.toLowerCase()),
      );
      const login = person?.github[0] ?? key;
      const days = await store.listPersonDays(login, { limit: 400 });
      if (!person && days.length === 0) {
        return notFound();
      }
      const member = person ?? { github: [key] };
      return html(renderPersonPage(ctx, member, days, await personWorkSessions(member)));
    }
    if (
      (first === "day" || first === "week" || first === "month") &&
      key &&
      route.segments.length <= 3
    ) {
      if (
        !KEY_PATTERNS[first].test(key) ||
        (format !== undefined && format !== "report.md" && format !== "data.json")
      ) {
        return notFound();
      }
      try {
        describePeriod(first, key);
      } catch {
        return notFound();
      }
      if (format === "report.md") {
        const stored = await store.getPeriod(first, key);
        return stored ? send(200, "text/markdown", stored.markdown) : notFound();
      }
      const stored = await store.getPeriodDocument(first, key);
      if (!stored) {
        return notFound();
      }
      if (format === "data.json") {
        return json(stored.report);
      }
      const configured = options.people();
      const members = stored.report.members.map((member) => {
        const person = personFromReport(member);
        const aliases = new Set(person.github.map((login) => login.toLowerCase()));
        // Reports retain old aliases; use current configured aliases as additional verified lookup keys.
        const matches = configured.filter((entry) =>
          entry.github.some((login) => aliases.has(login.toLowerCase())),
        );
        return {
          ...person,
          github: [...person.github, ...matches.flatMap((entry) => entry.github)],
        };
      });
      const workSessions = await listMemberWorkSessions(members, personWorkSessions);
      return html(
        renderReportPage(
          ctx,
          stored.report,
          stored.summary,
          (await store.listPeriods({ period: first, limit: 400 })).filter(
            (entry) => entry.key <= key,
          ),
          workSessions,
        ),
      );
    }
    return notFound();
  };
}
