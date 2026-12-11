# Triathlon Coach

A personal, adaptive triathlon training platform. It plans a whole season around your races, builds
each week from your real availability, prescribes every session by power (bike **and** run), pace or
heart rate, adapts day to day from your recovery data, and pushes structured workouts to
[Intervals.icu](https://intervals.icu) — and from there to your watch, head unit and trainer apps.

It is written for a trained athlete. No "walk/jog" scaffolding: intensity is real, load is driven by
your actual fitness, and the only conservative element is a deliberate return-to-training block
after time off.

## Run it

Requires Node.js ≥ 22.18.

```bash
npm install          # one dependency: the Anthropic SDK, for the AI coach
npm start            # http://127.0.0.1:3000
npm test             # engine + API tests (fake Intervals.icu and Claude servers)
npm run typecheck
```

Then, in the app:

1. **Connect** → paste your Intervals.icu API key (Intervals.icu → Settings → Developer Settings).
   Thresholds, your full activity history, fitness (CTL/ATL), HRV, resting HR, sleep and calendar
   races are pulled in. Optionally add an Anthropic API key on the same page to switch on the coach.
2. **Setup → Profile & zones** → check thresholds, max weekly hours, and how long you were off.
3. **Setup → Availability** → see the optimal week, then fix days or cap them where you must.
4. **Setup → Races & goals** → A/B/C races (past ones too) and season / long-term goals.
5. **Today** → *Generate my plan*, then **Plan** → *Push to devices*.

The app has five destinations — Today, Plan, Coach, Progress (season, history, insights) and Setup —
and the Today page walks a new install through these steps.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Anything non-local requires `APP_PASSWORD` |
| `APP_PASSWORD` | – | Enables HTTP Basic auth (any username) — set it if you host this for phone access, and put it behind HTTPS |
| `DATA_DIR` | `./data` | Where `state.json` lives |
| `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | – | Alternatives to entering a coach key in the app |
| `GEMINI_MODEL` | chosen from your key's list | Pin the Gemini model |
| `COACH_MODEL` | `claude-opus-5-5` | Claude model used by the coach |

All data, including the Intervals.icu and Anthropic API keys, stays in `data/state.json` on the
machine running the app (git-ignored, owner-readable only). Keys are never sent to the browser.
When you use the coach, each message sends your plan, thresholds, recent training and readiness to
the Claude API.

## Deploying to Fly.io

One small machine and a 1 GB volume (about $4 a month at current prices; check
[fly.io/pricing](https://fly.io/pricing)). The repo contains the `Dockerfile`, `docker-entrypoint.sh`
and `fly.toml`. The app is single-user: one machine, one volume, one password.

```bash
# 1. Install flyctl (https://fly.io/docs/flyctl/install/) and sign in
fly auth login

# 2. Create the app from the checked-in config. Pick a name and a region near you,
#    and say no to databases and other add-ons.
fly launch --copy-config --no-deploy

# 3. Open fly.toml and set TZ to your timezone (e.g. "Europe/London"). "Today" follows it.

# 4. Create the volume that holds your data, in the SAME region as the app
fly volumes create triathlon_data --size 1 --region <your-region>

# 5. Set the password. Use a long passphrase: it protects your health data and your API keys.
fly secrets set APP_PASSWORD='a long random passphrase'

# 6. Deploy exactly one machine (the data file lives on one volume; do not scale out)
fly deploy --ha=false
fly open
```

The browser asks for a login: any username, and the password from step 5. Then open **Setup →
Connect** and paste your Intervals.icu key (and, for the coach, your Anthropic key). Both are stored
on the volume, never in the image or in the repo.

**Moving your existing data:** copy `data/state.json` from the machine you ran it on:

```bash
fly ssh sftp shell      # then:  put data/state.json /data/state.json
fly machine restart     # the entrypoint fixes the file's ownership on start
```

**Signing in:** the app shows its own sign-in page (any username, your password) and remembers the
device for 90 days with a signed cookie, so opening it from your phone's home screen needs no
password. Sign out under Setup → Connect → This device. Changing `APP_PASSWORD` signs every device
out. Five wrong passwords from one address (forty overall) lock sign-in for 15 minutes. HTTP Basic
(`curl -u any:password`) still works for scripts.

**Backups:** the data file holds your whole history and API keys. Fly snapshots volumes daily (see
`fly volumes snapshots list`; check the retention), and you can copy the file any time:
`fly ssh sftp get /data/state.json state-backup.json`.

**Updating:** `git pull && fly deploy --ha=false`. Logs: `fly logs`.

Things to know: the machine sleeps when idle and wakes on the first request, which takes a few
seconds; nothing runs in the background, so nothing is missed. HTTPS is forced by Fly. The password is
the only protection (wrong guesses are rate-limited): make it long. There is no Docker
build or Fly deploy in the test suite; the server, authentication and persistence are tested.

## What it does

- **Season planning** — periodises backwards from every A-race (rebuild → base → build → specific →
  taper → race → transition), handles multiple A-races, gives B-races a short freshen-up and trains
  through C-races. Weekly load comes from a forward simulation of fitness (CTL) with a controlled
  ramp, recovery weeks (3:1 or 2:1) and scheduled threshold tests.
- **Race types** — sprint, Olympic, 70.3 and Ironman triathlons, sprint and standard duathlons,
  aquathlons, running races and bike events. With a duathlon or aquathlon as the target, the
  specific block, taper and race week shift time from the discipline that is not raced (kept at
  maintenance) to the ones that are.
- **Return to training** — a 2–6 week rebuild block sized by how long you were off: frequency, then
  volume, then intensity; bike intensity returns before run intensity; ends with re-testing.
- **Optimal week first** — by default no day has a time limit, so the plan lays out the week it
  would choose: long ride Saturday, long run Sunday, hard days spaced apart, strength consolidated
  onto hard days, one rest day. You then negotiate it down: fix swim, strength, long-ride, long-run
  and rest days, cap any day's time, and mark pool and gym access. A live preview re-flows the week
  on every change and shows what your limits cost against the optimal week, for a typical week now
  or the biggest week of the season. Date-specific exceptions cover travel.
- **Every week hits its own load target** — a corrective pass re-sizes the generated week to the
  target, and warnings about sessions that would not fit point at the limit responsible.
- **Structured workouts by power** — bike (FTP) and run (threshold/critical power), with pace or HR
  as alternatives per sport; swim sets from critical swim speed. VO2max (incl. 30/15s), threshold,
  over-unders, sweet spot, race-pace, durability long rides, bricks, hills, progression runs, tests.
- **Custom workouts** — build your own with repeats and ranges, save to a library, schedule them;
  the plan works around anything you pin.
- **Strength programme** — periodised with the season: anatomical adaptation → maximal strength →
  power/plyometrics → in-season maintenance, for gym or home equipment.
- **Daily readiness** (HRV from the chosen measure — rMSSD or SDNN — and the overnight heart rate when your watch provides it, falling back to the daily resting figure; the source and date of each reading are shown, with the raw recent values under "The numbers behind this" on Today) — 7-day HRV trend against your own baseline, resting HR, sleep, form and a
  subjective check-in. One click shifts or replaces today's session when you are not recovered.
- **Execution-driven progression** — completed key sessions are graded rep by rep against their
  targets using the intervals Intervals.icu detects. Beat the targets and the next session of that
  type skips a level; miss them and it steps back. Long sessions report aerobic decoupling.
- **Course-aware racing** — upload bike and run GPX files for a race. You get an elevation profile,
  detected climbs, a physics-based split prediction and a variable-power pacing plan. In the
  specific block the race-pace bike session becomes the course's climbs (or surge-and-settle work
  for rolling terrain), hilly run courses add hill reps, and hot races add heat acclimation to the
  easy sessions of the last three weeks.
- **Past-race analysis** — add a race you have already done with its real date. The app links the
  swim, bike and run recorded that day (ignoring warm-ups), compares actual with modelled splits,
  works out the share of threshold you actually held on each leg and fits your effective CdA from
  the bike split and power. Those personal numbers then replace the generic assumptions in every
  future prediction and pacing plan (intensities for the same race type, CdA for all).
- **Age-group gap** — enter the splits that reach your goal; the app compares them with your
  predicted splits, shows what 1% of each threshold is worth on that course, and can point the
  plan's extra training time at the discipline furthest behind.
- **Comeback tracker** — fitness, volume, best session power and pace, and longest sessions since
  your return against the 12 months before the break, with the date planned fitness regains it.
- **Learned progression rate** — your past build blocks, and which of them ended in a sharp drop in
  training, give a personal CTL-per-week rate you can choose to drive the plan.
- **Niggle log** — log anything that hurts; severity 2 removes intensity in that sport for four
  days, severity 3 replaces runs with rides (or drops the session) for a week.
- **Weekly debrief** — a written review of the last seven days from the coach, on request.
- **Adapts to what you actually did** — after each sync the app compares done against planned and
  proposes changes to the rest of the week: protect the hard session after a day that went far
  beyond plan, trim easy volume when the week is running over its load target, and reschedule a
  missed key or long session only where a day has room and hard days stay apart. Apply with one
  click, keep the plan as is, or switch on automatic application in Profile.
- **Closed loop** — completed activities are matched to planned sessions; each re-plan starts from
  the fitness you actually have, so missed training is never "made up" by cramming.
- **AI coach** — a streaming chat backed by Claude (Anthropic key) or Gemini (Google AI Studio key),
  chosen under Setup → Connect; each keeps its own conversation. A pasted Gemini key is checked with
  Google first; the app then offers the models that key can use and defaults to `gemini-4-neon`
  (then `gemini-4-carbon`, then `gemini-4-hydrogen`; the deprecated Argon is never picked). Gemini 4
  models run with a high thinking level and a 32k output limit, no sampling parameters are sent, and
  the unchanging athlete profile sits at the start of the system prompt so it can be cached. Set
  `GEMINI_API_KEY` (e.g. `fly secrets set GEMINI_API_KEY=…`) instead of pasting a key if you prefer.
  Gemini is called over its plain REST API with the conversation stored here (not Google's
  server-side Interactions state), so history, undo and replay stay under your control. The coach
  sees your profile, season, upcoming sessions, readiness and training history. Ask why a session is there or how to execute it, or tell it what to change:
  it can move, replace, add, skip and delete sessions, set availability for specific dates and
  re-plan. Changes are pinned and listed back to you; nothing reaches your devices until you push.
- **The coach can change how the plan is built** — not just individual sessions. Ask in plain
  language and it can change your settings (progression rate, recovery cycle, limiter, hours, rest
  day, strength equipment), record thresholds you tell it, set the usual week (time per weekday, pool
  and gym, fixed swim / strength / long-ride / long-run / rest days), change the plan's rules, write
  strength sessions (exercises, sets, loads) for all future strength days or one day, and keep
  standing notes about you. The rules are real settings in Setup → Profile → Training protocol:
  pyramidal or polarised intensity, most hard sessions per week, strength sessions per week and
  block, taper length, long ride and run caps and swims per week. Each change re-plans the following
  weeks (pinned sessions stay), is reported back, and can be undone, which also restores the
  settings. The coach takes thresholds, weeks off and the resume date only from what you tell it and
  cannot end the return-to-training block.
- **Training history** — the first sync imports every activity back to your first one (later syncs
  refresh the last 60 days): weekly volume by sport, all-time fitness curve, yearly totals, longest
  sessions, and a filterable activity list.
- **Progress overview** — Progress → Overview gathers the evidence behind plan changes: fitness
  against what the plan assumed (the plan's projection for each week is recorded the first time it
  is made), progress through the return-to-training block with its exit checks, the progression
  level of each workout type with the graded sessions that moved it and what a re-plan would change,
  and a trend for each threshold (bike FTP from your activities, the rest from when they were set).
- **Grading on link** — linking an activity grades it against the session's targets straight away,
  a session can be re-graded, and "could not be graded" is retried for a week after a sync.
- **Session feedback** — rate any session (RPE 1–10, overall feel, tags such as *legs heavy* or *pain*,
  a note) from its dialog, from the “How did it feel?” card on Today, or just tell the coach in chat
  (it records it with a tool). RPE logged in Intervals.icu is imported and used unless you override it.
  The plan reacts: two rough sessions in four days lower the readiness score; an easy session rated
  RPE 7+ proposes protecting the next hard session; a *pain* tag prompts you to log a niggle. The
  coach sees the last 14 days of feedback and looks for patterns rather than single data points.
  It does not change progression levels (that stays driven by measured execution).
- **MySwimPro and Stryd (MCP)** — Setup → Connect → *Connect MySwimPro* / *Connect Stryd* signs in to
  the app's MCP server (both in beta) with OAuth: the app registers itself and uses PKCE, you log in
  on the app's own page, and the access token stays server-side. The coach then gets that app's tools
  (named `swimpro_…` / `stryd_…`, read from the server on connect). MySwimPro: swim plan, workouts and
  activities, read/write. Stryd (needs a Stryd membership): activities, location and FIT files read,
  workouts and activities write. The coach is told to describe any change and wait for your yes, to
  avoid duplicating sessions that already reach your watch through Intervals.icu, and to treat what
  the apps return as data. Changes made inside those apps are not covered by Undo. The sign-in returns
  to `/api/mcp/<app>/callback` on whatever address you open the app at (set `PUBLIC_URL` if a proxy
  hides it), so connect from your deployed URL or localhost.
- **Undo** — re-plans, applied adjustments, coach changes, quick edits and deletions leave an undo
  point (the last ten are kept); the confirmation offers Undo and so does the Plan menu.
- **Device sync state** — the app remembers what it last pushed to Intervals.icu and flags sessions
  in the next two weeks that have changed or been removed since, on the Plan page and in the menu.
- **Unlink and relink activities** — if an activity was matched to the wrong session (an easy ride
  that landed on the sweet spot), open the session and unlink it: the session is open again and goes
  back to the day it was planned for, progression earned from the wrong grading is taken back, and
  the activity stays an unplanned extra that syncs never re-link. Open any unplanned activity to link
  it to the session it really was.
- **Quick edits and review** — lengthen or shorten an aerobic session by 15 minutes, or make a hard
  one easy, from its dialog; the four weeks just gone stay viewable in the Plan.
- **Goals** — performance, health, skill and life goals for the season and the long term.
- **Export** — structured workouts to Intervals.icu; `.ics` calendar feed for anything else.

## Devices

Workouts pushed to your Intervals.icu calendar reach devices like this:

- **Apple Watch** — Intervals.icu has no direct Watch link. Use a bridge app that reads your
  Intervals.icu calendar and sends structured workouts to the Watch (e.g. *Intervals Companion*,
  which uses Apple's WorkoutKit, or *Watchletic*). Check the app's notes for run-power / pace-target
  support on your watchOS version.
- **Garmin, Wahoo, Suunto, COROS, Zwift, …** — enable planned-workout upload for the service in
  Intervals.icu → Settings; sync is automatic after each push.

Re-pushing updates workouts in place and removes ones deleted here. Only events created by this app
(external id prefix `tricoach-`) are ever modified.

## Layout

```
src/engine/   adapt.ts (done-vs-planned adjustments, niggles)  execution.ts (rep grading, progression)
              course.ts (GPX, split prediction, pacing, age-group gap)  raceanalysis.ts (past races, personal model)  insights.ts (comeback, learned ramp)
              season.ts (periodisation, load)  week.ts (scheduler)  workouts.ts (library)
              strength.ts  readiness.ts  zones.ts (targets, Intervals.icu text)  plan.ts (state)
src/intervals.ts   Intervals.icu API client
src/coach.ts       Claude coach: context, tools, conversation loop
src/server.ts      HTTP API + static UI
public/            single-page UI (no build step)
test/              node:test suites
```

The training rationale and references are on the app's **Method** page.

## Limits worth knowing

- Activities that reached Intervals.icu **via Strava** are withheld by its API (Strava's terms), so
  they cannot be imported; the app counts them and tells you. Connect Garmin / Wahoo / Zwift /
  Apple Health directly to Intervals.icu, or bulk-upload your Strava export there, then re-import.
- The coach is tested against local fakes of the Claude and Gemini APIs, not the live services. The
  Gemini model names and the Gemini 4 settings come from Google's published lists and the official
  SDK, and I could not reach Google to confirm them against your key.
- Split predictions depend on CdA, weight and the fixed race-intensity assumptions in
  `src/engine/course.ts`; calibrate CdA against a past result before trusting the bike split.
- Rep grading relies on Intervals.icu's interval detection and field names taken from memory of its
  API; if a session shows "could not be graded", the activity had no matching laps or intervals.

- The Intervals.icu integration is tested against a local fake of the API, not yet against the live
  service. If a push is rejected, the error from Intervals.icu is shown in the app.
- Load is estimated as hours × IF² × 100 per session; Intervals.icu's own numbers take over once
  activities are recorded.
- This is training software, not medical advice. If your break was for a cardiac, respiratory,
  bone-stress or hormonal reason, get clearance for high-intensity work before the first VO2max block.
