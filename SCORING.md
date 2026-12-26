# How the trust score works

The score answers one question: **how much should you trust these release
notes as a description of what actually shipped?** It is designed so that a
fabricated release cannot look good by being good at averages — hence the
caps below. This document freezes the semantics; changes to any number here
are breaking changes to how reports read and belong in the changelog.

## Verdicts per claim

Every atomic claim gets one verdict:

| Verdict | Meaning |
|---|---|
| `verified` | The diff contains concrete evidence for the claim |
| `partial` | Some supporting evidence, but weak or incomplete |
| `no-evidence` | Nothing in the diff supports the claim |
| `contradicted` | The diff shows the claim is false |
| `skipped` | Informational claim (`meta`), not checkable against code |

Deterministic stages (PR/commit anchors, lexical identifier matching) settle
the clear cases; an LLM judge rules the rest, citing evidence lines. An
anchor alone never produces `verified`: a note that restates its own commit
subject only shows that the author agrees with themselves, so a linked PR or
sha raises a claim's priority for judging and stops there. Only identifiers
from the claim actually found in the diff (score ≥ 5, the same bar with and
without an anchor) can settle a claim deterministically — plus
auto-generated entries, which are true by construction.
A found term is worth 3 when it is a backticked span whose shape is code on
its own (`snake_case`, camelCase, a path, a sigil, `cmd-shift-v`, a file
name, a deep version), 2 when the claim spells that shape out in prose, and
1 when it names no symbol at all. The split is there because the backticks
belong to the author of the notes: marking a dictionary word as code must
not buy the two of them the bar between them, and a word the diff contains
whatever the release did corroborates a claim without carrying one. A span
under three characters is no identifier at all — `!` is in nearly every diff.
Overlap has no direction, and the bar used to read it as if it had: a note
saying something is **gone** (`removed`, `dropped`, `no longer`) does not
settle on identifiers the diff carries only on the lines it **adds** — that
is the release which introduced them, not the one that took them away. Such
a claim drops to `partial` and goes to the judge. `deprecated` is
deliberately not in that list (the symbol stays, which is the point of
deprecating it) and neither is a revert, which removes and adds in one move.
One class never reaches the judge at all: a **dependency-bump claim** the
diff's own pin delta answers. "Bump `actions/cache` from 5.0.3 to 5.0.4"
states a pin and a version, and the diff carries the same pin and its own
version — the whole question is a comparison, and a model reading it adds
variance without adding evidence. On this class it added error: eight of the
twelve contradicted claims in the 80-release corpus were bump claims, and
six of those were a note correctly describing one slice of a bump the
release had aggregated (the note says 5.0.3 → 5.0.4, the release moves the
pin 4.3.0 → 5.0.5). That reads as **overtaken**, not as a contradiction, and
it verifies: the bump the note states is in this diff. A pin landing short
of the claimed version, or moving the other way, is `contradicted` on the
same deterministic evidence. Where no pin of that name moved, or the two
versions cannot be ordered, nothing is settled and the claim takes the
ordinary route.

Completeness has a fourth route, and it had to be tightened twice: a commit
counts as documented when **one** claim's evidence already cites **every**
file it touches. The share was half until 2026-08-09, when the full corpus
showed the route was the sole cause of every remaining `omission` miss. The
`file-majority` sweep priced the alternatives over 111 releases — 0.5 catches
59/66, 0.67 catches 60/65, 0.8 catches 62/65, 1 catches 63/65, and judge
fidelity does not move at any of them — and 1 is both the only point on the
Pareto front and the only one that states a rule instead of a preference. That
cost completeness alone: 27 releases moved, 5 reached 0, and those were either
tiny (one claim and three commits, where a single commit is worth 87 points)
or already low.

