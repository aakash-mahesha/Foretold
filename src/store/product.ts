// Which install a run belongs to. Foretold is installed twice on a site, once in Jira and once in Confluence, and
// Atlassian keeps each install's storage (KVS and SQL) apart: "data stored in Jira is not accessible from Confluence
// or vice versa". So each install keeps its own index, settings, pause switch and budget, and each refreshes itself
// (Jira issue events reach only the Jira install, page events only the Confluence install, hence the hourly
// "recent changes" run in both).
//
// Work that writes to Jira for everyone (issue badges, promise-ageing comments) runs only in the Jira install, so
// the Confluence install never does it a second time.

export type Product = 'jira' | 'confluence';

let current: Product | undefined;
let cloud: string | undefined;

/** The site's cloud id from an install context ("ari:cloud:jira::site/<cloudId>"). */
export function cloudIdOf(v: unknown): string | undefined {
  return typeof v === 'string' ? /::site\/([0-9a-f-]{36})$/i.exec(v)?.[1] : undefined;
}

function fromInstallContext(v: unknown): Product | undefined {
  if (typeof v !== 'string') return undefined;
  if (v.includes(':confluence:')) return 'confluence';
  if (v.includes(':jira:')) return 'jira';
  return undefined;
}

/** The cloud id of this run's site (Teamwork Graph ids need it), when known. */
export const currentCloudId = (): string | undefined => cloud;

/** Called at the start of every run (src/index.ts) with the function's arguments. */
export function noteProduct(args: any[]): void {
  current = undefined;
  cloud = undefined;
  for (const a of args) {
    cloud ??= cloudIdOf(a?.installContext) ?? cloudIdOf(a?.context?.installContext) ?? (typeof a?.context?.cloudId === 'string' ? a.context.cloudId : undefined);
  }
  for (const a of args) {
    const p = fromInstallContext(a?.installContext) ?? fromInstallContext(a?.context?.installContext);
    if (p) { current = p; return; }
  }
}

/** The product of this run; unknown counts as Jira (the behaviour before Confluence had its own admin page). */
export const currentProduct = (): Product => current ?? 'jira';

/** For resolvers, from the calling module (trusted: Forge sets the context, not the browser). */
export function productOfContext(context: any): Product {
  const t = String(context?.extension?.type ?? '');
  if (t.startsWith('confluence:')) return 'confluence';
  if (t.startsWith('jira')) return 'jira';
  return fromInstallContext(context?.installContext) ?? currentProduct();
}
