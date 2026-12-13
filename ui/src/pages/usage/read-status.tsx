import type { JSX } from "@solidjs/web";
import {
  createDeferred,
  createMemo,
  Errored,
  isPending,
  latest,
  Loading,
  type Accessor,
} from "solid-js";
import type { PageReadResult } from "../../lib/page-request.ts";

export type UsageRead = Accessor<PageReadResult | undefined>;

export function createUsageRead(
  source: () => Promise<PageReadResult> | null,
  readError: () => string | null,
): UsageRead {
  const receipt = createMemo(() => ({ value: latest(source) }), {
    equals: (before, after) => before.value === after.value,
  });
  const error = createMemo(() => latest(readError));
  return createDeferred<PageReadResult | undefined>(
    () => {
      const pending = latest(receipt).value;
      const message = latest(error);
      const recordedError = message ? { error: new Error(message) } : null;
      return pending
        ? Promise.resolve(pending).then((result) => result ?? recordedError)
        : recordedError;
    },
    { loadingValue: undefined },
  );
}

export function UsageReadStatus(props: { read: UsageRead; children: () => JSX.Element }) {
  const completion = () => {
    const result = latest(props.read);
    if (result) {
      throw result.error;
    }
    return null;
  };
  return (
    <Loading fallback={props.children()}>
      <Errored fallback={() => props.children()}>
        {completion()}
        {props.children()}
      </Errored>
    </Loading>
  );
}

export function UsagePending(props: {
  read: UsageRead;
  children: (pending: Accessor<boolean>) => JSX.Element;
}) {
  const pending = () => isPending(props.read) || latest(props.read) === undefined;
  return <>{props.children(pending)}</>;
}
