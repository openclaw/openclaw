export function createRebindPublication() {
  let code: string | undefined;
  let noticeSeq = 0;
  return {
    hold: (next: string | undefined): void => {
      code = next;
    },
    code(given?: string): string | undefined {
      code = given ?? code;
      return code;
    },
    published(bindingSeq: number, publishedSeq: number): boolean {
      code = undefined;
      if (bindingSeq <= Math.max(1, publishedSeq, noticeSeq)) {
        return false;
      }
      noticeSeq = bindingSeq;
      return true;
    },
  };
}
