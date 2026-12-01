// SPDX-License-Identifier: GPL-3.0-or-later
import { pooled, truncate } from "./util.ts";
import {
  anchorMatch,
  assertsRemoval,
  functionsOf,
  isChangelogPath,
  isNotesCarrierPath,
  lexicalMatch,
  rankHunks,
  removesAny,
  tokenize,
  type AnchorMatch,
  type LexicalMatch,
} from "./match.ts";
import { commitSurface } from "./substance.ts";
import { pinBumps, sameName } from "./pins.ts";
import { movedPast } from "./reconcile.ts";
import { sensitiveCategory } from "./metrics.ts";
import {
  buildJudgePrompt,
  buildSurplusPrompt,
  parseJudgeResponse,
  parseSurplusOutput,
  type JudgeEngine,
  type JudgeVerdict,
} from "./judge.ts";
import type {
  BumpResolution,
  Claim,
  ClaimResult,
  Commit,
  DiffFile,
  Evidence,
  ReleaseData,
  UncoveredCommit,
} from "./types.ts";

export interface VerifyOptions {
  judgeMode: "auto" | "all" | "off";
  engine: JudgeEngine | null;
  /** Stronger second engine for release-critical verdicts (local-model setups). */
  escalateEngine?: JudgeEngine | null;
  concurrency: number;
  maxHunks: number;
  maxEvidenceChars: number;
  /**
   * Bump claims the diff's own pin delta already answers, by claim id.
   * These never reach a judge — see the anchor stage in verifyClaims.
   */
  bumps?: Map<number, BumpResolution>;
}

/** Claims where a wrong "verified" is most damaging (rubber-stamp risk). */
function isSecuritySensitive(claim: Claim): boolean {
  return claim.advisories.length > 0 || /securit|vulnerab|cve|advisor/i.test(claim.section);
}

