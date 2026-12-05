# Summary

## What was built

One scenario, end to end: **inspection images copied into a customer's object storage**, with the selection and folder layout set by configuration. Two sample configurations produce two different folder trees from the same data, with no code change.

| Area | What works |
|---|---|
| Configuration | Validated on save: shape, template safety, and every workspace, session and connection checked against the tenant. All errors are returned at once. Saved as immutable versions; a run keeps its own copy. |
| Selection and naming | Filters by workspace, session, date range, result, defect type and image kind. A key template with a fixed list of placeholders; values are cleaned so they cannot leave the folder. |
| Old and new storage | One resolver for both reference formats; a missing image and a temporary storage error are told apart. |
| The run | Freezes its scope at start (records arriving later belong to the next run), plans a per-image ledger page by page, delivers with bounded concurrency, and writes a manifest last. Memory does not grow with the size of the export. |
| Reliability | Checks before every upload, so a repeat is harmless. Temporary errors are retried with backoff and jitter; a missing image is skipped (or fails the run, if configured). A destination that fails is retried on the same image with a growing delay; if it keeps failing, the run pauses without failing any image. One bad record, image or key never stops the others. A lease ensures one runner per run; a killed run resumes from the ledger. |
| API | Save and list exports; start, list, inspect and resume runs; per-image detail. The tenant is taken from the URL, standing in for authentication. |
| Demo | `npm run demo` seeds data, runs both samples, kills a run in a child process with `SIGKILL`, and resumes it, printing counts before and after. |
| Tests | 400 automated tests in 19 files, against MongoDB in Docker, with an injected clock and fault injector so no test waits for real time. The headline test crashes a run between an upload and its ledger entry, resumes it on another runner, and checks that the files and manifest equal an uninterrupted run and that each image was uploaded once. |
| Video | A [9½-minute walkthrough](https://drive.google.com/file/d/1uQdUujSGxTJHNtFkn8VvbhFXYKFsOWvi/view?usp=sharing) of the architecture, one export from start to finish, and how each kind of failure is handled, for technical and non-technical viewers. |
| Design | [DESIGN.md](DESIGN.md) covers the whole platform and all three scenarios (images, hourly CSV, ERP events), each guarantee with the test that proves it, and the plan for changing an existing export. |

## What was simplified or left out

**Simulated.** Loopr's image storage and the customer's bucket are local folders. Credentials are a reference string that is never resolved. Authentication is the tenant in the URL. Crashes, outages and flaky images come from a fault injector, and the demo's crash is a real process kill.

**Simplified.**

- One runner per run, inside the API process. There is no job queue or worker pool.
- Nothing picks up stalled runs automatically; someone must call resume.
- The lease is renewed between images and during retry waits, not by a timer, and has no fencing token.
- Every run covers all records up to its frozen line. Existing objects are skipped, so repeats upload nothing, but every record is still read and every key checked.
- The upload's checksum is stored but not compared with a new-style reference's checksum.
- A crash during a write can leave a hidden temporary file in the bucket.

The full list, with reasons, is in DESIGN.md section 12.2.

**Left out.**

- The hourly CSV and ERP scenarios: designed, not built.
- A scheduler, an expression language, per-tenant quotas and fair scheduling, metrics and alerts, an audit log, a real secret store.
- The optional React status page. The API is the interface; a reviewer can drive it with `curl` (see the README).

## What comes next

In order of value:

1. **Automatic pickup of stalled runs.** A small sweeper that resumes runs whose lease expired, so a server restart heals itself.
2. **Verify uploads against the source checksum,** and fail the item on a mismatch.
3. **Incremental runs.** Start after the previous run's frozen line, from a position saved per export, so a daily export does not re-read history.
4. **An "active version" and disabling a version,** which the change process in DESIGN.md section 10 relies on. Also a dry-run preview through the API, not only the command line.
5. **A chunked job queue with fencing tokens and several workers,** for exports in the tens of millions.
6. **A real object-storage destination** (S3 or Azure Blob) behind the same interface, with storage-to-storage copy.
7. **The hourly CSV scenario,** reusing the planner, ledger and leases with one ledger row per file.

## Hours spent

About 12.5 hours: 2.5 hours a day over five days.

| Day | Work | Hours |
|---|---|---|
| 1 | Project setup, data model and seed, config shape, selection, key template | 2.5 |
| 2 | Image resolver, destination, plan, deliver, finalize, crash and resume | 2.5 |
| 3 | Retries, missing images, pause, full validation, versions, API | 2.5 |
| 4 | Design document | 2.5 |
| 5 | Demo, README, summary, checking everything on a clean copy | 2.5 |
| | **Total** | **12.5** |
