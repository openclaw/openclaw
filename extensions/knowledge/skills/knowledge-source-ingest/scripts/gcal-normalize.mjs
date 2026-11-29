#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const USAGE =
  "Usage: node gcal-normalize.mjs triage --account ADDRESS --input EVENTS.json [--now RFC3339] [--output PATH|-]\n" +
  "       node gcal-normalize.mjs event --account ADDRESS --input EVENTS.json --id EVENT_ID [--calendar ID] --output PATH\n" +
  "       node gcal-normalize.mjs match --account ADDRESS --input EVENTS.json --id EVENT_ID [--calendar ID] --candidates PAGES.json\n\n" +
  "Reads the events gcal-read.mjs saved. ADDRESS is the account gcal-read.mjs check printed.\n\n" +
  "triage  One JSON line per event, oldest start first. An event on several calendars is listed\n" +
  "        once, from the primary calendar when it is there. Each row has its source key\n" +
  "        gcal:CALENDAR/EVENT_ID, its phase (upcoming, held or cancelled at --now), a digest of\n" +
  "        what the event says (it changes when the time, title, place, description, people or\n" +
  "        their answers change), a Google Calendar link, and the deterministic prefilter's\n" +
  "        reason to leave it out (cancelled, event-type, from-gmail, declined, solo,\n" +
  "        all-day-notice or large-event), or null. An event the prefilter keeps carries a\n" +
  "        decision_evaluate input (contractVersion 2), to pass unchanged, that asks whether to\n" +
  "        keep a page for it and what kind of event it is.\n" +
  "event   A line-stable text record of one event to retain: title, time, place, calendar,\n" +
  "        organizer, attendees with their answers, video link and description. Passcodes and\n" +
  "        PINs are redacted, links lose their query strings, and Google's conferencing block is\n" +
  "        left out. Prints the source key, link and the file's sha256 to stdout.\n" +
  "match   Whether a meeting page already in Knowledge is this event: PAGES.json is a list of\n" +
  "        {id, title, occurred_at, attendees: [name or address], source_keys?: [...]} for the\n" +
  "        meeting pages found around its date. Prints {match, ambiguous, considered}.\n";

/** The rubric a triage row names beside its decision request; change it when the questions change meaning. */
const RUBRIC = "learn-from-calendar-1";
// How much of the description the decision request shows, and how many attendees it names.
const EXCERPT = 400;
const DECISION_ATTENDEES = 12;
// Attendees (besides the owner) from which an event is a broadcast, not a meeting.
const LARGE_EVENT = 50;
// How far before an event's start a meeting page's time may be and still be that event.
const EARLY_MS = 30 * 60 * 1000;
const NOT_MEETINGS = new Set(["focusTime", "outOfOffice", "workingLocation", "birthday"]);

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const record = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
const text = (value) => (typeof value === "string" ? value.trim() : "");
const lower = (value) => text(value).toLowerCase();

async function readEvents(file) {
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file)));
  const calendars = Array.isArray(data?.calendars)
    ? data.calendars.map(record).filter(Boolean)
    : [];
  if (!calendars.length) {
    throw new Error(file + " holds no calendars from gcal-read.mjs events");
  }
  return { timezone: text(data.timezone) || null, calendars };
}

// Calendar times: {dateTime, timeZone} for a timed event, {date} for an all-day one.
function timeOf(value, zone) {
  const time = record(value);
  if (text(time?.dateTime) && Number.isFinite(Date.parse(time.dateTime))) {
    return {
      at: text(time.dateTime),
      ms: Date.parse(time.dateTime),
      allDay: false,
      zone: text(time.timeZone) || zone,
    };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text(time?.date))) {
    return { at: time.date, ms: midnight(time.date, zone), allDay: true, zone: null };
  }
  return undefined;
}

