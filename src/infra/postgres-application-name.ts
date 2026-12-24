export function splitPostgresApplicationName(connectionString: string) {
  const dsn = /^([^?#]+)\?([^#]*)/u.exec(connectionString);
  const params = new URLSearchParams(dsn?.[2]);
  const label = params.getAll("application_name").at(-1);
  if (!dsn || label === undefined) {
    return { connectionString, label: "" };
  }
  params.delete("application_name");
  return { connectionString: `${dsn[1]}?${params}`, label };
}
