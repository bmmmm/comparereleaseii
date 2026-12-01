# Watchdog: continuous release monitoring

`comparerelease watch` turns the checker into a supply-chain watchdog: point
it at a list of repos, run it from cron/launchd, and every NEW release gets a
full fact-check the moment it appears. No new releases means a no-op run
(one API call per repo). GitHub repos are listed as `owner/repo`; any
Forgejo/Gitea or GitLab repo joins the same list by URL (`repoUrl`) — polled
over that forge's release API, checked through a cached clone.

This page uses the short `comparerelease` name throughout, because a
scheduler wants one command it can call. From inside a checkout:
`ln -s "$PWD/bin/comparerelease.mjs" ~/.local/bin/comparerelease`. Every
command here works the same as `gh comparereleaseii watch …` if you installed
the extension instead — then `gh` is what has to be on cron's `PATH`.

```console
$ comparerelease watch --config watch.json
restic/restic: up to date (v0.19.1)
juanfont/headscale: checking v0.30.0…
juanfont/headscale: v0.30.0 → score 94 (solid)
watch: 4 repos · 1 new release(s) checked · 0 flagged · judge calls: 3 fresh · 0 from cache · index reports/index.html · exit 0
```

The log on stderr carries UTC timestamps (ISO 8601) so a run and each checked
release can be placed in time: the first line is `watch: run started <time>`
(`backfill: run started <time>` for backfill), each `<repo>: checking <tag>…`
line ends with the check's start time in parentheses, and the summary line ends
with `· finished <time> · <seconds>s`.

Each checked release writes `reports/<repo>/<tag>.{html,md,json}` and
regenerates `reports/index.html` — a one-page overview with red rows for
flagged releases; every row links to its full report (click anywhere in the
row), and the score components (correctness · completeness · risk) sit next
to the trust score. The repo name opens that repo's own history page
(`reports/<repo>/index.html`) — the full score series, verdict composition
per release, the promise ledger, and an author ledger: per-identity facts
accumulated across checked releases (first seen, commits, sensitive-path
and binary commits, forge-attribution history, bot tag) plus each release's
identity count, first-appearances and top-identity commit share. Facts
only, by design: no trust ratings on people in either direction. The forge
is the small ↗ right after the name (releases link out the same way);
repos that haven't had a release since being added are listed as waiting —
no history page yet, so their name still links to the forge — and the
index always mirrors the configured list. Above the table, tiles aggregate
the watchlist (repos, flagged, broken promises, score distribution);
columns sort on click and a toggle shows flagged rows only; below it, a
release feed lists every checked release across repos, newest first. The
same feed is written as static Atom to `reports/feed.xml` (relative links —
serve the reports directory and any feed reader can subscribe).

## How state works

A state file remembers the last checked release per repo (default:
`$XDG_STATE_HOME/comparereleaseii/watch-state.json`, i.e.
`~/.local/state/…` — override with `stateFile` in the config or `--state`).
The reports directory works the same way: `reportsDir` in the config, or
`--reports <dir>` on the command line.

- First run per repo: only the latest release is checked (no backfill
  surprise).
- Later runs: everything published since the last checked release, oldest
  first, capped at `maxPerRun` (default 3) per repo and run.
- A release is checked exactly once — re-runs cannot re-alert.
- State is saved after every successful check, so a crash never loses or
  repeats work.
- A failing check is retried on the next runs; after 3 runs failing on the
  same release, watch moves past it so newer releases still get checked.
  The skip is never silent: it is logged, and the release stays listed
  under "Unchecked releases" on the repo's history page — a gap there
  means "unchecked", not "fine".
- An empty release list for a repo whose state has already seen a release
  counts as a load failure, not as "up to date": a repository cannot go
  from released to never-released, so that answer is the API failing to
  load the list (GitHub's REST release list did exactly that for every
  repository for half an hour on 2026-08-17, while the rest of the API
  answered). The run warns, exits 2, and the cursor stays put — the next
  run retries. Only a repo with no recorded history keeps reading an
  empty list as "never released".
