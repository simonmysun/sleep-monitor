# sleep-monitor

Detects sleep intervals from ActivityWatch signals on every device you own and
asks you to confirm them by email. Confirmed intervals become the ground truth
used by the model and by anything downstream (analytics, fatigue models,
calendar write-back).

This version has no external database and no dashboard dependency: one SQLite
file, one small logistic model, one HTTP page.

## How it works

```
 phone (aw-android + aw-sync) ──Syncthing──┐
 desktop (aw-server) ──rsync/cron──────────┼─▶ ActivityWatch sources
 calendar (ICS `Slept` events) ────────────┘        │
                                                   ▼
                                        ingest → SQLite (data/sleep.db)
                                                   │
        ┌──────────────────────────────────────────┼───────────────────────────┐
        ▼                                          ▼                           ▼
 candidate gaps                     logistic model (src/model/weights.json)  labels
 (silence across all devices)       P(sleep | duration, hour, app, ...)      (calendar/confirmed)
        │                                          │
        └───────────────► pending sleep records ◀──┘
                                   │
                    ┌──────────────┴───────────────┐
                    ▼                              ▼
             email (confirm / ignore)      dashboard (http://host:3000)
```

1. **ingest** reads three source kinds into one `event` table: aw-sync SQLite
   databases (phone), aw-server SQLite databases (desktop) and old monthly
   ActivityWatch JSON exports (history for the model). Calendar `Slept` events
   become confirmed `sleep` rows.
2. **detect** merges all device activity into intervals; pauses shorter than
   `DETECT_MERGE_GAP_SEC` (default 30 min) do not split a block. Every gap of at
   least `DETECT_MIN_GAP_MIN` minutes (default 45, and always larger than the
   merge gap) is a candidate. Each candidate is one sleep segment: a short wake
   splits two records instead of being merged.
3. Candidates are scored by a logistic regression whose weights were fitted on
   your own confirmed history (`npm run train`).
4. A candidate becomes a `pending` sleep record. Long, confident candidates are
   emailed immediately; everything else waits on the dashboard.
5. Confirming sets the record to `confirmed` (and it feeds future training).
   Ignoring sets `ignored`, which teaches the model a genuine negative.

## Model

Three feature families:

- **numeric** (`src/detect.ts` → `BASE_FEATURE_CANDIDATES`): gap duration,
  local-hour sin/cos, last activity came from the phone, next activity came from
  the phone, sleep in the previous 24 h, how long the preceding activity stretch
  was.
- **last app, as a name**: the app that was in the foreground when the gap
  started is one-hot encoded over a vocabulary learned from your own candidates
  (`TRAIN_VOCABULARY_SIZE`, default 20 apps, `__other__` for the rest). There is
  no hard-coded "is this a media app" rule any more, so new habits such as a
  different player or a new messenger are learned as they appear.
- **fatigue** (`fatigueAcute`, `fatigueChronic`): the two-compartment fatigue model
  that the previous version of this project displayed (acute fatigue as a 72 h
  exponential integral, chronic fatigue as a 14-day ODE, constants unchanged),
  evaluated at the moment each gap starts. Set `FEATURES_FATIGUE=false` to drop
  both; measured on this history they add ~0.002 AUC, because `prevSleep24h` and
  `activeBeforeHours` already carry most of the same information.
- **Home Assistant sleep confidence** (`confMean`, `confMax`, `hasConf`): mean and
  peak of the phone's sleep-confidence sensor inside the gap, normalised to 0–1.
  Fine-grained samples are preferred; older gaps fall back to hourly long-term
  statistics, so the feature reaches back about a year.

A gap is only a candidate if **no device was active inside it**. Desktop activity
(window, editor, browser tab, or `not-afk` input) therefore acts as a hard veto:
idle does not prove sleep, but any input at all proves you were awake. The veto
is applied explicitly (`activityWithin`) and counted in `detect` output as
`vetoed`, so a merge-tolerance accident can never turn active desktop time into a
sleep candidate.

Training uses confirmed records as positives, `ignored` records as negatives, and
drops candidates on days without any recorded sleep. The training range stops at
the **last recorded `Slept`/confirmed event**, so a period where you stopped
recording is not mistaken for "awake all the time". Override with `TRAIN_UNTIL`
or narrow it with `TRAIN_SINCE` / `TRAIN_WINDOW_DAYS`.