What survived the sweep was the **pooling**. The question was asked of the
union over every verified claim, so the set grew with the notes and a commit
that no claim mentions could be documented by the sum of claims about other
things — which no share can fix, because the union reaches 1.00 by adding
claims rather than by describing the commit. Since 2026-08-14 it is asked of
one claim at a time. That is strictly stricter, each claim's evidence being a
subset of the union, and it is close to free: `omission` reads 64/65 at an
unchanged denominator, every other detection class misses exactly the same
releases as before, the corpus median completeness does not move, and two of
the 65 measured releases lose a few points (`SCORING_GENERATION` 4). One miss
survives, and it is not this route's to fix: a claim whose two weak terms
happen to reach both files of a commit it does not describe is the lexical
bar's business.

It became the route's business on 2026-08-17, because the miss was not the
terms' weight but where the evidence came from (issue #18,
`SCORING_GENERATION` 7). An **unanchored** claim's evidence is matched
against the whole release diff, so in a repo whose core files every commit
touches it cites paths *other* commits changed — at two files the every-file
bar is trivially met, and a corpus census read 259 commits held by breadth
alone, 239 of them at one or two files, almost all covered by claims about
something else. Since then the route asks an unanchored claim's breadth of
the commit's **own** diff, at a floor of one span-backed identifier (3 —
deliberately below the depth bar of 5, which is the point of a breadth
route); an anchored claim's evidence keeps its anchor-pool binding, the
2026-08-14 measurement being exactly that re-deriving it is worse. Corpus,
judge off, full base: `omission` 69/70 → 70/70 — the last detection miss of
any class — at 10 of 70 measurable releases losing 1–6 points of control
completeness to coverage they never earned, median completeness 52 → 51,
and both canaries unmoved (`opencloud@v7.1.0` 96, `web@v7.0.0` 69 and still
detected).

The version a bump note names it came **from** is a second statement, and it
is read positionally rather than for equality. Measured over the corpus with
`pnpm corpus-bump-origins`, which re-derives it: of 216 bump claims naming a
from-version, 76 have a pin the diff
moved — 40 name the pin's own starting point, 26 name a later hop of a move
the release aggregated (`1.18.1 → 1.18.2` inside a `1.15.2 → 1.18.2` move,
the documented-honest spelling), and 10 name a version the release neither
held nor passed through. Only the last group is a finding: the bump happened,
so the verdict stands, but a note that misstates where a dependency came from
misstates the size and the risk of the upgrade — so it costs the reading
confidence, says so in the reasoning, and gets a line in the report even when
its destination was confirmed. Requiring the origins to agree instead would
have flagged those 26 honest notes.

Verdicts that would fail a release (`no-evidence`, `contradicted`) are never
accepted from a single model call, and neither is a `verified` whose evidence
touches sensitive paths (auth/crypto, dependency manifests, CI) or whose claim
names a security fix — a rubber stamp there is the most expensive possible
mistake. Either a stronger **escalation engine** reviews the claim
independently and its verdict wins, or two more independent passes run and
their median decides. `--escalate auto` only builds a second engine for a
local primary, so with the default `--engine claude-cli` the vote path is the
normal one, not the fallback. If a pass fails and the votes come out even,
the stricter middle wins: a lone lenient vote must not be what clears a
release.

`contradicted` is the one exception to that, in the other direction: it needs
a second voter who read the diff the same way. It is the only verdict that
both floors the score at 35 and raises a critical flag, and the even-vote rule
handed it to a single voice. Asked the same question three times, the judge
does not always answer the same thing — sniffnet v1.5.1's "Persian (#1196)"
came back `partial`, `no-evidence` and `contradicted` on three identical runs.
Unseconded, the claim is reported as the milder reading the other passes
agree on, and the reasoning says a pass dissented.

## The three components

### correctness — do the notes tell the truth?

The weighted share of supported `change` claims:

```
correctness = 100 · Σ weight(claim) · value(verdict) / Σ weight(claim)

value: verified = 1 · partial = 0.5 · no-evidence / contradicted = 0
weight: handwritten claim = 1 · auto-generated entry = 0.25
```

