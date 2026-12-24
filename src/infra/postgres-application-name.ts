export function splitPostgresApplicationName(connectionString: string) {
  const query = /^[^?#]+\?([^#]*)/u.exec(connectionString)?.[1];
  if (!query) {
    return { connectionString, label: "" };
  }
  let label = "";
  const remaining = query.split("&").filter((field) => {
    const value = new URLSearchParams(field).get("application_name");
    if (value === null) {
      return true;
    }
    label = value;
    return false;
  });
  return {
    connectionString: connectionString.replace("?" + query, () => "?" + remaining.join("&")),
    label,
  };
}