Sleep confidence only enters the model once it is useful: the features are
dropped unless at least `CONFIDENCE_MIN_SAMPLES` labelled candidates (default 60)
actually have confidence coverage. That is a guard against a cold start, because
Home Assistant's recorder keeps ~10 days and newer data has no labels yet. Each
`npm run train` prints the coverage counter
(`sleep confidence 12/3594 labeled candidates have coverage -> disabled`), so you
can see when it flips to `enabled`. Until then the confidence numbers are still
shown on the dashboard and in mail, so you can judge them yourself.
 Two things make it follow
your current life instead of your 2024 life:

- **recency weighting**: each sample is weighted `0.5 ^ (age / TRAIN_HALF_LIFE_DAYS)`,
  default half-life 365 days. Recent nights dominate the fit; the model drifts
  with changes in habit at each `npm run train`.
- **rolling window**: set `TRAIN_WINDOW_DAYS` to hard-limit history (0 = all).

Metrics are reported on a 70/30 time split (older → newer), so the holdout is
the most recent third of your data:

| candidates | positives | holdout AUC | top-20 % precision / recall | top-30 % |
|---|---|---|---|---|
| 3 769 | 1 078 | 0.94 | 0.91 / 0.57 | 0.85 / 0.80 |

### Operating points

Thresholds are chosen per tier by **precision target**, not by a share of
candidates, because the number of sleep episodes per day is a property of the
sleeper, not of the data volume:

- `ask`: lowest score on holdout candidates ≥ 2 h with precision ≥ `ASK_PRECISION` (0.93)
- `digest`: lowest score on holdout candidates ≥ 1 h with precision ≥ `DIGEST_PRECISION` (0.85)
- `insert`: lowest score on all holdout candidates with precision ≥ `INSERT_PRECISION` (0.7)

The resulting scores and their measured flag rates are stored in the model
(`metrics.operating`, `metrics.cuts`, `metrics.volume`), so `detect` and `notify`
follow the current model without any hard-coded probability. `DETECT_*_SCORE`
still overrides them if you want fixed values.

On this history the cuts produce, over the last 30 days of data:

| tier | precision | recall | episodes/day |
|---|---|---|---|
| ask (≥ 2 h) | 0.93 | 0.91 | 1.2 |
| digest (≥ 1 h) | 0.85 | 0.84 | 1.5 |
| insert (all) | 0.70 | 0.86 | 2.2 |

That is one email per ending episode — roughly 1–4 per day for a polyphasic
sleeper, which is the expected volume rather than a cap.

Long gaps are the easy part and score near 1.0; the residual errors are mostly
daytime gaps that look identical to ordinary inactivity, which is why sub-hour
naps stay on the dashboard instead of becoming mail.

## Setup

Requires Node ≥ 24 (uses the built-in `node:sqlite` and native TypeScript).

```bash
npm install
cp .env.example .env   # fill in sources, calendar URL, SMTP
npm run ingest         # first import (add AW_EXPORT_DIRS for backfill)
npm run train          # fit src/model/weights.json
npm run detect:dry     # inspect candidates without writing
npm run tick           # ingest + detect + notify (what cron runs)
npm run serve          # dashboard on http://localhost:3000
node src/cli.ts export --out=aw-buckets-export.json   # ActivityWatch JSON
node src/cli.ts reingest                               # rebuild events from sources
```

## Event storage and export

`event` keeps the original ActivityWatch fields instead of one JSON blob:
`start_ns` / `end_ns` (nanosecond strings, exact), `duration_s`, `app`, `title`,
`classname`, `package`, `url`, `audible`, `incognito`, `tab_count`, `project`,
`language`, `file`, `status`, plus `value` for the Home Assistant confidence
sensor. Bucket metadata (`type`, `client`, `hostname`, `created`, `data`,
`metadata`, `last_updated`) lives in the `bucket` table.

