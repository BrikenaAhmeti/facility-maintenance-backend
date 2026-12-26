# Facility Maintenance

A resident needs to report a repair at a specific place and know who is handling it. A client
admin needs to manage the property, decide what the plan covers, and verify the finished work.
Facility Maintenance keeps the report, assignment, and repair history together.

This repository contains the Maintenance API and the local stack. Identity manages accounts and
billing. Property manages places and assets. Notifications delivers mail and inbox updates. The
frontend gives each role a view of the same workflow.

## Start here

Use Git, Docker with Compose v2, OpenSSL, and Node 26.13.1 for the backend tools. The frontend
uses Node 22. For a full local setup, see [configuration and startup](docs/operations.md).

```sh
git clone --recurse-submodules https://github.com/BrikenaAhmeti/facility-maintenance-backend.git
cd facility-maintenance-backend
npm ci
node scripts/compose-smoke.mjs
```

The smoke test creates its own Compose project with temporary credentials and ports. It checks
the four APIs, Mailpit, a signed photo, and a repair through confirmation. It removes its test
containers and volumes when done. For an interactive run, prepare the local environment and TLS
files in the [startup guide](docs/operations.md), then open [domus.localhost](https://domus.localhost).

## Repositories

| Repository                                                                                   | Owns                                                          | Contract                                                                                         |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Maintenance                                                                                  | Work orders, messages, schedules, visit charges, reports      | [OpenAPI](docs/openapi.json)                                                                     |
| [Identity](https://github.com/BrikenaAhmeti/facility-maintenance-backend-identity)           | Accounts, organizations, plans, subscriptions and invoices    | [OpenAPI](backend/identity/docs/openapi.json)                                                    |
| [Property](https://github.com/BrikenaAhmeti/facility-maintenance-backend-property)           | Locations, coverage, catalog, assets and QR codes             | [OpenAPI](backend/property/docs/openapi.json)                                                    |
| [Notifications](https://github.com/BrikenaAhmeti/facility-maintenance-backend-notifications) | Email delivery, inbox, activity history and WebSocket updates | [OpenAPI](backend/notification/docs/openapi.json), [socket](backend/notification/docs/socket.md) |
| [Frontend](https://github.com/BrikenaAhmeti/facility-maintenance-frontend)                   | Role-based web views in English and Albanian                  | [Browser tests](frontend/e2e/README.md)                                                          |

## Guides

- [System design, requirements and error handling](docs/architecture.md)
- [Versions, Compose, Kind and test commands](docs/operations.md)
- [Maintenance API examples and filters](docs/work-orders.md)
- [Presentation and demo runbook](docs/demo.md)
- [Delivery verification and rollback](docs/delivery.md)
- [HTTP contract tests](tests/api/README.md) and [k6 results](tests/k6/README.md)
- [Local submission ZIP](docs/operations.md#submission-zip)
