=== chg-orders-index
kind: change
title: Add an index on orders for the order history page
date: 2026-12-15T10:20
planned: 2026-12-22T14:00
service: checkout-api
priority: Medium
reporter: frontend
status: todo
labels: [change-request, pg-main]
---
## What

Add a composite index on `orders (customer_id, created_at)` so the new order history page can list a shopper's orders by date. The query takes 2 to 4 seconds today for customers with many orders.

## How

Ships as a migration in the checkout-api deploy on Tuesday 22 December, 14:00 UTC:

```
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at DESC);
```

## Test plan

Ran on staging; the index builds in about 4 minutes and the order history query drops to 40 ms.

## Backout

`DROP INDEX orders_customer_created_idx;`

=== chg-checkout-scale
kind: change
title: Raise checkout-api autoscaling limit to 12 pods for the Boxing Day sale
date: 2026-12-16T09:40
planned: 2026-12-24T18:00
service: checkout-api
priority: High
reporter: em
status: todo
labels: [change-request, sale, capacity]
---
## What

Raise the checkout-api HorizontalPodAutoscaler maximum from 8 to 12 replicas for the Boxing Day sale (26 to 28 December), then set it back.

## Why

Marketing expects traffic about 5x a normal Saturday. On Black Friday checkout-api sat at 8 pods with CPU above 80% for most of the evening.

## How

```
kubectl -n checkout patch hpa checkout-api -p '{"spec":{"maxReplicas":12}}'
```

Planned 24 December 18:00 UTC. Revert on 29 December with `maxReplicas: 8`.

## Backout

Patch `maxReplicas` back to 8.

=== chg-catalog-flush
kind: change
title: Clear the catalog cache after the January price import
date: 2026-12-17T15:05
planned: 2027-01-02T06:00
service: catalog-api
priority: Medium
reporter: catalog
status: todo
labels: [change-request, redis-shared, cache]
---
## What

The January sale prices are imported overnight on 1 to 2 January. Cached product pages would keep showing old prices for up to a day, so clear the catalog cache straight after the import finishes.

## How

On 2 January at 06:00 UTC, once the import job reports success:

```
redis-cli -h redis-shared -n 0 FLUSHDB
```

The catalog cache refills from Postgres within a few minutes.

## Test plan

Spot-check 20 products on the storefront for the new prices.

## Backout

None needed; the cache refills on its own.

=== chg-smtp-cert
kind: change
title: Renew the TLS certificate on the SMTP relay mx-relay-01
date: 2026-12-18T11:30
planned: 2027-01-05T09:00
service: notifications
priority: Medium
reporter: notif_new
status: todo
labels: [change-request, smtp-relay, certificate]
---
## What

Install a new TLS certificate on the outbound mail relay `mx-relay-01` ahead of the next expiry.

## How

1. Request a certificate for `mx-relay-01.fernway.internal` from the internal CA portal.
2. Copy the certificate and key to `/etc/postfix/tls/`.
3. `postfix reload`.
4. Send a test email: `npm run send-test -- --to oncall@fernway.shop`.

Planned 5 January 09:00 UTC, low-traffic window.

## Backout

Restore the previous certificate files and `postfix reload`.

=== chg-footer-text
kind: change
title: Update the storefront footer copyright year and returns link
date: 2026-12-18T14:10
planned: 2026-12-30T10:00
service: storefront-web
priority: Low
reporter: frontend
status: todo
labels: [change-request, content]
---
## What

Change the footer copyright to "© 2027 Fernway" and point the "Returns" link at the new returns page `/help/returns`.

## How

Text-only change in `storefront-web/src/components/Footer.tsx`, shipped with the normal storefront deploy on 30 December.

## Test plan

Visual check on the preview deploy.

## Backout

Revert the commit.

=== chg-items-index-safe
kind: change
title: Add an index on order_items for the weekly sales report
date: 2026-12-18T16:45
planned: 2027-01-06T23:30
service: checkout-api
priority: Low
reporter: platform
status: todo
labels: [change-request, pg-main]
---
## What

Add an index on `order_items (product_id)` so the weekly sales report stops scanning the whole table.

## How

Its own migration with the transaction disabled, run on 6 January at 23:30 UTC:

```
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY order_items_product_idx ON order_items (product_id);
```

## Test plan

Built on staging in 6 minutes with no blocked writes.

## Backout

`DROP INDEX CONCURRENTLY order_items_product_idx;`
