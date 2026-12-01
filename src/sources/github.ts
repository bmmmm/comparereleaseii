// SPDX-License-Identifier: GPL-3.0-or-later
import { run } from "../util.ts";
import { tagScope } from "../watch-state.ts";
import { BENIGN_BINARY, OPAQUE_BINARY } from "../deps.ts";
import { gitReason, parseUnifiedDiff } from "./local.ts";
import type { Commit, DiffFile, ReleaseData, RepoContext } from "../types.ts";

/**
 * How long a run is willing to sit out a rate limit. GitHub's core window is
 * an hour, so a limit hit early in one costs nearly that; a watch run that
 * blocks for an hour is worse than one that stops and says why.
 */
const RATE_LIMIT_MAX_WAIT_MS = 15 * 60 * 1000;

/** Overridable for tests — a real sleep would make them take minutes. */
export const rateLimitHooks = {
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  now: (): number => Date.now(),
};

function isRateLimited(message: string): boolean {
  return /rate limit exceeded|secondary rate limit|API rate limit/i.test(message);
}

/**
 * What to wait when a request is refused but `rate_limit` reports every window
 * intact. That combination is GitHub's *secondary* limit — the anti-abuse one
 * that answers 403 for a burst of concurrent requests and publishes no reset.
 * Lived through 2026-08-06: twelve parallel workers checking one watch home
 * hit it while the core window still read 5000/5000. It clears in well under
 * a minute, so one short wait recovers the run.
 */
const SECONDARY_LIMIT_WAIT_MS = 60 * 1000;

/**
 * When the limit resets, in ms from now — null when it cannot be read.
 * `gh api rate_limit` does not itself count against the limit.
 */
async function rateLimitWaitMs(): Promise<number | null> {
  try {
    const { stdout } = await run("gh", ["api", "rate_limit"]);
    const parsed = JSON.parse(stdout) as {
      resources?: Record<string, { remaining?: number; limit?: number; reset?: number }>;
    };
    const resets = Object.values(parsed.resources ?? {})
      .filter((r) => typeof r.reset === "number" && (r.remaining ?? 1) < (r.limit ?? 0))
      .map((r) => r.reset as number);
    if (!resets.length) return null;
    // The soonest exhausted window: the caller retries once, and a retry that
    // is still too early fails with the message rather than looping.
    return Math.max(0, Math.min(...resets) * 1000 - rateLimitHooks.now()) + 1000;
  } catch {
    return null;
  }
}

/**
 * A rate limit is not a missing resource: it is the same request, answerable
 * a known number of seconds later. Treating it like a load failure is what
 * made a partially-read release score *better* than a fully-read one — the
 * unreadable commits dropped out of the coverage denominator (see
 * `unreadableShas` in src/verify.ts). So wait it out once when the wait is
 * bounded, and otherwise fail naming the reset, never return partial data.
 */
export async function ghApi<T>(path: string): Promise<T> {
  return JSON.parse(await ghText(["api", path])) as T;
}
const ghJson = ghApi;

async function ghText(args: string[]): Promise<string> {
  try {
    const { stdout } = await run("gh", args);
    return stdout;
  } catch (err) {
    const message = (err as Error).message;
    if (!isRateLimited(message)) throw err;
    // No exhausted window means the secondary limit, which publishes no reset.
    const waitMs = (await rateLimitWaitMs()) ?? SECONDARY_LIMIT_WAIT_MS;
    if (waitMs > RATE_LIMIT_MAX_WAIT_MS) {
      throw new Error(
        `GitHub API rate limit reached, resets in ~${Math.ceil(waitMs / 60000)} min — ` +
          `waiting is capped at ${RATE_LIMIT_MAX_WAIT_MS / 60000} min. Re-run after the reset, ` +
          `or narrow the work (fewer repos per run, --baseline 0). Nothing was scored on partial data.`,
      );
    }
    await rateLimitHooks.sleep(waitMs);
    const { stdout } = await run("gh", args);
    return stdout;
  }
}

const SLUG = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

/**
 * API paths are built by concatenation, so anything interpolated into one
 * decides which endpoint gets called. `gh api
 * "repos/cli/cli/releases/tags/../../../../../user"` returns the
 * authenticated user — under the caller's own token, into a report file.
 */
export function assertRepoSlug(repo: string): string {
  if (!SLUG.test(repo) || repo.includes("..")) {
    throw new Error(
      `"${repo}" is not an owner/repo slug — expected something like cli/cli. Pass --local <path> to check a local checkout instead.`,
    );
  }
  return repo;
}

