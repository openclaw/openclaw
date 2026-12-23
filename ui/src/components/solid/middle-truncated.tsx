export function MiddleTruncated(props: { head: string; tail: string; class?: string }) {
  return (
    <span class={["plugin-metadata__middle", props.class]} title={`${props.head}${props.tail}`}>
      <span>{props.head}</span>
      <span>{props.tail}</span>
    </span>
  );
}

export function splitTail(value: string, segments = 1): { head: string; tail: string } {
  let cut = value.length - 1;
  for (let index = 0; index < segments && cut > 0; index++) {
    cut = value.lastIndexOf("/", cut - 1);
  }
  return cut > 0
    ? { head: value.slice(0, cut + 1), tail: value.slice(cut + 1) }
    : { head: "", tail: value };
}
