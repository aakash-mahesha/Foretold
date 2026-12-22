# Foretold

Foretold is an Atlassian Forge app for Jira, Jira Service Management, Confluence and Rovo. It stops teams from fighting the same problem twice.

When an incident, a ticket or a page is created or changed, Foretold relates it to the older items that matter and says why:

- **Repeats:** earlier incidents with the same cause, and how each one was fixed ("6th occurrence, coming back faster: 30 days after the last one").
- **Promises:** postmortem action items from those occurrences that are still open, with owner and age.
- **Why the fix did not stick:** same-day workarounds, a fix followed by the same failure, a promise still open while the problem came back.
- **Read first:** design decisions, RFCs, runbooks and postmortems on the same mechanism, even a year old.
- **Who to ask:** the people who handled the earlier occurrences or own the open promises.

It also keeps the team's written knowledge alive:

- **Living decisions:** a decision page (ADR, RFC, design, guide) whose stated risk came true gets a banner: "6 incidents since this was written match its stated risk; the revisit condition *more than 8 pods* is met (OPS-23: *HPA scales checkout-api from 6 to 12 pods*)".
- **Rules written after outages:** "always `CREATE INDEX CONCURRENTLY`" in a guide becomes a check on every migration, backed by the incident where breaking it caused an outage.
- **Problem management:** from the 3rd occurrence it proposes a JSM Problem with the incidents linked.

Matching is deterministic and explained: every result lists the reason (the same error line, shared technical terms, a link the team made, the decision it cites). AI is used only to *write* from that evidence (the triage brief, the fix-ticket draft, the Rovo answer), never to decide what matches.

## What is in the app