/**
 * A ref as path segments. Slashes stay: refs legitimately contain them
 * (`release/1.0`) and both endpoints take them raw. Everything else that
 * could re-shape the request is percent-encoded, and "." / ".." segments —
 * which git forbids in a ref anyway — are refused.
 */
export function ref(value: string): string {
  const parts = value.split("/");
  if (parts.some((seg) => seg === "." || seg === "..")) {
    throw new Error(
      `"${value}" is not a usable ref: "." and ".." segments would walk the API path.`,
    );
  }
  return parts.map(encodeURIComponent).join("/");
}

export interface GhRelease {
  tag_name: string;
  name: string;
  body: string;
  prerelease: boolean;
  draft: boolean;
  /** ISO timestamp; absent on sources that do not date their releases. */
  published_at?: string | null;
}

interface GhCompareCommit {
  sha: string;
  commit: { message: string; author: { name: string; email?: string } };
  author: { login: string } | null;
}

interface GhFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  /** Blob of the file's content (the old one for a removed file). */
  sha?: string;
}

/** git's empty blob — an empty file has nothing for a reviewer to miss. */
export const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/**
 * Which review a commit came from, in whichever dialect the forge speaks.
 *
 * GitHub, Gitea and Forgejo squash to `subject (#123)` and merge with "Merge
 * pull request #123". GitLab squashes to `subject (!123)` — optionally
 * namespaced, `(group/proj!123)` — and its merge commits carry "See merge
 * request group/proj!123" in the body. Since `--repo-url` reads commits
 * straight from a clone, this is the only place the forge shows through.
 */
