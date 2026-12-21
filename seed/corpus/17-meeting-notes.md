=== sec-meetings
kind: section
title: Meeting notes
date: 2025-11-03T09:30
author: em
---
Notes from team syncs and weekly meetings. Action items are tracked as tasks on each page.

=== mtg-checkout-1118
kind: page
parent: sec-meetings
title: 2026-11-18 Checkout reliability sync
date: 2026-11-18T15:00
author: checkout
labels: [meeting-notes, checkout-api]
---
**Attendees:** Ada Isadora, Mitch Davis, Jennifer Evans, Alana Grant

## Discussion

- Black Friday is ten days out. Last sale we ran out of database connections again once checkout scaled past eight pods.
- Add-to-cart broke twice this year when the shared Redis filled up. Jennifer wants the baskets somewhere a cache problem cannot reach.
- Support asked for a simple view of checkout latency they can check before escalating.

## Action items

- [ ] Ada: get a connection pooler in front of the main Postgres before the sale, so pod count stops deciding how many connections we open
- [ ] Jennifer: give baskets their own Redis instance, so an eviction or a flush on the cache side can never take carts with it
- [ ] Mitch: write down in the checkout errors runbook what on-call should do when the DB pool is exhausted
- [ ] Alana: send the support team the link to the checkout latency dashboard

=== mtg-platform-1125
kind: page
parent: sec-meetings
title: 2026-11-25 Platform weekly
date: 2026-11-25T10:00
author: platform
labels: [meeting-notes, platform]
---
**Attendees:** Jennifer Evans, Mitch Davis, Emma Paris, Max Taylor

## Discussion

- The certificate on the mail relay expired last year with no warning. Nobody wants a repeat in November.
- The orders table locked again during a schema change in March. Reviews did not catch it.
- Staging still runs on the old node size and is slow for load tests.

## Action items

- [ ] Emma: make sure nothing can write to the catalog cache without an expiry
- [ ] Mitch: page us a month before any TLS certificate runs out
- [ ] Jennifer: block merges when a migration would lock a large table (index builds without CONCURRENTLY and the like)
- [ ] Jennifer: move the staging node pool to the new instance type before the load tests
- [ ] Max: delete the leftover dashboards and alerts that still point at the old order-worker name

=== mtg-orders-1209
kind: page
parent: sec-meetings
title: 2026-12-09 Orders and notifications sync
date: 2026-12-09T14:00
author: orders
labels: [meeting-notes, order-pipeline, notifications]
---
**Attendees:** Max Taylor, Cassi Owens, Ada Isadora, Alana Grant

## Discussion

- Consumer lag spiked during the Black Friday peak. The handler still waits on the shipping label provider inside the loop.
- Some customers got two order confirmation emails again.
- A PayRail retry created a second charge on one order; reconciliation caught it.

## Action items

- [ ] Max: take the shipping-label HTTP call out of the Kafka consumer loop so a slow provider cannot trigger rebalances
- [ ] Cassi: stop customers receiving the order confirmation email twice
- [ ] Ada: ignore any PayRail webhook whose event id we have already processed
- [ ] Max: write a handover page for the returns flow before the holidays
- [x] Alana: confirm Cassi is on the notifications on-call rota from December
