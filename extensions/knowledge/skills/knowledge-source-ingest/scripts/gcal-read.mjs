#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { composioReader, ReadError, reportFailure } from "./composio-cli.mjs";

const USAGE =
  "Usage: node gcal-read.mjs check [--account ID]\n" +
  "       node gcal-read.mjs events --from RFC3339 --to RFC3339 [--others] [--account ID] --output PATH\n\n" +
  "Reads Google Calendar for the Learn from Calendar scribe through the Composio CLI (composio on\n" +
  "PATH), and only with read-only Composio Google Calendar tools: GOOGLECALENDAR_GET_CALENDAR,\n" +
  "GOOGLECALENDAR_LIST_CALENDARS and GOOGLECALENDAR_EVENTS_LIST. It never runs any other tool, so it\n" +
  "can't create, change, answer or delete an event.\n\n" +
  "check     Confirms the CLI is installed and signed in and Google Calendar is linked; prints\n" +
  "          {ok, account, timezone} for the primary calendar.\n" +
  "events    Lists the events of the primary calendar (and, with --others, of the other calendars\n" +
  "          shown in Google Calendar that the account can read, leaving out holiday, birthday and\n" +
  "          week-number subscriptions) that end after --from and start before --to. Recurring\n" +
  "          events come as their single occurrences, and cancelled events are included. Writes\n" +
  "          {account, timezone, from, to, calendars} with each calendar as {id, summary, primary,\n" +
  "          events}.\n\n" +
  "--account picks a Composio connected account (an id or alias) when several are linked.\n" +
  "A failure prints {ok: false, problem, detail} and exits 2. problem is cli-missing, signed-out,\n" +
  "calendar-not-linked, temporary (the CLI says the same command can safely run again) or\n" +
  "calendar-error.\n";

// The only Composio tools this script runs. Each reads Google Calendar and changes nothing.
const READS = Object.freeze({
  calendar: "GOOGLECALENDAR_GET_CALENDAR",
  calendars: "GOOGLECALENDAR_LIST_CALENDARS",
  events: "GOOGLECALENDAR_EVENTS_LIST",
});
const FAILED = "calendar-error";
const { read, signedIn } = composioReader({
  reads: READS,
  notLinked: "calendar-not-linked",
  failed: FAILED,
});
// Events one list call asks for, calendars one list call asks for, and the most pages one
// listing reads.
const EVENT_PAGE = 250;
const CALENDAR_PAGE = 250;
const MAX_PAGES = 40;
// Subscribed calendars that hold no meetings: public holidays, contacts' birthdays, week numbers.
const SUBSCRIPTION = /(?:#holiday@|#contacts@|#weeknum@|^addressbook#)/i;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const record = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
const nextPage = (data) => {
  const token = data?.nextPageToken ?? data?.next_page_token;
  return typeof token === "string" && token ? token : undefined;
};

// The primary calendar: its ID (the account's address) and time zone, once signed in.
async function check(account) {
  await signedIn();
  const data = await read("calendar", { calendar_id: "primary" }, account);
  // Composio answers {calendar_data: {...}}; Google's own shape is the calendar itself.
  const calendar = record(data?.calendar_data) ?? record(data?.calendar) ?? record(data);
  const id = typeof calendar?.id === "string" ? calendar.id.trim().toLowerCase() : "";
  if (!id.includes("@")) {
    throw new ReadError(FAILED, READS.calendar + ": the answer named no primary calendar");
  }
  const timezone = typeof calendar.timeZone === "string" ? calendar.timeZone : null;
  return { account: id, timezone };
}

// The other calendars shown in Google Calendar that the account can read events of.
async function otherCalendars(account, primary) {
  const found = [];
  let pageToken;
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) {
      throw new ReadError(FAILED, "More than " + MAX_PAGES + " pages of calendars");
    }
    const data = await read(
      "calendars",
      { max_results: CALENDAR_PAGE, ...(pageToken ? { page_token: pageToken } : {}) },
      account,
    );
    const items = data?.calendars ?? data?.items;
    for (const item of Array.isArray(items) ? items.map(record).filter(Boolean) : []) {
      const id = typeof item.id === "string" ? item.id : "";
      const readable = ["reader", "writer", "owner"].includes(item.accessRole);
      if (
        id &&
        readable &&
        !item.primary &&
        id.toLowerCase() !== primary &&
        item.selected !== false &&
        item.hidden !== true &&
        item.deleted !== true &&
        !SUBSCRIPTION.test(id)
      ) {
        found.push({
          id,
          summary: String(item.summaryOverride ?? item.summary ?? ""),
          primary: false,
        });
      }
    }
    pageToken = nextPage(data);
    if (!pageToken) {
      break;
    }
  }
  return found.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function eventsOf(calendarId, from, to, account) {
  const events = [];
  let pageToken;
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) {
      throw new ReadError(
        FAILED,
        "More than " + MAX_PAGES * EVENT_PAGE + " events match; start from a later date.",
      );
    }
    const data = await read(
      "events",
      {
        calendarId,
        timeMin: from,
        timeMax: to,
        singleEvents: true,
        showDeleted: true,
        maxResults: EVENT_PAGE,
        ...(pageToken ? { pageToken } : {}),
      },
      account,
    );
    const items = data?.items ?? data?.events;
    events.push(...(Array.isArray(items) ? items.map(record).filter(Boolean) : []));
    pageToken = nextPage(data);
    if (!pageToken) {
      break;
    }
  }
  return events;
}

async function run(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || argv.includes("--help")) {
    process.stdout.write(USAGE);
    return;
  }
  const options = new Map();
  for (let index = 0; index < rest.length; index++) {
    const name = rest[index];
    if (name === "--others") {
      options.set("others", true);
      continue;
    }
    if (!name?.startsWith("--") || rest[index + 1] === undefined) {
      throw new ReadError(FAILED, "Arguments must be --name value pairs, or --others");
    }
    options.set(name.slice(2), rest[++index]);
  }
  const account = options.get("account");
  if (command === "check") {
    process.stdout.write(JSON.stringify({ ok: true, ...(await check(account)) }) + "\n");
    return;
  }
  if (command === "events") {
    const from = options.get("from");
    const to = options.get("to");
    const output = options.get("output");
    if (
      !RFC3339.test(from ?? "") ||
      !RFC3339.test(to ?? "") ||
      !(Date.parse(from) < Date.parse(to)) ||
      !output
    ) {
      throw new ReadError(
        FAILED,
        "events needs --from and --to as RFC 3339 times, --from first, and --output PATH",
      );
    }
    const primary = await check(account);
    const calendars = [{ id: primary.account, summary: "", primary: true }];
    if (options.get("others") === true) {
      calendars.push(...(await otherCalendars(account, primary.account)));
    }
    const listed = [];
    for (const calendar of calendars) {
      const events = await eventsOf(calendar.primary ? "primary" : calendar.id, from, to, account);
      listed.push({ ...calendar, events });
    }
    await writeFile(
      output,
      JSON.stringify({
        account: primary.account,
        timezone: primary.timezone,
        from,
        to,
        calendars: listed,
      }),
    );
    process.stdout.write(
      JSON.stringify({
        ok: true,
        account: primary.account,
        calendars: listed.length,
        events: listed.reduce((sum, calendar) => sum + calendar.events.length, 0),
      }) + "\n",
    );
    return;
  }
  throw new ReadError(FAILED, "Unknown command " + command + "; see --help");
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  reportFailure(error, FAILED);
}