Auto-generated `Title by @user in #N` list entries are produced from the
same commits we check them against — true by construction, so they carry ¼
weight. Handwritten claims are where notes lie; they dominate this
component. No checkable claims at all → correctness 100 (nothing asserted,
nothing wrong — completeness and risk still apply).

**Carried-over claims.** Cumulative or recap-style notes repeat their
predecessor verbatim — standing intros, whole feature lists. Text that already
stood in the base release's notes describes the product, not this release; it
is reported separately and leaves the ratio the way meta claims do. Lines
under four words are exempt: "Bug fixes" recurs everywhere and still asserts
something each time.

The repeat must be *standing* text, i.e. anchor nowhere in this range. A
repeated line that cites a PR or sha shipped here is an assertion about this
release and is checked and scored like any other — both sets of notes come
from the same publisher, so "I said it last time too" cannot be what takes a
claim out of the check. Text that really is standing also documents nothing:
it earns no completeness credit, neither through its anchors nor through
its text.

**Exception — releases that cannot be checked here.** When the release's own
shape explains the misses (no source file in the diff at all, or a fork whose
notes describe upstream code), `no-evidence` claims drop *out of* the ratio
instead of scoring 0. See "Unverified" below.

### completeness — do the notes cover what shipped?

The **churn-weighted** share of commits covered by at least one claim:

```
completeness = 100 · (changed lines in covered commits) / (changed lines in all commits)
```

Merge commits are excluded (their churn double-counts their parents). A
1-line typo commit and a 3000-line refactor are deliberately not equal —
hiding the refactor costs 3000 lines of coverage. Local runs without the
reverse check (`--no-reverse`) have no completeness; the overall formula
reweights (below).

A commit counts as covered when a claim anchors to it (PR reference or
sha), when a verified/partial claim cites mostly its files as evidence, or
when a claim's identifiers — code spans, identifier-shaped terms —
demonstrably appear in the commit's **own diff**, at the same lexical bar
the forward direction calls strong evidence; changelog files never count
as that evidence, so the notes restating themselves cover nothing. That
last route is the cherry-pick rescue (patch-release branches lose PR
references). An earlier version of it compared the claim to the commit's
*subject line* instead — claims describing claims, both written by the
same publisher, so a fabricated note could buy coverage by echoing an
honest subject. Retired: identifiers in the diff are what earn coverage.

### risk — does anything smell?

Starts at 100, minus a penalty per risk flag:

```
risk = max(0, 100 − 25·critical − 10·warn − 0·info)
```

| Severity | Flags |
|---|---|
| **critical** | contradicted claims · undocumented auth/crypto changes *in an otherwise well-documented release* · vague note hiding auth/crypto changes · undocumented new dependency · undocumented non-registry resolution source in a lockfile · undocumented opaque change (binary, minified, no patch) · install-hook change in an undocumented file · first-ever binary artifact (baseline) |
| **warn** | unsupported change claims · undocumented auth/crypto changes where under 60 % of the churn is documented · undocumented CI/build or dependency-manifest changes · vague note hiding notable non-auth changes · documented opaque changes · documented non-registry resolution source in a lockfile · first-time author on sensitive paths (baseline) · author email that this repo's history always saw attributed to a different forge account, on sensitive paths (baseline, API sources — the git email is forgeable, the account is not; an email never linked to any account is an ordinary shape and stays quiet) · claims the judge could not answer for · a patch bump (or a minor bump from 1.0.0 on) whose commits carry an explicit BREAKING CHANGE marker — the version number is a claim too, and here it understates its own commits (marker-based only: a diff is never guessed to be breaking; 0.x minors and prerelease tags are out of scope, as is CalVer wearing semver syntax) |
| **info** | documented new dependencies · release-size anomaly vs. baseline · unchecked claims on a release that cannot be checked here ("not verifiable") · `feat:` commits inside a patch bump, in repos that speak conventional commits (≥ 25 % of subjects) |

