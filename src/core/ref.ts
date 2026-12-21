// One reference to an issue or page, shown the same way everywhere (panels, banners, dialogs, Rovo answers):
// the key (or page title) as the link, then a short title, the date, the status and a note.

export interface Ref {
  key: string; // issue key, or a page id (shown by its title)
  title: string;
  url: string;
  date?: string; // YYYY-MM-DD
  status?: string;
  note?: string; // e.g. "a repeat of OPS-11", "Ada Isadora, 250 days overdue"
}

/** Issue keys are shown as the link text; pages are shown by their title. */
export const isIssueKey = (k: string) => /^[A-Z][A-Z0-9]+-\d+$/.test(k);