- One run at a time per state file. A run takes `<state>.lock` before it
  reads anything and drops it when it is done; a second run — the hourly job
  meeting a backfill that is still going — prints who holds the lock and
  exits 0 without checking anything. Two runs sharing a watch home used to
  each write a whole state file from the same starting point, and the second
  one silently dropped what the first had learned. A lock left behind by a
  crash is taken over automatically: it is honoured only while its process
  is alive. To work alongside a running check anyway, point `--state` at a
  copy.

## Backfill: solve the cold start

A fresh watcher is baseline-blind: the relative alert needs 3 checks for a
median and 6 for drift detection — with a monthly-release repo that is most
of a year. `watch backfill` checks the *past* releases the state never saw:

```console
$ comparerelease watch backfill --config watch.json --releases 10
$ comparerelease watch backfill gitea/tea --config watch.json --since 2024-01-01
```

- **Gap-free, oldest first — no sampling.** Each check verifies notes
  against *its own* diff (previous release → tag); sampling would leave
  commits no checked diff covers, holes in promise resolution and the
  author ledger, and scores that stop being comparable. How a long series
  is *displayed* is the history page's concern, not the record's.
- **Its own mode, not the catch-up.** When behind, the ordinary run
  prioritizes the *newest* releases (right for alerting) — the exact
  opposite of backfill. Releases newer than the state's cursor stay the
  ordinary run's job; backfill fills the gap behind it.
- **The cost is stated first.** Backfill prints how many releases each repo
  needs and a rough judge-time estimate, then asks; `--yes` skips the
  question for scripts. The release listing paginates as deep as the scope
  requires.
- **Resumable by construction.** State saves after every check and checked
  releases are never re-checked — an interrupted backfill continues where
  it stopped. A release that fails all 3 immediate attempts is recorded as
  unchecked (same skip mechanism as the watch loop) and the run moves on;
  several such releases in a row abort the run as "looks systemic".
- **Never alerts.** Historical alerts are noise: backfilled checks never
  fire `--notify`; `flagged` stays in the record and on the pages.
