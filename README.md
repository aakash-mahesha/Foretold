# Déjà Vu

Déjà Vu is an Atlassian Forge app for Jira, Jira Service Management, Confluence and Rovo. It stops teams from fighting the same problem twice.

When an incident, a ticket or a page is created or changed, Déjà Vu relates it to the older items that matter and says why:

- **Repeats:** earlier incidents with the same cause, and how each one was fixed ("6th occurrence, coming back faster: 30 days after the last one").
- **Promises:** postmortem action items from those occurrences that are still open, with owner and age.
- **Why the fix did not stick:** same-day workarounds, a fix followed by the same failure, a promise still open while the problem came back.
- **Read first:** design decisions, RFCs, runbooks and postmortems on the same mechanism, even a year old.
- **Who to ask:** the people who handled the earlier occurrences or own the open promises.

Matching is deterministic and explained: every result lists the reason (the same error line, shared technical terms, a link the team made, the decision it cites). AI is used only to *write* from that evidence (the triage brief, the fix-ticket draft, the Rovo answer), never to decide what matches.

## What is in the app

| Surface | What it does |
|---|---|
| Jira issue panel | Repeat banner, **Triage** (AI brief, who to ask, expert answer buttons, fix-ticket draft), open promises with **Escalate**, past occurrences with **Link past occurrences**, postmortems, read-first documents, **Ask Déjà Vu** (opens Rovo with a ready question), **Re-check** |
| Issue badge ("History") | A tag on incidents and promises, such as "Seen 4 times before" or "Promised, 9 months late"; the flyout lists what it counted. Silent on other tickets |
| Triage board (Apps → Déjà Vu triage) | Every triage case the viewer can open: state, who was asked, who answered, owner, open promises, and an estimate of meeting hours saved (its assumption is shown) |
| Rovo agent "Déjà Vu" | Explains a problem's history: the pattern, why fixes did not stick, what to do now. Read actions: `get-evidence`, `find-related`, `get-followup-debt`, `get-triage`. Two-step write actions (preview first, act only after the user confirms): `link-related`, `escalate-action-item`, `respond-to-triage` |
| Rovo MCP | `get-evidence`, `find-related` and `get-followup-debt` as tools for external MCP clients (Preview; an admin must enable it under Connected apps) |
| Admin page | Index status, **Index everything** / **Index recent changes**, settings, issue badge switch, AI usage against the monthly cap, audit log |

## How it runs (and what it costs)

- **On create or change only.** Issue and page events re-index one item. An unchanged item stops after one small read (a fingerprint). When an issue changed, Déjà Vu analyses it, stores the result with its triage brief, and opens a triage case if it has history. Opening the panel only *reads* that stored analysis: no new match, no database query, no AI call. There is no scheduled sweep and no crawl on install; full crawls run only when an admin starts one.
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

## Install and run

Needs the Forge CLI and Node.js 22 or later.

```bash
npm install
forge deploy -e <your-environment>
forge install -e <your-environment> --site <your-site>.atlassian.net --product jira
forge install -e <your-environment> --site <your-site>.atlassian.net --product confluence
```

Then, in Jira, go to **⚙ Settings → Apps → Déjà Vu**:
1. Choose what to index, or click **Use demo settings** for the seeded demo site.
2. Click **Index everything**.
3. Open an incident and the **Déjà Vu** panel from the issue's **Apps** button.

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

## Project layout

```
src/core/       matching engine, evidence pack, triage contract and templates (pure TypeScript, shared with the eval)
src/store/      Forge SQL index, settings, audit log
src/ingest/     Jira/Confluence clients, indexer and crawls
src/services/   use cases: analysis, triage cases, LLM (capped), badge, related history
src/actions/    Rovo/MCP action handlers
src/resolvers/  issue panel, triage board and admin page resolvers
src/frontend/   UI Kit issue panel, badge, triage board, admin page, Ask Déjà Vu button
src/agent/      Rovo agent prompt
seed/           demo world, corpus, settings, ground truth
scripts/        seed push script
eval/           offline evaluation and the CI score check
.github/        CI: checks on every PR, deploy from main
```

## License

MIT, see [LICENSE](LICENSE). Third-party packages, including the Atlassian Forge SDK under the Atlassian Developer Terms, are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
