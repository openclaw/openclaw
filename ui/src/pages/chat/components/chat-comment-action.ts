export type ChatCommentAction = {
  id?: string;
  action: "edit" | "delete" | "delete-all";
  anchor?: HTMLElement;
  focusDelete?: (id: string) => void;
};
