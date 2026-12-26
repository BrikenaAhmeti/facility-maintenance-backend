# Maintenance API

`POST /api/v1/work-orders` requires an `Idempotency-Key` and accepts either an `itemId` or a
`nodeId` with a `category`. Location reports can use covered areas that have no items. Reporting
uses Identity's `ClientAccessSnapshot` and `ClientPlanSnapshot` and Property's `ItemSnapshot` and
`NodeSnapshot` events. Replay both services after upgrading them to versions that publish these
events.

`GET /api/v1/work-orders/shared` lists common-area reports at the member's active client sites.
Each entry includes the work order number, place, category and status. Existing reports with
unknown site or unit scope remain available through the regular work-order routes.

`GET /api/v1/work-orders` accepts `number`, `status`, `priority`, `category`, `city`, `siteRef`,
`clientId`,
`reporterId`, `assigneeId`, `assigneeIds`, `nodeId`, `search` and `mode`. Pass `assigneeIds` as
comma-separated IDs or repeat the query parameter. `number` matches one complete ticket number
within the caller's scope. It accepts lowercase letters and trims whitespace. Choose `day=YYYY-MM-DD`, `month=YYYY-MM`,
`year=YYYY` or a `from` and `to` range. These filters use the report's creation time.
Calendar dates use Europe/Tirane, including the full day for a date-only `to`. Timestamps with
explicit offsets also work in ranges.

Use `minElapsedMinutes` and `maxElapsedMinutes` to filter elapsed time. Time starts when the
report is created and ends at its latest completion or cancellation. Open and reopened work
orders use the current time. Lists include the site reference, city code and elapsed minutes.
They can be sorted with `sortBy` and `sortOrder` and paged with `page` and `pageSize`. The
default order is newest first. `GET /api/v1/work-orders/:id` includes the work order's history.

`GET /api/v1/dashboard/summary` and `GET /api/v1/dashboard/technicians` use the same filters
for platform and client admins. The work-order list and both dashboard routes default platform
admins to `mode=managed`. They can use `mode=self` or `mode=all`. Client admins see their own
organization's work orders.

The dashboard counts overdue and urgent orders among open work. Workload counts open assigned
orders. The first acknowledgement uses the earliest acknowledgement in the history. Completion
averages use the latest transition to done for orders currently done or confirmed. Technician
counts follow current assignments, and timing metrics follow the technician who took the action.
Dashboards cache responses in Redis for up to 30 seconds per user, role, organization and filter
set. Work-order changes and relevant projection updates invalidate results for the affected
client and for queries across clients.

Assignment takes `assigneeId` and cancellation requires a nonempty `reason`. Suggestions return
eligible technicians in order of open assignments. Redis scores refresh from current work orders
when suggestions are requested.

`GET /api/v1/work-orders/offers` lists up to 25 current offers the technician can claim.
`POST /api/v1/work-orders/:id/claim` assigns and acknowledges an offer in one transaction.
An offer that has already been taken returns 409. An unanswered urgent offer emits
`WorkOrderUrgentOfferEscalated` after ten minutes of paid service time per offer cycle.

`PATCH /api/v1/work-orders/:id/status` accepts `status: "en_route"` with `etaMinMinutes`,
`etaMaxMinutes` and `note`. `status: "done"` requires `workSummary`. The work-order history
includes those details. Reporting or reopening emits `WorkOrderOpened`. Marking work done or
cancelling emits `WorkOrderClosed`.

`GET /api/v1/work-orders/:id/messages` returns the private thread newest first with `page` and
`pageSize`. The reporter, owning client admins and current assignee can read and post messages.
`POST /api/v1/work-orders/:id/messages` takes plain `text` and a UUID `clientMessageId`. Retrying
the same message ID and text as the same sender returns the existing message. Reopening keeps the
thread. Time-log notes are stored separately.

Assigned technicians can add time at `POST /api/v1/work-orders/:id/logs` with `minutes` and `note`
and record parts at `POST /api/v1/work-orders/:id/parts` with `name`, `quantity` and `unitPrice`.
Minutes and quantity are positive integers. Unit prices support up to two decimal places.

Managed visits are reserved on claim or acknowledgement and also when an assigned technician
starts work directly. Each site uses its allowance for the Europe/Tirane calendar year.
Cancellation releases the reservation. Reopening keeps the same reservation, and confirmation
consumes it once. Each visit includes the first 60 minutes across all work on the ticket.

Platform admins can change the demo defaults at `PATCH /api/v1/work-orders/rates` using
`hourlyRateCents` or `extraVisitCents`. New reservations use the current rates. The initial
defaults are €30 per hour and €15 per extra visit.

After acceptance, platform staff can quote `minutes` and `parts` at
`POST /api/v1/work-orders/:id/estimate`. Each part has a `name`, `quantity` and
`unitPriceCents`. An extra visit starts with a pending estimate. The owning client admin reviews
the current revision at `POST /api/v1/work-orders/:id/estimate/decision` with `revision` and
`decision` set to `approve` or `reject`. `GET /api/v1/work-orders/:id/estimate` returns
the reservation, current estimate and final charges to authorized users.

Confirmation emits `WorkOrderChargesFinalized` v1 for approved billable work, using actual
managed time and parts. Self-team work is excluded. Existing entries are kept as recorded.
`WorkOrderSiteUsageChanged` v1 sends versioned visit totals and unresolved jobs for the site,
including work awaiting confirmation. A new plan snapshot also refreshes these totals.

`POST /api/v1/work-orders/:id/attachments` accepts multipart fields `file` and `kind`.
Assigned technicians can upload `before` and `after` images. The reporter and client admin can
upload `report` images. JPEG, PNG, GIF, WebP, AVIF and HEIC/HEIF files are limited to 5 MiB.
The work order detail includes logs, parts and attachments. Attachment responses include URLs
that expire after five minutes.

Uploads use a private bucket. Compose and Kind send uploads to `http://storage:9000` and sign
downloads for the public HTTPS origin. For deployments with an existing bucket, set `S3_ENDPOINT`,
`S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for Maintenance. Set
`S3_PUBLIC_ENDPOINT` if browsers reach the storage server at a different URL. `S3_REGION`
defaults to `us-east-1`. The keys need read, write and delete access to the `work-orders/` prefix.

See the [OpenAPI contract](openapi.json) for request and response schemas. Run
`npm run docs:openapi` to regenerate it locally from the controllers.
