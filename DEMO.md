# Foretold demo script

The seeded demo site (Fernway, a fictional online plant shop) tells one story: checkout keeps failing for the same reason, and everyone keeps treating it as new. Each step below shows what Foretold does for one role. All data is seeded demo data.

Before the demo: run **Index everything** once (Apps → Foretold admin), and remove test items labelled `deja-vu-live-test`.

## 1. Developer on call: "has this happened before?"

Open **OPS-51** (checkout stuck on "Placing your order").

- The **History** badge says it was seen before; the Foretold panel says **5th occurrence**, with a chart of the days between occurrences (the gaps shrink: it comes back faster).
- **Past occurrences and how they were fixed**: each fix, from the team's own words. Three were stop-gaps.
- **Ask Foretold** opens Rovo with the question ready: the answer explains the pattern, why the fixes did not stick (the PgBouncer promise FERN-24 has been open 221 days while it came back 4 times), and what to do now.
- Before merging a migration, the developer asks Rovo (or calls the MCP tool `check-change` from the IDE) with the diff `CREATE INDEX orders_customer_created_idx ON orders (...)`: *"breaks a rule your team wrote after an outage: CREATE INDEX CONCURRENTLY (migration guide; broken before in OPS-15)"*.

## 2. Project lead: triage without a meeting, then fix the cause

Still on the incident:

- **Triage**: the AI brief (capped Forge LLM, with a free template fallback) and who to ask, from who fixed it before. The expert answers **Same problem, I'll take it**; the fix ticket is drafted, reusing the open promise instead of creating a duplicate.
- **Problem management**: "This is occurrence 5: time for a Problem record". **Create Problem and link 5 incidents** creates the JSM Problem as the lead, with the incidents, fixes, open promises and ADR-003 in its description.
- Resolving the incident: the workflow validator asks for a linked follow-up first; the post function comments the open promises and the drafted follow-up.
- A new post-incident review starts with the history already written in it, including the questions to ask ("Why is FERN-24 still open after 221 days?").

## 3. Product / project manager: plan with the history in view

- On the FERN backlog, **… → Foretold: before you start**: the gift-card epic builds on **ADR-005, which needs revisiting** (3 double-charge incidents since it was written); the new index story touches what broke in **OPS-15**; a chart counts the planned items per kind of risk.
- Open **ADR-003** in Confluence: the banner says *Revisit this decision: 6 incidents since it was written match its stated risk*, and the condition *checkout-api needs more than 8 pods* is met, quoting OPS-23: *HPA scales checkout-api from 6 to 12 pods*. **Show details** has the per-quarter chart.
- **Apps → Foretold → Insights → Planning**: open promises by owner (all overdue), how old they are, decisions to revisit. **This time last year**: the certificate expiry that comes back every November.

## 4. Customer-facing (support, sales, account managers)

- An agent clicks **Show on customer portal as a known issue** on the incident. Customers opening a request on the portal see *Known issues right now*: the title, the workaround and how many people reported it, so they do not raise another request. Each new report of the same problem is counted.
- **Insights → Customer-facing**: incidents per service in the last 90 days, known issues on the portal, and for each repeat a plain sentence: seen 6 times, a permanent fix is promised and not finished yet (FERN-24). Honest answers to "has this happened before, and is it fixed?".

## 5. Management

**Insights → Leadership**:

- **40%** of the last 12 months' incidents were repeats; repeats caused **69 of 159 hours** of impact.
- Incidents per month, first time vs repeat (stacked chart).
- The biggest repeat: checkout failures, 6 times since March and coming back faster, with the promised fix still open.
- Triage cases settled without a meeting, and the estimated hours saved (its assumption is shown).

The message: Foretold turns "we have seen this before" from a feeling into a number, a name and a next step, inside the tools the team already uses.
