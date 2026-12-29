import { expect, it } from "vitest";
import { extractQueryTerms } from "./usage-query.js";

it("tokenizes query terms including quoted strings", () => {
  const terms = extractQueryTerms(
    'agent:main "model:gpt-5.2" label:"Team Planning" "label:Team  Planning" "free phrase" has:errors',
  );
  expect(terms).toEqual([
    { key: "agent", value: "main", raw: "agent:main" },
    { key: "model", value: "gpt-5.2", raw: '"model:gpt-5.2"' },
    { key: "label", value: "Team Planning", raw: 'label:"Team Planning"' },
    { key: "label", value: "Team  Planning", raw: '"label:Team  Planning"' },
    { value: "free phrase", raw: '"free phrase"' },
    { key: "has", value: "errors", raw: "has:errors" },
  ]);
});

it("reads doubled quotes in a value and leaves handwritten backslashes literal", () => {
  const query = String.raw`model:"C:\models\Atlas ""Mini""" tool:\\host\tool label:"path with spaces\"`;
  expect(extractQueryTerms(query).map((term) => term.value)).toEqual([
    String.raw`C:\models\Atlas "Mini"`,
    String.raw`\\host\tool`,
    "path with spaces\\",
  ]);
});

it("keeps trailing unclosed quoted terms intact without changing completed quotes", () => {
  expect(extractQueryTerms('provider:local model:"Local M')).toEqual([
    { key: "provider", value: "local", raw: "provider:local" },
    { key: "model", value: "Local M", raw: 'model:"Local M', unclosed: true },
  ]);
  expect(extractQueryTerms('provider:local model:"')).toEqual([
    { key: "provider", value: "local", raw: "provider:local" },
    { key: "model", value: "", raw: 'model:"', unclosed: true },
  ]);
  expect(extractQueryTerms('provider:local "model:Local M')).toEqual([
    { key: "provider", value: "local", raw: "provider:local" },
    { key: "model", value: "Local M", raw: '"model:Local M', unclosed: true },
  ]);
  expect(extractQueryTerms('provider:local "free text')).toEqual([
    { key: "provider", value: "local", raw: "provider:local" },
    { value: "free text", raw: '"free text', unclosed: true },
  ]);
  expect(extractQueryTerms('model:"Atlas ""Mini')).toEqual([
    { key: "model", value: 'Atlas "Mini', raw: 'model:"Atlas ""Mini', unclosed: true },
  ]);
  expect(extractQueryTerms('model:"Atlas ""')).toEqual([
    { key: "model", value: 'Atlas "', raw: 'model:"Atlas ""', unclosed: true },
  ]);
  expect(extractQueryTerms('model:"" provider:local')).toEqual([
    { key: "model", value: "", raw: 'model:""' },
    { key: "provider", value: "local", raw: "provider:local" },
  ]);
  expect(extractQueryTerms('model:"C:\\models\\Atlas ""Mini"""')).toEqual([
    {
      key: "model",
      value: 'C:\\models\\Atlas "Mini"',
      raw: 'model:"C:\\models\\Atlas ""Mini"""',
    },
  ]);
  expect(extractQueryTerms('model:Local" provider:local')).toEqual([
    { key: "model", value: "Local", raw: "model:Local" },
    { key: "provider", value: "local", raw: "provider:local" },
  ]);
  expect(extractQueryTerms('foo"bar baz')).toEqual([
    { value: "foo", raw: "foo" },
    { value: "bar", raw: "bar" },
    { value: "baz", raw: "baz" },
  ]);
  expect(extractQueryTerms('foo"bar baz" model:Local" M" provider:local')).toEqual([
    { value: 'foo"bar baz"', raw: 'foo"bar baz"' },
    { key: "model", value: 'Local" M"', raw: 'model:Local" M"' },
    { key: "provider", value: "local", raw: "provider:local" },
  ]);
});