`node src/cli.ts export [--out=FILE] [--since=DATE] [--until=DATE]` writes the
ActivityWatch export format (`{buckets: {...}}` with ISO timestamps, durations
in seconds and the type-specific `data` object), which can be re-imported with
`AW_EXPORT_DIRS`. Derived confidence series are excluded unless
`--include-derived` is given. `reingest` wipes `event`/`bucket` and re-reads every
configured source; the `sleep` table is left untouched.

## Configuration

| Variable | Meaning | Default |
|---|---|---|
| `DATA_DIR` | base directory for state | `data` |
| `DB_PATH` | SQLite file | `<DATA_DIR>/sleep.db` |
| `TIME_ZONE` | IANA zone used for local-hour features and formatting | `UTC` |
| `LOCALE` | locale for dates in mail/dashboard | `en-GB` |
| `AW_SYNC_DIRS` | directories containing aw-sync `*/<uuid>/test.db` | – |
| `AW_SERVER_DBS` | aw-server SQLite files or directories | – |
| `AW_EXPORT_DIRS` | ActivityWatch JSON export files/directories (backfill) | – |
| `ICS_SOURCES` | comma-separated ICS files or URLs | – |
| `HA_URL` / `HA_TOKEN` | Home Assistant base URL and long-lived token | – |
| `HA_CONFIDENCE_ENTITIES` | comma-separated `sensor.*_sleep_confidence` entities | – |
| `HA_RECORDER_DB` | read `home-assistant_v2.db` directly instead of the REST API | – |
| `HA_LOOKBACK_DAYS` | history window fetched per tick | `14` |
| `CONFIDENCE_MIN_SAMPLES` | labelled candidates with confidence needed before the feature joins the model | `60` |
| `CONFIDENCE_MIN_COVERAGE_MIN` | confidence coverage required inside a gap | `30` |
| `HA_USE_STATISTICS` / `HA_STATISTICS_LOOKBACK_DAYS` | also read hourly long-term statistics from the recorder | `true` / `400` |
| `CONFIDENCE_STEP_SECONDS` | assumed spacing of fine samples when measuring coverage | `300` |
| `SCHEDULE_TICK_MINUTES` | in-process ingest+detect+mail interval (0 disables) | `30` |
| `SCHEDULE_TRAIN_HOURS` | in-process retrain interval (0 disables) | `168` |
| `SLEEP_TITLE_PATTERN` | regex for calendar sleep events | `^(slept\|sleep\|nap\|睡)` |
| `SLEEP_MIN_YEAR` | ignore calendar events older than this year | `2000` |
| `DETECT_MAX_EPISODE_HOURS` | longer silence is treated as missing data, not sleep | `16` |
| `FEATURES_FATIGUE` | include the two fatigue estimates as features | `true` |
| `DETECT_MIN_GAP_MIN` | minimum silence to become a candidate (must exceed the merge gap) | `45` |
| `DETECT_LOOKBACK_DAYS` | detection window | `21` |
| `ASK_PRECISION` / `DIGEST_PRECISION` / `INSERT_PRECISION` | precision targets for the three tiers | `0.93` / `0.85` / `0.7` |
| `DETECT_INSERT_SCORE` | fixed score override for storing a candidate | `0` = model |
| `DETECT_ASK_SCORE` / `DETECT_ASK_MIN_HOURS` | immediate email tier | `0` = model / `2` |
| `DETECT_DIGEST_SCORE` / `DETECT_DIGEST_MIN_HOURS` | digest tier | `0` = model / `1` |
| `DETECT_NAP_SCORE` / `DETECT_NAP_MIN_MIN` | dashboard-only nap tier | `0` = model / `20` |
| `TRAIN_HALF_LIFE_DAYS` | recency weighting half-life, 0 disables | `365` |
| `TRAIN_WINDOW_DAYS` | rolling training window, 0 = all history | `0` |
| `TRAIN_VOCABULARY_SIZE` / `TRAIN_VOCABULARY_MIN_COUNT` | app-name vocabulary | `20` / `5` |
| `TRAIN_SINCE` / `TRAIN_UNTIL` | override the training window (ISO dates) | event coverage / last label |
| `BASE_URL` | public URL used in email links | `http://localhost:3000` |
| `SECRET` | HMAC key for confirm/ignore links | – |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | SMTP endpoint | – |
| `SMTP_USER`, `SMTP_PASS` | SMTP credentials | – |
| `MAIL_FROM`, `MAIL_TO` | envelope addresses (comma-separated `MAIL_TO`) | – |