| Surface | What it does |
|---|---|
| Jira issue panel | Repeat banner with a "days between occurrences" chart, **Triage** (AI brief, who to ask, expert answer buttons, fix-ticket draft), **Problem management** (propose a Problem from the Nth occurrence, or link to the existing one), **Show on customer portal**, open promises with **Escalate**, past occurrences with **Link past occurrences**, postmortems, read-first documents, **Ask Foretold**, **Re-check** |
| Issue badge ("History") | A tag on incidents and promises, such as "Seen 4 times before" or "Promised, 9 months late"; the flyout lists what it counted. Silent on other tickets |
| Foretold page (Apps → Foretold) | **Insights**, a tab per audience with charts: Leadership (repeat rate, hours of impact from repeats, incidents per month first-time vs repeat, recurring problems), Customer-facing (incidents per service, known issues, what to tell a customer), Planning (promise debt by owner and age, decisions to revisit), Engineering (recurring error lines, the team's rules), This time last year (the coming weeks a year ago, problems that come back yearly). **Triage**: every case, who was asked, who took it, hours saved (estimate) |
| Confluence page banner | On decision pages whose stated risk came true since they were written: matching incidents, revisit conditions met (with the incident's own words), open promises, a per-quarter chart |
| Confluence macro "Foretold: history of this problem" | For postmortem templates: earlier occurrences, how each was fixed and how soon it came back (chart), why fixes did not stick, open promises, decisions involved |
| Sprint / backlog action "Foretold: before you start" | Planned items that touch what broke before, build on a decision to revisit, resemble a rejected idea, or have open promises in their area, with a chart |
| Workflow rules | Validator *a repeat needs a follow-up* (resolve), condition *promise still needed* (hides "Won't do" on a promise whose problem came back), post function *follow-up note on resolve* |
| JSM portal | **Known issues right now** on the request form: incidents an agent published, with the workaround and the report count |
| Post-incident reviews | A new review gets the incident's history as a comment: occurrences and fixes, earlier promises done and open, questions for the review |
| Rovo agent "Foretold" | Explains a problem's history and what to do now. Read actions: `get-evidence`, `find-related`, `get-followup-debt`, `get-triage`, `get-decisions`, `check-plan`, `check-change`, `check-deploy`. Two-step write actions (preview first, act only after the user confirms): `link-related`, `escalate-action-item`, `respond-to-triage`, `propose-problem` |
| Rovo skill "check-history" | Lets other Rovo agents (Rovo Service, Studio agents) check history with the read actions |
| Rovo MCP | `get-evidence`, `find-related`, `get-followup-debt`, `get-decisions`, `check-change`, `check-deploy` for IDEs and other MCP clients (Preview; an admin must enable it under Connected apps) |
| Admin page | Index status, **Index everything** / **Index recent changes**, settings, issue badge switch, AI usage against the monthly cap, audit log |

## How it runs (and what it costs)

- **On create or change only.** Issue and page events re-index one item. An unchanged item stops after one small read (a fingerprint). When an issue changed, Foretold analyses it, stores the result with its triage brief, and opens a triage case if it has history. Opening the panel only *reads* that stored analysis: no new match, no database query, no AI call. There is no scheduled sweep and no crawl on install; full crawls run only when an admin starts one.
- **Decisions, rules, insights.** A decision page's health is checked when the page changes, when an incident that matches it is analysed, and after **Index everything**; the banner only reads it. Rules are read from pages when they are indexed. Insights facts are rebuilt weekly (scheduled trigger) or with **Rebuild now**.
- **Triage loop.** Suggested experts answer "Same problem, I'll take it", "Related, different cause" or "Not mine" in the panel or in Rovo; every answer is recorded as that person and written to the audit log. "Same problem" makes them the owner and attaches the fix-ticket draft for the scrum master.
- **AI cost is capped.** Triage briefs and fix-ticket drafts use Forge LLM (the cheapest active Claude model), billed to the app developer. Default cap: 200 calls a month. When the cap is reached, or `llmEnabled` is false, a free template written from the same evidence is used instead. A brief is rewritten only when the evidence changes.
- **Data stays in Atlassian.** The index is in Forge SQL; settings, analyses and triage cases are in Forge KVS. Results are filtered to what the viewing user can open, and a viewer who cannot open some of the evidence gets a template brief built only from what they can see.

## Settings (admin page, JSON)

| Setting | Meaning | Default |
|---|---|---|
| `jiraProjects`, `confluenceSpaces` | What to index | — |
| `occurredFieldName`, `resolvedFieldName` | Date fields for when an incident really happened / was resolved | created / resolved |
| `entities` | Services and shared resources with their aliases (old names, nicknames) | — |
| `badgeEnabled` | Show the issue badge | on |
| `llmEnabled`, `llmMonthlyCalls` | Use Forge LLM, and its monthly call cap | on, 200 |
| `triageMinutesPerCase` | Assumed meeting minutes per triage case, for the board's estimate | 30 |
| `problemThreshold` | Occurrences from which a Problem record is proposed | 3 |
| `reviewPrefill` | Comment the history on new post-incident reviews | on |

## Who can see what

- Every view is filtered to what the viewing user can open (Jira issues, Confluence pages), and counts are recomputed from what is left.
- Writes made as the user, after an explicit click or a confirmed Rovo step, and audited: linking, escalating, triage answers, creating or linking a Problem, publishing a known issue.
- Written as the app (no user is present in an event or a transition): the review pre-fill comment, the resolve note, the badge property and the `deja-vu-guard` flag. These two comments cite issues from the indexed projects, so they assume reviewers can see those projects; turn `reviewPrefill` off, or leave the post function out of the workflow, where that is not true.
- The customer portal shows only incidents an agent published (title, workaround section, report count), never issue keys, and only for the portal's own project.

## Try it on your own site (judges start here)

Foretold is one Forge app for Jira and Confluence (production version 2.0.0).

1. **Install it twice, once per product:** as a site admin, open the installation link on the Devpost page, pick your site and **Jira**, and click **Install**. Then open the link again and do the same for **Confluence**.
2. **Set it up in both products.** Jira and Confluence each keep their own settings and index, so do this in **Jira settings → Apps → Foretold** and again in **Confluence settings → Apps → Foretold**:
   - List your Confluence space keys in `confluenceSpaces`; if it's empty, no pages are indexed.
   - List your Jira project keys in `jiraProjects`, or leave it empty for all projects (the last two years).
   - Click **Save settings**, then **Index everything**.
3. **Use it:**
   - Open any incident, then the **Foretold** panel from the issue's **Apps** button.
   - Decision pages (ADRs, RFCs) in Confluence get banners.
   - In Rovo, pick the **Foretold** agent.
   - On an open fix ticket, **Hand off with the history** writes the history into the description and can assign it to Jira Coding Agent. Start the agent from the ticket's **Agent sessions**.

**An empty site shows nothing.** Foretold works on history. To see the demo story, load the Fernway demo data into the site with the seed script (see [Demo data](#demo-data)), then click **Use demo settings** and **Index everything**, in Jira and again in Confluence.

**What the site needs:**

| Feature | Needs |
|---|---|
| Issue panel, badge, banners, insights | Jira and Confluence |
| Portal known issues, Problems, the queue page | Jira Service Management |
| The Foretold agent and "Ask Foretold" | Rovo |
| AI triage brief | Forge LLM (falls back to a template without it) |
| Hand-off | Jira Coding Agent (Jira Standard or Premium with Rovo) |

The fix trail (pull requests and the owner's team) uses Teamwork Graph, a Preview API. If Teamwork Graph is not available on your site, that line is left out and nothing else changes.

## Install and run (from source)

Needs the Forge CLI and Node.js 22 or later.

```bash
npm install
forge deploy -e <your-environment>
forge install -e <your-environment> --site <your-site>.atlassian.net --product jira
forge install -e <your-environment> --site <your-site>.atlassian.net --product confluence
```

Then, in Jira, go to **⚙ Settings → Apps → Foretold**:
1. Choose what to index, or click **Use demo settings** for the seeded demo site.
2. Click **Index everything** (it also computes the badges, the decision banners and the rules).
3. Open an incident and the **Foretold** panel from the issue's **Apps** button.

Optional:
- **Workflow rules:** in the incident workflow, add the validator *Foretold: a repeat needs a follow-up* and the post function *Foretold: follow-up note on resolve* to the resolve transition; in the action item workflow, add the condition *Foretold: promise still needed* to the "Won't do" transition.
- **Postmortem template:** insert the macro *Foretold: history of this problem*.
- **MCP:** enable the Foretold MCP server under Connected apps, then call `check-change` with a diff from your IDE.

## Development workflow

- **The shared `development` environment is deployed only by CI, from `main`.** `.github/workflows/ci.yml` runs on every pull request and on `main`: typecheck, `forge lint`, and the eval against the demo site, which fails if the scores drop below the limits in `eval/check-scores.mjs`. After a merge to `main` passes, the deploy job deploys it. Do not run `forge deploy -e development` locally.
- **Major versions** (new scopes or modules) are not approved automatically: in GitHub, **Actions → CI → Run workflow** on `main` with **approve_major** ticked approves it and upgrades the Jira and Confluence installations.
- **Testing a branch:** deploy it to your own Forge environment (`forge environments create`) installed on your own test site.
- **Secrets** (repository secrets, never commit them): `FORGE_EMAIL`, `FORGE_API_TOKEN`, `ATL_SITE`, `ATL_EMAIL`, `ATL_TOKEN`, `SEED_STATE_JSON` (the contents of `seed/.state.json`, which is gitignored).

## Demo data

`seed/` contains the fictional company **Fernway**: an online plant shop with six services. Its corpus has 93 Jira/JSM issues and 35 Confluence pages written as one connected history: designs, ADRs, incidents, postmortems and action items. It includes planted repeat clusters, look-alike decoys and items dated this week that trigger the demo. All of it is seeded demo data.

```bash
export ATL_SITE=https://<your-site>.atlassian.net ATL_EMAIL=<you> ATL_TOKEN=<api token>
npm run seed:check   # validate the corpus and write seed/ground-truth.json
npm run seed         # create the projects, space, issues and pages on the site (re-runs are idempotent)
```

## Evaluation

`npm run eval` replays every labelled query in `seed/ground-truth.json` against the site. It uses the same matching code as the app, and each query only sees items older than itself. It also scores the issue badge.

On the seeded site (130 documents, 49 queries):

| Metric | Result |
|---|---|
| Repeat precision | 1.00 |
| Repeat recall | 0.81 |
| Recall of expected older items | 0.84 |
| Decoys reported as repeats | 0 |
| Badge repeat precision / promise precision | 1.00 / 1.00 |

`npm run eval:features` scores what is built on matching, against `seed/feature-labels.json`:

| Feature | Result |
|---|---|
| Decision banners: verdict, conditions met, incident precision / recall | 1.00, 1.00, 1.00 / 1.00 |
| Problem proposals: right call, false proposals, linked incidents in the right cluster | 0.94, 0, 1.00 |
| Sprint memory: flagged history precision / recall | 0.70 / 0.78 |
| Change checks: verdict, the incident that proves the rule | 4/4, 2/2 |
| Insights: yearly pattern, top problem, mixed problems | right, right, 0 |

## Project layout

```
src/core/       matching engine, evidence pack, triage, decisions (revisit), problems, planning, change rules,
                insights (pure TypeScript, shared with the eval)
src/store/      Forge SQL index, settings, audit log
src/ingest/     Jira/Confluence clients, indexer and crawls
src/services/   use cases: analysis, triage cases, LLM (capped), badge, related history
src/actions/    Rovo/MCP action handlers
src/resolvers/  issue panel, triage board and admin page resolvers
src/frontend/   UI Kit issue panel, badge, triage board, admin page, Ask Foretold button
src/agent/      Rovo agent prompt
src/skills/     Rovo skill "check-history"
seed/           demo world, corpus, settings, ground truth
scripts/        seed push script
eval/           offline evaluation (matching, and the features built on it) and the CI score check
.github/        CI: checks on every PR, deploy from main
```

## License

MIT, see [LICENSE](LICENSE). Third-party packages, including the Atlassian Forge SDK under the Atlassian Developer Terms, are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
