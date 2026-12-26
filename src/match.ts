// SPDX-License-Identifier: GPL-3.0-or-later
import type { Claim, Commit, DiffFile } from "./types.ts";

const STOPWORDS = new Set(
  `a an and are as at be but by for from has have if in into is it its no not
  now of on or so some such that the their then there these this to via was we
  when will with you your fix fixed fixes fixing add added adds adding update
  updated updates support supported remove removed improve improved improvement
  improvements change changed changes new old more less other misc small minor
  instead use using used make made allow allows also only`.split(/\s+/),
);

/** Split camelCase / snake_case / kebab-case / dotted tokens into subtokens. */
function subtokens(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
}

export function tokenize(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/[^\w.\-]+/)) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !STOPWORDS.has(lower)) out.add(lower);
    for (const sub of subtokens(raw)) {
      const s = sub.toLowerCase();
      if (s.length >= 3 && !STOPWORDS.has(s)) out.add(s);
    }
  }
  return [...out];
}

/**
 * A word in prose that could be code: an underscore, a long flag, an internal
 * capital, a file extension, a deep version. Kept narrow on purpose — this
 * decides what a sentence is *about*, and free text that mentions "2nd" or
 * "24h" is not naming a symbol.
 */
function proseIdentifier(w: string): boolean {
  return (
    /_/.test(w) ||
    /^--/.test(w) ||
    /[a-z][A-Z]/.test(w) ||
    /^[\w-]+\.[a-z]{1,4}$/.test(w) ||
    // Two-dot versions only: "2026.7.0" is a real anchor, "5.3" (CVSS score,
    // generic version) matches half the diff by accident.
    /^\d+\.\d+\.\d+/.test(w)
  );
}

/**
 * A token carrying a mark prose does not — the test a backticked span has to
 * pass to be worth more than a word. Everything `proseIdentifier` accepts,
 * plus what only survives inside backticks: a path separator, a sigil
 * (`$ref`), a digit among letters (`sha256`), a second hyphen (`cmd-shift-v`
 * is a keybinding, `well-known` is a word — one hyphen decides nothing).
 */
