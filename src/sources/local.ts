// SPDX-License-Identifier: GPL-3.0-or-later
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { run, sliceHeadingSection } from "../util.ts";
import { EMPTY_BLOB, extractPrNumbers } from "./github.ts";
import { tagScope } from "../watch-state.ts";
import type { Commit, DiffFile, ReleaseData, RepoContext } from "../types.ts";

function git(repo: string, args: string[]): Promise<string> {
  return run("git", ["-C", repo, ...args]).then(
    (r) => r.stdout,
    (err: Error) => {
      // A `--filter=blob:none` clone downloads file contents on demand, so
      // the first diff reaches back to the server and a hiccup surfaces as
      // "could not fetch <sha> from promisor remote" — true, and useless to
      // whoever typed --repo-url.
      if (/promisor remote|filtered.*missing object/i.test(err.message)) {
        throw new Error(
          `The cached clone at ${repo} stores file contents on demand and the server did not ` +
            "answer for some of them. Re-run (it is usually transient); if it persists, delete " +
            `${repo} to clone again.`,
        );
      }
      throw err;
    },
  );
}

/**
 * git's own complaint, for a one-line warning. run() puts "git -C <dir>
 * <subcommand>… failed: " in front of it, and with a cache path that prefix
 * alone nearly fills the 120 characters the warning used to keep: for the
 * pingdotgg/t3code cache, all it showed of why a merge failed was "fatal: Incre".
 * git wraps a long message over lines ("…bitmap indexes.  Use\n
 * --no-write-bitmap-index or…"), so the lines are joined, not cut. Only
 * git's own text is capped: a message without run()'s prefix is this tool's
 * (git()'s partial-clone advice runs to ~350 characters with a cache path in
 * it twice), and it ends in what to do about it.
 */
export function gitReason(err: Error): string {
  const fromGit = /^.*?… failed: /.test(err.message);
  const reason = err.message.replace(/^.*?… failed: /, "").replace(/\s+/g, " ").trim();
  return fromGit ? reason.slice(0, 200) : reason;
}

/** git's well-known empty tree — the diff base for a repo's first release. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The byte each C escape git writes in a quoted path stands for. */
const C_ESCAPE: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * A path as git prints it: bare, or in double quotes with C escapes when it
 * holds a byte git will not print raw — any non-ASCII one under the default
 * core.quotePath, a tab, a quote. An octal escape is one byte of UTF-8.
 */