// How far `zone`'s wall clock is ahead of UTC at `ms`.
function zoneOffset(ms, zone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(ms)
      .map((part) => [part.type, part.value]),
  );
  const wall = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return wall - Math.floor(ms / 1000) * 1000;
}

// The instant a calendar date begins in `zone` (the calendar's time zone), or in UTC without one.
function midnight(date, zone) {
  const utc = Date.parse(date + "T00:00:00Z");
  if (!zone) {
    return utc;
  }
  const first = utc - zoneOffset(utc, zone);
  return utc - zoneOffset(first, zone);
}

const QUERY = /[?#].*$/;
// A link without its query string or fragment, which can carry a meeting passcode.
const bare = (url) => (/^https:\/\//i.test(text(url)) ? text(url).replace(QUERY, "") : null);
const SECRET_LABEL = /\b(?:pass ?code|password|pwd|pin)\b/i;
const SECRET_LINE = /\b(?:pass ?code|password|pwd|pin)\b\s*[:=#]/i;
// A label on its own line, with its value on the next one ("Passcode" then "998877").
const SECRET_ALONE = /^\W*(?:meeting |dial-in |phone )?(?:pass ?code|password|pwd|pin)\W*$/i;

// Free text without link query strings or passcodes: a line naming one with a value is
// redacted, and so is the line after a label that stands alone.
function redacted(value) {
  const lines = text(value)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/https?:\/\/\S+/g, (url) => url.replace(QUERY, "")).trimEnd());
  return lines
    .map((line, index) => {
      const after = lines.slice(0, index).findLast((earlier) => earlier.trim());
      return SECRET_LINE.test(line) ||
        SECRET_ALONE.test(line) ||
        (after !== undefined && SECRET_ALONE.test(after) && SECRET_LABEL.test(after))
        ? "[redacted]"
        : line;
    })
    .join("\n");
}
// Google appends its conferencing details between these rules.
const CONFERENCE_BLOCK = /-::~:~::~:~[:~]*::-[\s\S]*?-::~:~::~:~[:~]*::-/g;

// The description as plain text, without Google's conferencing block or passcode lines.
function descriptionOf(value) {
  const plain = text(value)
    .replace(CONFERENCE_BLOCK, "")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
  return redacted(plain)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function videoOf(event) {
  const points = Array.isArray(record(event.conferenceData)?.entryPoints)
    ? event.conferenceData.entryPoints.map(record).filter(Boolean)
    : [];
  return (
    bare(points.find((point) => point.entryPointType === "video")?.uri) ?? bare(event.hangoutLink)
  );
}

// One event in the shape every command reads.
function parse(raw, calendar, account, zone) {
  const id = text(raw.id);
  if (!/^[A-Za-z0-9_@.-]{3,1024}$/.test(id)) {
    throw new Error("An event of calendar " + calendar.id + " has no usable ID");
  }
  const start = timeOf(raw.start, zone) ?? timeOf(raw.originalStartTime, zone);
  const end = timeOf(raw.end, zone) ?? start;
  const people = (Array.isArray(raw.attendees) ? raw.attendees : []).map(record).filter(Boolean);
  const person = (entry) => ({
    name: text(entry.displayName),
    email: lower(entry.email),
    response: text(entry.responseStatus) || "needsAction",
    organizer: entry.organizer === true,
    optional: entry.optional === true,
    owner: entry.self === true || lower(entry.email) === account,
  });
  const organizer = record(raw.organizer);
  const attendees = people.filter((entry) => entry.resource !== true).map(person);
  const rooms = people
    .filter((entry) => entry.resource === true)
    .map((entry) => text(entry.displayName) || lower(entry.email));
  const ownerEntry = attendees.find((entry) => entry.owner);
  const organizerIsOwner = organizer?.self === true || lower(organizer?.email) === account;
  return {
    id,
    calendarId: lower(calendar.id),
    calendarSummary: text(calendar.summary),
    primary: calendar.primary === true,
    icalUid: text(raw.iCalUID) || null,
    recurringId: text(raw.recurringEventId) || null,
    status: text(raw.status) || "confirmed",
    eventType: text(raw.eventType) || "default",
    title: text(raw.summary),
    start,
    end,
    transparent: raw.transparency === "transparent",
    location: redacted(raw.location).replace(/\s*\n\s*/g, " "),
    rooms,
    organizer: {
      name: text(organizer?.displayName),
      email: lower(organizer?.email),
      owner: organizerIsOwner,
    },
    attendees,
    others: attendees.filter((entry) => !entry.owner),
    ownerResponse:
      ownerEntry?.response ?? (organizerIsOwner || !attendees.length ? "organizer" : "needsAction"),
    description: descriptionOf(raw.description),
    video: videoOf(raw),
    // The event link's eid query is the event itself, not a secret.
    link: /^https:\/\//i.test(text(raw.htmlLink)) ? text(raw.htmlLink) : null,
  };
}

// The events of every calendar, each once: an event on several calendars (one iCalendar UID and
// start) is kept from the primary calendar, or else the first calendar listing it.
function eventsOf(data, account) {
  const kept = new Map();
  for (const calendar of data.calendars) {
    for (const raw of Array.isArray(calendar.events)
      ? calendar.events.map(record).filter(Boolean)
      : []) {
      const event = parse(raw, calendar, account, data.timezone);
      const key =
        (event.icalUid ?? event.calendarId + "/" + event.id) + "|" + (event.start?.at ?? "");
      const seen = kept.get(key);
      if (!seen || (!seen.primary && event.primary)) {
        kept.set(key, event);
      }
    }
  }
  return [...kept.values()].toSorted(
    (a, b) => (a.start?.ms ?? 0) - (b.start?.ms ?? 0) || byText(a.id, b.id),
  );
}

const sourceKey = (event) => "gcal:" + event.calendarId + "/" + event.id;
const named = (entry) => (entry.name ? entry.name + " <" + entry.email + ">" : entry.email);
const domain = (email) => email.split("@")[1] ?? "";
const minutes = (event) =>
  event.start && event.end && !event.start.allDay
    ? Math.round((event.end.ms - event.start.ms) / 60000)
    : null;
const excerpt = (value) => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT ? flat.slice(0, EXCERPT) + "…" : flat;
};

// What the event says, without the volatile parts (etag, updated, reminders, colors).
function digest(event) {
  const canonical = JSON.stringify([
    event.status,
    event.title,
    event.start?.at ?? null,
    event.end?.at ?? null,
    event.location,
    event.rooms.toSorted(byText),
    event.description,
    event.organizer.email,
    event.attendees
      .map((entry) => [entry.email || entry.name, entry.response, entry.optional])
      .toSorted((a, b) => byText(a[0], b[0])),
    event.video,
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** The questions every decision request asks, and how the scribe reads the answers. */
const QUESTIONS = {
  ingest: {
    type: "boolean",
    instructions:
      "Should the owner's knowledge base keep a meeting page for this calendar event? The owner is the calendar's owner; attendees marked owner are them.",
    criteria: {
      true: "A meeting with people that matters to the owner's work or relationships: a one-on-one; a meeting with people outside the owner's organization (a customer, partner, investor, candidate or new contact); an interview; a planning, decision, review or kickoff meeting; or a social meeting with people the owner knows.",
      false:
        "Calendar noise: a reminder, hold or personal block; a broadcast the owner only attends (an all-hands, webinar, talk or conference session); a routine recurring status meeting with no agenda; an automatic booking, travel or reservation; or an event the owner was only copied on.",
    },
  },
  kind: {
    type: "choice",
    instructions: "What kind of calendar event is this mainly?",
    criteria: {
      "one-on-one": "The owner and one other person",
      external: "A meeting with people outside the owner's organization",
      interview: "A job interview or hiring conversation",
      team: "A working meeting of the owner's own team: planning, decisions, reviews",
      social: "A meal, drinks or a social meeting with people the owner knows",
      broadcast:
        "An all-hands, webinar, talk, conference session or other event the owner mostly watches",
      routine: "A routine recurring check-in, standup or status meeting with no agenda",
      personal: "A reminder, hold, booking, travel or other personal entry",
    },
  },
};

function prefilterOf(event) {
  if (event.status === "cancelled") {
    return "cancelled";
  }
  if (NOT_MEETINGS.has(event.eventType)) {
    return "event-type";
  }
  if (event.eventType === "fromGmail") {
    return "from-gmail";
  }
  if (event.ownerResponse === "declined") {
    return "declined";
  }
  if (!event.others.length) {
    return "solo";
  }
  if (event.start?.allDay && event.transparent) {
    return "all-day-notice";
  }
  if (event.others.length >= LARGE_EVENT) {
    return "large-event";
  }
  return null;
}

function triage(event, account, now) {
  const phase =
    event.status === "cancelled" ? "cancelled" : (event.end?.ms ?? 0) <= now ? "held" : "upcoming";
  const prefilter = prefilterOf(event);
  const row = {
    event_id: event.id,
    calendar_id: event.calendarId,
    primary_calendar: event.primary,
    source_key: sourceKey(event),
    ical_uid: event.icalUid,
    recurring: event.recurringId !== null,
    title: event.title,
    start: event.start?.at ?? null,
    end: event.end?.at ?? null,
    all_day: event.start?.allDay ?? false,
    phase,
    digest: digest(event),
    link: event.link,
    owner_response: event.ownerResponse,
    attendee_count: event.others.length,
    prefilter,
  };
  if (prefilter === null) {
    const home = domain(account);
    row.rubric = RUBRIC;
    row.decision = {
      contractVersion: 2,
      state: {
        type: "json",
        value: {
          title: event.title,
          start: event.start?.at ?? null,
          duration_minutes: minutes(event),
          all_day: event.start?.allDay ?? false,
          recurring: event.recurringId !== null,
          phase,
          calendar: event.primary ? "primary" : "other",
          organizer_is_owner: event.organizer.owner,
          owner_response: event.ownerResponse,
          attendee_count: event.others.length,
          attendees: [
            ...event.attendees
              .filter((entry) => entry.owner)
              .map((entry) => ({ who: named(entry), owner: true, response: entry.response })),
            ...event.others
              .slice(0, DECISION_ATTENDEES)
              .map((entry) => ({ who: named(entry), owner: false, response: entry.response })),
          ],
          outside_domains: [
            ...new Set(
              event.others.map((entry) => domain(entry.email)).filter((d) => d && d !== home),
            ),
          ].toSorted(byText),
          location: excerpt(event.location),
          has_video_link: event.video !== null,
          description: excerpt(event.description),
        },
      },
      questions: QUESTIONS,
    };
  }
  return row;
}

const RESPONSE_WORDS = {
  accepted: "accepted",
  declined: "declined",
  tentative: "maybe",
  needsAction: "no answer",
  organizer: "organizer",
};

// The line-stable text record an ingested event retains.
function eventText(event) {
  const when = event.start?.allDay
    ? "All day " +
      event.start.at +
      (event.end && event.end.at !== event.start.at
        ? " to " + event.end.at + " (end exclusive)"
        : "")
    : (event.start?.at ?? "unknown") +
      " to " +
      (event.end?.at ?? "unknown") +
      (event.start?.zone ? " (" + event.start.zone + ")" : "");
  const lines = [
    "Title: " + (event.title || "(no title)"),
    "Status: " + event.status,
    "When: " + when,
    ...(minutes(event) !== null ? ["Duration: " + minutes(event) + " minutes"] : []),
    ...(event.recurringId ? ["Recurring: one occurrence of a recurring event"] : []),
    "Calendar: " + (event.primary ? "primary" : event.calendarSummary || event.calendarId),
    ...(event.location ? ["Location: " + event.location] : []),
    ...(event.rooms.length ? ["Rooms: " + event.rooms.join(", ")] : []),
    ...(event.video ? ["Video: " + event.video] : []),
    "Organizer: " +
      (event.organizer.email ? named(event.organizer) : "unknown") +
      (event.organizer.owner ? " (owner)" : ""),
    "Attendees:",
    ...(event.attendees.length
      ? event.attendees.map(
          (entry) =>
            "- " +
            named(entry) +
            " · " +
            (RESPONSE_WORDS[entry.response] ?? entry.response) +
            (entry.organizer ? " · organizer" : "") +
            (entry.optional ? " · optional" : "") +
            (entry.owner ? " · owner" : ""),
        )
      : ["- (none listed)"]),
    "Description:",
    ...(event.description ? event.description.split("\n") : ["(none)"]),
  ];
  return lines.join("\n") + "\n";
}

// Lower-case words of a title, without a trailing " · <date>" and filler words.
const FILLER = new Set(["the", "a", "an", "and", "with", "re", "fwd", "x", "vs", "w"]);
const words = (value) =>
  new Set(
    text(value)
      .replace(/\s+·\s+[^·]+$/, "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word && !FILLER.has(word)),
  );
function sameTitle(a, b) {
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) {
    return false;
  }
  const shared = [...left].filter((word) => right.has(word)).length;
  const union = new Set([...left, ...right]).size;
  return shared / union >= 0.5 || shared === Math.min(left.size, right.size);
}
const nameWords = (value) =>
  text(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .toSorted(byText)
    .join(" ");
// Whether one page attendee (a name or an address) is one of the event's other attendees.
const isAttendee = (value, entry) => {
  const candidate = lower(value);
  if (!candidate) {
    return false;
  }
  if (candidate.includes("@")) {
    return candidate === entry.email;
  }
  const name = nameWords(candidate);
  return (
    name !== "" && (name === nameWords(entry.name) || name === nameWords(entry.email.split("@")[0]))
  );
};

// Where a page's time falls against the event: "time" inside it, "day" on its day (for a
// date-only time or an all-day event), or null.
function timeFit(occurredAt, event) {
  const value = text(occurredAt);
  if (!event.start || !value) {
    return null;
  }
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const zone = event.start.zone ?? "UTC";
  const dayOf = (ms) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(ms);
  const eventDay = event.start.allDay ? event.start.at : dayOf(event.start.ms);
  if (dateOnly || event.start.allDay) {
    const pageDay = dateOnly
      ? value
      : Number.isFinite(Date.parse(value))
        ? dayOf(Date.parse(value))
        : null;
    return pageDay === eventDay ? "day" : null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return null;
  }
  // The end is exclusive: a page that starts as this event ends is the next meeting's.
  const end = event.end && event.end.ms > event.start.ms ? event.end.ms : event.start.ms + 1;
  return ms >= event.start.ms - EARLY_MS && ms < end ? "time" : null;
}

/**
 * The meeting page that is this event. A page whose source keys name the event is it. Otherwise
 * a page is it when its time falls within the event (from 30 minutes before the start to the end)
 * and it has the event's title or at least one of its other attendees; a page with only a date
 * (or an all-day event) needs the same day and the title. The best fit wins: title, then shared
 * attendees. Two pages that fit equally well are ambiguous, and neither is the match.
 */
function match(event, candidates) {
  const key = sourceKey(event);
  const considered = candidates.map((page) => {
    const keys = Array.isArray(page.source_keys) ? page.source_keys.map(text) : [];
    const time = timeFit(page.occurred_at, event);
    const title = sameTitle(page.title, event.title);
    const attendees = (Array.isArray(page.attendees) ? page.attendees : []).filter((value) =>
      event.others.some((entry) => isAttendee(value, entry)),
    ).length;
    const linked = keys.includes(key) || keys.includes(event.id);
    // A page that names another calendar event is that event's page, however close in time.
    const other = !linked && keys.some((value) => value.startsWith("gcal:"));
    const fits =
      linked ||
      (!other && ((time === "time" && (title || attendees > 0)) || (time === "day" && title)));
    return {
      id: text(page.id),
      title: text(page.title),
      linked,
      time,
      same_title: title,
      shared_attendees: attendees,
      fits,
    };
  });
  const fitting = considered.filter((page) => page.fits);
  const score = (page) =>
    (page.linked ? 100 : 0) + (page.same_title ? 10 : 0) + Math.min(page.shared_attendees, 9);
  const best = Math.max(-1, ...fitting.map(score));
  const top = fitting.filter((page) => score(page) === best);
  const basis = (page) =>
    page.linked
      ? "source key"
      : [
          page.time === "time" ? "time" : "day",
          ...(page.same_title ? ["title"] : []),
          ...(page.shared_attendees ? ["attendees"] : []),
        ].join(" + ");
  return {
    event_id: event.id,
    source_key: key,
    match: top.length === 1 ? { id: top[0].id, title: top[0].title, basis: basis(top[0]) } : null,
    ambiguous: top.length > 1 ? top.map((page) => page.id) : [],
    considered,
  };
}

function pick(events, id, calendar) {
  const found = events.filter(
    (event) => event.id === id && (!calendar || event.calendarId === lower(calendar)),
  );
  if (found.length !== 1) {
    throw new Error(
      found.length
        ? "Event " + id + " is on several calendars; pass --calendar"
        : "No event " + id + " in the input",
    );
  }
  return found[0];
}

async function run(argv) {
  const [command, ...rest] = argv;
  if (!command || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }
  const options = new Map();
  for (let index = 0; index < rest.length; index += 2) {
    if (!rest[index]?.startsWith("--") || rest[index + 1] === undefined) {
      throw new Error("Arguments must be --name value pairs");
    }
    options.set(rest[index].slice(2), rest[index + 1]);
  }
  const account = lower(options.get("account"));
  if (!account.includes("@")) {
    throw new Error("--account ADDRESS is required");
  }
  if (!options.get("input")) {
    throw new Error("--input is required");
  }
  const events = eventsOf(await readEvents(options.get("input")), account);
  const output = options.get("output") ?? "-";
  const emit = async (body) =>
    output === "-" ? process.stdout.write(body) : writeFile(output, body);
  if (command === "triage") {
    const now = options.has("now") ? Date.parse(options.get("now")) : Date.now();
    if (!Number.isFinite(now)) {
      throw new Error("--now must be an RFC 3339 time");
    }
    await emit(events.map((event) => JSON.stringify(triage(event, account, now)) + "\n").join(""));
    return;
  }
  if (command === "event" || command === "match") {
    const event = pick(events, text(options.get("id")), options.get("calendar"));
    if (command === "event") {
      if (output === "-") {
        throw new Error("event needs --output PATH");
      }
      const body = eventText(event);
      await writeFile(output, body);
      process.stdout.write(
        JSON.stringify({
          provider: "gcal",
          source_key: sourceKey(event),
          event_id: event.id,
          title: event.title,
          start: event.start?.at ?? null,
          link: event.link,
          sha256: createHash("sha256").update(body).digest("hex"),
          lines: body.split("\n").length - 1,
        }) + "\n",
      );
      return;
    }
    const candidates = JSON.parse(await readFile(options.get("candidates") ?? "", "utf8"));
    if (!Array.isArray(candidates)) {
      throw new Error("--candidates must name a JSON list of meeting pages");
    }
    process.stdout.write(
      JSON.stringify(match(event, candidates.map(record).filter(Boolean))) + "\n",
    );
    return;
  }
  throw new Error("Unknown command " + command + "; see --help");
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
