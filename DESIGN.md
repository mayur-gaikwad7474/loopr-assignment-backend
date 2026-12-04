# Export platform: design

How Loopr can let every customer export inspection data their own way (different data, format, destination and timing) from one shared platform, without a customer-specific version of the application. This document covers the whole platform and all three scenarios. The code in this repository builds one of them, images in object storage, end to end.

## Where each requirement is answered

| Requirement | Section |
|---|---|
| D1 Components and data flow | [2](#2-components-and-data-flow) |
| D2 Where customer behaviour lives; how it is defined, managed and executed | [3](#3-customer-specific-behaviour) |
| D3 When a core change is still necessary | [3.3](#33-when-the-core-must-change) |
| D4 All three scenarios | [4](#4-the-three-scenarios) |
| D5 Lifecycle of one export, with a failure | [5](#5-lifecycle-of-one-export-with-failures) |
| D6 Large datasets, long runs, scaling | [7](#7-large-datasets-and-scaling) |
| D7, I7 Failures and guarantees | [6](#6-failures-and-guarantees) |
| D8 Security | [8](#8-security) |
| D9 Operations, cost, load, one tenant's impact on others | [9](#9-operations-cost-and-fairness) |
| D10 Adding export capabilities over time | [3.4](#34-adding-capabilities-over-time) |
| D11 Assumptions, risks, trade-offs | [11](#11-assumptions-risks-and-trade-offs) |
| C1 to C6 Changing an existing export | [10](#10-changing-an-existing-export) |
| I10 Implemented, simulated, proposed | [12](#12-implemented-simulated-proposed) |

---

## 1. The core idea

Every export, whatever the customer asks for, is the same thing: **a cursor moving over an ordered, tenant-scoped stream of inspection records, pushed through one fixed pipeline.**

```
trigger -> select -> transform -> encode -> deliver
```

The scenarios differ only in what is plugged into each stage.

| Stage | Images to object storage | Hourly CSV report | Events to an ERP |
|---|---|---|---|
| Trigger | On demand, or a backfill | Schedule (every hour) | Continuous |
| Select | Which records, which images | Which records, which fields | Which events |
| Transform | Naming template for the object key | Field formatting | Payload mapping |
| Encode | Raw bytes | CSV | JSON |
| Deliver | Object storage | File drop (bucket, SFTP, share) | Rate-limited HTTP |

Three properties make this work:

1. **Customer differences are data.** A customer's export is a configuration document read by the shared engine. The engine has no branch for any tenant.
2. **Every run has a precise scope.** A run notes the tenant's highest record sequence number when it starts, and covers exactly the records up to it. "What did this run export?" always has an exact answer, even while new data keeps arriving.
3. **Progress lives in a ledger, not in memory.** Each unit of work (one image, or one chunk of rows or events) has a row recording its outcome. A crash loses nothing that was recorded, and repeating unrecorded work is made harmless.

---

## 2. Components and data flow

```
 CONTROL PLANE
   Export API ----------> Definition store    immutable config versions, per tenant
     validate, preview    Connection store    destination settings + secret references
   Scheduler -----------> creates runs: on demand, on a schedule, or continuously

 DATA PLANE
   Planner ----> Job queue ----> Workers ----> Destination connectors ----> customer system
   freezes the   chunks of the   select, transform,   object storage, file drop,
   scope, fills  ledger, leased  encode, deliver      HTTP (rate limited)
   the ledger    to workers          |
                                     +--> Image resolver   (old and new storage behind one call)
                                     +--> Run ledger       (outcome of every unit of work)
                                     +--> Metrics, logs, alerts
```

| Component | Responsibility |
|---|---|
| Export API | Saves configurations as new versions after validating them, previews them, starts and resumes runs, reports progress. Takes the tenant from authentication. |
| Definition store | One document per configuration version. Never updated. |
| Connection store | Where a tenant's destinations are and how to reach them. Holds a reference to a secret, never the secret. |
| Scheduler | Creates runs: on request, every hour, or as a continuous run. Never starts a run of an export while the previous one is active. Also picks up runs whose lease expired. |
| Planner | Freezes the run's scope, pages through matching records, and writes one ledger entry per unit of work with its precomputed destination key. |
| Job queue and workers | Workers take chunks of pending ledger entries under a lease, do the work, and record each outcome. The queue is a collection in the same database. |
| Image resolver | One question, "give me the bytes of this image", answered for every storage layout Loopr has used. |
| Destination connectors | One small interface per destination type: "is this already there?" and "store this". |
| Run ledger | The single source of truth for progress and counts. The manifest and the status API are read from it. |

**Data flow for one run.** The API validates and stores a configuration version. Starting a run copies that version into the run and notes the frozen line. The planner turns records into ledger entries. Workers turn ledger entries into delivered objects, rows or requests, and tick each entry. When nothing is pending, the run writes a manifest (or the equivalent completion marker) and sets its final status.

**Data model.**

| Collection | Holds |
|---|---|
| `inspectionRecords` | The canonical record: tenant, workspace, session, `seq`, result, defect type, serial number, metadata, image references |
| `exportDefinitions` | Configuration versions: `(tenantId, name, version)` is unique |
| `connections` | Destination type, settings, secret reference |
| `exportRuns` | One per run: pinned config copy, status, frozen line, planning position, lease, pause reason, last error |
| `exportItems` | The ledger: one row per unit of work with destination key, status, attempts, checksum, size, reason. For images a unit is one image of one record: `(runId, recordId, imageId)` is unique, and so is `(runId, destKey)` |

Configurations refer to the canonical record (placeholders such as `record.serialNumber`), never to database collections or internal field names, so an internal schema change does not break a customer's export.

---

## 3. Customer-specific behaviour

### 3.1 The ladder

Customer-specific behaviour sits on a three-step ladder. A step is used only when the one before it is not enough.

| Step | What it is | Who changes it | Cost of a mistake |
|---|---|---|---|
| 1. Declarative configuration | Source filters, selection, naming template, field list, schedule, destination, failure policy | The customer, through the API or UI | Bounded: validated before it can run |
| 2. Constrained expressions | A small sandboxed language for formatting and payload mapping: no I/O, no loops, bounded cost | The customer, or Loopr's solution engineers | Bounded: evaluated in a sandbox with limits |
| 3. Core plugins | A new destination type, file format, authentication scheme or source field | Loopr engineers; reviewed, tested, shipped to every tenant | Normal software risk, behind review |

Step 1 covers most requests. The prototype implements it for images: a key template with a fixed list of placeholders (`{session.name}`, `{record.serialNumber}`, `{record.inspectedAt:yyyyMMdd}`, `{image.id}` and so on), selection by result, defect type and image kind, and a choice between skipping or failing on a missing image. Two sample configurations produce two different folder trees from the same data with no code change.

Customer code never runs inside the engine. It would make the platform unsafe (it could read other tenants' data), unsupportable (every upgrade could break it) and unpredictable in cost.

### 3.2 Defined, managed, executed

- **Defined** as a JSON configuration document, with expressions where step 2 is needed. The tenant is not part of it.
- **Managed** through the Export API:
  - validated on save, returning every error at once;
  - previewed with a dry run that shows the keys or rows a sample would produce;
  - stored as immutable versions, so an edit is always a new version;
  - recorded in an audit log;
  - disabled without being deleted.
- **Executed** by the shared engine: a run pins one version, inside the tenant's quotas, with expressions evaluated in a sandbox.

### 3.3 When the core must change

A core change is necessary when a request needs something the platform cannot yet *reach or produce*, rather than a different *combination* of what it already has:

- a new destination type (Azure Blob, SFTP, a specific ERP's API);
- a new file format (Parquet, XML) or encoding (compression, encryption);
- a new authentication scheme (OAuth client credentials, mutual TLS);
- a new source field in the canonical record, such as a new kind of model output;
- a new kind of trigger, such as an event-driven export;
- a behaviour that needs state across records, such as deduplication or aggregation.

Each of these becomes a plugin available to every tenant, never a branch for one. If a request fits neither configuration, expressions nor a reusable plugin, the answer is to export a standard format and let the customer transform it on their side.

### 3.4 Adding capabilities over time

The extension points are narrow interfaces, so adding a capability touches one place.

| Capability | What is added | What does not change |
|---|---|---|
| A destination type | One class implementing `stat(key)` and `put(key, stream)` (for files) or `send(payload, idempotencyKey)` (for APIs), registered by its type name | Engine, ledger, retries, API |
| An image storage layout | One store for a new reference `scheme`, registered in the resolver | Engine, configurations |
| A file format | One encoder from rows to bytes | Selection, delivery, scheduling |
| A placeholder or field | One entry in the canonical record and the allowed list | Existing configurations |
| A scenario | A trigger mode plus a ledger granularity (per item or per chunk) | Planner, lease, retry, pause, manifest |

In the prototype, the destination registry is a map from connection type to a factory (`src/services/destinations/destinationRegistry.service.ts`), and the resolver chooses a store by `ref.scheme` (`src/services/storage/imageResolver.service.ts`). Adding S3 means writing one class and adding one line. Validation refuses a connection whose type is not registered.

New capabilities are released behind the same versioning as configurations: an existing configuration never starts using a new behaviour unless a new version asks for it.

---

## 4. The three scenarios

All three share the planner, the ledger, leases, retries, pausing and versioning. What differs is the trigger, the size of a unit of work, and how a repeated delivery is made harmless.

| | Images | Hourly CSV | ERP events |
|---|---|---|---|
| Unit of work in the ledger | One image | One file (one window) | One chunk of events, with a per-event exception list |
| Scope of a run | Records with `seq` up to the frozen line | Records with `seq` after the last exported line, up to the line frozen now | Open-ended: a continuous cursor over record versions |
| Repeat made harmless by | Deterministic key, check before upload | Deterministic file name, temporary name then rename | Idempotency key per event |
| Main pressure | Volume (millions of files) | Punctuality, no gaps or repeats | The ERP's rate limit |

### 4.1 Images in object storage (built)

Triggered on demand or as a backfill. The planner lists every matching image into the ledger with its rendered key. Workers copy each one: look at the destination first, upload only if the object is absent or has a different checksum, then tick the ledger row. Bytes are streamed and never held in memory. The manifest is written last, listing every delivered object with its checksum and every skipped image with its reason. A consumer that sees the manifest knows the set is complete.

In production, objects are copied storage-to-storage when both sides allow it, so the bytes never pass through Loopr's workers. Later runs can be incremental: they start after the previous run's frozen line, from a position saved per export.

### 4.2 Scheduled CSV reports

The scheduler creates a run every hour. Its window is "after the last exported `seq`, up to the line frozen now". Consecutive windows touch exactly, so there are no gaps and no repeated rows, even if a run starts late.

- **One run at a time per export.** If a run is still active when the next one is due, the next waits and then covers a larger window. Schedule lag is a metric with an alert.
- **Safe writes.** The file is named by its window (for example `quality_000120001-000123456.csv`, or by hour if the customer prefers) and written under a temporary name, then renamed. A retry replaces the same file; a reader never sees half a file.
- **Late corrections.** An inspector may override an AI result after it was reported (assumption A2). An override creates a new record version with a new `seq`, so it appears in a later file as an update, with a `version` column. Customers who need "one file per clock hour" get windows by `inspectedAt` with a short lateness cutoff, which trades a small delay for files that match their mental model.
- **Ledger.** One row per file, not per record. Rows are cheap to regenerate; a run that dies rewrites its one file.

### 4.3 Events to an ERP

A continuous run reads new record versions in `seq` order, maps each to the ERP's payload with an expression, and sends it.

- **Rate limit.** One dispatcher per connection holds a lease on that connection, so the limiter is local and exact: a token bucket at the rate agreed with the customer. On `429` or `503` it honours `Retry-After` and slows down. After repeated failures it pauses the connection, as image runs pause on a dead bucket, instead of failing every event.
- **No duplicates on retry.** Each request carries an idempotency key, `<recordId>:<version>`. If the ERP does not support idempotency keys, we can only promise at-least-once, and we say so; where the ERP allows it, we look up before sending.
- **Ordering.** Events for one record are sent in order (an update never overtakes the create). Different records may go in parallel, partitioned by record ID.
- **Poison events.** An event the ERP keeps rejecting with a permanent error (a `400` for a bad value) goes to a dead-letter list for review. It does not block the events behind it.
- **Ledger.** Per chunk of events with a list of exceptions, since one row per event would cost more than the event itself.

---

## 5. Lifecycle of one export, with failures

This is the run the prototype performs in its tests, with sample configuration A for tenant `acme`: failed inspections, annotated images only, filed by session.

```
 planning ----> delivering ----> succeeded
                   |   |   \---> completed_with_errors   some images skipped or failed
                   |   |    \--> failed                  strict config + missing image, or key collision
                   |   +-------> paused                  destination unavailable
                   |
   resume: paused -> delivering;  completed_with_errors -> delivering (failed items only)
   a crashed run stays in planning or delivering with an expired lease; resume continues it
```

1. **Save.** The customer posts the configuration. It is checked for shape, for template safety, and against the database: are these workspaces and this connection really `acme`'s? It is stored as version 1. A second save, even an identical one, would be version 2.
2. **Start.** A run is created with a copy of version 1 and the frozen line: `acme`'s highest `seq`, 40. The API takes the run's lease and answers `202` with the run ID. The work continues in the background.
3. **Plan.** The planner pages through records with `seq` 1 to 40 in `ws-plant-1`, in `seq` order. It selects failed inspections and their annotated images, renders each key (for example `inspections/S-101/SN-1004_annotated_img-0004-ann.jpg`), and writes six ledger rows. After each page it saves its position and renews the lease. A record that arrives now gets `seq` 41 and belongs to the next run.
4. **Deliver, with three failures.** (Shown one image at a time for clarity; the run actually has up to `concurrency` images in flight, four by default.)
   - `img-0004-ann` is copied: the destination does not have it, so it is streamed to a temporary name, renamed, and the row is ticked with its checksum.
   - `img-0008-ann` has a reference but no file. That is permanent, so the row is marked `skipped` with reason `image_not_found` and the run moves on. (With `"onMissingImage": "fail"` the run would stop as `failed` instead.)
   - `img-0012-ann` times out twice at the image store. That is temporary, so it is retried after 150 ms and 300 ms (exponential backoff with jitter) and delivered on the third attempt; the row records `attempts: 3`.
   - `img-0016-ann` is uploaded, and **the process dies before the row is ticked.** Its lease stops being renewed. The status API now reports the run as `stalled`.
5. **Resume.** Once the lease has expired, another runner takes it with one atomic update. A second runner trying at the same moment is refused (`409`). The new runner reads the ledger: three rows are still pending. For `img-0016-ann` it asks the destination first, finds the object with the same checksum, and ticks the row with `reused: true`, uploading nothing. The other two are copied.
6. **Finalize.** With nothing pending, the run writes `inspections/_manifests/<runId>.json`, listing five delivered objects with checksums and one skipped image with its reason, then sets the status `completed_with_errors`. The result is identical to a run that never crashed: same files, same manifest lists, each image uploaded once.

If the customer's bucket had gone down instead, the image being copied would have been tried three times with growing delays, and the run would then have paused, with no image marked failed. Resume would have continued it once the bucket was back.

---

## 6. Failures and guarantees

### 6.1 What the engine does on each failure

| Failure | Scope | Response |
|---|---|---|
| Invalid configuration | Before any run | Rejected on save with every error at once |
| Two images render to the same key | One run, found while planning | Run `failed` with the key and both images (ID and record) in `lastError`; nothing uploaded |
| A record names a session that does not exist, or lists one image ID twice | One run, found while planning | Run `failed` with the record named in `lastError`; nothing uploaded |
| Image can never be delivered: its reference points to nothing or is in an unknown format, or the destination cannot store its key (a name too long, a file in its way) | One item, permanent | Item `skipped` with a reason (`image_not_found`, `unsupported_reference`, `key_rejected`, `key_outside_root`); run continues. With `"onMissingImage": "fail"`, run `failed`, naming the image |
| Image storage error or timeout | One item, temporary | Retried with exponential backoff and jitter up to `maxAttempts`, then item `failed`; a resume retries it |
| Destination unavailable | The whole destination | The same image is tried again after a growing delay. If three tries in a row fail, the item stays `pending` with attempts unchanged and the run is `paused` with a reason |
| Destination fails for a moment, then works | Short hiccup | The image is retried after a short delay and delivered; no pause, even when several uploads fail at the same moment |
| An unexpected error on one image | One item | Item `failed` with a neutral note; the cause goes to the server log; run continues |
| An unexpected error in the run itself, such as the database being unreachable | Whole run | A neutral note is written to `lastError` and the lease is released, so the run shows as `stalled` with a reason and can be resumed at once |
| A retry delay longer than the lease | One run | The lease is renewed before and during every wait, so a waiting run never looks dead |
| Manifest cannot be written | End of run | Run `paused`; resume writes the manifest |
| Process dies | Whole run | Lease expires; resume continues from the ledger |
| Process dies between upload and ledger write | One item | Next runner finds the object with the same checksum and ticks the row without uploading |
| Two runners on one run | Race | Atomic lease: the second is refused (`409`) |
| A runner stalls and its lease is taken over | Race | The stalled runner stops with `LeaseLostError` at its next checkpoint |

### 6.2 What the design guarantees

Each guarantee holds in the prototype and is proven by a named automated test.

| # | Guarantee | Proven by |
|---|---|---|
| G1 | **Complete accounting.** Every selected image within the run's scope ends `delivered`, `skipped` with a reason, or `failed` with an error, and the manifest lists all of them. Two images that share an image ID are both accounted for, or the run fails while planning. | `deliver.test.ts` › "gives every item the outcome in appendix L", "writes a manifest that matches appendix I"; `hardening.test.ts` › "in two records, both are exported when their keys differ", "twice in one record, the run fails while planning and names the record" |
| G2 | **No duplicate objects.** A retry or resume writes the same key, so the destination never holds two copies of an image. | `crashResume.test.ts` › "the ledger and destination files equal an uninterrupted run"; `destination.test.ts` › "writing the same key twice leaves one file, with the second content" |
| G3 | **Progress survives a crash.** Recorded work is never redone; the in-doubt item is detected, not uploaded again. | `crashResume.test.ts` › "uploads every image exactly once across both runners", "the in-doubt image is delivered with reused: true" |
| G4 | **The result does not depend on crashes.** A crashed and resumed run equals an uninterrupted one, during planning or delivery. | `crashResume.test.ts` › "the manifest lists equal those of an uninterrupted run", "resumes from the saved position; the ledger and files equal an uninterrupted run" |
| G5 | **Stable scope.** A record that arrives after the run starts is not in that run. | `plan.test.ts` › "a record inserted after startRun is not planned; the next run gets it (fix.md test 7)" |
| G6 | **No partial files.** A reader never sees a half-written object under its final key. | `destination.test.ts` › "a source that fails halfway leaves no file under the key and no temporary file", "while a write is in progress, nothing is visible under the final key" |
| G7 | **One runner per run.** | `lease.test.ts` › "when many runners race for a free run, exactly one wins", "throws LeaseHeldError while another runner holds a live lease, and changes nothing (fix.md test 9)" |
| G8 | **A destination outage fails no item, and a short one does not pause the run.** | `failures.test.ts` › "pauses after 3 failures in a row, fails no item and counts no attempt; resumes to succeeded (fix.md test 6)"; `hardening.test.ts` › "three uploads failing at the same moment are retried after a delay; the run is not paused" |
| G9 | **A temporary failure is retried; a permanent one is not.** | `failures.test.ts` › "an image unavailable twice, then available, is delivered with attempts 3 after two growing delays (fix.md test 4)", "a missing image is not retried" |
| G10 | **A run never changes once started.** It uses its own copy of the configuration. | `versions.test.ts` › "a run started on version 1 and executed after version 2 was saved uses version 1's naming"; `isolation.test.ts` › "editing the definition document in place does not change a started run" |
| G11 | **Tenant isolation.** A configuration cannot name, select or write to another tenant's workspaces, records or connections. | `validation.test.ts` › "acme cannot name a workspace of globex", "acme cannot name a connection of globex"; `isolation.test.ts` › "an acme config naming globex's workspace and connection plans nothing from globex and writes nothing to its bucket" |
| G12 | **No key escapes its folder.** Template values cannot add `../` or `/`. | `keyTemplate.test.ts` › the `cleanValue` and `renderKey` cases; `destination.test.ts` › "keys that try to leave the root raise KeyOutsideRootError" |
| G13 | **A repeated export uploads nothing.** | `deliver.test.ts` › "a second run uploads nothing: every item is delivered with reused: true (fix.md test 11)" |
| G14 | **One bad image never stops or pauses the run.** An image the engine cannot read, cannot name at the destination, or trips over unexpectedly is recorded, and the others are delivered. | `hardening.test.ts` › "a segment longer than the file system allows skips that image; the run is not paused", "an image reference in an unknown format is skipped; the other images are delivered", "an unexpected error on one image fails that image only, and keeps its details out of the ledger" |
| G15 | **A run that stops always says why.** A planning problem fails the run with the record named; an unexpected error leaves a note and frees the lease. | `hardening.test.ts` › "a record naming a session that does not exist fails the run with the reason", "an unexpected error while planning is recorded on the run and the lease is released" |
| G16 | **A waiting run keeps its lease.** A retry delay longer than the lease cannot make a healthy run look dead or let another runner take it. | `hardening.test.ts` › "the lease stays live while the runner waits, so nobody else can take the run" |
| G17 | **No server detail reaches the tenant.** Error texts in the ledger, the API and the manifest carry an error code, never a server path, a storage reference or a runner's host name. | `hardening.test.ts` › "an unreadable source image: the ledger and the manifest name no server path", "a destination that refuses writes: the pause reason names no server path", "items carry no storage reference and no tenant ID", "a 409 for a held lease does not name the runner that holds it" |

### 6.3 What the design does not guarantee

- **Exactly-once uploads.** Delivery is at-least-once, made harmless. If a process dies during or just after an upload, that one image can be uploaded again. The result is the same object. Exactly-once is impossible across a system we do not own.
- **A true database snapshot.** The frozen line is a sequence number assigned just before a record is inserted. A record whose number was taken before the line, but which was committed slightly after the run read it, can be missed by that run and by the next. Production fixes: a short safety delay before freezing, or a commit-ordered change stream.
- **Later corrections, within one run.** A record changed after planning is exported as the run saw it. Corrections reach the customer through a later run or a later report, as a new version.
- **Destination integrity afterwards.** If the customer deletes or edits a delivered object, we do not notice until a later run checks that key.
- **Duplicate-free ERP delivery without the ERP's help.** If the ERP ignores idempotency keys, a retried request can create a duplicate there.
- **Cheap verification of old images.** Old references carry no checksum, so checking an existing object reads the source image once.

---

## 7. Large datasets and scaling

A run can cover millions of images of a few megabytes each and take hours. Four rules keep that safe in the prototype, and they carry over to production unchanged:

1. **Memory never grows with the export.** Records are read in pages by `seq` (default 200), ledger rows in pages by `_id`, the manifest is streamed from a database cursor, and image bytes are streamed from source to destination.
2. **Pages by position, not by offset.** Paging by `seq > lastSeq` stays fast at any depth and cannot skip or repeat rows when data changes underneath. `skip` does both.
3. **Saved progress at every step.** The planning position after each page, each item's outcome as it finishes. A crash costs at most one page or the items in flight.
4. **Concurrency inside a run.** Each run copies up to `concurrency` images at once (1 to 16).

**From one process to many workers.** The prototype runs a run with one runner. Production splits the ledger into chunks of a few hundred items, each with its own lease, in a job queue in the same database:

- Workers claim a chunk with one atomic conditional update, renew its lease while working, and release it when done. A dead worker's chunk is picked up when its lease expires.
- The planner itself is chunked by `seq` range, so planning a large backfill runs in parallel too.
- **Fencing tokens.** Each lease carries a number that rises with every takeover, and every ledger write includes it in its filter. A worker that stalled past its lease, and then wakes up, cannot overwrite the new owner's progress. Object writes are already harmless to repeat; where a store supports conditional writes, they are used too.
- **Storage-to-storage copy.** When source and destination are in the same cloud, a server-side copy moves the bytes without passing them through our workers. This removes the main bandwidth limit.

**Rough numbers** for 100 million images of 3 MB (300 TB), as an estimate of order of magnitude:

| Item | Estimate |
|---|---|
| One worker streaming at ~50 MB/s | ~17 images/s, so about 70 days |
| 100 workers | about 17 hours, if source and destination can absorb ~5 GB/s |
| Storage-to-storage copy | limited by the providers' copy rate rather than our workers |
| Ledger at ~400 bytes per row plus indexes | ~50 to 60 GB while the run is active |

At that size the ledger switches to chunk granularity: one row per chunk with a short list of exceptions (skipped or failed items), instead of one row per image. Finished ledgers are compacted into the manifest and removed after a retention period.

**Keeping the live product fast.** Exports read records from a secondary database node, and bulk runs (backfills) have a lower priority and a lower concurrency cap than scheduled ones.

**Why the queue is in the database.** Single-document atomic updates are enough for leases and claims, and one less system matters for on-premises and air-gapped deployments. When throughput outgrows it, the queue moves to a dedicated broker behind the same claim-and-lease interface.

---

## 8. Security

- **Tenant scope from authentication.** The tenant comes from the authenticated request, never from the configuration. A configuration has no field that could name a tenant; an unknown field such as `tenantId` is rejected. In the prototype the tenant is taken from the URL, which stands in for a verified token; the middleware is the only place that changes.
- **Every query is scoped.** Every data-access function takes the tenant ID and filters by it, including lookups by a globally unique ID. A request for another tenant's run answers `404`, exactly as for a run that does not exist.
- **References are checked on save.** Every workspace, session and connection named in a configuration must belong to the tenant. The error for another tenant's resource is the same as for a missing one, so the API reveals nothing about other tenants.
- **Defence in depth.** Even if a bad configuration got into the store, the planner filters records by tenant and the connection lookup is scoped by tenant, so the run selects nothing from the other tenant and writes nothing to its bucket. A test proves this.
- **Secrets by reference.** A connection holds a `secretRef` (for example `vault://acme/bucket`), resolved from a secret store by the worker at the moment of use. The API never returns secret values. On-premises, the secret store is the customer's own.
- **Least privilege.** Loopr asks for write access to a prefix of the customer's storage only, and never deletes customer data.
- **Safe naming.** Templates accept a fixed list of placeholders. Every value is cleaned (any character outside `A-Z a-z 0-9 . _ -` becomes `_`), so a serial number containing `../` cannot change the folder. Paths on both the source and destination side are resolved inside their root, or refused.
- **Tenant-safe error texts.** What the ledger, the status API and the manifest say about a failure is a short reason with an error code. The file system's own message (which holds this server's paths), the internal storage reference and the name of the runner holding a lease go to the server log only.
- **Outbound requests.** Customer-supplied URLs (ERP endpoints, webhooks) are resolved and refused if they point at private or internal networks, to prevent server-side request forgery. Deployments can add an allow-list.
- **Audit.** Configuration changes, run starts and resumes are recorded with who did them. Regulated customers (AS9100, ISO 13485) get the manifest as evidence of what was delivered.

---

## 9. Operations, cost and fairness

**Observability.** Each run exposes, through the status API: status, counts by outcome (planned, pending, delivered, skipped, failed, reused), whether it is `stalled`, the pause reason and the last error. In production also the rate, and the age of the oldest pending item. The engine logs one JSON line per event (run started, page planned, item skipped, run paused, run finished, background failure) with the tenant and run ID, so a run can be followed across workers.

**Alerts.**

- A run paused for longer than a threshold: usually a customer's expired credential.
- Stalled runs (an expired lease nobody took over).
- Schedule lag growing on an hourly export.
- A dead-letter list growing on an ERP connection.
- A high skip rate: a sign of a storage problem, not of missing images.

**One tenant's impact on others.**

- **Per-tenant quotas.** Each tenant has a cap on active runs and on worker slots.
- **Fair dequeue.** Workers take chunks round-robin across tenants (weighted by plan), not first-in first-out. One tenant's 50-million-image backfill cannot starve another tenant's hourly report.
- **Priority classes.** Continuous and scheduled exports rank above backfills, which also run at lower concurrency.
- **Per-connection rate limits.** One customer's slow or rate-limited ERP slows only that customer's connection.

**Under load.** The queue grows and runs take longer; nothing is dropped. The scheduler never stacks a second run of the same export, so lag grows linearly and visibly instead of exploding. The API rate-limits run starts per tenant.

**Cost.**

- For images, data transfer is the main cost. Skipping objects that already exist with the same checksum avoids paying twice after a crash or for a repeated run. Storage-to-storage copy avoids paying for transfer through our workers.
- Ledgers are kept for a retention period (for example 30 days after a run finishes) and then deleted, keeping the manifest.
- Exports read from a secondary node, so the cost to the live product is bounded.

---

## 10. Changing an existing export

**Example.** Six months after launch, a customer wants images grouped by serial number. Their layout changes from `{session.name}/{image.id}.jpg` to `{record.serialNumber}/{session.name}/{image.kind}_{image.id}.jpg`. Their systems read the old paths, and millions of images are already delivered.

A changed path, format or payload is a breaking change to a contract, so it is never applied in place.

| Step | What happens | Covers |
|---|---|---|
| 1. New version | The change is saved as version 2. Version 1 is untouched and keeps running; runs already started keep their own copy. | C1, C2 |
| 2. Preview | A dry run shows old key and new key side by side for a sample of real records. The customer approves. Validation has already refused templates that are unsafe or could map two images to one key. | C4 |
| 3. Run both | Version 2 writes new data under a new prefix (`v2/` or a name the customer picks) while version 1 keeps writing the old layout. Existing integrations see no change at all. | C1, C2 |
| 4. Backfill | A separate, throttled, low-priority run produces the history under the new layout. Where the customer's storage allows it, objects are copied inside their bucket, using version 1's manifests as the map from image to old key. Otherwise they are exported again. | C3 |
| 5. Verify | Compare the manifests of both versions: same image IDs, same checksums, same counts, nothing missing on either side. The customer tests their consumers against the new prefix. | C4 |
| 6. Cut over | The customer switches their systems to the new layout. Version 1 is then disabled, not deleted, on an agreed retirement date. | C1 |
| 7. Roll back | Before cutover: disable version 2; nothing changed for consumers. After cutover: re-enable version 1; it catches up, skipping files already present. Nothing is deleted on the customer's side by either path. | C5 |

**Trade-offs and assumptions (C6).**

- Storage and transfer are doubled during the overlap, and the change takes weeks rather than minutes. We accept that cost because a broken consumer in a factory costs far more.
- Two versions must be run and monitored until the retirement date.
- **Assumptions:** the customer controls their consumers and can switch them; they have room for both layouts during the overlap; images never change after capture, so a copied object is still correct.
- **Re-rendered keys use the record as it is at backfill time.** If a serial number was corrected since, the new layout files the image under the corrected value. That is usually what the customer wants, and the preview shows it.

**The same pattern for the other scenarios.**

- **CSV.** A new column layout is a new version written to a new file name pattern. Both files are produced during the overlap, and the customer switches their importer.
- **ERP.** Two versions cannot both write to the same ERP endpoint without duplicates. So the cutover is at a sequence number: version 1 stops after `seq` N, and version 2 starts at N+1, to a versioned endpoint or with a version header. There is no gap and no overlap. Rollback is the reverse switch at a later line.

---

## 11. Assumptions, risks and trade-offs

### Assumptions

| # | Assumption | Consequence |
|---|---|---|
| A1 | An image never changes after capture | An object at the destination with the same checksum is known to be correct |
| A2 | A record can change later (an inspector overrides a result) | A run exports the state it saw; corrections travel as new versions |
| A3 | Every record has a `seq` that increases per tenant | A stable position to page from, resume from, and freeze at |
| A4 | The customer owns the destination and grants write access only | Loopr never deletes customer data |
| A5 | "Missing" means the reference points to nothing; "unavailable" means an error that may pass | Skip versus retry |
| A6 | Old and new images differ in reference format and location; old references have no checksum | One resolver; verifying old images costs a read |
| A7 | Duplicates and silent gaps are worse than delay | Correctness is chosen over speed throughout |
| A8 | A run can reach millions of images of a few megabytes | Nothing is held fully in memory; transfer is the main cost |
| A9 | The tenant comes from authentication | A configuration cannot point at another tenant |
| A10 | Customers configure exports themselves | Validation and preview must catch mistakes before a run |

### Risks

| Risk | Mitigation |
|---|---|
| A record committed late is missed by the frozen line | Safety delay or commit-ordered change stream; a periodic reconciliation run that compares counts |
| A stalled worker wakes after its lease expired and writes | Every write is idempotent today; fencing tokens in production |
| The ledger grows large on huge exports | Chunk-level ledger, retention, compaction into the manifest |
| The database queue becomes a bottleneck | Same claim-and-lease interface over a dedicated broker |
| Configuration grows into a programming language | The ladder: a constrained expression language with hard limits, then reviewed plugins |
| A template maps two images to one key | `{image.id}` is required; a collision found while planning fails the run before any upload |
| A customer edits or deletes delivered files | Out of our control; a later run re-checks keys; the manifest is the record of what we delivered |

### Trade-offs

| Chosen | Over | Because |
|---|---|---|
| At-least-once, made harmless | Claiming exactly-once | Exactly-once across a system we do not own is impossible; harmless repeats are achievable and testable |
| A per-item ledger for images | A single saved position | A position cannot say "done up to here except these three", and copying an image costs far more than writing one row |
| Queue in the database | A message broker | Fewer moving parts on-premises and air-gapped; enough until throughput says otherwise |
| Pausing on destination failure | Failing items | The cause is one broken destination, not many broken images; recovery is one action and the ledger stays truthful |
| Immutable versions | Editing in place | Reproducible history and safe change, at the cost of more stored documents |
| Fixed placeholders | Customer code | Bounded cost, nothing can read or write, and it can be validated before running |
| Correctness | Speed | Assumption A7: a regulated customer prefers a late file to a wrong one |

---

## 12. Implemented, simulated, proposed

### 12.1 The table

| Implemented in this repository | Simulated | Proposed in the design only |
|---|---|---|
| Configuration validation: shape, template safety, and database references, all errors at once | Loopr's image storage: local folders for old (`v1`) and new (`v2`) layouts | Scheduler, hourly and continuous runs |
| Immutable configuration versions; a run keeps its own copy | The customer's object storage: a local folder per connection | Many workers sharing a chunk queue; fencing tokens |
| Selection by result, defect type and image kind; source filter by workspace, session and date range | Credentials: a `secretRef` string, never resolved | Per-tenant quotas, fair dequeue, priority classes, per-connection rate limits |
| Naming template with fixed placeholders and value cleaning | Authentication: the tenant comes from the URL | CSV and ERP destinations, encoders, dead-letter list |
| Image resolver for both reference formats | Crashes, outages and flaky images: a fault injector at fixed points in the engine | Expression language |
| Plan, deliver, finalize with a per-image ledger and a frozen line | Trigger: manual, through the API or a script | Incremental runs from a saved position per export; an "active version" and disabling a version |
| Check before upload; safe writes (temporary name, then rename) | Time: an injected clock and sleep in tests | Real secret store; storage-to-storage copy; audit log; dry-run preview through the API |
| Retries with backoff and jitter; skip or fail on a missing image; pause on destination failure; resume of paused and partly failed runs | | Ledger retention and compaction; chunk-level ledger |
| Leases with atomic takeover; resume after a crash | | Automatic pickup of stalled runs |
| Manifest written last; status and item listing from the ledger | | Metrics and alerts (the prototype logs JSON events only) |
| HTTP API: save, list, start, status, items, resume; CORS for one origin | | |
| Command-line tools: key preview for a config, read one image, copy one image, plan a run | | |
| `npm run demo`: both samples, then a run killed with `SIGKILL` in a child process and resumed | | |

### 12.2 Where the prototype differs from the design

Each of these is a deliberate simplification. None weakens a guarantee in [6.2](#62-what-the-design-guarantees).

1. **One runner per run, in the API process.** A run is executed by one runner with up to 16 images in flight, as a background task in the API server. There is no job queue and no worker pool.
2. **Nothing picks up stalled runs automatically.** If the server stops, its runs keep their lease until it expires and then show as `stalled`. Someone must call resume; production has the scheduler do it.
3. **The lease is renewed at checkpoints, not by a timer.** It is renewed after each planning page, after each finished item, before finalizing, and before and during every retry wait. A long backoff therefore cannot expire it, but the lease (60 s by default) must still outlast the longest single upload. There is no fencing token. This is safe here only because every write is idempotent.
4. **Every run is a full run.** It covers all records up to the frozen line. Existing objects are skipped, so a repeated run uploads nothing, but it still reads every record and checks every key. Incremental runs are proposed.
5. **Starting a run uses the latest version.** There is no "active version" pointer and no way to disable a version yet.
6. **The upload's checksum is not compared with the source's.** The checksum computed while writing is stored in the ledger and the manifest, but it is not checked against a `v2` reference's `sha256`. Proposed: compare them and fail the item on a mismatch.
7. **The simulated bucket computes checksums by reading.** `stat` on the local folder reads the whole object, because a folder has no metadata. A real object store returns the checksum from metadata.
8. **A crash during a write can leave a temporary file.** It is named `.tmp-<uuid>` beside the key and is never visible under the final key, but nothing removes it. Real object stores abort unfinished multipart uploads with a lifecycle rule.
9. **An image uploaded just before a crash shows as reused.** The resumed run finds it and records `reused: true` with that upload not counted in `attempts`. The object is correct; only the attempt count understates.
10. **The simulated bucket is created on first write.** A real bucket must already exist, and a missing one would pause the run.
11. **A key collision is found while planning, not on save.** Whether two images render to the same key depends on the data, so validation can only require `{image.id}`. A collision fails the run before any upload.
12. **The ledger is per image and is never deleted.**
13. **The sequence counter is assigned just before the insert**, with the late-commit weakness described in [6.3](#63-what-the-design-does-not-guarantee).
14. **Status counts scan an index.** Each status request counts the run's ledger entries from an index, without reading the rows. That is still work in proportion to the run's size; production keeps counters on the run instead.