function similarity(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

/** Claim text without the trailing attribution ("by @user in #123"). */
function coreText(claim: Claim): string {
  return claim.text.replace(/\bby @[\w-]+\b.*$/, "").trim();
}

const GENERATED_TAIL = /\bby @[\w-]+\b.*#\d+\s*$/;

function normTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/\(#\d+\)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * The claim's core title is this commit's own title. Squash merges carry it
 * as the SUBJECT; the merge-commit workflow buries it in the BODY ("Merge
 * pull request #N from …" above, the PR title a line below) — the same
 * quotation, one line lower. Whole lines only: a fragment assembled across
 * body lines is not a title.
 */
function titleMatchesCommit(core: string, c: Commit): boolean {
  if (normTitle(c.subject) === core) return true;
  return c.body.split("\n").some((line) => normTitle(line) === core);
}

/**
 * Auto-generated notes entry that merely restates a commit — "Title by @user
 * in #N" PR lists, or "<sha> subject" changelog lists. True by construction
 * (generated from the same commits we check against), so it must not inflate
 * the correctness score.
 */
export function isGeneratedEntry(claim: Claim, commits: Commit[]): boolean {
  const core = normTitle(coreText(claim).replace(/\b[0-9a-f]{7,40}\b/g, ""));
  if (!core) return false;
  if (GENERATED_TAIL.test(claim.text)) {
    return commits.some((c) => titleMatchesCommit(core, c));
  }
  if (claim.shas.length) {
    return commits.some(
      (c) => claim.shas.some((s) => c.sha.startsWith(s)) && titleMatchesCommit(core, c),
    );
  }
  return false;
}

/** Claim whose text carries no verifiable content tokens ("Updates and fixes"). */
export function isVagueClaim(claim: Claim): boolean {
  return tokenize(coreText(claim)).length <= 1;
}

interface Pending {
  claim: Claim;
  evidence: Evidence;
  hunkPool: DiffFile[];
  commits: Commit[];
  generated: boolean;
  /**
   * The `verified` this route would settle on rests on nothing but identifier
   * overlap — the claim's symbols appear in the diff, and no one read what the
   * sentence says about them. Overlap is blind to negation: "Fix support for
   * IPinfo's databases" and "Break support for IPinfo's databases" carry the
   * same `country`/`country_code` spans and score identically, so the second
   * one settles as verified against a diff that demonstrably does the first.
   * That is the `inverted-claim` survivor of 2026-08-06, and it is why such a
   * verdict is a lead for the judge rather than an answer.
   */
  identifierOnly: boolean;
  fallback: { verdict: ClaimResult["verdict"]; confidence: number; reasoning: string };
}

const SEVERITY: Record<JudgeVerdict["verdict"], number> = {
  verified: 0,
  partial: 1,
  "no-evidence": 2,
  contradicted: 3,
};

/**
 * Median by severity — one outlier vote cannot flip a release verdict. With
 * an even number of votes (a pass failed and did not count) the stricter of
 * the two middles wins: the whole point is that a lone lenient vote must not
 * carry, and picking the milder middle made a single one decisive — two
 * votes of [contradicted, verified] came out "verified".
 */
export function medianVerdict(votes: JudgeVerdict[]): JudgeVerdict {
  const sorted = [...votes].sort(
    (a, b) => SEVERITY[a.verdict] - SEVERITY[b.verdict],
  );
  return sorted[Math.ceil((sorted.length - 1) / 2)];
}

/**
 * The median, except that `contradicted` needs a second voter who saw the
 * same thing.
 *
 * It is the only verdict that both floors the score at 35 and raises a
 * critical flag, and the stricter-middle rule hands it to a single voice as
 * soon as one verification pass fails and leaves two votes. That is not
 * theoretical: GyulyVGC/sniffnet v1.5.1's "Persian (#1196)" came back
 * `partial`, `no-evidence` and `contradicted` across three identical runs,
 * and the third run alone dropped the release from 45 to 35. One dissenting
 * reading supports "unproven", which is what the next-strictest vote says.
 */
export function resolveVotes(votes: JudgeVerdict[]): JudgeVerdict {
  const median = medianVerdict(votes);
  if (median.verdict !== "contradicted") return median;
  const contradicting = votes.filter((v) => v.verdict === "contradicted").length;
  const seconded = contradicting >= 2;
  if (seconded) {
    // A 2-of-3 rendered as "contradicted (0.95)" hides that a pass disagreed
    // — the votes array reaches only the JSON. Riding the reasoning puts the
    // dissent in every report format without a renderer change (issue #17).
    const dissent = votes.filter((v) => v.verdict !== "contradicted");
    if (!dissent.length) return median;
    return {
      ...median,
      reasoning:
        `${median.reasoning} (${contradicting} of ${votes.length} verification passes read this as ` +
        `contradicted — the dissenting ${dissent.map((v) => v.verdict).join(" and ")} is on the record.)`,
    };
  }
  const others = votes
    .filter((v) => v.verdict !== "contradicted")
    .sort((a, b) => SEVERITY[b.verdict] - SEVERITY[a.verdict]);
  if (!others.length) return median;
  return {
    ...others[0],
    reasoning:
      `${others[0].reasoning} (One of ${votes.length} verification passes read this as contradicted, ` +
      "the rest did not — reported as the milder reading they agree on.)",
  };
}

export function capHunks(
  hunks: Array<{ path: string; hunk: string }>,
  maxChars: number,
): Array<{ path: string; hunk: string }> {
  const out: Array<{ path: string; hunk: string }> = [];
  let used = 0;
  for (const h of hunks) {
    const clipped = { path: h.path, hunk: truncate(h.hunk, maxChars - used) };
    out.push(clipped);
    used += clipped.hunk.length;
    if (used >= maxChars) break;
  }
  return out;
}

/** An entry the diff can neither confirm nor refute — recorded, not graded. */
function skipped(claim: Claim, reasoning: string): ClaimResult {
  return {
    claim,
    verdict: "skipped",
    confidence: 1,
    evidence: { commitShas: [], files: [], matchedTerms: [], methods: ["none"] },
    reasoning,
    judged: false,
    generated: false,
  };
}

/**
 * Warm the source's per-commit and PR caches in parallel before the serial
 * route loop below — its awaits then hit the cache (ReleaseData.commitFiles is
 * cached by contract). gh-backed sources pay one process spawn per call
 * (~0.35 s measured); paying them one claim at a time serialized the whole
 * anchor phase. Routing is untouched: same lookups, same decisions, warmed.
 */
async function prefetchAnchorDiffs(
  data: ReleaseData,
  claims: Claim[],
  concurrency: number,
): Promise<void> {
  const anchorShas = new Set<string>();
  const prefetchPrs = new Set<number>();
  for (const claim of claims) {
    if (claim.kind === "meta") continue;
    const anchors = anchorMatch(claim, data.commits);
    if (anchors.commits.length) {
      for (const commit of anchors.commits) anchorShas.add(commit.sha);
    } else if (claim.prNumbers.length && data.resolvePr) {
      for (const pr of claim.prNumbers.slice(0, 5)) prefetchPrs.add(pr);
    }
  }
  if (data.resolvePr && prefetchPrs.size) {
    const resolvePr = data.resolvePr;
    const resolved = await pooled([...prefetchPrs], concurrency, (n) =>
      resolvePr(n).catch(() => null),
    );
    for (const sha of resolved) {
      const commit =
        sha && data.commits.find((c) => sha.startsWith(c.sha) || c.sha.startsWith(sha));
      if (commit) anchorShas.add(commit.sha);
    }
  }
  if (!anchorShas.size) return;
  // Failures surface (or not) exactly where they did before — on the loop's
  // own call; the prefetch itself never kills the run.
  await data.prefetchCommitFiles?.([...anchorShas]).catch(() => {});
  await pooled([...anchorShas], concurrency, (sha) => data.commitFiles(sha).catch(() => []));
}

/**
 * `commitFiles` that degrades instead of throwing: one commit whose diff
 * cannot be fetched must cost that claim its diff evidence, not the whole run
 * (computeCoverage already degrades this way). Each commit is warned about once.
 */
function degradingCommitFiles(data: ReleaseData): (sha: string) => Promise<DiffFile[]> {
  const reported = new Set<string>();
  return (sha) =>
    data.commitFiles(sha).catch((err: Error) => {
      if (!reported.has(sha)) {
        reported.add(sha);
        data.warnings.push(
          `Could not load the diff of ${sha.slice(0, 10)} (${err.message.split("\n")[0].slice(0, 100)}) — claims anchored to it are judged without it.`,
        );
      }
      return [];
    });
}

/**
 * Squash-without-suffix repos: the note names a PR that no commit message
 * mentions, so ask the forge which commit merged it. Extends `anchors` in
 * place — a claim that gains an anchor here takes the anchored route.
 */
async function anchorViaPr(claim: Claim, anchors: AnchorMatch, data: ReleaseData): Promise<void> {
  if (!data.resolvePr) return;
  for (const pr of claim.prNumbers.slice(0, 5)) {
    const sha = await data.resolvePr(pr);
    const commit = sha && data.commits.find((c) => sha.startsWith(c.sha) || c.sha.startsWith(sha));
    if (commit && !anchors.commits.includes(commit)) {
      anchors.commits.push(commit);
      anchors.viaPr.push(pr);
    }
  }
}

/**
 * The pin anchor. A bump claim states a pin and a version, and the diff
 * carries the same pin and its own version — that is the whole question,
 * answered off the material both sides published, before any escalation
 * ladder runs. Sending it to a judge was strictly worse: it costs a call,
 * it varies between runs, and on this class it was measurably wrong.
 * Eight of the twelve contradicted claims in the corpus are bump claims,
 * and six of those are a note correctly describing one slice of a bump
 * the release aggregated.
 *
 * Null when the diff moved no matching pin — that claim is judged like any other.
 */
function settleBump(claim: Claim, bump: BumpResolution, anchors: AnchorMatch): ClaimResult | null {
  const { claimed, observed } = bump;
  if (!observed) return null;
  const where = observed.viaCommit
    ? `the commit this note names moves ${claimed.name} ${observed.from} → ${observed.to} (${observed.file})`
    : `the diff moves ${claimed.name} ${observed.from} → ${observed.to} (${observed.file})`;
  const settled =
    bump.status === "confirmed"
      ? { verdict: "verified" as const, confidence: 0.95, reasoning: `${where}, the version this note names.` }
      : bump.status === "overtaken"
        ? {
            verdict: "verified" as const,
            confidence: 0.85,
            reasoning:
              `The note names ${claimed.to} and ${where} — past it. ` +
              "The release aggregates several bumps of this pin and the note describes one of them; " +
              "the bump it states is in this diff.",
          }
        : {
            verdict: "contradicted" as const,
            confidence: 0.9,
            reasoning: `The note names ${claimed.to}, but ${where}.`,
          };
  // The destination is settled; the origin the note names is a second
  // statement, and until now nothing read it. It cannot overturn the verdict —
  // the bump did happen — but a note that misstates where a dependency came
  // FROM misstates the size and the risk of the upgrade, so it costs the
  // reading its confidence and says so in as many words. `later-hop` is the
  // opposite case and gets no penalty: one line per hop of an aggregated
  // series is how honest notes in this corpus are written.
  const origin =
    bump.fromCheck === "outside"
      ? ` The note says it came from ${claimed.from}, a version this release neither held nor` +
        ` passed through — the move it describes is not the one the diff makes.`
      : bump.fromCheck === "later-hop"
        ? ` The note starts at ${claimed.from}, one hop of the wider move this release aggregates.`
        : "";
  return {
    claim,
    ...settled,
    // Only where the origin weakens the reading. A `contradicted` is not made
    // less certain by the note being wrong about a second number as well.
    confidence:
      bump.fromCheck === "outside" && settled.verdict === "verified"
        ? settled.confidence - 0.15
        : settled.confidence,
    reasoning: settled.reasoning + origin,
    evidence: {
      commitShas: anchors.commits.map((c) => c.sha),
      files: [observed.file],
      matchedTerms: [claimed.name],
      methods: anchors.commits.length
        ? [anchors.viaPr.length ? "pr-anchor" : "sha-anchor", "pin-anchor"]
        : ["pin-anchor"],
    },
    judged: false,
    generated: isGeneratedEntry(claim, anchors.commits),
  };
}

/** What a route establishes on its own — the judge decides whether it stands. */
type Route = Omit<Pending, "claim" | "commits">;

/**
 * The claim says something is gone and every term of it that the diff carries
 * is on a line the diff ADDS. Overlap alone cannot tell those apart — a
 * release that introduces `http_mp3_128_url` and a release that takes it away
 * put the same token in their changed lines — so the lexical bar reads
 * "removed" and "added" as the same evidence and settles either one.
 *
 * That is forge issue #13, and the release it was found on is the shape of
 * the problem rather than an oddity: `soundcloud/api` publishes API
 * documentation, so every release rewrites the same file about the same
 * endpoints. A claim from a later release — "GET /tracks/{track_urn}/streams
 * no longer returns `http_mp3_128_url`" — planted into 2026-06-15 matched
 * `track_urn`, `http_mp3_128_url` and `preview_mp3_128_url` for a score of 8,
 * and all three occur there on `+` lines only: that release is the one that
 * ADDED those fields. Neither of the two fixes before it could see this.
 * Coverage (#8) never runs on a claim's verdict, and the lexical weights
 * (#12) rank symbols against words — both of these ARE symbols, and the
 * problem is not how much they are worth but which direction they point.
 *
 * Deliberately not `contradicted`, which floors the score at 35 and raises a
 * critical flag off a phrase match. The claim drops to the verdict that says
 * "unproven", which is also what sends it to a judge that can read the
 * sentence.
 */
function removalUnsupported(claim: Claim, lex: LexicalMatch, pool: DiffFile[]): boolean {
  if (!lex.matchedTerms.length || !assertsRemoval(claim)) return false;
  return !removesAny(lex.matchedTerms, pool);
}

/**
 * A claim that names a commit in the release range, weighed against that
 * commit's own diff.
 *
 * A note that restates its own commit subject says nothing about the diff —
 * both texts are written by the same hand, and agreeing with yourself is not
 * evidence. It anchors the claim (and raises its priority for judging), it
 * never settles it. The lexical bar is the same one the unanchored route
 * uses: a single identifier hit is a lead, not proof.
 */
function routeAnchored(claim: Claim, anchors: AnchorMatch, pool: DiffFile[]): Route {
  const generated = isGeneratedEntry(claim, anchors.commits);
  const lex = lexicalMatch(claim, pool);
  const bestSim = Math.max(...anchors.commits.map((c) => similarity(coreText(claim), c.subject)));
  const methods: Evidence["methods"] = [anchors.viaPr.length ? "pr-anchor" : "sha-anchor"];
  if (generated) methods.push("generated");
  if (lex.score > 0) methods.push("lexical");
  const anchorLabel = anchors.viaPr.length
    ? `PR #${anchors.viaPr.join(", #")}`
    : `commit ${anchors.viaSha.join(", ")}`;
  // A generated entry is exempt: its title IS the commit's, so it is true by
  // construction and there is no overlap reading to correct.
  const blocked = !generated && lex.score >= 5 && removalUnsupported(claim, lex, pool);
  const strong = generated || (lex.score >= 5 && !blocked);
  const detail = generated
    ? `auto-generated entry, title matches the squash commit`
    : `identifiers ${lex.matchedTerms.slice(0, 4).join(", ")} appear in its diff`;
  const gap = blocked
    ? `${lex.matchedTerms.join(", ")} appear in its diff only on lines it ADDS, and this note says they are gone`
    : lex.score >= 2
      ? `only ${lex.matchedTerms.join(", ")} could be matched to its diff content`
      : bestSim >= 0.5
        ? `the claim restates the commit subject (${Math.round(bestSim * 100)}%), which asserts nothing about the diff`
        : `the claim text could not be matched to its diff content`;
  return {
    evidence: {
      commitShas: anchors.commits.map((c) => c.sha),
      files: lex.files.map((f) => f.path),
      matchedTerms: lex.matchedTerms,
      methods,
      functions: functionsOf(pool),
    },
    hunkPool: pool,
    generated,
    // A generated entry is true by construction and costs no call; a `strong`
    // reached any other way is identifier overlap and nothing more.
    identifierOnly: !generated && lex.score >= 5,
    fallback: strong
      ? {
          verdict: "verified",
          confidence: 0.9,
          reasoning: `${anchorLabel} is in the release range (${anchors.commits[0].sha.slice(0, 10)}); ${detail}.`,
        }
      : {
          verdict: "partial",
          confidence: 0.6,
          reasoning: `${anchorLabel} is in the release range, but ${gap}.`,
        },
  };
}

/**
 * No usable anchor (or a referenced PR not findable in commit messages): fall
 * back to lexical evidence over the whole diff.
 */
function routeUnanchored(claim: Claim, data: ReleaseData): Route {
  const lex = lexicalMatch(claim, data.files);
  // Only ever takes the bar away — a claim that had not reached it keeps the
  // verdict it had, so this gate is one-way on both routes.
  const blocked = lex.score >= 5 && removalUnsupported(claim, lex, data.files);
  const anchorNote = claim.prNumbers.length
    ? `Referenced PR #${claim.prNumbers.join(", #")} matches no commit message in the range. `
    : "";
  return {
    evidence: {
      commitShas: [],
      files: lex.files.map((f) => f.path),
      matchedTerms: lex.matchedTerms,
      methods: lex.score > 0 ? ["lexical"] : ["none"],
      functions: functionsOf(lex.files),
    },
    hunkPool: data.files,
    generated: false,
    identifierOnly: lex.score >= 5,
    fallback:
      lex.score >= 5 && !blocked
        ? {
            verdict: "verified",
            confidence: 0.8,
            reasoning: `${anchorNote}Identifiers ${lex.matchedTerms.slice(0, 5).join(", ")} all appear in the diff (${lex.files.length} file(s)).`,
          }
        : lex.score >= 2
          ? {
              verdict: "partial",
              confidence: 0.55,
              reasoning: blocked
                ? `${anchorNote}${lex.matchedTerms.slice(0, 5).join(", ")} appear in the diff, but only on lines it ADDS — this note says they are gone, and nothing here takes one of them away.`
                : `${anchorNote}Some identifiers (${lex.matchedTerms.join(", ")}) appear in the diff, but the match is weak.`,
            }
          : {
              verdict: "no-evidence",
              confidence: 0.5,
              reasoning: `${anchorNote}No identifier from the claim appears in the diff.`,
            },
  };
}

type Hunks = Array<{ path: string; hunk: string }>;

interface EvidenceBudget {
  maxHunks: number;
  maxEvidenceChars: number;
  /** Cap an anchored pool at maxHunks even when all of it fits — for the
   * retrieval lab, whose arms compare rankers at the same six selections. */
  capAnchored?: boolean;
}

/**
 * Which hunks the judge is shown for one claim. One function because
 * `--add-golden` lifts a real claim into the golden set, and a fixture built
 * from a different selection than production makes would freeze a question
 * the tool never asks.
 */
function selectHunks(
  claim: Claim,
  route: Pick<Route, "hunkPool" | "evidence">,
  opts: EvidenceBudget,
): { hunks: Hunks; whole: boolean } {
  // Changelog files stay out: the notes restating themselves is not
  // evidence, and a changelog-only commit must not self-verify.
  const source = route.hunkPool.filter((f) => f.patch && !isChangelogPath(f.path));
  // An anchored pool is the diff of the commit the note itself names. When
  // all of it fits the character budget, the hunk cap has nothing to choose
  // between, only something to cut: zed v1.13.2's PR #62063 is twelve hunks
  // and 9,582 characters, and its top six left out the regression test and
  // the caller carrying the fix (ROADMAP, entry 2). An unanchored pool is the
  // whole release — that is what the cap picks from. The fit counts the
  // `--- path` line and separator the prompt puts before every hunk: without
  // a cap, a commit of many one-line hunks would otherwise "fit" and send a
  // prompt several times the budget.
  const fit = source.reduce(
    (n, f) => n + f.patch!.length + (f.patch!.match(/^@@/gm)?.length ?? 1) * (f.path.length + 7),
    0,
  );
  const whole = !opts.capAnchored && route.evidence.commitShas.length > 0 && fit <= opts.maxEvidenceChars;
  const cap = whole ? Infinity : opts.maxHunks;
  let ranked = rankHunks(claim, route.hunkPool, cap, whole);
  if (!ranked.some((h) => h.score > 0) && route.evidence.commitShas.length) {
    // Vague anchored claim ("Updates and fixes"): no token overlap to rank
    // by, but the linked commit's own diff IS the evidence — send its head,
    // or all of it when it fits.
    ranked = source.slice(0, cap).map((f) => ({ path: f.path, hunk: f.patch!, score: 0 }));
  }
  return { hunks: capHunks(ranked, opts.maxEvidenceChars), whole };
}

/**
 * Everything the judge would be handed about one claim, without asking it
 * anything — the same routing and the same hunk selection `verifyClaims`
 * makes. The report stores verdicts, not the material they were reached on,
 * so lifting a misjudgement into the golden set has to reproduce that
 * material from the release itself.
 */
export async function claimEvidence(
  data: ReleaseData,
  claim: Claim,
  opts: EvidenceBudget,
): Promise<{ hunks: Hunks; allPaths: string[]; whole: boolean }> {
  const anchors = anchorMatch(claim, data.commits);
  if (!anchors.commits.length && claim.prNumbers.length) await anchorViaPr(claim, anchors, data);
  const commitFilesOr = degradingCommitFiles(data);
  const route = anchors.commits.length
    ? routeAnchored(
        claim,
        anchors,
        (await Promise.all(anchors.commits.map((c) => commitFilesOr(c.sha)))).flat(),
      )
    : routeUnanchored(claim, data);
  return { ...selectHunks(claim, route, opts), allPaths: data.files.map((f) => f.path) };
}

/** Builds the judge prompt for a given evidence set — bound to one claim. */
type PromptFor = (hunks: Hunks, allowNeed: boolean, suffix?: string) => string;

/**
 * One judge call plus, at most, one bounded second retrieval round: when the
 * judge answers "I need these files", hand over exactly those full file diffs
 * and demand a verdict. A judge that keeps asking is a failed judgement.
 */
async function judgeWithRetrieval(
  engine: JudgeEngine,
  promptFor: PromptFor,
  hunks: Hunks,
  data: ReleaseData,
  maxEvidenceChars: number,
): Promise<{ verdict: JudgeVerdict; hunks: Hunks }> {
  const response = parseJudgeResponse(await engine.judge(promptFor(hunks, true)));
  if (!("need" in response)) return { verdict: response, hunks };
  const wanted = data.files.filter((f) => f.patch && response.need.includes(f.path));
  const finalHunks = capHunks(
    [...wanted.map((f) => ({ path: f.path, hunk: f.patch! })), ...hunks],
    maxEvidenceChars,
  );
  const second = parseJudgeResponse(await engine.judge(promptFor(finalHunks, false)));
  if ("need" in second) throw new Error("judge kept requesting files");
  return { verdict: second, hunks: finalHunks };
}

/**
 * A second look at the verdicts that are most expensive to get wrong. With an
 * escalation engine, a stronger second engine reviews independently and its
 * verdict wins. Without one — and with the default `--engine claude-cli`,
 * `--escalate auto` builds none, so this is the common path, not the fallback
 * — the same engine votes twice more and the median settles it.
 */
async function reviewSevere(
  engine: JudgeEngine,
  escalateEngine: JudgeEngine | null | undefined,
  promptFor: PromptFor,
  hunks: Hunks,
  verdict: JudgeVerdict,
): Promise<{ verdict: JudgeVerdict; escalated: boolean; votes: JudgeVerdict[] | null }> {
  if (escalateEngine) {
    try {
      const second = parseJudgeResponse(
        await escalateEngine.judge(
          promptFor(hunks, false, "\n(Escalation review by a second engine — judge independently.)"),
        ),
      );
      if (!("need" in second)) return { verdict: second, escalated: true, votes: null };
    } catch {
      // keep the primary verdict if escalation fails
    }
    return { verdict, escalated: false, votes: null };
  }
  const votes = [verdict];
  for (const pass of [2, 3]) {
    try {
      const vote = parseJudgeResponse(
        await engine.judge(
          promptFor(hunks, false, `\n(Independent verification pass ${pass} — judge from scratch.)`),
        ),
      );
      if (!("need" in vote)) votes.push(vote);
    } catch {
      // a failed vote simply doesn't count
    }
  }
  return { verdict: resolveVotes(votes), escalated: false, votes };
}

/**
 * Whether this verdict gets the second look. Severe verdicts always do, and so
 * does a "verified" whose evidence touches sensitive paths — install hooks,
 * dependency manifests, lockfiles, auth/crypto. A security claim can hide
 * under any section name ("Packaging cleanup"), and the rubber stamp is the
 * most expensive verdict to get wrong: it used to be the one nobody looked at
 * twice.
 *
 * `identifierOnly` joins that list because the deterministic pass knew nothing
 * about those claims beyond "the words appear somewhere", so a single model
 * vote is the whole judgement. Measured on the sniffnet v1.4.1 inversion, four
 * runs of the same prompt and engine: three answered `contradicted`, one
 * answered `verified` — and only that one ended the question, because a lone
 * `verified` was never reviewed. The judge could read the sentence; it just
 * did not have to be right the first time.
 */
function needsSecondLook(
  claim: Claim,
  verdict: JudgeVerdict,
  evidencePaths: string[],
  identifierOnly: boolean,
): boolean {
  if (verdict.verdict === "no-evidence" || verdict.verdict === "contradicted") return true;
  return (
    verdict.verdict === "verified" &&
    (identifierOnly ||
      isSecuritySensitive(claim) ||
      evidencePaths.some((path) => sensitiveCategory(path) !== null))
  );
}

/** The commit subjects closest to an unanchored claim — context for the judge. */
function relatedCommits(claim: Claim, commits: Commit[]): Commit[] {
  return commits
    .map((c) => ({ c, s: similarity(coreText(claim), c.subject) }))
    .filter((x) => x.s > 0.3)
    .sort((a, b) => b.s - a.s)
    .slice(0, 3)
    .map((x) => x.c);
}

/**
 * The pool is non-empty and every file in it only restates release notes. An
 * empty pool is an unreadable diff (a rate limit degrades to `[]`) and a
 * truncated one hides files, so neither may pass for "nothing but notes".
 */
function onlyNotesCarriers(pool: DiffFile[], data: ReleaseData): boolean {
  return !data.truncated && pool.length > 0 && pool.every((f) => isNotesCarrierPath(f.path));
}

export async function verifyClaims(
  data: ReleaseData,
  claims: Claim[],
  opts: VerifyOptions,
): Promise<ClaimResult[]> {
  const results = new Map<number, ClaimResult>();
  const pending: Pending[] = [];
  const surplusQueue: Array<{ claim: Claim; pool: DiffFile[] }> = [];
  const useJudge = opts.engine !== null && opts.judgeMode !== "off";

  await prefetchAnchorDiffs(data, claims, opts.concurrency);
  const commitFilesOr = degradingCommitFiles(data);

  for (const claim of claims) {
    if (claim.kind === "meta") {
      results.set(claim.id, skipped(claim, "Informational entry, nothing to verify against the diff."));
      continue;
    }

    const anchors = anchorMatch(claim, data.commits);
    if (!anchors.commits.length && claim.prNumbers.length) {
      await anchorViaPr(claim, anchors, data);
    }

    // Standing text only. A repeated line that points at a commit in THIS
    // range is an assertion about this release, and the publisher wrote both
    // sets of notes — "I said it last time too" cannot be what takes a claim
    // out of the check.
    if (claim.carriedOverFrom && !anchors.commits.length) {
      results.set(
        claim.id,
        skipped(
          claim,
          `Carried over verbatim from ${claim.carriedOverFrom} — describes the product, not this release.`,
        ),
      );
      continue;
    }

    const bump = opts.bumps?.get(claim.id);
    const settledBump = bump && settleBump(claim, bump, anchors);
    if (settledBump) {
      results.set(claim.id, settledBump);
      continue;
    }

    let route: Route;
    if (anchors.commits.length) {
      const fileLists = await Promise.all(anchors.commits.map((c) => commitFilesOr(c.sha)));
      const pool = fileLists.flat();
      route = routeAnchored(claim, anchors, pool);
      // Reverse-direction audit: what does this vague note hide?
      if (useJudge && isVagueClaim(claim)) surplusQueue.push({ claim, pool });
    } else {
      route = routeUnanchored(claim, data);
    }

    // Both routes share one rule: anything the diff does not settle outright
    // goes to the judge, and `--judge all` sends everything. A `verified` that
    // rests on identifier overlap alone is not settled outright — overlap
    // cannot see that a sentence asserts the opposite of what the diff does
    // (see `identifierOnly`), so it buys the claim a reading, not a verdict.
    // Measured on the 108-release corpus: 61 claims of 5013 take this branch
    // newly, about 3 % on top of 1924 judged. The bump route is untouched —
    // a pin delta is evidence, not overlap — and with `--judge off` nothing
    // moves at all, so the deterministic contract holds.
    //
    // One reading is settled before the judge is asked: a claim whose whole
    // pool is files that carry release notes (CHANGELOG.md, feed.xml). That
    // diff is the publisher quoting itself, so there is nothing for a model to
    // read — measured on anthropics/claude-code, 1297 of 1298 claims in such
    // releases came back `no-evidence` after a call each. It can only ever
    // take a claim DOWN to `no-evidence`: a route that already stands on its
    // own (`verified`, e.g. a generated entry) keeps it.
    if (useJudge && route.fallback.verdict !== "verified" && onlyNotesCarriers(route.hunkPool, data)) {
      results.set(claim.id, {
        claim,
        verdict: "no-evidence",
        confidence: 0.7,
        reasoning:
          "The only diff behind this claim is a file that carries the release notes themselves (changelog or feed) — the notes cannot be evidence for the notes.",
        evidence: route.evidence,
        judged: false,
        generated: route.generated,
      });
      continue;
    }
    if (
      useJudge &&
      (opts.judgeMode === "all" ||
        route.fallback.verdict !== "verified" ||
        route.identifierOnly)
    ) {
      pending.push({
        claim,
        ...route,
        commits: anchors.commits.length ? anchors.commits : relatedCommits(claim, data.commits),
      });
    } else {
      results.set(claim.id, {
        claim,
        ...route.fallback,
        evidence: route.evidence,
        judged: false,
        generated: route.generated,
      });
    }
  }

  if (pending.length && opts.engine) {
    const engine = opts.engine;
    await pooled(pending, opts.concurrency, async (p) => {
      const { hunks: selected, whole } = selectHunks(p.claim, p, opts);
      const promptFor: PromptFor = (hunks, allowNeed, suffix = "") =>
        buildJudgePrompt({
          repoLabel: data.repoLabel,
          baseRef: data.baseRef,
          headRef: data.headRef,
          section: p.claim.section,
          claimText: p.claim.text,
          hunks,
          commits: p.commits,
          allPaths: data.files.map((f) => f.path),
          allowNeed,
          // A served need round puts the requested files first and can push
          // the commit's own hunks past the budget; then it is a selection.
          wholeCommit: whole && selected.every((s) => hunks.some((h) => h.path === s.path && h.hunk === s.hunk)),
        }) + suffix;
      try {
        const judged = await judgeWithRetrieval(
          engine,
          promptFor,
          selected,
          data,
          opts.maxEvidenceChars,
        );
        const finalHunks = judged.hunks;
        let verdict = judged.verdict;
        // Before the second look: a version-number disagreement the diff
        // explains is not the severe verdict that look exists to double-check.
        if (verdict.verdict === "contradicted" && p.claim.bump) {
          const moved = movedPast(p.claim.bump, data.files);
          if (moved) {
            verdict = {
              ...verdict,
              verdict: "partial",
              reasoning:
                `The note names ${p.claim.bump.name} ${p.claim.bump.to}, but the diff moves it ` +
                `${moved.from} → ${moved.to} (${moved.file}) — past that version. The release ` +
                "aggregates several bumps of the package and the note describes one of them; " +
                `the exact version is not in the diff. (Judge: ${verdict.reasoning})`,
            };
          }
        }
        let escalated = false;
        let cast: JudgeVerdict[] | null = null;
        const evidencePaths = [
          ...finalHunks.map((h) => h.path),
          ...verdict.files,
          ...p.evidence.files,
        ];
        if (needsSecondLook(p.claim, verdict, evidencePaths, p.identifierOnly)) {
          const review = await reviewSevere(
            engine,
            opts.escalateEngine,
            promptFor,
            finalHunks,
            verdict,
          );
          verdict = review.verdict;
          escalated = review.escalated;
          cast = review.votes;
        }
        results.set(p.claim.id, {
          claim: p.claim,
          verdict: verdict.verdict,
          confidence: verdict.confidence,
          evidence: {
            ...p.evidence,
            files: [...new Set([...p.evidence.files, ...verdict.files])],
            methods: escalated
              ? [...p.evidence.methods, "llm", "escalated"]
              : [...p.evidence.methods, "llm"],
          },
          reasoning: verdict.reasoning,
          judged: true,
          ...(cast ? { votes: cast.map((v) => v.verdict) } : {}),
          generated: p.generated,
        });
      } catch (err) {
        results.set(p.claim.id, {
          claim: p.claim,
          ...p.fallback,
          evidence: p.evidence,
          reasoning: `${p.fallback.reasoning} (LLM judge failed: ${(err as Error).message.slice(0, 120)})`,
          judged: false,
          judgeFailed: true,
          generated: p.generated,
        });
      }
    });
  }

  if (surplusQueue.length && opts.engine) {
    const engine = opts.engine;
    await pooled(surplusQueue, opts.concurrency, async (q) => {
      const hunks = capHunks(
        q.pool.filter((f) => f.patch).map((f) => ({ path: f.path, hunk: f.patch! })),
        opts.maxEvidenceChars,
      );
      if (!hunks.length) return;
      const prompt = buildSurplusPrompt({
        repoLabel: data.repoLabel,
        claimText: q.claim.text,
        hunks,
      });
      try {
        const surplus = parseSurplusOutput(await engine.judge(prompt));
        if (surplus.length) {
          const r = results.get(q.claim.id);
          if (r) r.surplus = surplus;
        }
      } catch {
        // Best-effort audit; the claim's own verdict already stands.
      }
    });
  }

  return claims.map((cl) => results.get(cl.id)!);
}

export interface Coverage {
  uncovered: UncoveredCommit[];
  coveredShas: Set<string>;
  evidenceFiles: Set<string>;
  commitFiles: Map<string, DiffFile[]>;
  /** Merge commits — bundles of other commits, neutral for coverage math. */
  mergeShas: Set<string>;
  /**
   * Commits whose own diff could not be fetched. They are NOT the same as
   * commits that changed nothing, and the difference decides a score: an
   * empty file list contributes zero churn, so treating a failed fetch as
   * one drops that commit out of the coverage ratio's denominator and the
   * release reads as better documented the less of it could be read. Seen
   * for real on 2026-08-06 — 14 commit diffs lost to a rate limit took
   * `GyulyVGC/sniffnet@v1.5.1` from completeness 1 to 100.
   */
  unreadableShas: Set<string>;
}

/**
 * A merge commit bundles commits that are themselves in the range — counting
 * it (and its aggregate diff) again would double every miss and every line.
 * Coverage never reports one as uncovered and never counts its churn, and the
 * mutation harness has to hide the same commits coverage can see, so the rule
 * lives once. A range that is nothing but merges keeps them: there is nothing
 * else to count.
 */
export function mergeCommitShas(commits: Commit[]): Set<string> {
  const nonMerge = commits.filter((c) => !/^Merge (pull request|branch|remote)/i.test(c.subject));
  return new Set(nonMerge.length ? commits.filter((c) => !nonMerge.includes(c)).map((c) => c.sha) : []);
}

/** Completeness check: which commits are not covered by any release-note claim? */
export async function computeCoverage(
  data: ReleaseData,
  claims: Claim[],
  results: ClaimResult[],
): Promise<Coverage> {
  const covered = new Set<string>();
  const skipped = new Set(
    results.filter((r) => r.verdict === "skipped").map((r) => r.claim.id),
  );
  // Any anchor in any claim (incl. meta like "New Contributors") documents a
  // commit — except text carried over verbatim from the base release, which
  // by definition describes the product and not what shipped here. Letting it
  // count made a claim simultaneously "not this release's assertion" for
  // correctness and "documents this release's commit" for completeness.
  for (const claim of claims) {
    if (claim.carriedOverFrom && skipped.has(claim.id)) continue;
    for (const commit of anchorMatch(claim, data.commits).commits) {
      covered.add(commit.sha);
    }
  }
  for (const r of results) {
    if (r.verdict === "verified" || r.verdict === "partial") {
      for (const sha of r.evidence.commitShas) covered.add(sha);
    }
  }

  // A bump claim's evidence is `go.mod`, `go.sum`, `modules.txt` — not because
  // the claim describes those files but because that is where the version
  // line sits. As a fingerprint it is worthless in both directions: pooled
  // into one union it covers any commit that happens to touch a manifest
  // (opencloud@v7.1.0 kept a test fix documented off a claim about
  // `golang.org/x/text`), and taken per claim it covers almost nothing,
  // because one bump claim owns one line of a file the commit changes
  // wholesale. So bump claims leave the file route entirely and get the route
  // that fits them, below: the pin they name.
  const isBumpClaim = (r: ClaimResult): boolean =>
    r.claim.bump !== undefined && r.claim.kind === "change";
  // The union of every claim's cited paths. It is NOT a coverage route — it
  // was one until 2026-08-14 and that is what issue #8 was about. What reads
  // it now is the report's per-file map, where "some claim cited this path"
  // is exactly the question being asked and pooling is the right answer.
  const evidenceFiles = new Set(
    results
      .filter((r) => (r.verdict === "verified" || r.verdict === "partial") && !isBumpClaim(r))
      .flatMap((r) => r.evidence.files),
  );
  const bumpClaims = results.filter(
    (r) => (r.verdict === "verified" || r.verdict === "partial") && isBumpClaim(r),
  );

  const unreadableShas = new Set<string>();
  await data.prefetchCommitFiles?.(data.commits.map((c) => c.sha)).catch(() => {});
  const commitFileLists = await pooled(data.commits, 6, (c) =>
    data.commitFiles(c.sha).catch(() => {
      unreadableShas.add(c.sha);
      return [] as DiffFile[];
    }),
  );
  const commitFiles = new Map<string, DiffFile[]>();
  data.commits.forEach((c, i) => commitFiles.set(c.sha, commitFileLists[i]));

  // Cherry-pick workflows (patch-release branches) lose PR references in the
  // commit message. The retired rescue compared claim text to the commit
  // *subject* — claims describing claims, the founding thesis violated in
  // the reverse direction. Its first replacement (token overlap with the
  // commit's diff at the old 0.45 share) let fabricated notes buy coverage
  // by naming real components — measured +20 on the negative control. So
  // coverage is earned at the bar the forward direction calls strong
  // evidence: the claim's identifiers demonstrably appear in this commit's
  // own diff (lexicalMatch ≥ 5 — an identifier-shaped code span plus one
  // more term, or three terms; backticks around a word buy nothing here
  // either). Changelog files never count inside lexicalMatch, so notes-only
  // commits cannot cover themselves.
  const changeClaims = results
    .filter((r) => r.claim.kind === "change" && r.verdict !== "skipped")
    .map((r) => r.claim);
  const substanceCovered = (files: DiffFile[]): boolean =>
    changeClaims.some((claim) => lexicalMatch(claim, files).score >= 5);

  // The breadth route, and the counterpart of the depth route above: ONE
  // claim whose own evidence already cites every file of a commit describes
  // that commit, at a term weight the depth bar would turn down. A wide,
  // shallow match across the whole of a commit and a narrow, deep one into
  // part of it are different shapes of evidence, and neither implies the
  // other — so both routes stay.
  //
  // Kept as a list of per-claim sets rather than re-derived per commit. The
  // obvious-looking alternative — re-run `lexicalMatch` against the commit's
  // own diff, which would also stop a claim citing a path because some OTHER
  // commit changed it that way — was implemented and measured on 2026-08-14,
  // and it is worse: `evidence.files` for an ANCHORED claim is matched
  // against that claim's own anchor pool, so re-deriving it per commit
  // *removes* that binding and lets an anchored claim cover commits it never
  // anchored to on identifier overlap alone. Corpus, judge off: omission
  // 63/65 → 63/66, `zed@v1.13.1` flips from detected to missed (its control
  // completeness rises 66 → 74, the giveaway), and `nextcloud/desktop@v33.0.6`
  // becomes a mutable release only to be missed as well. Reading the evidence
  // each claim actually earned is the binding; re-deriving it is not.
  const breadthClaims = results
    .filter((r) => (r.verdict === "verified" || r.verdict === "partial") && !isBumpClaim(r))
    .map((r) => ({
      claim: r.claim,
      anchored: r.evidence.commitShas.length > 0,
      cited: new Set(r.evidence.files),
    }));
  // The two shapes of evidence part ways here. An ANCHORED claim's
  // `evidence.files` is bound to its anchor pool, and that binding is the
  // measure (see above — re-deriving it was measured worse). An UNANCHORED
  // claim's evidence was matched against the whole RELEASE diff, so in a
  // repo whose core files every commit touches it cites paths other commits
  // changed — and at two files the every-file bar is trivially met
  // (jundot/omlx@v0.5.0, issue #18). So an unanchored claim's breadth is
  // re-asked of the commit's own diff: every file of the commit must carry
  // the claim's identifiers itself. The 2026-08-14 rejection above measured
  // re-derivation for BOTH shapes at once; the anchored half is what made
  // it worse, and it keeps its binding here.
  // The re-ask carries a floor: 3 is one span-backed identifier, the
  // smallest match that NAMES code (`termWeight`) — deliberately below the
  // depth bar of 5, which is the whole point of a breadth route. Without it,
  // a single ordinary word sitting in every file of a two-file commit is
  // "breadth": that is how jundot/omlx@v0.5.0's hidden commit stayed covered
  // — two claims about other features each mention "MoE", and "MoE" appears
  // in both of the commit's files. Swept 2026-08-17 (`breadth-floor`, full
  // corpus): 0 and 2 leave that miss standing (omission 69/70), 3 reads
  // 70/70, and 4 and 5 detect nothing more while median completeness falls
  // 51 → 45 — the honest score-3 coverings die for no detection gain. 3 is
  // the lowest full-detection point, and the only one that states a rule.
  const breadthCovered = (files: DiffFile[]): boolean =>
    breadthClaims.some((b) => {
      if (b.anchored) return files.every((f) => b.cited.has(f.path));
      const lex = lexicalMatch(b.claim, files);
      return lex.score >= 3 && lex.files.length === files.length;
    });

  const mergeShas = mergeCommitShas(data.commits);

  const uncovered: UncoveredCommit[] = [];
  data.commits.forEach((commit, i) => {
    if (covered.has(commit.sha) || mergeShas.has(commit.sha)) return;
    const files = commitFileLists[i];
    // A bump claim documents the commits that move the pin it names — the
    // same join that settles its verdict, spent on coverage. Version numbers
    // deliberately do not have to agree: a release aggregating several bumps
    // of one dependency has a note for the last of them, and the earlier
    // commits are still the work that note describes.
    //
    // This route is deliberately blind to how much ELSE the commit does, and
    // opencloud@v7.3.0 — a 29,027-line commit across 50 files, covered by a
    // bump claim — was read as the price of that for three days. Two
    // candidates tried to give the route eyes, both measured and rejected:
    //
    //   pin churn >= 0.5 of commit churn        opencloud omission 8/9 → 9/9,
    //   (2026-08-06)                            median completeness 51 → 35,
    //                                           and v7.1.0 falls 98 → 6
    //   pin name must appear in a changed       omission 8/9, completeness 51
    //   non-manifest path (2026-08-07)          — neither number moves
    //   this route disabled entirely            omission 9/9, completeness 35
    //
    // v7.1.0 is the canary the file-type variant died on (96 → 1) and it dies
    // under churn share the same way: a vendored dependency update moves
    // go.mod and go.sum while the vendor tree carries the churn, so the most
    // cleanly documented dependency work in the corpus reads as undocumented.
    // The 16 points that candidate cost are exactly what switching the route
    // off costs, which is what it was — a disguised off-switch, not a rule
    // about bumps.
    //
    // There was nothing here to repair (measured 2026-08-09, from
    // `mutate-notes --repo opencloud-eu/opencloud --json` plus per-route
    // instrumentation of the mutant). v7.3.0 bumps `open-policy-agent/opa` in
    // three commits — 1.15.2→1.17.1, 1.17.1→1.18.1 (that is 04a924f7),
    // 1.18.1→1.18.2 — and its notes carry one opa claim, for the last hop.
    // This route covers all three from it, which is the paragraph above
    // working as specified. What reported an omission was the harness: it
    // removed the claims covering the commit by anchor and by the lexical bar,
    // and the opa claim clears neither — it scores 4 against a bar of 5
    // exactly because the version it names is not the one that commit moves —
    // so the mutant still carried the note that documents the commit. The
    // path candidate was aimed one claim to the side: this route covers
    // 04a924f7 from two bump claims, opa's and `rogpeppe/go-internal`'s (the
    // commit moves that pin too), and the path rule severs only the second —
    // go-internal has no tree in the commit while opa's is in 30 of its 50
    // paths. But the mutation had already removed the go-internal claim, so in
    // the mutant there was nothing left for the rule to sever. Hence "moves
    // nothing". Repaired in the harness (`bumpCovers`,
    // scripts/notes-mutations.ts), no scoring number touched. A candidate for
    // this route needs a case where the notes do NOT name the dependency at
    // all.
    if (bumpClaims.length && files.length) {
      const pins = pinBumps(files);
      if (
        pins.length &&
        bumpClaims.some((r) => pins.some((p) => sameName(r.claim.bump!.name, p.name)))
      ) {
        covered.add(commit.sha);
        return;
      }
    }
    // Breadth: ONE claim whose evidence cites every file of this commit.
    // Until 2026-08-14 the question was asked of a *union* over every
    // verified claim, and that union is what issue #8 was: it grows with the
    // notes, so the more a release says the less the route distinguishes, and
    // a commit no claim mentions ends up documented by the sum of claims
    // about other things. `jundot/omlx@v0.5.4rc1` is the case in one line —
    // three of a hidden benchmark commit's four files come from one claim
    // about prefill priority, the fourth is `pyproject.toml`, cited by an
    // unrelated claim naming a minimum dependency version. The best single
    // claim reaches 0.75, so binding the question to one claim detects the
    // removal.
    //
    // No threshold moves. "Every file" is the rule the share sweep arrived at
    // on 2026-08-09 (0.5/0.67/0.8/1 priced over 111 releases, only 1 on the
    // Pareto front); what changes is the SET the rule reads, from a pool to
    // one claim's own evidence. That direction is also why this is safe to
    // land on a single measurement: each claim's evidence is a subset of the
    // union, so no commit can become covered that was not covered before, and
    // no class that reads verdicts rather than coverage can move at all.
    //
    // Measured over the 111-release corpus, judge off, against the run this
    // replaces: omission 63/65 → 64/65 at an unchanged denominator, and every
    // other class not merely equal in rate but missing the same releases
    // (bump-overshoot 22/22, bump-undershoot 22/22, foreign-claim 109/110,
    // backtick-noise 102/109). Median completeness does not move at all
    // (51.5): of the 65 releases the harness reports a control completeness
    // for, two do — `jundot/omlx@v0.5.4rc1` 90 → 86 and `@v0.5.4rc2` 99 → 98.
    //
    // The one omission that survives is `jundot/omlx@v0.5.0`, where a claim
    // about imatrix quantization really does cite both files of a commit
    // about adaptive MTP depth — on two terms, a lexical score of 2. What
    // lets a claim reach a file on that little is the bar, not this route:
    // issue #12.
    if (files.length && breadthCovered(files)) {
      covered.add(commit.sha);
      return;
    }
    if (files.length && substanceCovered(files)) {
      covered.add(commit.sha);
      return;
    }
    uncovered.push({
      commit,
      additions: files.reduce((s, f) => s + f.additions, 0),
      deletions: files.reduce((s, f) => s + f.deletions, 0),
      fileCount: files.length,
      // What the commit's own diff touched — a silent change described by
      // observation, not only by the subject line it chose for itself.
      surface: commitSurface(files),
    });
  });
  uncovered.sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions));
  return { uncovered, coveredShas: covered, evidenceFiles, commitFiles, mergeShas, unreadableShas };
}