export function looksLikeIdentifier(w: string): boolean {
  return (
    proseIdentifier(w) ||
    /[/$@#%:]/.test(w) ||
    /[A-Za-z]\d|\d[A-Za-z]/.test(w) ||
    /-.*-/.test(w)
  );
}

/**
 * What a matched term is worth as evidence — three tiers, and what separates
 * them is shape, never markup. A span the author marked as code *and* whose
 * shape says code is worth 3; an identifier the claim spells out in prose, 2;
 * a term that names no symbol at all, 1. Backticks are the note author's own
 * markup — the input under test — so they cannot buy weight by themselves:
 * without that split, `language` and `checksum` in backticks were worth 6
 * between them, which settled a claim nobody wrote as verified.
 *
 * The bottom tier is issue #12, and it is the same finding one step further
 * in. A word like `version`, `const` or `value` occurs in a release diff
 * whatever the release did, so matching one says nothing about THIS diff — but
 * at 2 it was exactly the top-up that carried a lone identifier from 3 over
 * the `>= 5` bar. All seven fabricated claims that still settled as `verified`
 * across the 111-release corpus had that one shape: one identifier plus one
 * ordinary word the diff happens to contain (`version`/`6.0.3`,
 * `value`/`0x0008`, `remember`/`.then_some`). At 1 the bar states a rule
 * again — two symbols, or one symbol corroborated twice — and a word can no
 * longer complete it on its own.
 */
export function termWeight(term: string, codeSpans: string[]): number {
  if (!looksLikeIdentifier(term)) return 1;
  return codeSpans.includes(term) ? 3 : 2;
}

/** The release commit a forge-resolved sha names — either side may be abbreviated. */
export function commitForSha(commits: Commit[], sha: string | null): Commit | undefined {
  return sha ? commits.find((c) => sha.startsWith(c.sha) || c.sha.startsWith(sha)) : undefined;
}

/** Terms that look like code identifiers — the high-signal part of a claim. */
export function extractIdentifiers(claim: Claim): string[] {
  // Under three characters a span cannot discriminate: `!` is in nearly every
  // diff, so finding it there says nothing about this one.
  const ids = new Set<string>(
    claim.codeSpans.map((s) => s.trim()).filter((s) => s.length >= 3),
  );
  const wordRe = /[A-Za-z0-9_.\-]{3,}/g;
  for (const m of claim.text.matchAll(wordRe)) {
    const w = m[0];
    if (proseIdentifier(w) && !STOPWORDS.has(w.toLowerCase())) ids.add(w);
  }
  return [...ids];
}

export interface AnchorMatch {
  commits: Commit[];
  viaPr: number[];
  viaSha: string[];
}

export function anchorMatch(claim: Claim, commits: Commit[]): AnchorMatch {
  const matched = new Map<string, Commit>();
  const viaPr: number[] = [];
  const viaSha: string[] = [];
  for (const pr of claim.prNumbers) {
    for (const commit of commits) {
      if (commit.prNumbers.includes(pr)) {
        matched.set(commit.sha, commit);
        viaPr.push(pr);
      }
    }
  }
  for (const sha of claim.shas) {
    for (const commit of commits) {
      if (commit.sha.startsWith(sha)) {
        matched.set(commit.sha, commit);
        viaSha.push(sha);
      }
    }
  }
  return { commits: [...matched.values()], viaPr: [...new Set(viaPr)], viaSha };
}

export interface LexicalMatch {
  files: DiffFile[];
  matchedTerms: string[];
  /** Weighted score: identifier-shaped code spans count 3, everything else 2. */
  score: number;
}

/**
 * Function context from unified-diff hunk headers ("@@ … @@ pub fn foo(…)").
 * Git and the GitHub API both emit the enclosing declaration there — free
 * symbol-level labels for what a change touched.
 */
export function hunkFunctions(patch: string): string[] {
  const KEYWORDS = new Set(["func", "function", "if", "for", "while", "switch", "return", "type", "const", "let", "var"]);
  const out = new Set<string>();
  for (const m of patch.matchAll(/^@@[^@\n]*@@[ \t]+(.+)$/gm)) {
    const ctx = m[1].trim();
    const named =
      // Go first: method receivers ("func (s *Server) Name(") hide the name.
      ctx.match(/func\s+(?:\([^)]*\)\s+)?([\w$.]+)/)?.[1] ??
      ctx.match(/(?:fn|def|function|class|impl|trait|interface|struct)\s+([\w:.$]+)/)?.[1] ??
      ctx.match(/([\w$.]+)\s*(?:\(|=\s*(?:async\s*)?\()/)?.[1];
    if (named && named.length >= 2 && !KEYWORDS.has(named)) {
      out.add(named.replace(/[:.]+$/, ""));
    }
  }
  return [...out];
}

/** Aggregate touched functions across files, capped for display. */
export function functionsOf(files: DiffFile[], cap = 8): string[] {
  const out = new Set<string>();
  for (const f of files) {
    if (!f.patch) continue;
    for (const fn of hunkFunctions(f.patch)) {
      out.add(fn);
      if (out.size >= cap) return [...out];
    }
  }
  return [...out];
}

function changedLines(patch: string, side?: "+" | "-"): string {
  // File headers are exactly "+++ b/…"/"--- a/…" (with a space) — the
  // space-less guard also dropped changed lines starting with ++ or --.
  return patch
    .split("\n")
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+ |--- )/.test(l))
    .filter((l) => side === undefined || l.startsWith(side))
    .join("\n");
}

/**
 * A sentence that says something is gone.
 *
 * Narrow on purpose, because everything downstream of it is a demotion. Only
 * verbs whose object stops existing are in: `deprecated` is deliberately out
 * (the symbol stays, that is the whole point of deprecating it) and so is
 * `reverted` (a revert removes and adds in one move, so "did the diff take
 * this away" has no single answer for it).
 */
const REMOVAL_PHRASE =
  /\b(remove[sd]?|removal|removing|drops?|dropped|dropping|delete[sd]?|deleting|no longer)\b/i;

export function assertsRemoval(claim: Claim): boolean {
  return REMOVAL_PHRASE.test(claim.text);
}

/**
 * Does this diff take any of these terms AWAY — one of them on a deleted
 * line, or in the path of a file the release deletes outright?
 *
 * `lexicalMatch` asks the undirected question ("is this term in the churn"),
 * which is the right one for "is this claim about this diff" and the wrong
 * one for "does this diff do what the claim says". A release that ADDS
 * `http_mp3_128_url` and a release that removes it contain the same token in
 * their changed lines. Changelog files are out for the same reason they are
 * out of `lexicalMatch`: notes restating themselves are not evidence.
 *
 * The rule itself is not new here — `src/promises.ts` has checked a
 * *forward-looking* note this way since it was written (`provingLines`:
 * deletions prove a removal, additions prove an addition). What was missing
 * is the same reading for a note about THIS release, which is the half that
 * carries a score. The two stay separate because promises answer with the
 * list of proving files and a claim answers yes or no; if a third caller
 * ever wants this, that is when it becomes one function.
 */
