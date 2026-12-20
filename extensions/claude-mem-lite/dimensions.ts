// SPDX-License-Identifier: Apache-2.0
// Adapted from Claude-Mem Lite 0.7 for OpenClaw. See THIRD_PARTY_NOTICES.md.
// Disambiguate paraphrases using general measurement types. This applies only
// within an exact subject. Units help rank stored evidence, never supply a value.
type Signal = [RegExp, RegExp, RegExp?];
const signals: Signal[] = [
  // Match a property or an observable unit only inside an already matched subject.
  [
    /\b(?:how bright|brightness|light intensity|illumination|lighting)\b/,
    /\b(?:illumination|light|lighting|brightness)\b/,
    /\b(?:lux|lumens?|nits?)\b/,
  ],
  [/\b(?:humidity|moisture|how (?:moist|damp|humid|dry))\b/, /\b(?:humidity|moisture|dampness)\b/],
  [
    /\b(?:throughput|bit rate|bitrate|data rate|bandwidth|bits per second)\b/,
    /\b(?:bandwidth|throughput|bitrate)\b/,
    /\b(?:[gkm]?bps|[gkm]?bit\/s)\b/,
  ],
  [
    /\b(?:how often|frequency|how frequently|cadence)\b/,
    /\b(?:cycle|recurrence|interval|cadence)\b/,
  ],
  [
    /\b(?:day of the week|which day|what day|weekday)\b/,
    /\b(?:weekday|day)\b/,
    /^(?:mon|tues|wednes|thurs|fri|satur|sun)day$/,
  ],
  [/\b(?:family name|last name|surname)\b/, /\b(?:surname|lastname)\b/],
  [/\b(?:emblem|symbol|insignia|logo|badge)\b/, /\b(?:emblem|symbol|logo|badge|insignia)\b/],
  [
    /\b(?:how loud|sound level|loudness|noise level)\b/,
    /\b(?:loudness|noise|sound)\b/,
    /\bdb[ac]?\b/,
  ],
  [
    /\b(?:voltage|how many volts|electric potential)\b/,
    /\b(?:potential|voltage)\b/,
    /\b(?:volts?|mv|kv|v)\b/,
  ],
  [
    /\b(?:what country|which country|country of origin|grown in|comes? from|sourced from)\b/,
    /\b(?:origin|source|country)\b/,
  ],
  [
    /\b(?:cast from|made out of|built from|constructed from)\b/,
    /\b(?:composition|fabric|material|metal)\b/,
  ],
  [
    /\b(?:how (?:long|much time)|length of time|elapsed time|duration|time span|how many (?:hours?|days?|weeks?|minutes?|seconds?))\b/,
    /\b(?:duration|length|period|time|delay|timeout|window|lifespan)\b/,
    /\b(?:ms|milliseconds?|seconds?|minutes?|hours?|weeks?|months?|days?|years?)\b/,
  ],
  [
    /\b(?:frequency|how often|cadence|how frequently|every how)\b/,
    /\b(?:frequency|interval|cadence|schedule|period)\b/,
  ],
  [/\b(?:how (?:hot|warm|cold|cool)|heat level|temperature)\b/, /\btemperature\b/, /\d\s*[cf]$/],
  [
    /\b(?:how heavy|weigh|weight|mass|how many (?:pounds|grams|kilos)|how much .*?(?:carry|weigh|at once|baggage|luggage))\b/,
    /\b(?:weight|mass|payload|allowance|load)\b/,
    /\b(?:kg|lbs?|grams?|pounds?|kilograms?|ounces?|tons?)\b/,
  ],
  [
    /\b(?:how many|count|number of|headcount|quantity|room for|holds? how many)\b/,
    /\b(?:size|count|capacity|number|quantity|limit|total|seats)\b/,
    /^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/,
  ],
  [
    /\b(?:how much (?:liquid|water)|how many (?:litres|gallons|liters)|volume|liquid capacity)\b/,
    /\b(?:volume|capacity|size)\b/,
    /\b(?:ml|litres?|liters?|gallons?)\b/,
  ],
  [
    /\b(?:height|how (?:high|tall)|above (?:the )?ground|elevation|altitude)\b/,
    /\b(?:height|altitude|elevation)\b/,
  ],
  [/\b(?:how (?:wide|far across)|distance across|width|diameter)\b/, /\b(?:width|diameter|span)\b/],
  [
    /\b(?:how (?:far|long)|length|distance|how much line)\b/,
    /\b(?:length|distance|range)\b/,
    /\b(?:cm|m|mm|km|miles?|metres?|meters?|feet)\b/,
  ],
  [
    /\b(?:how fast|speed|velocity)\b/,
    /\b(?:rate|speed|velocity|threshold)\b/,
    /\b(?:kph|mph|kmh)\b/,
  ],
  [/\b(?:incline|slope|angle|steep)\b/, /\b(?:angle|slope|inclination)\b/, /\bdegrees?\b/],
  [
    /\b(?:price|cost|pay|budget|expensive|charge|fee|spend)\b/,
    /\b(?:price|cost|budget|charge|rate|fee)\b/,
    /\b(?:dollars?|usd|euros?|eur|gbp)\b/,
  ],
  [
    /\b(?:made (?:of|from)|material|built (?:of|from)|composed of|fabric|textile|cloth)\b/,
    /\b(?:material|fabric|cloth|composition)\b/,
  ],
  [/\b(?:shade|hue|tint|paint|colou?r)\b/, /\b(?:paint|colou?r|hue|palette|shade)\b/],
  [
    /\b(?:source|where .*?(?:from|grown|sourced)|place of origin)\b/,
    /\b(?:source|origin|supplier|country)\b/,
  ],
  [/\b(?:clock|when|what time)\b/, /\b(?:schedule|time|date|start|deadline)\b/],
  [
    /\b(?:who|whose|person|responsible|surname|family name)\b/,
    /\b(?:person|surname|owner|leader|contact|actor|author|director|manager|coordinator)\b/,
  ],
];
export function measurementHints(q: string) {
  const active = signals.filter(([query]) => query.test(q.toLowerCase()));
  return (fields: string[], value: string) => {
    const field = fields.join(" ");
    let score = 0;
    for (const [, key, unit] of active) {
      const label = key.test(field),
        matched = unit?.test(value);
      if (label || matched) {
        score = Math.max(score, matched && label ? 0.84 : matched ? 0.71 : 0.62);
      }
    }
    return score;
  };
}