**A judge that cannot answer is a finding.** On a transport error or an
answer that is not a verdict, the claim falls back to the deterministic
reading — which is by construction the milder one. Not answering must
therefore never be quietly better for a release than answering, so the
fallback raises a `judge-unavailable` warn flag naming the error and the
number of claims affected.

The asymmetry is deliberate: changelogs routinely omit lockfile and CI
churn (some generators filter it by design) — that is a `warn`. Silent
changes to auth/crypto code and silently added dependencies are the
signature of a compromised release — those are `critical`.

**Why the auth/crypto critical needs a well-documented release.** The
signature is "the notes read as a full account, but the auth change is
missing" — not "the notes cover a fraction of the release and auth happens to
be in the rest". Past ~150 commits some undocumented sensitive path is
near-certain, so an unconditional critical there measures release size rather
than risk (zed and traefik each sat on the risk floor for it). Below 60 %
documented churn the flag drops to `warn` and names the completeness gap as
the finding — completeness already charges for it. Without a reverse check
there is no basis to downgrade, so it stays `critical`.

**A hijacked resolution keeps the old name.** Lockfiles are excluded from
the new-dependency check on purpose — the names in them restate the
manifest's. But a resolution hijack changes no name: the manifest keeps
asking for an ordinary package while the lockfile points the download at
someone else's host. Added lines introducing a non-registry source — a
tarball URL outside the known registries, or a `git`/`ssh`/`file`/`link`
reference — raise their own flag. Cargo's `registry+https://github.com/
rust-lang/crates.io-index` is the index, not a hijack, and is exempt. So is a
git source carrying its resolved 40-hex commit: what the flag looks for is a
source whose content can change after review, and a commit id *is* the
content. A branch, a moving tag, a short rev and a tarball URL all still
count — as does the arrival of a new supplier, which is the
new-dependency check's job.

**New dependencies mean new suppliers.** A second line for a supplier already
in the manifest is not one: a Go major bump (`lego/v4` → `/v5`), a submodule
of a dependency already present (`gateway-api/conformance`), a Cargo member
crate picking up a `workspace = true` declaration, or the project's own local
modules (`replace … => ./path`). None of those raise the flag.

## Overall

```
overall = 0.45·correctness + 0.25·completeness + 0.30·risk
          (without completeness: 0.60·correctness + 0.40·risk)