export function removesAny(terms: string[], files: DiffFile[]): boolean {
  if (!terms.length) return false;
  for (const file of files) {
    if (isChangelogPath(file.path)) continue;
    if (file.status === "removed" && terms.some((t) => file.path.includes(t))) return true;
    if (!file.patch) continue;
    const deleted = changedLines(file.patch, "-");
    if (terms.some((t) => deleted.includes(t))) return true;
  }
  return false;
}

/**
 * Changelog files restate the claims we are checking — matching against them
 * is circular ("the changelog proves the changelog") and must never count as
 * code evidence.
 */
export function isChangelogPath(path: string): boolean {
  return /(^|\/)changelogs?(\/|\.)|(^|\/)CHANGELOG/i.test(path);
}

/**
 * A file that carries release notes rather than code: a changelog, or the
 * syndication feed that republishes them. Its added lines are the claims
 * under examination, so a claim whose only evidence is such a file has none.
 */
export function isNotesCarrierPath(path: string): boolean {
  return isChangelogPath(path) || /(^|\/)(feed|atom|rss)\.xml$|\.(rss|atom)$/i.test(path);
}

export function lexicalMatch(claim: Claim, files: DiffFile[]): LexicalMatch {
  const identifiers = extractIdentifiers(claim);
  if (!identifiers.length) return { files: [], matchedTerms: [], score: 0 };
  const hitFiles = new Map<string, DiffFile>();
  const terms = new Set<string>();
  let score = 0;
  for (const file of files) {
    if (isChangelogPath(file.path)) continue;
    const haystack = file.patch ? changedLines(file.patch) : "";
    for (const ident of identifiers) {
      const inPatch = haystack.includes(ident);
      const inPath = file.path.includes(ident);
      if (inPatch || inPath) {
        hitFiles.set(file.path, file);
        if (!terms.has(ident)) {
          terms.add(ident);
          score += termWeight(ident, claim.codeSpans);
        }
      }
    }
  }
  return { files: [...hitFiles.values()], matchedTerms: [...terms], score };
}

export interface RankedHunk {
  path: string;
  hunk: string;
  score: number;
}

/**
 * Rank all diff hunks against a claim by token overlap (tiny tf-idf).
 * `keepUnscored` keeps the hunks nothing matched, after the rest in diff order
 * (the sort is stable).
 */
export function rankHunks(claim: Claim, files: DiffFile[], topK = 6, keepUnscored = false): RankedHunk[] {
  const claimTokens = tokenize(claim.text + " " + claim.codeSpans.join(" "));
  if (!claimTokens.length) return [];

  interface HunkEntry {
    path: string;
    hunk: string;
    tokens: Set<string>;
  }
  const entries: HunkEntry[] = [];
  for (const file of files) {
    if (!file.patch || isChangelogPath(file.path)) continue;
    const parts = file.patch.split(/^(?=@@)/m).filter((h) => h.startsWith("@@"));
    for (const hunk of parts) {
      // Include hunk-header function context: a claim naming a function should
      // rank its hunks even when the changed lines never repeat the name.
      entries.push({
        path: file.path,
        hunk,
        tokens: new Set(tokenize(changedLines(hunk) + " " + hunkFunctions(hunk).join(" "))),
      });
    }
  }
  if (!entries.length) return [];

  const df = new Map<string, number>();
  for (const t of claimTokens) {
    let n = 0;
    for (const e of entries) if (e.tokens.has(t)) n++;
    df.set(t, n);
  }

  const ranked = entries
    .map((e) => {
      let score = 0;
      for (const t of claimTokens) {
        const d = df.get(t) ?? 0;
        if (d > 0 && e.tokens.has(t)) score += Math.log(1 + entries.length / d);
        // Path hits outrank content hits: "icon endpoint" should surface
        // icons.rs hunks even when the hunk text never says "icon".
        if (e.path.toLowerCase().includes(t)) score += 3;
      }
      return { path: e.path, hunk: e.hunk, score };
    })
    .filter((r) => keepUnscored || r.score > 0)
    .sort((a, b) => b.score - a.score);

  return ranked.slice(0, topK);
}
