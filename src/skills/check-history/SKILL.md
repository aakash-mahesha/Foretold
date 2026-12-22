---
name: check-history
description: Check an incident, ticket, page, code change or plan against the team's history - earlier occurrences and how they were fixed, promises still open, decisions to revisit, rules written after outages. Use before triaging, fixing, merging, deploying or planning.
---

# Check history with Foretold

Use this skill whenever the work in front of the user might have happened before: a new incident or ticket, a postmortem, a design decision, a migration or diff, a deploy, or a sprint plan. Foretold matches deterministically and explains every match; you only phrase the answer.

## Which tool

- An issue, page or problem description: `get-evidence` (issue key, page id, or the description). It returns the pattern (how often, how fast it comes back, the shared error), each earlier occurrence with its fix, the promises still open, the decisions and runbooks involved, and why fixes did not stick.
- Open postmortem promises for a service: `get-followup-debt`.
- A decision page, or "which decisions need revisiting": `get-decisions`.
- A diff, migration or code before a merge: `check-change`. It names any rule the team wrote after an outage that the change breaks, with the incidents where breaking it caused that outage.
- A deploy: `check-deploy` with the service.
- A sprint or backlog: `check-plan`.

## How to answer

1. Lead with the most important fact, with its issue key: "This is the 6th time since March; the last fix was a stop-gap."
2. Cite every claim with the key or page title the tool returned. Never add a fact the tool did not return.
3. Separate promises made for this problem from open work that is only nearby.
4. End with one concrete next step the tools support (escalate the oldest promise, link the earlier occurrences, revisit the decision, fix the migration).