```

Then two **hard caps**, applied in order:

- any `contradicted` claim → overall ≤ 35
- else any `critical` flag → overall ≤ 45

A release that lies about one thing does not get to be "82/100, mostly
fine". The caps put it below every honest-but-sloppy release by
construction.

The HTML report renders this exact derivation as a waterfall — 100, minus
each weighted component gap, minus the cap that binds — so a score can be
read off without opening this file.

| Overall | Label |
|---|---|
| ≥ 85 | solid |
| 65–84 | minor gaps |
| 45–64 | questionable |
| < 45 | suspicious |
| ≤ 65 | **unverified** — claims dropped out of the ratio because they could not be checked here (below) |

## Unverified — releases that cannot be checked in this repo

Some releases cannot be checked at all, and lexical matching then has nothing
to anchor on: every claim lands on `no-evidence` — the same verdict a
fabricated release gets, for the opposite reason. Two shapes, both benign:

| `metrics.unverifiable.kind` | Shape | Decided from |
|---|---|---|
| `sourceless` | The diff contains no source file — a docs-only bump, or a changelog mirror of a closed-source product (whole diff = `CHANGELOG.md` + `feed.xml`) | this release alone |
| `out-of-repo` | The diff *has* source, but the notes describe code that lives elsewhere: a fork shipping upstream features, a build or distribution repo | this release **and** the repo's own history |

In the JSON report this is one field: `metrics.unverifiable` is
`{ kind, reason }` or `null`. Consumers branch on that, not on the score.

The signal is the **diff's** file set, never the repo's language stats: a repo
can be 80% Python and still ship a release that touches no source. "Source"
is decided by what the file *does*, not by its extension: a dependency
manifest, CI config or install hook counts however it is spelled
(`requirements.txt` decides what runs on the next install), and an SVG is
markup that can carry a script, not a picture.

`out-of-repo` deliberately costs more evidence, because "most claims miss" is
also exactly what a fabricated release looks like. It is claimed only when all
of these hold:

- **more than two thirds** of this release's `change` claims are
  `no-evidence`. A bare majority sat inside the judge's own spread:
  zen-browser 1.21.9b produced 5 and then 6 misses out of 10 checkable claims
  on two runs of the same tag, and a bar at one half is what separates those.
  The bar errs toward not claiming the carve-out, for the reason in the
  paragraph above — which also means a fork release sitting just under it
  reads `questionable` rather than `unverified`, and zen-browser 1.21.9b now
  does
- the last ≥ 3 releases exist as a baseline, and their median **lexical
  coverage** (share of claims whose identifiers appear anywhere in that
  release's diff — deterministic, no judge) is ≤ 25 %
- none of the missing claims is a security claim (an advisory ID, or a
  section named for security): an unprovable security fix is never routine,
  and the baseline that would excuse it is written by the same publisher

Neither kind is claimed while this release itself disagrees with its notes:
a `contradicted` claim or a `critical` flag blocks both, because evidence
*about this release* outranks any statement about its shape.

When either kind holds:

- `no-evidence` claims leave the correctness ratio instead of scoring 0
- the `unsupported-claim` **warn** flag becomes a `not-verifiable` **info**
  flag — no risk penalty
- the label becomes `unverified` and the overall score is **capped at 65**.
  Correctness 100 there means "nothing was found wrong", not "the notes were
  checked and hold" — and a release nobody could check must never read better
  than one that was checked and had gaps
- reports (terminal, Markdown, JSON, HTML) carry the reason, and each affected
  claim says why it went unchecked
- `--fail-on no-evidence` does not fail the build; the watch index tags the
  row so it reads differently from a genuine score collapse

What this deliberately does **not** do: claim the notes are true. Completeness
still counts undocumented churn, and every risk flag still applies. The report
says "unknown", not "fine".

## Reading a score

- **95+** — notes are an accurate, near-complete account of the diff.
- **80s** — honest notes with routine gaps: undocumented CI/dependency
  churn, a few weakly-evidenced claims. Typical for good projects.
- **65–84 with warn flags** — read the flags before trusting the notes.
- **≤ 45** — capped: something concrete is wrong (a contradicted claim or a
  critical flag). The score stops mattering; the flags are the finding.

Scores are comparable across repos, but the baseline block in the report
(median churn and note coverage of the repo's own previous releases) is the
better calibration for "is this normal *here*?".

## Scoring generations

Every rule on this page can be wrong, and fixing one moves scores for input
that did not change. Two such fixes moved completeness by up to 50 points in a
single day — correctly, both times. That leaves a reader of a score series
with a question the numbers alone cannot answer: did the repo change, or did
the measuring stick?

So every report and every watch record carries a **scoring generation** — the
constant `SCORING_GENERATION` in `src/metrics.ts`, bumped by hand whenever a
change can move a score for unchanged input. It is deliberately not the tool
version: most releases change nothing about scoring, and a generation that
moved every release would empty the series it exists to protect.

Two numbers are comparable when they carry the same generation. Two consumers
act on that:

- The **long view** refuses to open a `level-shift` phase across a generation
  boundary. Its threshold is the same magnitude as the alert's, so without
  this it would assert — as a fact about the repo — that the project changed
  its note culture on the day this tool changed its rules. Phases opened by
  authorship, concentration or cadence are untouched: no scoring change can
  move those.
- The **history page** marks a score series that spans more than one
  generation, and names where the boundaries are. The chart draws every check
  as one continuous line whatever produced it.

The baseline median, the relative alert and the drift detector deliberately do
**not** read the generation. Measured over 90 release pairs across two
versions, 80 were bit-identical in all three components and the four medians
that moved moved by 5, 2, 1 and 1 points — far below the 20-point drop those
three react to. Keying them on the generation would empty each repo's series
at every bump and leave the next three checks with no relative alert at all,
which is a real cost against a difference none of them can see.

A record without a generation predates the marker. That is its own
generation, not a wildcard: those numbers were produced by different rules
too.

### What each generation changed

**1** — the first generation to carry a marker at all: everything up to and
including the bump-claim coverage fix (a bump claim documents the commits
that move the pin it names). A record without the field predates the
marker; `GENERATION_UNRECORDED` is how the long view spells that.

**2** — a `.woodpecker.*` pipeline file became `ci/build` instead of source
(`CI_BUILD` only knew the directory spelling). That reaches
`sensitiveCategory`, so a release that changes one without documenting it
now takes the `undocumented-sensitive` warn: risk −10, overall −3 for input
that did not change, judge off. Small, deterministic, and enough — a bucket
boundary sits inside that distance.

**3** — coverage's evidence-union route asks for every file of a commit rather
than half of them (`computeCoverage`; the sweep is under "The three components"). This is the
largest of the three by far: 27 of 111 corpus releases move their
completeness and 5 reach 0, so a generation-2 completeness and a
generation-3 completeness are not the same measurement of the same release.

**4** — that route stops pooling. Every file of a commit must be cited by ONE
claim's evidence rather than by the union over all of them
(`computeCoverage` again, forge issue #8). Strictly stricter than
generation 3 — each claim's evidence is a subset of the union — so a
completeness can only fall across this boundary, never rise. It is also by
far the smallest of the four: of the 65 corpus releases the mutation
harness reports a control completeness for, two move (90 → 86, 99 → 98)
and the median does not. Recorded anyway, because "small" is not "none"
and the consumers reading this cannot tell the difference themselves.

**5** — a matched term that names no symbol is worth 1 rather than 2
(`termWeight`, forge issue #12). One identifier plus one ordinary word hit
the `>= 5` bar exactly, and an ordinary word is what a release diff contains
whatever the release did, so the bar settled claims nobody wrote. This is
the largest generation since 3 and the one most likely to be misread as a
project getting worse: 11 of 111 corpus releases move a control score, both
medians move with them (correctness 50 → 47, completeness 51.5 → 48), and
the largest single move is a release whose notes carry one `change` claim
(78 → 27). Unlike generation 4 this is NOT strictly stricter in one
direction only — a claim that loses the bar reaches the judge instead of
settling itself, so with the judge on a score can also rise. A
generation-4 score and a generation-5 score are not the same measurement.

**6** — a claim that says something is GONE is no longer settled by a diff that
carries its identifiers only on the lines it ADDS (`removalUnsupported` in
`verify.ts`, forge issue #13). Overlap has no direction: the release that
introduced `http_mp3_128_url` and the release that took it away put the same
token in their changed lines, and the bar read both as evidence. By far the
smallest generation recorded here — of 4,364 corpus claims 249 assert a
removal and exactly ONE loses the bar to this, so one release of 111 moves a
control score (`zed-industries/zed@v1.11.3`, correctness 52 → 51, its
completeness 72 and overall 41 unmoved) and no median moves at all
(correctness 47, completeness 48, overall 47 on both sides). Like generation
5 and unlike generation 4 it is not strictly stricter in one direction: the
demoted claim reaches the judge instead of settling itself, so with the judge
on a score can also rise. Recorded for the reason generation 4 was — "small"
is not "none", and the consumers reading a series cannot tell the difference
themselves.

**7** — coverage's breadth route re-asks an UNANCHORED claim of the commit's
own diff, at a floor of one span-backed identifier (issue #18). An
unanchored claim's evidence is matched against the whole release diff, so
in a repo whose core files every commit touches it cites paths other
commits changed — at two files the every-file bar was trivially met, and
one ordinary word ("MoE") sitting in every file was "breadth". Corpus,
judge off, full base: `omission` 69/70 → 70/70 — the last detection miss
of any class — with 10 of 70 measurable releases losing 1–6 points of
control completeness (the census behind the rule read 259 commits held by
breadth alone, 239 of them at one or two files, almost all accidental).
Medians: correctness 50 → 50, completeness 52 → 51. One validation row
moves: restic completeness 43 → 41 under `--judge off`, and unlike
generation 5 the judged column follows it — coverage is not a question the
judge is asked, so there is no re-ask to absorb the move.

**8** — a claim whose core title sits verbatim in a BODY line of its anchor
commit is a generated entry. The merge-commit workflow puts "Merge pull
request #N from …" in the subject and the PR title one line below — the
same quotation the squash workflow carries as its subject, which has been
`generated` since the class existed. Aimed from the anchored-weak census
(scripts/anchored-weak-census.ts --bodies): 320 of the corpus's 1599
anchored-weak claims are this shape, and they carried 202 of the class's
206 second looks, 25 of its 26 split votes and ~19.8 % of the corpus's
whole judge bill — paid to stay unsure about quotations the pipeline can
prove (the judge answered 188 of them `no-evidence`). Corpus, judge off:
detection unchanged on every class (omission 70/70), medians unchanged
(correctness 50 · completeness 51 · overall 50), and 12 of 123 releases
move UP (+3..+23 overall; correctness 50 → 100 where the notes are pure
auto-PR lists) — all of them in the two merge-workflow repos, which until
now scored worse than a squash-workflow repo for byte-identical notes.
The validation table stands: all four rows and the fabricated negative
control are bit-identical under --judge off.

**9** — a Vitest/Jest snapshot (`__snapshots__/`, `X.spec.ts.snap`) is a test,
not source. The generation-2 mechanism again: `TEST_FILE` reaches
`sensitiveCategory`, so a snapshot under an `auth/` directory stops being
auth/crypto. Executed under --judge off: a release whose only undocumented
auth path is such a snapshot, at completeness 0.9, loses its critical
`undocumented-sensitive` and goes 45 questionable → 98 solid. The corpus
moves nothing: 10 of 124 reports carry a reclassified snapshot (5
bitwarden/clients, where the auth one is always covered, and 5 opencloud
web); re-run judge off, those 10 and two opencloud-web releases whose
snapshots already sat under `tests/` keep scores, flags and results
bit-identical. Only the category rollup and the file's sensitive marker
change.

In the same generation, risk stops scoring a diff the forge cut short, and
empty files. GitHub's compare API sends patches in path order until about
1 MiB of them went out and lists every later file as 0/0 without a patch;
nothing noticed the cut, so each such file read as an `opaque-change`
("no reviewable patch"), and so did an empty file, on every path. The cut
now sets `truncated` (`markOmittedPatches` in `src/sources/github.ts`), so
the existing partial-clone fallback scores the real diff; should the
fallback fail, every marked file keeps its flag. An empty file is known by
git's empty blob id: the API's `sha`, a clone's `index` line under
`--full-index`. No weight or threshold moved; the input did. This
repository's v0.14.0, judge off: against v0.4.0, opaque-change 86 → 0
(risk 0 → 90, overall 45 → 83, questionable → minor gaps); against
v0.5.0, 41 → 0 (the same scores). With the fallback made to fail, 85 of
the 86 stay, the empty `docs/.nojekyll` is the one that goes, and a
warning names the cut. All four validation rows and the fabricated
negative control are byte-identical under --judge off. Not measured on the
corpus.

Also in generation 9, a commit diff the forge cut short is read whole.
GitHub's commit endpoint pages at 300 files and stops sending patches
once its diff budget is spent, zeroing some of the later files' counts;
such a commit is now fetched again as a diff (`commitDiffShort` in
`src/sources/github.ts`). The input moved, again. Judge off:
anthropic-experimental/sandbox-runtime v0.0.63 completeness 35 → 36
(overall 81 unchanged), its two cut commits regaining 1,296 and 553
changed lines; nextcloud/desktop v33.0.6 keeps its scores. v0.0.65 and
GyulyVGC/sniffnet v1.5.1 are byte-identical — their cut commits are
merges the churn ratio knows by subject and skips, and the files they
regain moved no claim's coverage — and so are the four validation rows
and the negative control.

## Coverage routes: measured and rejected

The record behind two decisions in `computeCoverage` (`src/verify.ts`).

### Re-deriving breadth per commit

Kept as a list of per-claim sets rather than re-derived per commit. The
obvious-looking alternative — re-run `lexicalMatch` against the commit's
own diff, which would also stop a claim citing a path because some OTHER
commit changed it that way — was implemented and measured on 2026-08-14,
and it is worse: `evidence.files` for an ANCHORED claim is matched
against that claim's own anchor pool, so re-deriving it per commit
*removes* that binding and lets an anchored claim cover commits it never
anchored to on identifier overlap alone. Corpus, judge off: omission
63/65 → 63/66, `zed@v1.13.1` flips from detected to missed (its control
completeness rises 66 → 74, the giveaway), and `nextcloud/desktop@v33.0.6`
becomes a mutable release only to be missed as well. Reading the evidence
each claim actually earned is the binding; re-deriving it is not.

### Gating the pin route

This route is deliberately blind to how much ELSE the commit does, and
opencloud@v7.3.0 — a 29,027-line commit across 50 files, covered by a
bump claim — was read as the price of that for three days. Two
candidates tried to give the route eyes, both measured and rejected:

```text
pin churn >= 0.5 of commit churn        opencloud omission 8/9 → 9/9,
(2026-08-06)                            median completeness 51 → 35,
                                        and v7.1.0 falls 98 → 6