function unquotePath(printed: string): string {
  const quoted = printed.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (!quoted) return printed;
  const bytes: number[] = [];
  for (const [, octal, escaped, plain] of quoted[1].matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else if (escaped) bytes.push(C_ESCAPE[escaped] ?? escaped.charCodeAt(0));
    else bytes.push(...Buffer.from(plain, "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * The path a `diff --git` chunk changes. A rename or copy names it on a line
 * of its own; otherwise the header names one path twice, so it splits in
 * half. Split at its last " b/" instead, `p b/q.txt` read as `q.txt`, and a
 * quoted header was skipped outright: the file left the diff unseen.
 */
function chunkPath(header: string, chunk: string): string | undefined {
  const moved = chunk.match(/^(?:rename|copy) to (.+)$/m);
  if (moved) return unquotePath(moved[1]);
  const names = header.slice("diff --git ".length);
  const quoted = names.match(/^"(?:[^"\\]|\\.)*" ("(?:[^"\\]|\\.)*")$/);
  if (quoted) return unquotePath(quoted[1]).replace(/^b\//, "");
  const path = names.slice(2, (names.length - 1) / 2);
  return names === `a/${path} b/${path}` ? path : undefined;
}

/** Parse `git diff --patch` output into per-file entries. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  const chunks = diff.split(/^(?=diff --git )/m).filter((c) => c.trim());
  for (const chunk of chunks) {
    const path = chunkPath(chunk.split("\n", 1)[0], chunk);
    if (path === undefined) continue;
    let status = "modified";
    if (/^new file mode/m.test(chunk)) status = "added";
    else if (/^deleted file mode/m.test(chunk)) status = "removed";
    else if (/^rename from /m.test(chunk)) status = "renamed";
    // An empty file is 0/0 without a hunk, like a binary; only its blob id
    // tells them apart — on the one side an added or removed file has, as
    // the GitHub source reads it. An emptied binary lost content: not empty.
    const ids = chunk.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/m);
    const empty = (status === "added" || status === "removed") && ids?.[status === "removed" ? 1 : 2] === EMPTY_BLOB;
    // Count only inside the hunks: before the first @@ live the +++/--- file
    // headers, and a bare startsWith("+++") guard also ate added lines whose
    // content starts with "++" (`++i;` arrives as `+++i;`).
    const hunkStart = chunk.indexOf("\n@@");
    let additions = 0;
    let deletions = 0;
    if (hunkStart !== -1) {
      for (const line of chunk.slice(hunkStart + 1).split("\n")) {
        if (line.startsWith("+")) additions++;
        else if (line.startsWith("-")) deletions++;
      }
    }
    files.push({
      path,
      status,
      additions,
      deletions,
      patch: hunkStart === -1 ? undefined : chunk.slice(hunkStart + 1),
      ...(empty ? { empty: true } : {}),
    });
  }
  return files;
}

/** Split off the first `n` fields; the remainder keeps any stray separators. */
function splitFields(record: string, n: number): string[] {
  const parts: string[] = [];
  let rest = record;
  for (let i = 0; i < n; i++) {
    const idx = rest.indexOf("\x1f");
    if (idx === -1) break;
    parts.push(rest.slice(0, idx));
    rest = rest.slice(idx + 1);
  }
  parts.push(rest);
  return parts;
}

async function loadCommits(repo: string, base: string, head: string): Promise<Commit[]> {
  // NUL framing: git forbids NUL in commit messages, so `-z` is the one
  // record terminator a hostile body cannot forge — a body containing \x1f
  // used to desync this parsing into extra/truncated records. Fields split
  // on the first four \x1f only; the body keeps any it carries.
  // Oldest first, like the compare API's commit list — consumers that pick
  // "the latest" (author display names) must not get a different answer
  // depending on which source loaded the range.
  const out = await git(repo, [
    "log",
    "-z",
    "--reverse",
    "--format=%H%x1f%an%x1f%ae%x1f%s%x1f%b",
    // Tags are named by the release: one that starts with a dash would
    // otherwise be an option (`--output=<path>` writes a file).
    "--end-of-options",
    base ? `${base}..${head}` : head,
  ]);
  return out
    .split("\0")
    .filter((e) => e.length > 0)
    .map((entry) => {
      const [sha, author, email, subject = "", body = ""] = splitFields(entry, 4);
      return {
        sha,
        subject,
        body: body.trim(),
        author,
        email,
        prNumbers: extractPrNumbers(subject + "\n" + body),
      };
    });
}

/** Extract the section for `tag` from a Keep-a-Changelog-style file. */
export function extractChangelogSection(changelog: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The version may follow the heading marker directly ("## 0.1.0 — date")
  // or after a prefix ending in a separator ("## [1.2.0] - date").
  const headingRe = new RegExp(`^(?:.*[^\\w.])?${escaped}(?:[^\\w.]|$)`);
  return sliceHeadingSection(changelog, (heading) => headingRe.test(heading));
}

/** The tag's section under whichever v-prefix convention the CHANGELOG uses —
 * tags and headings routinely disagree about the `v` in both directions. */
function changelogSectionFor(changelog: string, tag: string): string | null {
  return (
    extractChangelogSection(changelog, tag) ??
    extractChangelogSection(changelog, tag.replace(/^v/, "")) ??
    (tag.startsWith("v") ? null : extractChangelogSection(changelog, `v${tag}`))
  );
}

/**
 * Tag suffixes that mark something the maintainer did not consider finished.
 * A baseline built from release candidates measures the churn of a repo's
 * unfinished states, which is not the shape it is supposed to describe.
 */
const PRERELEASE_TAG = /-(?:alpha|beta|rc|pre|preview|dev|snapshot|nightly|next|canary)/i;

/**
 * The release history a clone can reconstruct without any forge: every tag
 * the CHANGELOG documents, newest first.
 *
 * This is what `--local` gets, and what `--repo-url` falls back to on a host
 * with no release API. It is deliberately the same text the check itself
 * grades for these sources: a baseline built from published notes while the
 * release under test is graded on its CHANGELOG section would measure the
 * distance between two kinds of writing and report it as an anomaly.
 *
 * The tag scan is capped because the cost is one CHANGELOG search per tag,
 * and a repo with thousands of tags would pay it for all of them to find five.
 */
export async function changelogReleases(
  repo: string,
  opts: { scanTags?: number } = {},
): Promise<Array<{ tag: string; notes: string; date: string | null }>> {
  let changelog: string;
  try {
    changelog = await readFile(join(repo, "CHANGELOG.md"), "utf8");
  } catch {
    return [];
  }
  // Date first, separated by a space: `for-each-ref` does not expand `%x1f`
  // (that escape belongs to `git log`), and a refname cannot contain a space,
  // so the first one is an unambiguous separator no tag name can fake.
  const refs = await git(repo, [
    "for-each-ref",
    "--sort=-creatordate",
    `--count=${opts.scanTags ?? 200}`,
    "--format=%(creatordate:short) %(refname:short)",
    "refs/tags",
  ]);
  const releases: Array<{ tag: string; notes: string; date: string | null }> = [];
  for (const line of refs.split("\n").filter(Boolean)) {
    const sep = line.indexOf(" ");
    if (sep === -1) continue;
    const date = line.slice(0, sep);
    const tag = line.slice(sep + 1);
    if (PRERELEASE_TAG.test(tag)) continue;
    const notes = changelogSectionFor(changelog, tag);
    if (notes === null) continue;
    releases.push({ tag, notes, date: date || null });
  }
  return releases;
}

const EXT_LANG: Record<string, string> = {
  rs: "Rust", ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript",
  mjs: "JavaScript", py: "Python", go: "Go", rb: "Ruby", java: "Java", kt: "Kotlin",
  c: "C", h: "C", cpp: "C++", cc: "C++", hpp: "C++", cs: "C#", php: "PHP",
  swift: "Swift", sh: "Shell", bash: "Shell", sql: "SQL", html: "HTML", css: "CSS",
  scss: "SCSS", vue: "Vue", svelte: "Svelte", hbs: "Handlebars", lua: "Lua", zig: "Zig",
};

/** Repo calibration data from the local checkout — best effort, never throws. */
export async function localRepoContext(repo: string, head: string): Promise<RepoContext> {
  try {
    // The release names its head tag, and a leading dash is an option to git.
    const tree = await git(repo, ["ls-tree", "-r", "-l", "--end-of-options", head]);
    const languages: Record<string, number> = {};
    let codeBytes = 0;
    for (const line of tree.split("\n")) {
      const m = line.match(/^\d+ blob \S+\s+(\d+)\t(.*)$/);
      if (!m) continue;
      const size = Number(m[1]);
      const ext = m[2].split(".").pop() ?? "";
      const lang = EXT_LANG[ext];
      if (lang) {
        languages[lang] = (languages[lang] ?? 0) + size;
        codeBytes += size;
      }
    }
    const tagDates = (
      await git(repo, [
        "for-each-ref", "--sort=-creatordate", "--count=20",
        "--format=%(creatordate:unix)", "refs/tags",
      ])
    )
      .split("\n")
      .filter(Boolean)
      .map(Number);
    const releaseCadenceDays =
      tagDates.length >= 2
        ? Math.round((tagDates[0] - tagDates[tagDates.length - 1]) / (tagDates.length - 1) / 86_400)
        : null;
    return { languages, codeBytes, releaseCadenceDays };
  } catch {
    return { languages: null, codeBytes: null, releaseCadenceDays: null };
  }
}

/**
 * Fetch in one request every blob the per-commit diffs of `shas` will read
 * that a partial clone does not have yet. Left to themselves those diffs fetch
 * on demand, one `git fetch`, one `index-pack` and one pack per commit. Best
 * effort, never rejects: whatever this misses or fails to get, the diffs
 * still fetch on demand, as before.
 */
async function prefetchBlobs(repo: string, shas: string[]): Promise<void> {
  if (shas.length === 0) return;
  try {
    // --raw names both blobs of every change without reading either; trees
    // are local in a blob:none clone. --no-walk: these commits, not their
    // history. --no-renames: rename detection fetches the blobs it compares
    // while listing them; with the flag a rename is listed as a delete and
    // an add of the same two blobs.
    const { stdout: raw } = await run(
      "git",
      [
        "-C",
        repo,
        "log",
        "--stdin",
        "--no-walk=unsorted",
        "--raw",
        "--root",
        "--no-renames",
        "--no-abbrev",
        "--format=",
        "--diff-merges=first-parent",
      ],
      { input: shas.join("\n") + "\n" },
    );
    const wanted = new Set<string>();
    for (const [, oldMode, newMode, oldId, newId] of raw.matchAll(/^:(\d+) (\d+) (\w+) (\w+) /gm)) {
      // 160000 is a submodule commit, not a blob; all zeros is "no side".
      if (oldMode !== "160000" && /[^0]/.test(oldId)) wanted.add(oldId);
      if (newMode !== "160000" && /[^0]/.test(newId)) wanted.add(newId);
    }
    if (wanted.size === 0) return;
    // --no-lazy-fetch: asking about a missing object must not fetch it.
    const present = await run("git", ["-C", repo, "--no-lazy-fetch", "cat-file", "--batch-check"], {
      input: [...wanted].join("\n") + "\n",
    });
    const missing = present.stdout.split("\n").filter((l) => l.endsWith(" missing"));
    if (missing.length === 0) return; // every full clone ends here
    const remotes = await git(repo, ["config", "--get-regexp", "^remote\\..*\\.promisor$"]);
    const remote = remotes.match(/^remote\.(.+)\.promisor true$/m)?.[1];
    if (!remote) return;
    // The request git's own on-demand fetch makes, for all of them at once.
    await run(
      "git",
      [
        "-C",
        repo,
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        remote,
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--quiet",
        "--stdin",
      ],
      { input: missing.map((l) => l.split(" ")[0]).join("\n") + "\n" },
    );
  } catch {
    // The diffs fetch on demand what is still missing, and report it if that fails.
  }
}

/** Commits, diff and per-commit patches for a ref range of a local checkout. */
export async function loadLocalRange(
  repo: string,
  base: string,
  head: string,
): Promise<Pick<ReleaseData, "commits" | "files" | "commitFiles" | "prefetchCommitFiles">> {
  // The empty tree is not a commit: list every commit up to head and diff
  // two-dot (three-dot needs a merge base, which a tree cannot have).
  // --full-index: parseUnifiedDiff knows an empty file by its whole blob id.
  // The default `index` line carries only an abbreviated one, and matching
  // that prefix instead would let the release's author grind a binary to it.
  const [commits, diff] = await Promise.all([
    loadCommits(repo, base === EMPTY_TREE ? "" : base, head),
    git(repo, [
      "diff",
      "--patch",
      "--full-index",
      "--no-color",
      // parseUnifiedDiff reads `a/` and `b/`; diff.noprefix or
      // diff.srcPrefix in the user's config would otherwise drop every file.
      "--src-prefix=a/",
      "--dst-prefix=b/",
      // diff.external would hand every file to the user's program instead.
      // `git show` below runs one only when asked with --ext-diff.
      "--no-ext-diff",
      "--end-of-options",
      ...(base === EMPTY_TREE ? [EMPTY_TREE, head] : [`${base}...${head}`]),
    ]),
  ]);
  const commitCache = new Map<string, Promise<DiffFile[]>>();
  const commitFiles = (sha: string): Promise<DiffFile[]> => {
    let p = commitCache.get(sha);
    if (!p) {
      // Plain `git show` prints a combined (`--cc`) diff for a merge commit,
      // which is empty for a clean merge and unparseable for a conflicted one;
      // what the merge brought in is its diff against the first parent — the
      // files the GitHub commit endpoint lists, so both sources answer the
      // same question. `--diff-merges` needs git 2.31 (2021).
      p = git(repo, [
        "show",
        "--patch",
        "--full-index",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--format=",
        "--diff-merges=first-parent",
        sha,
      ]).then(parseUnifiedDiff);
      commitCache.set(sha, p);
    }
    return p;
  };
  return {
    commits,
    files: parseUnifiedDiff(diff),
    commitFiles,
    prefetchCommitFiles: (shas) => prefetchBlobs(repo, shas),
  };
}

const CLONE_URL = /^(https?|ssh|git|file):\/\/[^\s]+$/i;
/** `git@host:owner/repo.git` — the scp-like form every forge prints. */
const SCP_LIKE = /^[\w.-]+@[\w.-]+:[^\s]+$/;

/**
 * A repository URL is an argument to `git clone`, and `git clone` takes more
 * than repositories.
 *
 * `ext::sh -c <cmd>` is a transport helper: git runs the command. A leading
 * `-` makes the whole thing an option instead of a URL (`--upload-pack=…` runs
 * a command too). Neither needs a shell to go wrong, so passing argv rather
 * than a shell string is not the defence — refusing the shapes is. Anything
 * that is not an ordinary scheme URL or the scp-like form is rejected by name.
 */
export function assertCloneUrl(url: string): string {
  if (url.startsWith("-")) {
    throw new Error(`Repository URL may not start with "-" (git would read it as an option): ${url}`);
  }
  if (url.includes("::")) {
    throw new Error(
      `Repository URL may not use a git transport helper ("::"), which runs a command: ${url}`,
    );
  }
  if (!CLONE_URL.test(url) && !SCP_LIKE.test(url)) {
    throw new Error(
      `Not a repository URL: ${url} — expected https://, ssh://, git://, file:// or git@host:owner/repo.`,
    );
  }
  return url;
}

/**
 * Clone, or update what is already cached.
 *
 * Whether to clone is decided by "is this a git repository", never by whether
 * the update worked. Those were one `try` before, so any failing fetch — an
 * expired token, an offline laptop, a credential helper that cannot write —
 * sent it to `git clone` against a directory full of files, and it died with
 * "destination path already exists" while a perfectly usable clone sat right
 * there. A fetch that fails costs freshness, and freshness is worth a warning,
 * not the run.
 */
export async function ensureClone(url: string, dir: string): Promise<void> {
  assertCloneUrl(url);
  let cloned = true;
  try {
    await git(dir, ["rev-parse", "--git-dir"]);
  } catch {
    cloned = false;
  }
  if (!cloned) {
    await run("git", ["clone", "--quiet", "--filter=blob:none", url, dir]);
    return;
  }
  try {
    await git(dir, ["fetch", "--tags", "--force", "--quiet"]);
  } catch (err) {
    console.error(
      `warning: could not update the cached clone at ${dir} ` +
        `(${gitReason(err as Error)}) — checking against what is ` +
        "already there. A release published since the last successful fetch will not be found.",
    );
  }
  // Every blob this clone fetches on demand lands in a promisor pack of its
  // own, and git >= 2.54 auto-maintenance (geometric by default) does not
  // count promisor packs, so nothing ever merges them: one cache reached
  // 17,728 packs in a month, and every git call in it spent ~0.7 s listing
  // them. The merge runs here, so the packs one check fetches stay until the
  // next check starts (t3code, 645 commits: 424 packs, 3 after a 2 s merge; 4
  // from 1 pack, with the range prefetched and under --no-reverse alike).
  // Going down from the largest pack, git keeps each pack that holds at least
  // twice the next smaller one; at the first that does not, it rolls that pack
  // and every smaller one up, then takes in each larger pack holding less than
  // twice the rolled-up total. So the largest pack is rewritten only once that
  // total passes half its size: beside 100 objects, 10+10+31 and 1+3+8+20+21
  // were merged with it, 10+10+30 and 1+1+50 were not, and 5+15+40 already
  // doubled, so nothing was merged. That rewrite runs in the foreground of a
  // check — 10 s for the 701,132 objects of the t3code cache's largest pack.
  // Before 2.53 git could not repack promisor packs geometrically; those
  // versions still auto-gc, so they are left alone. A geometric repack is
  // incremental, and git refuses one outright while `pack.writeBitmaps` or
  // `repack.writeBitmaps` is set in the user's config.
  try {
    const version = (await run("git", ["--version"])).stdout.match(/(\d+)\.(\d+)/);
    if (version && Number(version[1]) * 1000 + Number(version[2]) >= 2053) {
      await git(dir, ["repack", "-d", "--geometric=2", "--no-write-bitmap-index", "--quiet"]);
    }
  } catch (err) {
    console.error(
      `warning: could not merge the packs of the cached clone at ${dir} ` +
        `(${gitReason(err as Error)}) — git calls in it stay slower.`,
    );
  }
}

export async function loadLocalRelease(opts: {
  repo: string;
  head?: string;
  base?: string;
  notesFile?: string;
  /** Published notes from a forge API — outrank the CHANGELOG, not a file. */
  notes?: string;
  /**
   * The forge's release list, for resolving the base release's notes AFTER
   * the base is actually known — an explicit --base, the forge's pick, and
   * a git-describe fallback all land here uniformly. Only consulted when
   * `notes` came from the same forge (media never mix); a base the list
   * does not carry becomes a warning, not a silent feature drop.
   */
  publishedReleases?: Array<{ tag: string; notes: string }>;
  /** Label for the report; defaults to the clone's directory name. */
  repoLabel?: string;
  /**
   * A watch entry's tagPattern. A forge entry reaches the git-describe walk
   * when its release list held no base, and the pattern that scoped that
   * pick must scope the walk too, or a nightly tag becomes the base.
   */
  tagPattern?: string | null;
}): Promise<ReleaseData> {
  const warnings: string[] = [];
  const head =
    opts.head ?? (await git(opts.repo, ["describe", "--tags", "--abbrev=0"])).trim();
  let base = opts.base;
  if (!base) {
    const scope = tagScope(head, opts.tagPattern);
    try {
      // Tag names are the release's: `--exclude=…^` would be an option and
      // describe HEAD instead of the head's parent.
      base = (await git(opts.repo, ["describe", "--tags", "--abbrev=0", "--end-of-options", `${head}^`])).trim();
      // The GitHub path never baselines a stable release against an rc
      // (pickBaseRelease skips prereleases for stable targets) — the clone
      // path must not either, or the diff shrinks to rc..stable while the
      // notes describe everything since the last stable.
      const stable = !PRERELEASE_TAG.test(head);
      while ((stable && PRERELEASE_TAG.test(base)) || (scope && !scope.test(base))) {
        // describe names one tag per commit, an annotated one first: the
        // release the pattern admits can share its commit with the nightly
        // named here, and the parent commit is already past it. ^{commit},
        // because an annotated tag's name resolves to the tag object;
        // for-each-ref with its own sort, because `git tag` lists in the
        // user's tag.sort order and columns.
        const sibling: string | undefined = scope
          ? (
              await git(opts.repo, [
                "for-each-ref",
                `--points-at=${base}^{commit}`,
                "--sort=refname",
                "--format=%(refname:lstrip=2)",
                "refs/tags",
              ])
            )
              .split("\n")
              .find((t) => t !== "" && scope.test(t) && !(stable && PRERELEASE_TAG.test(t)))
          : undefined;
        // A sibling ends the walk itself: it passed the same two rules.
        if (sibling) {
          base = sibling;
          break;
        }
        base = (await git(opts.repo, ["describe", "--tags", "--abbrev=0", "--end-of-options", `${base}^`])).trim();
      }
    } catch {
      warnings.push(
        `No ${PRERELEASE_TAG.test(head) ? "" : "stable "}tag${scope ? ` matching tagPattern ${JSON.stringify(opts.tagPattern)}` : ""} before ${head} — treating it as the first release and checking against the full history.`,
      );
      base = EMPTY_TREE;
    }
  }

  let notes: string;
  let baseNotes: string | undefined;
  if (opts.notesFile) {
    notes = await readFile(opts.notesFile, "utf8");
  } else if (opts.notes !== undefined) {
    notes = opts.notes;
    // Resolved against the base this check actually uses — which may have
    // come from git describe and be unknowable before this point. A base
    // outside the fetched release window (or a tag that never was a
    // release) is said out loud: these checks going quiet must not look
    // like the release keeping its promises.
    if (base !== EMPTY_TREE) {
      baseNotes = opts.publishedReleases?.find((r) => r.tag === base)?.notes;
      if (baseNotes === undefined && opts.publishedReleases) {
        warnings.push(
          `No published notes for base ${base} in the forge's release list — ` +
            `carried-over and promise checks are off for this release.`,
        );
      }
    }
  } else {
    let changelog: string;
    try {
      changelog = await readFile(join(opts.repo, "CHANGELOG.md"), "utf8");
    } catch {
      throw new Error(
        `No release notes: pass --notes-file <file> or add a CHANGELOG.md with a "${head}" section to the repo.`,
      );
    }
    const section = changelogSectionFor(changelog, head);
    if (!section) {
      throw new Error(
        `CHANGELOG.md has no section for "${head}". Pass --notes-file <file> instead.`,
      );
    }
    notes = section;
    // Same medium for both sides: when the head notes come out of the
    // CHANGELOG, the base release's section is right there — that is what
    // carried-over dedupe and promise tracking compare against. Notes from
    // a forge API get their baseNotes from the same API (the caller), never
    // mixed with the CHANGELOG's wording of the same release.
    if (baseNotes === undefined && base !== EMPTY_TREE) {
      baseNotes = changelogSectionFor(changelog, base) ?? undefined;
    }
  }

  const range = await loadLocalRange(opts.repo, base, head);
  return {
    // Resolve first: `--local .` would otherwise label the report ".".
    repoLabel: opts.repoLabel ?? basename(resolve(opts.repo)),
    baseRef: base,
    headRef: head,
    notes,
    ...(baseNotes !== undefined ? { baseNotes } : {}),
    ...range,
    warnings,
  };
}