With no SMTP configured, mail is printed to stdout — useful for testing.

## Scheduling

`serve` schedules itself: a tick (ingest → detect → mail) every
`SCHEDULE_TICK_MINUTES` (default 30 min) and a retrain every
`SCHEDULE_TRAIN_HOURS` (default 168 h). The tick includes fetching every
`ICS_SOURCES` calendar, so the Google Calendar feed is polled on the same
interval. One failing source is logged and recorded in the job status without
preventing the remaining sources, detection and mail from running. Nothing else
is needed in a container deployment.

`tick` is idempotent: ingestion uses watermarks and `INSERT OR IGNORE`, and each
candidate is emailed at most once. Pending candidates are re-evaluated on every
run: when phone ActivityWatch data arrives late, existing pending rows are
re-scored (and moved/split) in place, or removed when the new activity vetoes
the candidate. For a bare-metal install you can instead run `npm run tick` from
cron; set both schedule values to 0 so `serve` stays passive.

The dashboard has manual buttons for the same jobs: **立即同步日历** fetches only
the ICS sources, **重新推断** runs detect + mail, and **完整同步** runs the full
tick. It also shows the last run/failure time of each job and the configured
schedule. From a shell the equivalents are `npm run ingest`, `npm run detect`
and `npm run tick`. The dashboard always opens on today's local date; browsing
with the arrows only changes the in-page date and is not persisted in the URL.

## Deployment

The service belongs next to Home Assistant because that is the only local data
source; ActivityWatch data is mirrored in by `rsync`. On the host that already
runs the `utils` stack:

```yaml
services:
  sleep-monitor:
    build: https://github.com/simonmysun/sleep-monitor.git
    container_name: utils_sleep-monitor
    init: true
    restart: always
    env_file: ./secrets/sleep-monitor.env
    volumes:
      - /var/storage/services/sleep-monitor/data:/data
      - /var/storage/services/sleep-monitor/aw:/aw:ro
      - /var/storage/services/home-iot/home-assistant/home-assistant_v2.db:/ha/home-assistant_v2.db:ro
    labels:
      - traefik.enable=true
      - traefik.http.routers.utils_sleep-monitor.entrypoints=web,web-secure
      - traefik.http.routers.utils_sleep-monitor.rule=Host(`utils-sleep-monitor.makelove.expert`)
      - traefik.http.services.utils_sleep-monitor.loadbalancer.server.port=3000
      - traefik.docker.network=utils_default
    networks: [default]
```

with `.env`:

```
DATA_DIR=/data
TIME_ZONE=Europe/Berlin
AW_SYNC_DIRS=/aw
HA_RECORDER_DB=/ha/home-assistant_v2.db
HA_CONFIDENCE_ENTITIES=sensor.<phone>_sleep_confidence
ICS_SOURCES=https://.../basic.ics
BASE_URL=https://utils-sleep-monitor.makelove.expert
SECRET=<openssl rand -hex 32>
SMTP_HOST=smtp-relay_postfix
SMTP_PORT=25
MAIL_FROM=sleep@...
MAIL_TO=...
```

ActivityWatch is mirrored from the host that receives Syncthing, so the
container only sees a local directory:

```ini
# /etc/systemd/system/sleep-monitor-aw.service
[Service]
Type=oneshot
ExecStart=/usr/bin/rsync -az --delete-after \
  mys-nuernberg-1-daz:/var/storage/services/backup/syncthing/ActivityWatch/ \
  /var/storage/services/sleep-monitor/aw/
```

```ini
# /etc/systemd/system/sleep-monitor-aw.timer
[Timer]
OnBootSec=2min
OnUnitActiveSec=15min
```

Steps:

1. `docker compose build sleep-monitor`
2. Seed history once (optional but recommended, otherwise the model starts from
   whatever has accumulated): copy a `sleep.db` into
   `/var/storage/services/sleep-monitor/data/`.
3. `docker compose up -d sleep-monitor`
4. Check `docker exec utils_sleep-monitor node src/cli.ts detect --dry-run`
   prints plausible candidates, then open the dashboard and confirm one record.
