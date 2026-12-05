# Loopr export platform: images to object storage

A working slice of a shared export platform for Loopr's inspection data. It copies inspection images into a customer's storage, with the selection and folder layout set by a configuration document, not by code. It keeps working when an image is missing, when storage is flaky, when the destination goes down, and when the process is killed halfway.

- [Video walkthrough](https://drive.google.com/file/d/1uQdUujSGxTJHNtFkn8VvbhFXYKFsOWvi/view?usp=sharing) (about 9½ minutes): the problem, the architecture, one export from start to finish, and how five kinds of failure are handled. Watch it first for the big picture. The same file is in this repository as `architecture-explainer.mp4`.
- [DESIGN.md](DESIGN.md): the design of the whole platform, all three scenarios, guarantees and limits, and what is implemented, simulated and proposed.
- [SUMMARY.md](SUMMARY.md): what was built, what was left out, what comes next, and the hours spent.

Everything runs locally. No cloud account is needed: Loopr's image storage and the customer's bucket are simulated with local folders, and MongoDB runs in Docker.

## Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| Docker with Compose v2 | Docker Desktop 4.x or Docker Engine 24+ | MongoDB, and running the tests with Docker only |
| Node.js and npm | Node 24 or later | Running the tests, the demo and the API on your machine |

Ports `27017` (MongoDB) and `3000` (API) must be free. Commands are written for macOS or Linux with a POSIX shell.

## Quick start

From the repository root:

```sh
npm ci                        # install exact dependency versions
docker compose up -d mongo    # start MongoDB 8 in Docker (wait until healthy, ~10 s the first time)
npm test                      # all automated tests
npm run demo                  # the whole story, including a real crash and recovery
```

Optionally, `npm run typecheck` checks the TypeScript types.

### Tests with Docker only

Without Node on your machine:

```sh
docker compose run --build --rm app npm test
```

This builds the app image from the current code, starts MongoDB if needed, and runs the same tests inside a container. Keep `--build`: without it, Docker reuses an image built earlier, which may hold older code. Four tests report as skipped there: they check unreadable and read-only files and folders, and the container runs as root, which ignores file permissions. They run normally on your machine.

## The demo

`npm run demo` runs four steps against your local MongoDB and the `data/` folder:

1. **Seed.** Two tenants (`acme`, `globex`), 60 inspection records and 120 image references. The data includes old (`v1`) and new (`v2`) storage layouts, two images that are missing on purpose, and one image that is made flaky.
2. **Sample config A.** Failed inspections, annotated images, filed by session. Five images are delivered and one is skipped with `image_not_found`. The flaky image is delivered after 3 attempts.
3. **Sample config B.** All raw images, filed by session, then result, then date. The same data produces 40 files in a completely different folder tree, with no code change.
4. **Crash and resume.** A third run starts in a child process, which is killed with `SIGKILL` partway through. The demo prints the counts, waits for the dead runner's lease to expire, and resumes the run. Only the images still pending are uploaded, and the final bucket holds each image exactly once.

The end of its output looks like this (IDs and exact counts vary):

```
4. Crash and resume
-------------------
run b272bcea-… started in child process 5570 (destination slowed to 120 ms per image)
killed the child with SIGKILL. No cleanup ran; the lease is still held.
before resume: status delivering, stalled false: planned 40, delivered 16 (reused 0), skipped 0, failed 0, pending 24
files in the bucket: 16
waiting for the dead runner's lease to expire (3 s)...... expired: the status API now reports the run as stalled
after resume:  status succeeded: planned 40, delivered 40 (reused 0), skipped 0, failed 0, pending 0
the resume uploaded 24 image(s): the 24 that were pending, minus 0 found already there
files in the bucket: 40 for 40 images. Each image was uploaded exactly once: yes
```

If the kill lands between an upload and its ledger entry, the output also reports that image as found at the destination and ticked without uploading again. The test suite covers that case deterministically (see below).

### See the result

```sh
find data/destinations/acme-bucket -type f | sort | head -20
cat data/destinations/acme-bucket/inspections/_manifests/*.json
```

Each run writes a manifest last, at `<prefix>/_manifests/<runId>.json`. It lists every delivered file with its checksum, and every skipped or failed image with the reason. Engine events, one JSON line each with the tenant and run ID, are in `data/demo-events.log`.

The demo empties its own three folders (`inspections`, `raw-archive`, `crash-demo`) before it starts, so it can be run again at any time.

## The failure and recovery tests

The failure behaviour is proven by automated tests that need no real waiting: time, sleep and faults are injected.

| What is proven | Run it |
|---|---|
| A crash between an upload and its ledger entry, then resume: same files and manifest as an uninterrupted run, each image uploaded once, the in-doubt image detected and not uploaded again | `npx vitest run test/crashResume.test.ts` |
| Retry of a temporary failure, skip of a missing image, pause on a destination outage and resume | `npx vitest run test/failures.test.ts` |
| Only one runner per run; takeover after the lease expires; a runner that lost its lease stops | `npx vitest run test/lease.test.ts` |
| Tenant isolation, and a run that keeps its own config copy | `npx vitest run test/isolation.test.ts test/validation.test.ts test/versions.test.ts` |
| The HTTP API end to end, including resume and `409` | `npx vitest run test/api.test.ts` |
| Harder cases: a record or image the engine cannot process, a key the destination cannot store, a short outage, a retry delay longer than the lease, and error texts that reveal no server detail | `npx vitest run test/hardening.test.ts` |

## Use the API

Seed the data and start the server:

```sh
npm run seed
npm start                     # listens on http://localhost:3000
```

In a second terminal, save a configuration, start a run and watch it:

```sh
BASE=http://localhost:3000/api/tenants/acme

# Save sample config A as a new version (201), or see every error at once (400)
curl -s -X POST $BASE/exports -H 'Content-Type: application/json' -d @sample/configs/failed-annotated-by-session.json
curl -s -X POST $BASE/exports -H 'Content-Type: application/json' -d @sample/configs/invalid-example.json

# Start a run (202); the work continues in the background
RUN=$(curl -s -X POST $BASE/exports/failed-annotated-by-session/runs | sed -E 's/.*"runId":"([^"]+)".*/\1/')
echo $RUN

# Status and counts, from the ledger
curl -s $BASE/runs/$RUN

# The skipped image and its reason
curl -s "$BASE/runs/$RUN/items?status=skipped"

# Resume (202), whether the run is stalled, paused or has failed images to retry.
# Answers 409 while another runner holds the lease, or when the run is finished
# and has nothing to resume.
curl -s -X POST $BASE/runs/$RUN/resume

# The latest version of each export, and the newest runs
curl -s $BASE/exports
curl -s $BASE/runs
```

Another tenant cannot see this run: `curl -s http://localhost:3000/api/tenants/globex/runs/$RUN` answers `404`. Stop the server with Ctrl+C.

| Method and path, under `/api/tenants/:tenantId` | Answer |
|---|---|
| `POST /exports` with a config as the body | `201 { name, version }`, or `400` with every error |
| `GET /exports` | `200 { exports: [{ name, version, createdAt }] }` |
| `POST /exports/:name/runs` | `202 { runId }`, or `404` |
| `GET /runs` | `200 { runs: [...] }`, newest first, at most 50 |
| `GET /runs/:runId` | `200` status, counts, `stalled`, pause reason, last error; or `404` |
| `GET /runs/:runId/items?status=&limit=&after=` | `200 { items, nextAfter }`, or `404` |
| `POST /runs/:runId/resume` | `202 { runId }`, `404`, or `409` |

`GET /health` answers `200 { "status": "ok", "db": "connected" }`. Errors use one body: `{ "error": { "code", "message", "details" } }`. The codes are `validation_failed` and `bad_request` (400), `not_found` (404), `lease_held` and `not_resumable` (409), `payload_too_large` (413), `unsupported_media_type` (415) and `internal` (500).

## Export configurations

Two valid samples and one invalid one are in [sample/configs/](sample/configs/):

| File | What it does |
|---|---|
| `failed-annotated-by-session.json` | Failed inspections, annotated images, `inspections/<session>/<serial>_<kind>_<image>.jpg`, skips missing images |
| `all-raw-by-result.json` | All raw images, `raw-archive/<session>/<result>/<yyyyMMdd>_<image>.jpg`, fails the run on a missing image |
| `invalid-example.json` | Three mistakes, to see validation report them all at once |

The tenant is never in a configuration; it comes from the request. To see which keys a configuration would produce, without writing anything:

```sh
npm run preview -- sample/configs/all-raw-by-result.json
```

The full list of fields and rules is in DESIGN.md and in `src/validators/exportConfig.validator.ts`.

## Other commands

| Command | What it does |
|---|---|
| `npm run dev` | The API with reload on change |
| `npm run seed` | Writes the sample data and image files; safe to run again |
| `npm run preview -- <config.json> [tenantId]` | Validates a config and prints the key of every selected image. Reads only |
| `npm run image -- <tenantId> <imageId>` | Opens one image through the resolver and prints its size and checksum, or the error. Reads only |
| `npm run copy -- <tenantId> <imageId> <key>` | Copies one image into the tenant's bucket, skipping the upload if it is already there |
| `npm run plan -- <config.json> [--page-size n] [--crash-after-page n]` | Saves a version, starts a run, plans it and prints the ledger; can simulate a crash while planning. Resume with `npm run plan -- --resume <runId>` |

## Settings

Defaults work as they are. To change them, copy `.env.example` to `.env`; real environment variables win over the file.

| Variable | Default | Meaning |
|---|---|---|
| `MONGODB_URI` | `mongodb://localhost:27017/loopr_export` | Database. Tests create their own databases on the same server and remove them |
| `PORT` | `3000` | API port |
| `STORAGE_ROOT` | `./data/storage` | Simulated Loopr image storage |
| `DEST_ROOT` | `./data/destinations` | Simulated customer storage |
| `CORS_ORIGIN` | `http://localhost:5173` | The one browser origin allowed to call the API |

## Project layout

```
src/
  app.ts  server.ts  db.ts  env.ts
  routes/  controllers/  middlewares/   HTTP API: thin layer over the engine
  services/
    engine/          runner, planner, deliverer, finalizer, lease, progress, export definitions
    storage/         image resolver for old (v1) and new (v2) references
    destinations/    destination interface, local folder, registry
    configValidation.service.ts   checks a config against the tenant's data
    seed.service.ts
  models/            one Mongoose model per collection
  validators/        config shape (Zod)
  utils/             key template, selection, retry, safe paths, fault injector, errors
  scripts/           seed, demo, and the manual tools above
sample/configs/      sample configurations
test/                Vitest and Supertest, against MongoDB
```

## Reset

```sh
docker compose down -v        # stop MongoDB and delete its data
rm -rf data                   # delete the image files and the simulated bucket; npm run seed recreates them
```

## Troubleshooting

- **`connect ECONNREFUSED 127.0.0.1:27017`**: MongoDB is not running. Start Docker, then `docker compose up -d mongo`, and wait until `docker compose ps` shows it as healthy.
- **Port 27017 or 3000 already in use**: stop the other service, or set `MONGODB_URI` or `PORT` to another port.
- **Errors when installing or starting with an older Node**: Node 24 or later is required (`node -v`).
