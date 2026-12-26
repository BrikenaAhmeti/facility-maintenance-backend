# System design

## Problem and objectives

Repair requests can lose their location, priority or owner as they move between residents,
property managers and technicians. The system gives each repair a ticket and a history. The
goals are to record the affected place, put the repair with the team that can do it, and let the
resident or client admin confirm the outcome.

A self-managed client uses its own technicians. A managed client uses the platform team during
its plan's service hours. The service checks plan coverage and tenant access before it accepts a
report.

| Actor               | Work in the system                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Platform admin      | Reviews exceptions, manages plans and clients, and reads platform activity                                 |
| Dispatcher          | Manages the platform rota and assigns managed repairs                                                      |
| Platform technician | Claims eligible platform work, records progress and completes repairs                                      |
| Client admin        | Maintains the property layout, manages users and reviews repairs and billing                               |
| Client user         | Reports a covered problem and follows the repairs they can access                                          |
| Client technician   | Works on the client's own tickets. A granted supervisor can also schedule and assign the self-managed team |

## Functional requirements

| Requirement                                  | Acceptance check                                                                                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign a user in and restore a browser session | Login returns an access token and a secure refresh cookie. Refresh rotates the cookie. Inactive membership is denied.                                       |
| Record a registration or plan choice         | Identity accepts a valid application and binds checkout to its verified buyer and server quote.                                                             |
| Manage a property's places and assets        | A client admin can create, read and rename nodes. An active protected work order blocks archive.                                                            |
| Report a covered issue only once             | Reporting accepts an asset or a place with a category. Reusing the same idempotency key returns the original work order.                                    |
| Assign and track a repair                    | The owning team assigns an eligible technician. Acknowledgement, work and confirmation appear in the ticket history.                                        |
| Notify the right people                      | Notifications delivers to the relevant inbox or email address. Repeated deliveries do not add another inbox entry for that recipient and event.             |
| Show a scoped record of work                 | Work order lists, dashboards and exports use the caller's tenant and role. A resident sees only the records allowed by their membership and assigned units. |

## Data boundaries

```mermaid
flowchart TB
    Web["React browser app"] -->|"HTTPS REST"| Gate["Local HTTPS gateway"]
    Gate -->|"REST"| Identity
    Gate -->|"REST"| Property
    Gate -->|"REST"| Maintenance
    Gate -->|"REST and WebSocket"| Notification

    subgraph Account["Identity owns accounts and billing"]
        Identity["Identity API"] --> IDB[("PostgreSQL identity")]
    end
    subgraph Layout["Property owns layouts and assets"]
        Property["Property API"] --> PDB[("MongoDB property")]
    end
    subgraph Repairs["Maintenance owns tickets and schedules"]
        Maintenance["Maintenance API"] --> MDB[("PostgreSQL maintenance")]
        Maintenance --> Photos[("Private RustFS bucket")]
    end
    subgraph Delivery["Notifications owns deliveries and activity"]
        Notification["Notifications API"] --> NDB[("MongoDB notifications")]
        Notification -->|"SMTP"| Mailpit["Mailpit in local stacks"]
    end

    Identity <-->|"Access, plans and charges"| Events["RabbitMQ events exchange"]
    Property <-->|"Layout snapshots and ticket protection"| Events
    Maintenance <-->|"Projections and ticket events"| Events
    Events -->|"Delivery and audit events"| Notification
    Identity --- Redis[("Redis shared infrastructure")]
    Property --- Redis
    Maintenance --- Redis
    Notification --- Redis
```

The local PostgreSQL and MongoDB servers each host separate service databases. Services do their
own writes. Maintenance keeps local copies of the Identity and Property fields it needs to
route tickets. Property keeps the current ticket protection revision before it decides whether
a node and its descendants can be archived. Redis holds rate limits, cached reads, event
deduplication and inbox update signals.

## Workflows and inputs

- Registration supplies contact details, client type, mode, addresses and plan choices. Identity
  validates the email code and quote. It provisions access after settlement or follows the
  manual review path when terms need review. The payment adapter used locally is a simulator.
- Property receives named locations with addresses and paid site references. Child nodes can be
  floors, rooms, areas or units. An asset links to a catalog type and a node.
- A repair report includes an asset or place, title, description and priority. Maintenance checks
  its projections for membership, units, the paid site and coverage. Assignment uses the
  technician's current team, skill, city and shift. The assignee records progress and a summary.
  The reporter or owning client admin can confirm the work.
- RabbitMQ carries versioned snapshots, ticket events and audit events. Consumers use revision
  checks and event IDs to handle stale or repeated messages. Reports awaiting confirmation
  continue to protect their location. User updates can reach the inbox over `/ws`, while the
  browser fetches the inbox over REST.

## Validation and errors

The NestJS APIs transform supported fields, reject unknown fields and validate request DTOs
before executing commands. Protected routes verify RS256 bearer tokens and enforce role and
tenant scope against current access. The browser gets a secure, HttpOnly refresh cookie at
`/api/v1/auth`. Mobile clients receive a refresh token in the response body.

An HTTP error includes `statusCode`, `error`, `message`, `details`, `path`, `timestamp` and
`correlationId`. Domain errors can add a `code`. Use `x-correlation-id` to look up the request in
logs. Examples from the [HTTP contract report](../tests/reports/cluster.json) include a missing
token with 401, a wrong role with 403, a duplicate sibling node with
`409 NODE_NAME_IN_USE`, and an uncovered asset with `422 ITEM_NOT_COVERED`. A repeated
idempotency key for the same report is a successful replay of the original 201 response.

The broker retries temporary consumer failures. Invalid payloads go to the service's dead-letter
queue. A valid event can arrive more than once, so the owning service still enforces its database
and revision rules.

## Local quality goals

| Goal            | How to measure                                                                                                                                                                             | Evidence                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Security        | Return 401 without a token and deny writes from the wrong role. Limit login to five requests per IP per minute. Signed photo links expire after five minutes.                              | HTTP suite exercises 401 and 403. Compose smoke verifies that unsigned photo access returns 403. |
| Performance     | Keep p95 under 100 ms with zero failed requests in the documented two-user local workload.                                                                                                 | k6 recorded 201 requests per run, zero failures and p95 of 9.522 ms and 8.782 ms.                |
| Reliability     | A repeated idempotency key leaves one ticket and one creation record. Both ready Maintenance replicas receive traffic through the Service. A retry fixture completes after one redelivery. | HTTP and k6 observability reports record each check.                                             |
| Maintainability | Regenerate the four OpenAPI files from the controllers and pass lint, type checking, unit tests and the relevant smoke tests when contracts change.                                        | Package scripts and local delivery gates provide repeatable commands.                            |

These are local acceptance goals. The measured runs use one Docker host and a small seeded
dataset. Production latency, failover and external provider behavior have no measured results in
this submission.
