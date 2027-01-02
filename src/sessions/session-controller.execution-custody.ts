export function createReplyOperationExecutionCustody() {
  let retained = 0;
  let completed = false;
  let pending: (() => void) | undefined;
  const flush = () => {
    if (!retained && pending && !completed) {
      const complete = pending;
      pending = undefined;
      completed = true;
      complete();
    }
  };
  function tryRetain(this: void): (() => void) | undefined {
    if (completed) {
      return undefined;
    }
    retained++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        retained--;
        flush();
      }
    };
  }
  return {
    get completed() {
      return completed;
    },
    tryRetain,
    retain(this: void) {
      const release = tryRetain();
      if (!release) {
        throw new Error("Cannot borrow execution from a completed session operation");
      }
      return release;
    },
    completeWhenReleased(complete: () => void) {
      if (!completed) {
        pending ??= complete;
        flush();
      }
    },
  };
}
