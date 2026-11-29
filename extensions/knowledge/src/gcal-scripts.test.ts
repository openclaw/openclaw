import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

const scripts = fileURLToPath(
  new URL("../skills/knowledge-source-ingest/scripts/", import.meta.url),
);
const run = (args: string[]) =>
  execFileSync(process.execPath, [path.join(scripts, "gcal-normalize.mjs"), ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
const rowsOf = (out: string) =>
  out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

const owner = { email: "owner@example.com", self: true, responseStatus: "accepted" };
const ann = { email: "ann@acme.example", displayName: "Ann Lee", responseStatus: "accepted" };
const bo = { email: "bo.park@acme.example", responseStatus: "tentative" };
const timed = (start: string, end: string) => ({
  start: { dateTime: start, timeZone: "America/Los_Angeles" },
  end: { dateTime: end, timeZone: "America/Los_Angeles" },
});
const pilot = {
  id: "pilot1",
  iCalUID: "pilot1@google.com",
  status: "confirmed",
  summary: "Pilot review",
  htmlLink: "https://www.google.com/calendar/event?eid=cGlsb3Qx",
  updated: "2026-11-20T10:00:00Z",
  etag: '"1"',
  ...timed("2026-11-24T09:00:00-08:00", "2026-11-24T09:30:00-08:00"),
  organizer: { email: "ann@acme.example", displayName: "Ann Lee" },
  attendees: [
    owner,
    { ...ann, organizer: true },
    bo,
    { email: "room-4@resource.calendar.google.com", displayName: "Room 4", resource: true },
  ],
  location: "Acme HQ, https://acme.zoom.us/j/9?pwd=LOCSECRET",
  hangoutLink: "https://meet.google.com/abc-defg-hij",
  description:
    "Agenda: <b>pilot scope</b> and the contract<br>Zoom: https://acme.zoom.us/j/123?pwd=SECRET<br>Passcode: 998877<br>Phone passcode<br>LINESECRET\n\n-::~:~::~:~:~:~:~:~:~:~:~::~:~::-\nJoin with Google Meet: https://meet.google.com/abc-defg-hij\n-::~:~::~:~:~:~:~:~:~:~:~::~:~::-",
};
const event = (id: string, extra: Record<string, unknown>) => ({
  id,
  status: "confirmed",
  summary: id,
  ...timed("2026-11-23T10:00:00-08:00", "2026-11-23T11:00:00-08:00"),
  attendees: [owner, ann],
  ...extra,
});
const calendars = {
  account: "owner@example.com",
  timezone: "America/Los_Angeles",
  from: "2026-11-18T00:00:00-08:00",
  to: "2026-11-28T00:00:00-08:00",
  calendars: [
    {
      id: "owner@example.com",
      summary: "",
      primary: true,
      events: [
        pilot,
        event("focus1", { eventType: "focusTime", attendees: undefined }),
        event("declined1", { attendees: [{ ...owner, responseStatus: "declined" }, ann] }),
        event("solo1", { attendees: undefined }),
        event("cancelled1", { status: "cancelled" }),
        event("offsite1", {
          start: { date: "2026-11-25" },
          end: { date: "2026-11-26" },
          transparency: "transparent",
        }),
        event("bigtalk1", {
          attendees: [
            owner,
            ...Array.from({ length: 60 }, (_, i) => ({ email: "p" + i + "@x.example" })),
          ],
        }),
        event("dinner1", { eventType: "fromGmail" }),
        event("oneonone1", {
          summary: "Ann / Owner",
          recurringEventId: "oneonone",
          ...timed("2026-11-26T15:00:00-08:00", "2026-11-26T15:30:00-08:00"),
        }),
      ],
    },
    {
      id: "team@group.calendar.google.com",
      summary: "Team",
      primary: false,
      // The same meeting, also on a shared calendar: listed once, from the primary calendar.
      events: [{ ...pilot, id: "pilot1-team" }],
    },
  ],
};

it("prefilters calendar events and asks the decision model about the rest", async () => {
  const dir = tempDirs.make("gcal-triage-");
  const input = path.join(dir, "events.json");
  await writeFile(input, JSON.stringify(calendars));
  const triage = (account = "Owner@Example.com") =>
    rowsOf(
      run(["triage", "--account", account, "--input", input, "--now", "2026-11-25T20:00:00Z"]),
    );
  const rows = triage();
  expect(rows.map((row) => [row.event_id, row.phase, row.prefilter])).toStrictEqual([
    ["bigtalk1", "held", "large-event"],
    ["cancelled1", "cancelled", "cancelled"],
    ["declined1", "held", "declined"],
    ["dinner1", "held", "from-gmail"],
    ["focus1", "held", "event-type"],
    ["solo1", "held", "solo"],
    ["pilot1", "held", null],
    ["offsite1", "upcoming", "all-day-notice"],
    ["oneonone1", "upcoming", null],
  ]);
  const review = rows.find((row) => row.event_id === "pilot1");
  expect(review).toMatchObject({
    calendar_id: "owner@example.com",
    primary_calendar: true,
    source_key: "gcal:owner@example.com/pilot1",
    link: "https://www.google.com/calendar/event?eid=cGlsb3Qx",
    owner_response: "accepted",
    attendee_count: 2,
    rubric: "learn-from-calendar-1",
  });
  expect(Object.keys(review.decision)).toStrictEqual(["contractVersion", "state", "questions"]);
  expect(review.decision.questions.ingest.type).toBe("boolean");
  expect(Object.keys(review.decision.questions.kind.criteria)).toContain("one-on-one");
  expect(review.decision.state).toStrictEqual({
    type: "json",
    value: {
      title: "Pilot review",
      start: "2026-11-24T09:00:00-08:00",
      duration_minutes: 30,
      all_day: false,
      recurring: false,
      phase: "held",
      calendar: "primary",
      organizer_is_owner: false,
      owner_response: "accepted",
      attendee_count: 2,
      attendees: [
        { who: "owner@example.com", owner: true, response: "accepted" },
        { who: "Ann Lee <ann@acme.example>", owner: false, response: "accepted" },
        { who: "bo.park@acme.example", owner: false, response: "tentative" },
      ],
      outside_domains: ["acme.example"],
      location: "Acme HQ, https://acme.zoom.us/j/9",
      has_video_link: true,
      // Google's conferencing block and the passcode never reach the decision provider.
      description:
        "Agenda: pilot scope and the contract Zoom: https://acme.zoom.us/j/123 [redacted] [redacted] [redacted]",
    },
  });
  expect(rows.find((row) => row.event_id === "oneonone1").recurring).toBe(true);
  // An all-day event ends at midnight in the calendar's time zone, not UTC.
  const offsiteAt = (now: string) =>
    rowsOf(run(["triage", "--account", "owner@example.com", "--input", input, "--now", now])).find(
      (row) => row.event_id === "offsite1",
    ).phase;
  expect(offsiteAt("2026-11-26T03:00:00Z")).toBe("upcoming");
  expect(offsiteAt("2026-11-26T08:30:00Z")).toBe("held");

  // The digest follows what the event says, not its etag or update time.
  const digestOf = async (change: (copy: typeof calendars) => void) => {
    const copy = structuredClone(calendars);
    change(copy);
    await writeFile(input, JSON.stringify(copy));
    return triage().find((row) => row.event_id === "pilot1").digest;
  };
  expect(
    await digestOf((copy) =>
      Object.assign(copy.calendars[0]!.events[0]!, {
        etag: '"2"',
        updated: "2026-11-21T00:00:00Z",
      }),
    ),
  ).toBe(review.digest);
  expect(
    await digestOf((copy) => {
      copy.calendars[0]!.events[0]!.attendees![2] = { ...bo, responseStatus: "accepted" };
    }),
  ).not.toBe(review.digest);
  expect(
    await digestOf((copy) => {
      Object.assign(
        copy.calendars[0]!.events[0]!,
        timed("2026-11-24T10:00:00-08:00", "2026-11-24T10:30:00-08:00"),
      );
    }),
  ).not.toBe(review.digest);
});

it("writes a redacted, line-stable record of one event to retain", async () => {
  const dir = tempDirs.make("gcal-event-");
  const input = path.join(dir, "events.json");
  await writeFile(input, JSON.stringify(calendars));
  const output = path.join(dir, "pilot1.txt");
  const printed = JSON.parse(
    run([
      "event",
      "--account",
      "owner@example.com",
      "--input",
      input,
      "--id",
      "pilot1",
      "--output",
      output,
    ]),
  );
  const body = await readFile(output, "utf8");
  expect(printed).toMatchObject({
    provider: "gcal",
    source_key: "gcal:owner@example.com/pilot1",
    title: "Pilot review",
    start: "2026-11-24T09:00:00-08:00",
    lines: body.split("\n").length - 1,
  });
  expect(body).toBe(
    [
      "Title: Pilot review",
      "Status: confirmed",
      "When: 2026-11-24T09:00:00-08:00 to 2026-11-24T09:30:00-08:00 (America/Los_Angeles)",
      "Duration: 30 minutes",
      "Calendar: primary",
      "Location: Acme HQ, https://acme.zoom.us/j/9",
      "Rooms: Room 4",
      "Video: https://meet.google.com/abc-defg-hij",
      "Organizer: Ann Lee <ann@acme.example>",
      "Attendees:",
      "- owner@example.com · accepted · owner",
      "- Ann Lee <ann@acme.example> · accepted · organizer",
      "- bo.park@acme.example · maybe",
      "Description:",
      "Agenda: pilot scope and the contract",
      "Zoom: https://acme.zoom.us/j/123",
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "",
    ].join("\n"),
  );
  expect(body).not.toContain("SECRET");
  expect(body).not.toContain("998877");
  expect(body).not.toContain("LINESECRET");
  expect(body).not.toContain("LOCSECRET");
});

it("finds the Granola meeting page an event already has, and refuses to guess between two", async () => {
  const dir = tempDirs.make("gcal-match-");
  const input = path.join(dir, "events.json");
  await writeFile(input, JSON.stringify(calendars));
  const matchOf = async (pages: unknown[], id = "pilot1") => {
    const file = path.join(dir, "pages.json");
    await writeFile(file, JSON.stringify(pages));
    return JSON.parse(
      run([
        "match",
        "--account",
        "owner@example.com",
        "--input",
        input,
        "--id",
        id,
        "--candidates",
        file,
      ]),
    );
  };
  const granola = {
    id: "page-granola",
    title: "Pilot Review · November 24, 2026",
    occurred_at: "2026-11-24T09:03:00-08:00",
    attendees: ["Owner Person", "Ann Lee"],
  };
  // Another meeting that morning, with nobody from this one: not it.
  const standup = {
    id: "page-standup",
    title: "Standup",
    occurred_at: "2026-11-24T09:05:00-08:00",
    attendees: ["Cy"],
  };
  expect(await matchOf([standup, granola])).toMatchObject({
    match: { id: "page-granola", basis: "time + title + attendees" },
    ambiguous: [],
  });
  // A page that starts as the event ends is the next meeting, however alike the titles.
  expect(
    (await matchOf([{ ...granola, occurred_at: "2026-11-24T09:30:00-08:00", attendees: [] }]))
      .match,
  ).toBeNull();
  // A retitled recording still matches on time and a shared attendee (Bo by his address's name).
  expect(
    (await matchOf([{ ...granola, title: "Acme call", attendees: ["Bo Park"] }])).match,
  ).toMatchObject({ id: "page-granola", basis: "time + attendees" });
  // The same title a day later is another occurrence, and a date-only page needs the title.
  expect(
    (await matchOf([{ ...granola, occurred_at: "2026-11-25T09:03:00-08:00" }])).match,
  ).toBeNull();
  expect(
    (await matchOf([{ ...granola, occurred_at: "2026-11-24", attendees: [] }])).match,
  ).toMatchObject({
    basis: "day + title",
  });
  expect(
    (await matchOf([{ ...granola, occurred_at: "2026-11-24", title: "Acme call" }])).match,
  ).toBeNull();
  // Only the owner in common is no match: they attend every meeting.
  expect(
    (await matchOf([{ ...granola, title: "Other", attendees: ["owner@example.com"] }])).match,
  ).toBeNull();
  // Two pages that fit equally well are left for review.
  const twin = { ...granola, id: "page-twin" };
  expect(await matchOf([granola, twin])).toMatchObject({
    match: null,
    ambiguous: ["page-granola", "page-twin"],
  });
  // A page that names another calendar event is that event's, however well it fits.
  expect(
    (await matchOf([{ ...granola, source_keys: ["gcal:owner@example.com/kickoff1"] }])).match,
  ).toBeNull();
  // A page that names the event's source key is it.
  expect(
    (await matchOf([granola, { ...twin, source_keys: ["gcal:owner@example.com/pilot1"] }])).match,
  ).toMatchObject({ id: "page-twin", basis: "source key" });
});

// A stand-in Composio CLI that records each call and answers from a scripted calendar. It is
// CommonJS in a .cjs file, so a module-typed package.json above the temp folder can't change it,
// and its wrapper runs it with the test's own runtime, which may be Bun rather than node.
const FAKE_CLI = String.raw`const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\n");
const mode = process.env.FAKE_MODE ?? "ok";
if (args[0] === "whoami") {
  process.stdout.write(mode === "signed-out" ? "" : JSON.stringify({ email: "owner@example.com" }));
  process.exit(0);
}
const input = JSON.parse(args[args.indexOf("-d") + 1]);
// In stored mode an events answer is saved to a file, as the CLI does for large answers.
const answer = (data) => {
  if (mode !== "stored" || args[1] !== "GOOGLECALENDAR_EVENTS_LIST") {
    process.stdout.write(JSON.stringify({ successful: true, data }));
    return;
  }
  const folder = path.join(process.env.COMPOSIO_RUN_OUTPUT_DIR, input.pageToken ?? "first");
  mkdirSync(folder, { recursive: true });
  const outputFilePath = path.join(folder, "answer.json");
  writeFileSync(outputFilePath, JSON.stringify({ successful: true, data }));
  process.stdout.write(JSON.stringify({ successful: true, storedInFile: true, outputFilePath }));
};
if (mode === "unlinked") {
  process.stdout.write(JSON.stringify({ successful: false, error: 'No active connection found for toolkit "googlecalendar". Run \`composio link googlecalendar\`, then retry.' }));
  process.exit(1);
}
if (mode === "busy") {
  process.stderr.write("HTTP 429 Too Many Requests\n");
  process.exit(75);
}
if (args[1] === "GOOGLECALENDAR_GET_CALENDAR") {
  answer({
    calendar_data: { id: "Owner@Example.com", summary: "Owner", timeZone: "America/Los_Angeles" },
  });
} else if (args[1] === "GOOGLECALENDAR_LIST_CALENDARS") {
  answer({
    calendars: [
      { id: "owner@example.com", primary: true, accessRole: "owner" },
      { id: "team@group.calendar.google.com", summary: "Team", accessRole: "writer", selected: true },
      { id: "en.usa#holiday@group.v.calendar.google.com", accessRole: "reader", selected: true },
      { id: "hidden@group.calendar.google.com", accessRole: "reader", hidden: true },
      { id: "busy@example.com", accessRole: "freeBusyReader", selected: true },
    ],
  });
} else if (args[1] === "GOOGLECALENDAR_EVENTS_LIST") {
  answer(
    input.pageToken === "more"
      ? { items: [{ id: "e2" }] }
      : { items: [{ id: input.calendarId === "primary" ? "e1" : "t1" }], nextPageToken: input.calendarId === "primary" ? "more" : undefined },
  );
} else {
  process.exit(9);
}
`;

it("reads Google Calendar through the Composio CLI with read-only tools only", async () => {
  const dir = tempDirs.make("gcal-read-");
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "composio.cjs"), FAKE_CLI);
  await writeFile(
    path.join(bin, "composio"),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "\${0%/*}/composio.cjs" "$@"\n`,
  );
  await chmod(path.join(bin, "composio"), 0o755);
  const log = path.join(dir, "calls.jsonl");
  const read = (args: string[], mode = "ok") =>
    spawnSync(process.execPath, [path.join(scripts, "gcal-read.mjs"), ...args], {
      encoding: "utf8",
      cwd: dir,
      env: {
        ...process.env,
        PATH: bin + path.delimiter + path.dirname(process.execPath),
        FAKE_LOG: log,
        FAKE_MODE: mode,
      },
    });
  const calls = async () => {
    const text = await readFile(log, "utf8").catch(() => "");
    await writeFile(log, "");
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  };
  const window = ["--from", "2026-11-18T00:00:00-08:00", "--to", "2026-11-28T00:00:00-08:00"];

  expect(JSON.parse(read(["check"]).stdout)).toStrictEqual({
    ok: true,
    account: "owner@example.com",
    timezone: "America/Los_Angeles",
  });
  expect(await calls()).toStrictEqual([
    ["whoami"],
    ["execute", "GOOGLECALENDAR_GET_CALENDAR", "-d", JSON.stringify({ calendar_id: "primary" })],
  ]);

  // The primary calendar only, every page, with single occurrences and cancelled events.
  expect(read(["events", ...window, "--output", "primary.json"]).status).toBe(0);
  const primary = JSON.parse(await readFile(path.join(dir, "primary.json"), "utf8"));
  expect(primary).toMatchObject({ account: "owner@example.com", timezone: "America/Los_Angeles" });
  expect(primary.calendars).toStrictEqual([
    { id: "owner@example.com", summary: "", primary: true, events: [{ id: "e1" }, { id: "e2" }] },
  ]);
  const listCalls = (await calls()).filter((call) => call[1] === "GOOGLECALENDAR_EVENTS_LIST");
  expect(JSON.parse(listCalls[0]![3]!)).toStrictEqual({
    calendarId: "primary",
    timeMin: "2026-11-18T00:00:00-08:00",
    timeMax: "2026-11-28T00:00:00-08:00",
    singleEvents: true,
    showDeleted: true,
    maxResults: 250,
  });
  // Other calendars: shown and readable ones only, without holiday subscriptions.
  read(["events", ...window, "--others", "--output", "all.json"], "stored");
  const all = JSON.parse(await readFile(path.join(dir, "all.json"), "utf8"));
  expect(all.calendars.map((calendar: { id: string }) => calendar.id)).toStrictEqual([
    "owner@example.com",
    "team@group.calendar.google.com",
  ]);
  // Answers the CLI saved to files are read whole, and the files and folders are removed.
  expect(all.calendars[0].events).toStrictEqual([{ id: "e1" }, { id: "e2" }]);
  // The CLI was told to save answers under .composio in the working folder.
  expect(await readdir(path.join(dir, ".composio"))).toStrictEqual([]);
  const slugs = new Set(
    [...listCalls, ...(await calls())].flatMap((call) =>
      call[0] === "execute" && call[1] ? [call[1]] : [],
    ),
  );
  expect([...slugs].toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
    "GOOGLECALENDAR_EVENTS_LIST",
    "GOOGLECALENDAR_GET_CALENDAR",
    "GOOGLECALENDAR_LIST_CALENDARS",
  ]);

  // A time that is not RFC 3339 never reaches the CLI.
  expect(
    read(["events", "--from", "yesterday", "--to", "2026-11-28T00:00:00Z", "--output", "x.json"])
      .status,
  ).toBe(2);
  expect(await calls()).toStrictEqual([]);
  // Each connection failure names its problem.
  const problem = (mode: string) => JSON.parse(read(["check"], mode).stdout).problem;
  expect(problem("signed-out")).toBe("signed-out");
  expect(problem("unlinked")).toBe("calendar-not-linked");
  expect(problem("busy")).toBe("temporary");
  const missing = spawnSync(process.execPath, [path.join(scripts, "gcal-read.mjs"), "check"], {
    encoding: "utf8",
    env: { ...process.env, PATH: path.join(dir, "empty") },
  });
  expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, problem: "cli-missing" });
});