5. Add `/var/storage/services/sleep-monitor/data` to the restic backup set.

## Syncing ActivityWatch data

The phone's ActivityWatch data lives in the app's private storage, so the only
usable path is `aw-sync` → shared folder → Syncthing → this host. Desktop data
can be copied with `rsync`/`cron`. Point `AW_SYNC_DIRS` at the Syncthing target
and `AW_SERVER_DBS` at the local `peewee-sqlite.v2.db`.

`scripts/pull-aw.sh` mirrors the Syncthing folder from the sync host into
`~/aw-mirror/ActivityWatch` (override with `REMOTE`, `SRC`, `DEST`), so `tick`
never touches the network share directly.

aw-sync databases may be named either `test.db` or `sync.db`; every `*.db` under
`AW_SYNC_DIRS` is read, and desktop dbs synced that way deduplicate against the
local aw-server database.

Older monthly JSON exports are read through `AW_EXPORT_DIRS`; they are the
cheapest way to give the model a long history. Each file is imported once and
tracked by size+mtime.

## Home Assistant sleep confidence

Two interchangeable sources, both optional:

- `HA_RECORDER_DB`: mount `home-assistant_v2.db` read-only. Reads raw states and,
  with `HA_USE_STATISTICS`, the hourly long-term statistics.
- `HA_URL` + `HA_TOKEN`: `/api/history/period` per entity in
  `HA_CONFIDENCE_ENTITIES` (long-lived token required).

Coverage per source:

| source | event type | resolution | history |
|---|---|---|---|
| recorder raw states | `sleep_confidence` | seconds | recorder retention (~10 days) |
| recorder `statistics` | `sleep_confidence_hourly` | hourly mean | months to a year |
| REST history | `sleep_confidence` | seconds | recorder retention |

A gap is scored with fine samples when they cover at least
`CONFIDENCE_MIN_COVERAGE_MIN` minutes of it, otherwise with hourly statistics. On
this history the hourly statistics alone give 2 089 of 3 594 labelled candidates
coverage, which is what turns the feature on.

Confidence is stored as its own event type and is never mixed into activity
intervals. Nothing here needs Prometheus: it was only used once, offline, to look
at the raw sensor before the recorder path existed.

## HTTP endpoints

| Route | Purpose |
|---|---|
| `GET /` | dashboard: per-day timeline (ActivityWatch tracks, sleep confidence, sleep candidates, all calendar events) plus pending confirmations |
| `GET /api/day?date=YYYY-MM-DD` | JSON for one local day: merged activity segments per track, confidence series, sleep rows, calendar events |
| `GET /api/state` | JSON dump of the `sleep` table |
| `GET /decision/:id/confirm?sig=` | confirm a pending record (HMAC, from email) |
| `GET /decision/:id/ignore?sig=` | mark as not sleep |
| `GET /record/:id.ics` | download a confirmed record as an `.ics` event |
| `POST /api/run/calendar?sig=` | fetch ICS sources now (signed action from dashboard) |
| `POST /api/run/detect?sig=` | run detect + mail now |
| `POST /api/run/tick?sig=` | run full ingest + detect + mail now |

Links are signed with `SECRET`, so they work without a login but cannot be
forged. Rotating `SECRET` invalidates old emails.

## Layout

```
src/
  cli.ts        command entry point
  config.ts     environment configuration
  db.ts         schema and queries (node:sqlite)
  ingest.ts     aw-sync / aw-server / JSON exports / ICS
  ingest-ha.ts  Home Assistant sleep confidence (recorder / REST)
  export.ts     ActivityWatch JSON export
  fatigue.ts    two-compartment fatigue model
  jobs.ts       shared tick/calendar/detect/train runners, locking and status
  schedule.ts   in-process tick / retrain scheduler
  detect.ts     interval building, candidates, features
  pipeline.ts   scoring and detection runs
  model.ts      logistic regression + evaluation
  train.ts      dataset construction and fitting
  notify.ts     email planning and rendering
  mail.ts       SMTP transport (stdout fallback)
  server.ts     dashboard + decision endpoints
test/           node:test suites for detection, ingestion and the model
```
