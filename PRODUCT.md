# Road Runner

<!-- impeccable:product-schema 1 -->

## Platform

Web.

## Users

Order operators need to locate and inspect deliveries. Database administrators and developers need to understand record placement and check database availability. Project evaluators need to see the same behavior during demonstrations.

## Product purpose

Road Runner is the operations console for a distributed order system. The workspace gives operators one place to search orders and request text reports. The distributed system section explains the topology and provides space for verification and future coordination features.

## Operating context

Order operations use a single logical service across the central database and the odd- and even-ID fragments. Operators work with order numbers, customer IDs, rider IDs, and delivery dates. Database placement belongs in Node Status.

## Capabilities and constraints

The approved HTTP foundation exposes provisional GET routes for orders, reports, and health. They currently return HTTP 501. The interface reports availability from these responses. Writes, live health probes, concurrency, replication, and recovery await their backend integrations. The console uses semantic HTML, vanilla JavaScript, Tailwind CSS v4, and existing Express static delivery.

## Brand commitments

Keep the Road Runner name, the cobalt-and-amber geometric bird, and the restrained operational layout inherited from Road Runner Analytics. Use “Distributed order operations” as the descriptor. See [DESIGN.md](DESIGN.md) for the design system and reference provenance.