export function extractPrNumbers(message: string): number[] {
  const prs = new Set<number>();
  for (const m of message.matchAll(/\([\w./-]*[#!](\d+)\)/g)) prs.add(Number(m[1]));
  for (const m of message.matchAll(/Merge pull request #(\d+)/g)) prs.add(Number(m[1]));
  for (const m of message.matchAll(/merge request [\w./-]*!(\d+)/gi)) prs.add(Number(m[1]));
  return [...prs];
}

function toCommit(gc: GhCompareCommit): Commit {
  const [subject, ...rest] = gc.commit.message.split("\n");
  return {
    sha: gc.sha,
    subject,
    body: rest.join("\n").trim(),
    author: gc.author?.login ?? gc.commit.author.name,
    // The git-header email survives every source switch; the login does not.
    email: gc.commit.author.email,
    login: gc.author?.login ?? null,
    prNumbers: extractPrNumbers(gc.commit.message),
  };
}

function toDiffFile(f: GhFile): DiffFile {
  return {
    path: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch,
    // Only a file with one side: an emptied file lost content, and past the
    // forge's cut nothing says which.
    ...(f.sha === EMPTY_BLOB && (f.status === "added" || f.status === "removed") ? { empty: true } : {}),
  };
}

/**
 * Mark the files whose patch the compare API dropped for its diff budget.
 *
 * GitHub sends patches in path order until about 1 MiB of them went out, and
 * lists every later file as 0/0 with no patch, text or not. Measured on this
 * repository: v0.1.0...v0.14.0 stops after 1,018,624 characters of patch (the
 * last 94 of 169 files, `src/deps.ts` +317 among them), v0.6.0...v0.14.0
 * after 909,869. A file too large on its own loses only its own patch and
 * keeps its counts (`CHANGELOG.md`, 1,634 lines) without ending the run.
 *
 * The mark only sends the release to the partial-clone fallback
 * (`truncated`) and clears no opacity flag, so a false trigger costs one
 * clone and a warning. It stays rare: a trailing run after less than half a
 * MiB of patch cut nothing, and neither did one made only of files that are
 * 0/0 without a patch on their own — binaries by name, empty files. A pure
 * mode change cannot be told apart: GitHub reports it `modified`, 0/0, no
 * patch (c97977b, `bin/comparerelease.mjs`); either one, or a pure rename,
 * closing a large compare still triggers the fallback.
 */
export function markOmittedPatches(files: DiffFile[]): DiffFile[] {
  const cut = budgetCut(files, (f) => !f.patch && f.additions + f.deletions === 0);
  if (cut === -1) return files;
  return files.map((f, i) => (i >= cut ? { ...f, patchOmitted: true } : f));
}

/**
 * Where a forge's diff budget ended a file list: the index of the first file
 * past the cut, or -1. `dropped` is what a file past the cut looks like on
 * the endpoint at hand.
 */
function budgetCut(files: DiffFile[], dropped: (f: DiffFile) => boolean): number {
  let cut = files.length;
  while (cut > 0 && dropped(files[cut - 1])) cut--;
  const sent = files.slice(0, cut).reduce((n, f) => n + (f.patch?.length ?? 0), 0);
  const explained = (f: DiffFile) => f.empty || BENIGN_BINARY.test(f.path) || OPAQUE_BINARY.test(f.path);
  return sent < 512 * 1024 || files.slice(cut).every(explained) ? -1 : cut;
}

/**
 * Whether the commit endpoint's file list leaves part of the commit out.
 *
 * It pages at 300 files, and its diff budget cuts like the compare's, except
 * that most files past the cut keep their counts: nextcloud/desktop
 * 171e4c8648 stops after 1,022,857 characters of patch with 15 files to go,
 * 14 of them counted; anthropic-experimental/sandbox-runtime ebd5c4b43c after
 * 813,227 with 18, 17 counted. The rest read 0/0, `wfp.rs` in 63bd1a6e82
 * among them (+417/−136 in its diff), so the walk back from the end ignores
 * the counts. Those files' paths survive, their hunks do not, so a claim
 * whose change sorts late reached the judge without its evidence. A file too
 * large on its own closing a large commit reads the same; that costs one
 * request. A commit whose every file is too large on its own sent no patch
 * at all (nextcloud/desktop 4c21575966, 54 files) and is left as the
 * compare leaves such files.
 */
export function commitDiffShort(files: DiffFile[]): boolean {
  return files.length >= 300 || budgetCut(files, (f) => !f.patch) !== -1;
}

export async function fetchCompare(
  repo: string,
  base: string,
  head: string,
): Promise<{ commits: Commit[]; files: DiffFile[]; totalCommits: number }> {
  const cmp = await ghJson<{
    total_commits: number;
    commits: GhCompareCommit[];
    files: GhFile[];
  }>(`repos/${assertRepoSlug(repo)}/compare/${ref(base)}...${ref(head)}`);
  return {
    commits: cmp.commits.map(toCommit),
    files: markOmittedPatches(cmp.files.map(toDiffFile)),
    totalCommits: cmp.total_commits,
  };
}

/**
 * Pick the base release from a (newest-first) release list, or null when the
 * target is effectively the repo's first release: no earlier entry at all,
 * only drafts (never published), only tags the watch entry's tagPattern
 * rules out, or a stable following only prereleases
 * (its notes describe everything since the last stable — which is nothing).
 * Throws when the page is full — earlier releases may exist beyond it, so
 * "first release" cannot be asserted.
 */
/** Tag text before the first digit: "cli-v2026.7.0" → "cli-v", "1.2b" → "". */
function tagPrefix(tag: string): string {
  const i = tag.search(/\d/);
  return i === -1 ? tag : tag.slice(0, i);
}

/** First number in the tag — the release line's major version. */
function tagMajor(tag: string): string | null {
  return tag.match(/\d+/)?.[0] ?? null;
}

export function pickBaseRelease(
  releases: GhRelease[],
  tag: string,
  opts: { tagPattern?: string | null } = {},
): string | null {
  const idx = releases.findIndex((r) => r.tag_name === tag);
  if (idx === -1) {
    throw new Error(
      `Release ${tag} not found among the latest 100 releases. Pass --base <tag> explicitly.`,
    );
  }
  const target = releases[idx];
  // Monorepos tag per product (cli-v…, browser-v…) and projects maintain
  // parallel lines (v3.7.x alongside v2.11.x) — "the release right before
  // this one" is then a different product or line, and the diff is garbage
  // (seen live: 328 claims against a 1-commit diff). The base must share
  // the tag prefix, and within that, prefer the same major line.
  const prefix = tagPrefix(tag);
  const major = tagMajor(tag);
  // A watch entry's tagPattern says which tags are releases at all, and the
  // prefix rule cannot: a nightly tagged v1.2.99-nightly.3 and published
  // without the prerelease flag shares v1.2.0's prefix and line.
  const scope = tagScope(tag, opts.tagPattern);
  let prefixFallback: string | null = null;
  for (let i = idx + 1; i < releases.length; i++) {
    const r = releases[i];
    if (r.draft) continue;
    // For a stable release, compare against the previous stable one.
    if (!target.prerelease && r.prerelease) continue;
    if (scope && !scope.test(r.tag_name)) continue;
    if (tagPrefix(r.tag_name) !== prefix) continue;
    if (tagMajor(r.tag_name) === major) return r.tag_name;
    // Nearest same-prefix release of another line — right when this is the
    // line's first release (v3.0.0 follows v2.x).
    prefixFallback ??= r.tag_name;
  }
  if (prefixFallback) return prefixFallback;
  if (releases.length >= 100) {
    throw new Error(
      `No usable base${scope ? ` matching tagPattern ${JSON.stringify(opts.tagPattern)}` : ""} among the latest 100 releases before ${tag} — earlier ones may exist beyond the page. Pass --base <tag> explicitly.`,
    );
  }
  return null;
}

/** Previous release tag, or null when this is the repo's first release. */
async function findBaseTag(
  repo: string,
  tag: string,
  tagPattern: string | null | undefined,
): Promise<{ tag: string; notes: string } | null> {
  const releases = await ghJson<GhRelease[]>(`repos/${assertRepoSlug(repo)}/releases?per_page=100`);
  const base = pickBaseRelease(releases, tag, { tagPattern });
  if (!base) return null;
  // The list already carries every release's body — the carry-over check
  // costs no extra request here.
  return { tag: base, notes: releases.find((r) => r.tag_name === base)?.body ?? "" };
}

/**
 * Root commit of the tag's history — the full-history base for a repo's
 * first release (the compare API cannot diff against git's empty tree).
 * Walks parents in 100-commit pages; the compare API caps at 250 commits
 * anyway, so beyond ~300 the answer is "use --local".
 */
async function findRootCommit(repo: string, ref: string): Promise<string | null> {
  let sha = ref;
  for (let page = 0; page < 3; page++) {
    const commits = await ghJson<Array<{ sha: string; parents: Array<{ sha: string }> }>>(
      `repos/${assertRepoSlug(repo)}/commits?sha=${encodeURIComponent(sha)}&per_page=100`,
    );
    if (!commits.length) return null;
    const oldest = commits[commits.length - 1];
    if (!oldest.parents.length) {
      // Root == the checked ref means a single-commit history — the compare
      // API cannot diff a commit against nothing (no empty-tree endpoint).
      if (page === 0 && commits.length === 1) return null;
      return oldest.sha;
    }
    sha = oldest.parents[0].sha;
  }
  return null;
}

export async function loadGithubRelease(opts: {
  repo: string;
  tag?: string;
  base?: string;
  tagPattern?: string | null;
}): Promise<ReleaseData> {
  const warnings: string[] = [];
  const repo = assertRepoSlug(opts.repo);
  const release = opts.tag
    ? await ghJson<GhRelease>(`repos/${repo}/releases/tags/${ref(opts.tag)}`)
    : await ghJson<GhRelease>(`repos/${repo}/releases/latest`);
  const headRef = release.tag_name;
  let baseRef: string;
  let baseNotes: string | undefined;
  if (opts.base) {
    baseRef = opts.base;
    // Explicit --base: fetch its notes on their own, best-effort (the ref may
    // be a plain commit or a tag without a release).
    baseNotes = await ghJson<GhRelease>(`repos/${repo}/releases/tags/${ref(opts.base)}`)
      .then((r) => r.body ?? "")
      .catch(() => undefined);
  } else {
    const base = await findBaseTag(repo, headRef, opts.tagPattern);
    if (base) {
      baseRef = base.tag;
      baseNotes = base.notes;
    } else {
      const matching = tagScope(headRef, opts.tagPattern)
        ? ` matching tagPattern ${JSON.stringify(opts.tagPattern)}`
        : "";
      const root = await findRootCommit(repo, headRef).catch(() => null);
      if (!root) {
        throw new Error(
          `${headRef} is ${opts.repo}'s first release${matching}, but no usable full-history base was found (single-commit history, unusual history shape, or a root deeper than ~300 commits). Pass --base <ref> explicitly or use a local clone (--local <path>).`,
        );
      }
      warnings.push(
        `No previous release${matching} before ${headRef} — treating it as the first release and checking against the full history (root ${root.slice(0, 10)}; the root commit itself is outside the compare range, use --local for full coverage).`,
      );
      baseRef = root;
    }
  }

  const cmp = await fetchCompare(repo, baseRef, headRef);

  let truncated = false;
  if (cmp.commits.length < cmp.totalCommits) {
    truncated = true;
    warnings.push(
      `Compare API returned ${cmp.commits.length}/${cmp.totalCommits} commits — use a local clone (--local) for full coverage.`,
    );
  }
  if (cmp.files.length >= 300) {
    truncated = true;
    warnings.push(
      `Compare API caps file lists at 300 — diff may be incomplete, use a local clone (--local) for full coverage.`,
    );
  }
  const omitted = cmp.files.filter((f) => f.patchOmitted).length;
  if (omitted) {
    truncated = true;
    warnings.push(
      `Compare API: ${omitted} file${omitted === 1 ? "" : "s"}: patch omitted by the forge (diff budget exhausted) — use a local clone (--local) for full coverage.`,
    );
  }

  const commitCache = new Map<string, Promise<DiffFile[]>>();
  const commitFiles = (sha: string): Promise<DiffFile[]> => {
    let p = commitCache.get(sha);
    if (!p) {
      const path = `repos/${repo}/commits/${encodeURIComponent(sha)}`;
      p = ghJson<{ files: GhFile[] }>(path).then(async (r) => {
        const files = r.files.map(toDiffFile);
        if (!commitDiffShort(files)) return files;
        // The diff media type sends the whole commit in one answer, a merge
        // against its first parent as `git show` reads it locally. A rate
        // limit is no answer; anything else keeps what the JSON did say, and
        // says so — a cut diff can read as better documented. The diff
        // must name every file the JSON did: the parser skips a header it
        // cannot read, and past 300 files a count would not notice.
        let reason: string;
        let wayOut = "; use a local clone (--local) for full coverage";
        try {
          const whole = parseUnifiedDiff(await ghText(["api", path, "-H", "Accept: application/vnd.github.diff"]));
          const paths = new Set(whole.map((f) => f.path));
          if (files.every((f) => paths.has(f.path))) {
            // The diff abbreviates blob ids, and seven hex digits are cheap
            // to grind a binary to: an empty file is known by the JSON's
            // whole id, so one past its first page stays opaque.
            const empty = new Set(files.filter((f) => f.empty).map((f) => f.path));
            return whole.map((f) => (empty.has(f.path) ? { ...f, empty: true } : f));
          }
          reason = "the diff does not name every file";
        } catch (err) {
          if (isRateLimited((err as Error).message)) throw err;
          if ((err as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            // run()'s way out narrows a release's range, and a clone's `git
            // show` of this commit meets the same cap: neither is one here.
            reason = (err as Error).message.split(" — ")[0];
            wayOut = "";
          } else {
            reason = gitReason(err as Error);
          }
        }
        warnings.push(
          `Commit ${sha.slice(0, 10)}: GitHub may have cut its diff short and the whole diff could not be used (${reason}) — scored on what the commit endpoint sent${wayOut}.`,
        );
        // Part of the release went unread, as under a capped compare: the
        // report says so without a reader matching warning text, and so
        // does a parent's summary of this release as its component.
        data.truncated = true;
        return files;
      });
      // A transient failure must not poison the cache for the rest of the
      // run — a later phase (coverage, suggest) may retry and succeed.
      p.catch(() => commitCache.delete(sha));
      commitCache.set(sha, p);
    }
    return p;
  };

  const prCache = new Map<number, Promise<string | null>>();
  const resolvePr = (n: number): Promise<string | null> => {
    let p = prCache.get(n);
    if (!p) {
      p = ghJson<{ merge_commit_sha: string | null; merged_at: string | null }>(
        `repos/${repo}/pulls/${encodeURIComponent(String(n))}`,
      )
        .then((pr) => (pr.merged_at ? pr.merge_commit_sha : null))
        .catch(() => null);
      prCache.set(n, p);
    }
    return p;
  };

  const data: ReleaseData = {
    repoLabel: repo,
    baseRef,
    headRef,
    notes: release.body ?? "",
    baseNotes,
    commits: cmp.commits,
    files: cmp.files,
    commitFiles,
    resolvePr,
    warnings,
    truncated,
  };
  return data;
}

/** Repo calibration data — best effort, never fails the run. */
export async function fetchGithubContext(repo: string): Promise<RepoContext> {
  try {
    const [languages, releases] = await Promise.all([
      ghJson<Record<string, number>>(`repos/${assertRepoSlug(repo)}/languages`),
      ghJson<Array<{ published_at: string | null }>>(`repos/${assertRepoSlug(repo)}/releases?per_page=20`),
    ]);
    const codeBytes = Object.values(languages).reduce((s, b) => s + b, 0);
    const dates = releases
      .map((r) => (r.published_at ? Date.parse(r.published_at) : NaN))
      .filter((d) => !Number.isNaN(d))
      .sort((a, b) => b - a);
    const releaseCadenceDays =
      dates.length >= 2
        ? Math.round((dates[0] - dates[dates.length - 1]) / (dates.length - 1) / 86_400_000)
        : null;
    return { languages, codeBytes, releaseCadenceDays };
  } catch {
    return { languages: null, codeBytes: null, releaseCadenceDays: null };
  }
}