- Positional arguments restrict the run to some entries (state key,
  `owner/repo`, or the config's `repoUrl`).

Before a deep backfill, raise `historyLimit` in the config (default 20) —
it decides how many checks the state keeps per repo, and the long-view
sections can only render what the state keeps. The baseline median and
drift detection deliberately do *not* widen with it: they read fixed
windows of the newest checks (10 and 12), so years of old note culture
cannot dilute what "normal" means now.

## The long view

Once a repo's record holds 12 checks or more, its history page grows four
sections — same page, no second view, everything derived deterministically
from the state (no judge, works with `judge: "off"`). For a long history
the unit of narrative is not the release, it is the phase and the
exception: "is this still the project I trusted three years ago — and if
not, when did it change?" is a regime question no score line answers.

- **Phases** segments the record into stretches of stable behavior. A new
  phase opens on a confirmed change: a score-level shift of 20+ (the same
  magnitude the relative alert calls a drop), a top-author handover that
  holds, a commit-concentration jump, or a release-cadence change — each
  confirmed by the following checks, so a single outlier release stays an
  event instead of splitting the history. Per phase: period, releases,
  score median with range, identities and top share, cadence, issues, and
  what opened it — the transitions carry the information.

  A level shift is only read as the repo's doing when both sides were scored
  by the same rules. Every check records its **scoring generation**, and a
  shift across a generation boundary opens no phase: at that boundary the
  measuring stick moved, and saying otherwise would state something false
  about the project. The other three reasons read authorship and dates, which
  no scoring change touches, so they still fire. The score chart above marks a
  series that spans more than one generation and names where the boundaries
  are — see [SCORING.md](../SCORING.md#scoring-generations).
- **Event log** lists what stood out across the record: critical flags,
  level shifts, top-author changes, broken promises, and a first-seen
  identity immediately authoring half a release or more. Facts only, each
  entry links its evidence; when a long record has more than 20 events,
  the regime information outranks routine flags and the cut is announced.
- **Yearly distribution** compresses each year into one strip —
  min/median/max with every check as a dot that opens its report. Three
  hundred releases become a handful of readable rows.
- **Release calendar** shows one cell per month (count of releases, color
  by the month's median score bucket, tooltip naming each release) —
  cadence, gaps and level shifts as texture. Color never carries alone.

## Building the repo list

Your GitHub account already knows which repos you care about — `watch init`
turns that into a config interactively:

```console
$ comparerelease watch init
Repos from your GitHub account (watched, starred, notifications):

   1  anomalyco/opencode      2026-07  starred   AI coding agent, built for the terminal
   2  zed-industries/zed      2026-07  starred   Code at the speed of thought
   …
Watch which repos? numbers/ranges ("1,3-5"), "a" for all, empty to cancel: 1,4-6
4 repo(s) added to watch.json (created) — 4 watched total.
```

Sources (`--from`, default all three): `watched` — repos you subscribed to,
`starred` — your stars, `notifications` — repos whose release notifications
you actually received. Archived repos and repos already in the config are
filtered out; the list is sorted by recent activity.

For scripts and CI, or one-off changes:

```console
$ comparerelease watch add restic/restic      # validates the repo exists
$ comparerelease watch remove restic/restic
$ comparerelease watch list
```

`watch init` is GitHub-only by design (it reads a GitHub account). Repos on
any other forge join by URL — validated the same way: the add fails with the
reason if no release API answers, because the poll needs one:

```console
$ comparerelease watch add --repo-url https://gitea.com/gitea/tea
gitea/tea (forgejo at https://gitea.com) added to watch.json.
$ comparerelease watch remove https://gitea.com/gitea/tea
```

Private forge repos need the matching token exported where watch runs:
`FORGEJO_TOKEN`/`GITEA_TOKEN` or `GITLAB_TOKEN`. A plain git host without a
release API cannot be watched (nothing answers "is there a new release?") —
those repos can still be checked one-off with `--repo-url`.

All list commands default to `./watch.json`; pass `--config <file>` to use
another path. They only touch the `repos` array — `defaults`, `notify` and
every other setting survive edits. `add` and `remove` are idempotent:
re-adding a present repo or removing an absent one is a no-op, exit 0.

## Config format

```json
{
  "reportsDir": "reports",
  "maxPerRun": 3,
  "historyLimit": 20,
  "notify": "ntfy publish releases",
  "defaults": {
    "engine": "openai",
    "escalate": "auto",
    "notifyBelow": 65
  },
  "repos": [
    { "repo": "restic/restic" },
    { "repo": "juanfont/headscale" },
    { "repo": "orhun/git-cliff", "tagPattern": "^v\\d" },
    { "repo": "dani-garcia/vaultwarden", "baseline": 8 },
    { "repoUrl": "https://gitea.com/gitea/tea" }
  ]
}
```

`defaults` applies to every repo; each entry can override it. Exactly one of
`repo` (GitHub) and `repoUrl` (any Forgejo/Gitea/GitLab URL) per entry; a
`repoUrl` entry's state key is the URL unless `label` renames it, and its
report directory is the URL's path-safe form (`https_gitea.com_gitea_tea`). Per-repo options: `judge`, `engine`, `model`, `openaiUrl`,
`escalate`, `escalateModel`, `failOn`, `minCoverage`, `baseline`,
`concurrency`, `includePrerelease`, `tagPattern`, `notifyBelow`,
`notesFile`, `label`, `components`, `expand`, `audience`, `findings`,
`rules`.
Relative paths (`reportsDir`, `stateFile`, `notesFile`) resolve against the
config file's directory.

`tagPattern` (a regular expression) decides which tags are releases at all:
non-matching tags are never polled, counted as skipped or backfilled —
`"^v\\d"` keeps a repo's `nightly-20260803` tags out of the watchlist. An
invalid pattern is rejected when the config loads, with the entry named;
`null` on an entry switches an inherited defaults pattern off. The same
pattern scopes what a check compares against: the base release (from the
release list, and on a forge entry from the clone's tags when that list holds
no base) and the `--baseline` history skip non-matching tags, on top of their
own rules (tag prefix, prerelease exclusion). So under
`"^v\\d+\\.\\d+\\.\\d+$"` a `v1.2.99-nightly.3` published as a full release
never becomes `v1.3.0`'s base (`"^v\\d"` still admits it). When no earlier
release matches, the check is treated like the repo's first release (same
rules, same limits) and the message names the pattern. One limit is new.
The base is searched in a release listing: the watch poll of a GitHub or
GitLab entry reads the newest 100 releases, backfill reads deeper. If that
listing holds 100 or more releases and the pattern admits none of those
older than the release, the check fails with a message naming the pattern
instead of falling back to a nightly. Tag names are input the watched repo
chooses, so prefer anchored, simple patterns (`^v\\d`) over nested
quantifiers.
`minCoverage` flags a release whose completeness score (the share of
changed lines the notes cover) is below the number — the same gate as the
CLI's `--min-coverage`.

`components` declares first-party components behind version pins that cannot
name their own repo — a bare Makefile variable, an `ARG`. Pin name →
owner/repo (or repository URL):

```json
{ "repo": "opencloud-eu/opencloud",
  "components": { "WEB_ASSETS_VERSION": "opencloud-eu/web" } }
```

A pin that names its repo itself (a go.mod module path, a versioned download
URL) is classified by owner without any config; the report's "Version pins
moved" section then links the component's release directly. The CLI spelling
for a one-off check is `--component WEB_ASSETS_VERSION=opencloud-eu/web`.

A loadable first-party bump is also **sub-checked**: the component's own
`(from, to)` range runs through the same pipeline — depth 1, never the
component's own pins — and the summary lands under the pin in every report.
The sub-check shares the clone and verdict caches, so a component that is
itself on the watchlist costs nothing extra beyond its first check.
`"expand": false` (per repo or in `defaults`) disables it; the CLI spelling
is `--no-expand`.

With a judge engine, each release's diff is also read into typed,
audience-tagged **findings** ("what shipped") — blind to commit messages by
construction. `audience` names the repo's default lens, i.e. who decides
updates here: `"operator"` (hosts it), `"integrator"` (builds against it)
or `"user"` (runs it themselves). Reports render that audience's findings
first and fold the rest behind a count; security findings render under
every lens, and unset renders unfiltered. It is deliberately pure config —
no heuristic guesses it, because a silently wrong lens hides the findings
the real audience needed. `"findings": false` disables the pass; the CLI
spellings are `--lens` and `--no-findings`.

### Rules: "tell me when this area moves"

A score answers "do these notes match this diff". `rules` answers a
different question — "did the part I care about move at all?" — and a hit
flags the release on its own when its match list differs from the preceding
recorded release of the same watch entry, whatever the score says:

```json
{ "repo": "opencloud-eu/opencloud",
  "rules": [
    { "name": "auth", "paths": ["src/auth", "**/oidc"] },
    { "name": "schema", "surface": ["migrations"] },
    { "name": "new traffic", "surface": ["hosts", "envVar:OIDC_ISSUER"] },
    { "name": "breaking", "findingKinds": ["breaking", "security"] }
  ] }
```

Each rule needs a `name` (unique in the list — it is what the alert says)
and at least one anchor:

- **`paths`** — directory globs. `*` stands for exactly one path segment,
  `**` for any number including zero, and a pattern anchors a *directory*:
  `src/auth` fires on `src/auth/token.go`, and on nothing in `src/authz`
  (segments are compared whole). Anchor directories, not files: chaining the
  reports of a 109-release corpus, depth-2 directories recur across a repo's
  later releases 74–98 % of the time while exact file paths recur 22–60 % —
  a file anchor mostly stops firing instead of firing, and file- and
  symbol-level anchors are deliberately not offered for that reason.
- **`surface`** — a layer of the deterministic release surface:
  `migrations`, `apiRoutes`, `hosts` (a hostname the changed source starts
  or stops talking to), or `envVar:NAME` for one named variable. There is no
  bare `envVars` layer on purpose: a release that touches environment
  variables at all adds 66 of them at the corpus median, which is spam, not
  a subscription.
- **`findingKinds`** — `breaking`, `security`, `behavior`, `feature`,
  `internal`. These come from the judge engine reading the diff, so a hit
  that has nothing else behind it is marked **judge-based** everywhere it is
  shown: the dashboard puts a `*` behind the rule name, the history page
  spells it out. A path or surface hit rests on the deterministic pass and
  carries no such mark.

A rule that names an unknown layer, an unknown finding kind, no anchor at
all, or a name a sibling rule already uses is rejected when the config
loads. Every one of those shapes fails the same way if it is allowed
through — the subscription is silently off, and a quiet dashboard reads as
"the area did not move".

`rules` inherits through the ordinary `defaults` merge, which means an
entry's list **replaces** the defaults' list; it does not extend it. A repo
that needs the shared rules plus one of its own repeats the shared ones in
its own list.

An identical hit for the same rule on the immediately preceding recorded
release does not flag or notify again on its own. Comparison uses publication
order (check time when undated), never a future release during backfill or a
hit from another watch entry. A release without that hit resets it; a changed
match list fires again. Without recorded predecessor hits the first check
fires normally. Historical records are not rewritten when backfill inserts
an earlier release.

The state keeps every `ruleHits` entry and adds `repeated: true` to repeats.
The repo history labels these **repeated — no rule alert**; the dashboard and
live run message name only new hits. Capped lists additionally carry a
`matchDigest` of the complete sorted list, so a changed hidden tail still
fires. Old capped hits without that digest cannot prove equality and fire
once more. Per-release `--json` reports and claim verdicts are unchanged.

The dashboard row names the rules a release moved, and the repo's history
page lists what matched — the paths, the migration files, the added host,
the finding sentence. That page also watches the rules themselves: once ten
or more checks have been recorded under a rule and it has matched nothing in
any of them, it says so. Directory anchors *mostly* survive a repo's own
moves, and "mostly" is why a long silence is worth re-reading against the
current tree rather than taking as calm.

Backfilled checks record their hits like any other check and never notify —
the same rule the rest of backfill follows.

The judge defaults shown above are the recommended watchdog setup: a local
OpenAI-compatible model (Ollama/MLX/vLLM) does the bulk verification for
free and in private, and `escalate: "auto"` sends release-critical verdicts
(`no-evidence`, `contradicted`, security claims) to a stronger engine when
one is available. Run `comparerelease --calibrate --engine openai` first to
check your local model against the golden set. No local server? Set
`"engine": "claude-cli"` or `"engine": "api"` in `defaults`.

## Reading the first run

A fresh watchlist's first run flags a lot — that is expected, and most of
it is information, not attack:

- **Thin release notes score low honestly.** A project that ships 187
  commits under 11 bullet points gets a single-digit completeness — the
  score says "these notes don't tell you what changed", not "this release
  is malicious". If that is a repo's normal culture, lower its
  `notifyBelow` or set `"failOn": "none"` per repo, and let the critical
  risk flags (install hooks, undocumented auth/crypto changes) do the
  alerting.
- **Changelog-only repos can't be checked.** A repo that contains no
  source (release notes describe a product built elsewhere) gives the
  checker nothing to diff against — every claim lands on a version-bump
  commit. Take it off the list.
- **Monorepo product tags and parallel maintenance lines** are handled:
  the base release must share the tag prefix (`cli-v…` diffs against the
  previous `cli-v…`) and prefers the same major line (`v3.7.9` against
  `v3.7.8`/`v3.6.x`, not the `v2.11.x` backport released in between).

## Flagging and notifications

A release is flagged when any of these hold:

- the exit gate fails (`failOn` — the watch default is `contradicted`,
  lenient on purpose: honest releases often carry unprovable claims such as
  private security advisories, and alerting on every one is fatigue; set
  `"failOn": "no-evidence"` per repo for the strict CI-style gate),
- a critical risk flag fired (install hooks, undocumented auth/crypto
  changes, silently added dependencies, …),
- the trust score is below `notifyBelow` (default 65) — or, once three
  checks exist, at least 20 points below **this repo's own median**, which
  replaces the absolute bar (a repo that always sits near 25 stops crying
  wolf; one that always sits near 95 now alerts at 75),
- the repo's own level has slid: with six checks or more, the median of the
  newer half is 20 or more below the median of the older half. The relative
  bar fires once on a step down and then the lower level *is* the normal it
  compares against — this catches the case where nothing looks anomalous
  because the anomaly became the baseline,
- three checks in a row were **judged without a judge**. When the engine is
  asked and cannot answer, the claim keeps the deterministic reading, which
  is by construction the *milder* one — so an outage does not show up as a
  dip in the series. The scores keep arriving, slightly generous, and every
  other signal here reads them as this repo's level. One release is a warn
  flag on that release; three consecutive checks is the finding, and the
  streak is counted in the order the checks *ran*, so a backfill cannot hide
  a live outage in the middle of a release-ordered series. `judge: "off"` is
  a configured choice, not a silence: nothing was asked, so nothing fell
  back. The dashboard row and the repo's history page both say how long the
  judge has been quiet, each affected release carries its own unjudged
  count, and the Atom feed names it per check — a reader told only the score
  is told the flattering half. After fixing the engine, re-check with
  `--no-cache`.
- a **rule** fired with a new match list: the release moved an area this
  entry subscribes to (`rules`, above). One hit is enough — a subscription is not a threshold,
  and the score has no say in it. The row and the history page name the rule
  and what matched, and a hit resting on finding kinds alone is marked as
  judge-based wherever it appears.

With `--notify <cmd>` (or `"notify"` in the config) every flagged release
runs `<cmd> <path-to-json-report>` — composable with whatever you have:

```console
$ comparerelease watch --config watch.json --notify 'ntfy publish releases'
$ comparerelease watch --config watch.json --notify '~/bin/release-alert.sh'
```

The command receives the JSON report path as its single extra argument;
`jq` the details you care about in your script. The exit code of `watch` is
the worst result of the batch (`0` all green, `1` a gate failed, `2` an
error) — CI-friendly.

## Self-test: prove the red path works

From a checkout of this repo, add the fabricated-notes fixture as a
negative control — it must show up red in the index:

```json
{ "repo": "dani-garcia/vaultwarden", "label": "fabricated-control",
  "notesFile": "test/fixtures/vaultwarden-1.37.0-fabricated.md" }
```

(`label` keeps its state and reports separate from the honest vaultwarden
entry and is shown in the report header — `dani-garcia/vaultwarden
(fabricated-control)` — so the red report can never be mistaken for
vaultwarden's real release; `notesFile` is resolved relative to the config
file.)

## Scheduling

### The short way: `watch setup`

`comparerelease watch setup` asks the four operating questions interactively —
home directory (config, state, reports and log in one place, default
`~/release-watch/`), judge (detected from this machine, with the calibration
gate one answer away for a local model), schedule, and an optional notify
hook (test-fired once — a failing command is dropped unless kept
deliberately) — then writes the config and the schedule: on macOS a runner
script named `comparereleaseii-watch` plus a plist that executes it (macOS
names a background job by its program, so the job shows up under that name
instead of an anonymous "sh"), on other platforms a crontab line. It then
**prints** the command that activates the schedule (on macOS: copy the
plist into `~/Library/LaunchAgents` + `launchctl bootstrap`, so it survives
reboots; on cron: an append guarded against double-pasting). It only ever
writes files; nothing is installed. An existing config or state file is
adopted, not overwritten. The hand-wired recipes below do the same thing and
show the moving parts.

### cron

```cron
17 * * * * cd $HOME/release-watch && PATH=/opt/homebrew/bin:/usr/local/bin:$PATH comparerelease watch --config watch.json >> watch.log 2>&1
```

`gh` (and `claude` or your local model server) must be reachable from
cron's minimal PATH — hence the PATH prefix.

### launchd (macOS)

An executable runner script `~/release-watch/comparereleaseii-watch` —
macOS names a background job by its program (in `launchctl print`, System
Settings' Background Items, the bootstrap notification), so a named script
shows up as itself where a `/bin/sh -lc` wrapper would announce itself as
an anonymous "sh":

```sh
#!/bin/sh
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH
exec comparerelease watch --config "$HOME/release-watch/watch.json"
```

Then `~/Library/LaunchAgents/comparereleaseii.watch.plist`, and
`launchctl load` it:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>comparereleaseii.watch</string>
  <key>ProgramArguments</key><array>
    <string>/Users/you/release-watch/comparereleaseii-watch</string><!-- absolute on purpose: launchd expands no $HOME (path-guard:allow) -->
  </array>
  <key>StartInterval</key><integer>3600</integer>
  <key>StandardOutPath</key><string>/tmp/comparereleaseii-watch.log</string>
  <key>StandardErrorPath</key><string>/tmp/comparereleaseii-watch.log</string>
</dict></plist>
```

The PATH prefix in the script is what launchd's bare environment lacks —
`comparerelease`, `gh` and the judge engine live there. Point a static file
server (or just your browser) at the reports directory — `index.html` is
the dashboard.

### GitHub Actions (scheduled)

No always-on machine? A scheduled workflow runs the same watchdog in CI.
Commit your `watch.json` to the repo that hosts the workflow, and set
`engine` to `api` (with an `ANTHROPIC_API_KEY` secret) or `off` — the
`claude` CLI is not available on runners:

A flagged release makes the watch step exit 1 on purpose — the workflow must
still save the state and upload the reports on exactly those runs, hence
`continue-on-error` + explicit cache save/restore + the final gate step
(a plain `actions/cache` step skips its save when the job failed, which
would re-judge and re-alert the same release on every schedule):

```yaml
name: release-watch
on:
  schedule:
    - cron: "17 6 * * *"
  workflow_dispatch:
permissions:
  contents: read
jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7   # your repo — watch.json lives here
      - uses: actions/checkout@v7   # the tool — no install, runs from source
        with:
          repository: bmmmm/comparereleaseii
          ref: v0.15.1
          path: comparereleaseii
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - uses: actions/cache/restore@v6
        with:
          # State keeps alerts single-shot; the verdict cache keeps a re-check
          # of an unchanged release free (same prompt + engine + tool version
          # → same answer, from disk).
          path: |
            ~/.local/state/comparereleaseii
            ~/.cache/comparereleaseii
          key: watch-state-${{ github.run_id }}
          restore-keys: watch-state-
      - id: watch
        continue-on-error: true
        run: node comparereleaseii/src/cli.ts watch --config watch.json
        env:
          GH_TOKEN: ${{ github.token }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      - uses: actions/cache/save@v6
        if: always()
        with:
          path: |
            ~/.local/state/comparereleaseii
            ~/.cache/comparereleaseii
          key: watch-state-${{ github.run_id }}
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: watch-reports
          path: reports
      - name: Surface the watch verdict
        if: steps.watch.outcome == 'failure'
        run: exit 1
```

Caveats, honestly:

- **Cache eviction** (~7 days unused, size pressure) resets the state — the
  next run behaves like a first run and re-checks each repo's latest
  release, so in the worst case one release is re-alerted once. If that
  matters, commit the state file to a branch instead.
- **`github.token` is scoped to the hosting repo**: it cannot read private
  repos in the watch list, and its rate limit (1,000 requests/hour) can run
  out mid-batch — one checked release costs roughly `3 + commits +
  2×baseline` API calls. For private repos or busy lists use a fine-grained
  PAT in a secret, and consider a lower `baseline`.
- A red run means a flagged release — wire a notification onto workflow
  failure, or use `--notify` with something reachable from CI.