pin name must appear in a changed       omission 8/9, completeness 51
non-manifest path (2026-08-07)          — neither number moves
this route disabled entirely            omission 9/9, completeness 35
```

v7.1.0 is the canary the file-type variant died on (96 → 1) and it dies
under churn share the same way: a vendored dependency update moves
go.mod and go.sum while the vendor tree carries the churn, so the most
cleanly documented dependency work in the corpus reads as undocumented.
The 16 points that candidate cost are exactly what switching the route
off costs, which is what it was — a disguised off-switch, not a rule
about bumps.

There was nothing here to repair (measured 2026-08-09, from
`mutate-notes --repo opencloud-eu/opencloud --json` plus per-route
instrumentation of the mutant). v7.3.0 bumps `open-policy-agent/opa` in
three commits — 1.15.2→1.17.1, 1.17.1→1.18.1 (that is 04a924f7),
1.18.1→1.18.2 — and its notes carry one opa claim, for the last hop.
This route covers all three from it, which is the paragraph above
working as specified. What reported an omission was the harness: it
removed the claims covering the commit by anchor and by the lexical bar,
and the opa claim clears neither — it scores 4 against a bar of 5
exactly because the version it names is not the one that commit moves —
so the mutant still carried the note that documents the commit. The
path candidate was aimed one claim to the side: this route covers
04a924f7 from two bump claims, opa's and `rogpeppe/go-internal`'s (the
commit moves that pin too), and the path rule severs only the second —
go-internal has no tree in the commit while opa's is in 30 of its 50
paths. But the mutation had already removed the go-internal claim, so in
the mutant there was nothing left for the rule to sever. Hence "moves
nothing". Repaired in the harness (`bumpCovers`,
scripts/notes-mutations.ts), no scoring number touched. A candidate for
this route needs a case where the notes do NOT name the dependency at
all.
 
