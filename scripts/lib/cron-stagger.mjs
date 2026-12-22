const HOUR_LIST_PART = /^(?:\d+|\d+-\d+)(?:\/\d+)?$|^[*?](?:\/\d+)?$/;

function hasRecurringWildcardHour(field) {
  const parts = field.split(",");
  return (
    parts.every((part) => HOUR_LIST_PART.test(part)) &&
    parts.some((part) => part.startsWith("*") || part.startsWith("?"))
  );
}

export function resolveDefaultCronStaggerMs(expr) {
  const fields = expr.trim().split(/\s+/);
  if (fields.length === 6 && fields[0] === "0") {
    fields.shift();
  }
  return fields.length === 5 && fields[0] === "0" && hasRecurringWildcardHour(fields[1])
    ? 5 * 60 * 1000
    : undefined;
}
