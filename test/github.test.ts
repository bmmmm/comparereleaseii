// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import { tempDir } from "./temp-dir.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertRepoSlug,
  extractPrNumbers,
  ghApi,
  loadGithubRelease,
  markOmittedPatches,
  pickBaseRelease,
  rateLimitHooks,
  ref,
  type GhRelease,
} from "../src/sources/github.ts";
import { opacityIssue } from "../src/deps.ts";
import type { DiffFile } from "../src/types.ts";

function rel(tag_name: string, opts: { draft?: boolean; prerelease?: boolean } = {}): GhRelease {
  return { tag_name, name: tag_name, body: "", draft: opts.draft ?? false, prerelease: opts.prerelease ?? false };
}

test("pickBaseRelease: previous release in a plain chain", () => {
  assert.equal(pickBaseRelease([rel("v2"), rel("v1"), rel("v0")], "v2"), "v1");
  assert.equal(pickBaseRelease([rel("v2"), rel("v1"), rel("v0")], "v1"), "v0");
});

test("pickBaseRelease: stable skips prereleases back to the previous stable", () => {
  const releases = [rel("v2.0.0"), rel("v2.0.0-rc1", { prerelease: true }), rel("v1.0.0")];
  assert.equal(pickBaseRelease(releases, "v2.0.0"), "v1.0.0");
  // A prerelease target may diff against the previous prerelease.
  const rcs = [rel("v2.0.0-rc2", { prerelease: true }), rel("v2.0.0-rc1", { prerelease: true })];
  assert.equal(pickBaseRelease(rcs, "v2.0.0-rc2"), "v2.0.0-rc1");
});

test("pickBaseRelease: first-release shapes return null (full-history fallback)", () => {
  // Nothing older at all.
  assert.equal(pickBaseRelease([rel("v0.1.0")], "v0.1.0"), null);
  // Only drafts older — never published, so effectively the first release.
  assert.equal(pickBaseRelease([rel("v0.1.0"), rel("draft", { draft: true })], "v0.1.0"), null);
  // First stable after only prereleases — its notes cover everything.
  assert.equal(
    pickBaseRelease([rel("v1.0.0"), rel("v1.0.0-rc1", { prerelease: true })], "v1.0.0"),
    null,
  );
});

test("pickBaseRelease: a full 100-page must not be mistaken for a first release", () => {
  // Target is the oldest entry of a full page — older releases may exist
  // beyond it, so claiming "first release" would diff against the root
  // commit and produce a garbage score (watchdog would false-alert).
  const releases = Array.from({ length: 100 }, (_, i) => rel(`v${100 - i}`));
  assert.throws(() => pickBaseRelease(releases, "v1"), /--base/);
});

test("pickBaseRelease: unknown tag is an error, not a fallback", () => {
  assert.throws(() => pickBaseRelease([rel("v1")], "v9"), /not found/);
});

test("pickBaseRelease: monorepo product tags diff against the same product", () => {
  // bitwarden/clients shape: four products released back-to-back — the
  // release right before cli-v2026.7.0 is a different product, and that
  // diff was 1 commit for 328 claims (seen live).
  const releases = [
    rel("cli-v2026.7.0"),
    rel("browser-v2026.7.0"),
    rel("desktop-v2026.7.0"),
    rel("web-v2026.7.0"),
    rel("cli-v2026.6.1"),
  ];
  assert.equal(pickBaseRelease(releases, "cli-v2026.7.0"), "cli-v2026.6.1");
});

test("pickBaseRelease: parallel maintenance lines diff within the same major", () => {
  // traefik shape: v2.11.x security backports land between v3.x releases.
  const releases = [rel("v3.7.9"), rel("v2.11.53"), rel("v3.7.8"), rel("v2.11.52")];
  assert.equal(pickBaseRelease(releases, "v3.7.9"), "v3.7.8");
});

test("pickBaseRelease: a line's first release falls back to the previous line", () => {
  const releases = [rel("v3.0.0"), rel("v2.9.1"), rel("v2.9.0")];
  assert.equal(pickBaseRelease(releases, "v3.0.0"), "v2.9.1");
});

test("pickBaseRelease: same-prefix candidates beyond a full page still resolve", () => {
  // A same-line base exists nowhere on the page but a same-prefix one does:
  // prefer returning it over the pass-the-page error.
  const releases = [rel("v3.0.0"), ...Array.from({ length: 99 }, (_, i) => rel(`v2.${99 - i}.0`))];
  assert.equal(pickBaseRelease(releases, "v3.0.0"), "v2.99.0");
});

const SEMVER_ONLY = "^v\\d+\\.\\d+\\.\\d+$";

test("pickBaseRelease: a watch entry's tagPattern keeps a same-prefix nightly from becoming the base", () => {
  // A nightly published without the prerelease flag shares the prefix and
  // the major line, so the prefix rule alone takes it.
  const releases = [rel("v1.3.0"), rel("v1.2.99-nightly.20260803"), rel("v1.2.0")];
  assert.equal(pickBaseRelease(releases, "v1.3.0"), "v1.2.99-nightly.20260803");
  assert.equal(pickBaseRelease(releases, "v1.3.0", { tagPattern: SEMVER_ONLY }), "v1.2.0");
  // null is the opt-out: today's pick, exactly.
  assert.equal(
    pickBaseRelease(releases, "v1.3.0", { tagPattern: null }),
    "v1.2.99-nightly.20260803",
  );
});

test("pickBaseRelease: a release outside its entry's tagPattern picks its base by the line rules", () => {
  // Asked for explicitly, a nightly diffs against the nightly before it —
  // the pattern describes the other line, and applying it would skip back
  // to v1.2.0 and diff two nightlies' worth of commits.
  const releases = [
    rel("v1.3.0"),
    rel("v1.2.99-nightly.20260803"),
    rel("v1.2.99-nightly.20260802"),
    rel("v1.2.0"),
  ];
  assert.equal(
    pickBaseRelease(releases, "v1.2.99-nightly.20260803", { tagPattern: SEMVER_ONLY }),
    "v1.2.99-nightly.20260802",
  );
});

test("pickBaseRelease: no earlier release matching the tagPattern keeps the first-release rules", () => {
  // Below a full page: the first matching release, null like any first release.
  const short = [rel("v1.0.0"), rel("v0.9.99-nightly.1")];
  assert.equal(pickBaseRelease(short, "v1.0.0"), "v0.9.99-nightly.1");
  assert.equal(pickBaseRelease(short, "v1.0.0", { tagPattern: SEMVER_ONLY }), null);
  // A full page of non-matching tags proves nothing about older ones — the
  // page error stands, and says the pattern is why the page held no base.
  const page = [rel("v1.0.0"), ...Array.from({ length: 99 }, (_, i) => rel(`v0.9.${99 - i}-nightly`))];
  assert.throws(
    () => pickBaseRelease(page, "v1.0.0", { tagPattern: SEMVER_ONLY }),
    {
      message:
        `No usable base matching tagPattern ${JSON.stringify(SEMVER_ONLY)} among the latest 100 releases before v1.0.0 — ` +
        "earlier ones may exist beyond the page. Pass --base <tag> explicitly.",
    },
  );
  // Without a pattern the message is byte-for-byte what it always was.
  const plain = Array.from({ length: 100 }, (_, i) => rel(`v${100 - i}`));
  assert.throws(() => pickBaseRelease(plain, "v1", { tagPattern: null }), {
    message:
      "No usable base among the latest 100 releases before v1 — earlier ones may exist beyond the page. Pass --base <tag> explicitly.",
  });
});

test("API paths cannot be walked out of the repo they name", () => {
  // `gh api "repos/cli/cli/releases/tags/../../../../../user"` returns the
  // authenticated user — the path is concatenated, so whatever lands in it
  // picks the endpoint. Refs cannot contain ".." (git forbids it), so this
  // needs a hostile --base/--tag or a shared watch.json; the request still
  // goes out under the caller's own token.
  assert.throws(() => ref("../../../../../user"), /would walk the API path/);
  assert.throws(() => ref("v1/./x"), /would walk the API path/);
  assert.throws(() => assertRepoSlug("cli/cli/../.."), /owner\/repo slug/);
  assert.throws(() => assertRepoSlug("../../etc"), /owner\/repo slug/);
  assert.throws(() => assertRepoSlug("no-slash"), /owner\/repo slug/);
  assert.throws(() => assertRepoSlug("a/b?x=1"), /owner\/repo slug/);

  // Ordinary refs survive unchanged; slashes stay, the rest is encoded.
  assert.equal(ref("v1.2.3"), "v1.2.3");
  assert.equal(ref("release/1.0"), "release/1.0");
  assert.equal(ref("cli-v2026.7.0"), "cli-v2026.7.0");
  assert.equal(ref("v1 rc?x"), "v1%20rc%3Fx");
  assert.equal(assertRepoSlug("cli/cli"), "cli/cli");
  assert.equal(assertRepoSlug("zen-browser/desktop"), "zen-browser/desktop");
  assert.equal(assertRepoSlug("user/repo.js"), "user/repo.js");
});

test("extractPrNumbers reads the merge dialect of whichever forge cut the commit", () => {
  // GitHub, Gitea and Forgejo.
  assert.deepEqual(extractPrNumbers("Add rotate support (#426)"), [426]);
  assert.deepEqual(extractPrNumbers("Merge pull request #91 from dev/topic"), [91]);
  // GitLab squashes to `(!123)`, optionally namespaced, and its merge commits
  // put the reference in the body. `--repo-url` reads commits straight from a
  // clone, so this is the only place the forge still shows through.
  assert.deepEqual(extractPrNumbers("Resolve export deadlock (!4821)"), [4821]);
  assert.deepEqual(extractPrNumbers("Bump deps (platform/backend!4877)"), [4877]);
  assert.deepEqual(
    extractPrNumbers("Merge branch 'fix' into 'main'\n\nSee merge request platform/backend!4903"),
    [4903],
  );
  assert.deepEqual(extractPrNumbers("See merge request !77"), [77]);
  // A version in parentheses is not a review reference.
  assert.deepEqual(extractPrNumbers("Release (1.2.0)"), []);
  assert.deepEqual(extractPrNumbers("Fix the thing"), []);
});

test("a rate limit is waited out, not answered with partial data", async (t) => {
  // A rate limit is the same request answerable N seconds later, not a
  // missing resource. Answering it with a load failure is what let a
  // partially-read release outscore a fully-read one, so ghApi retries once
  // after the reset — and when the reset is too far out it fails saying so
  // rather than handing back a hole. The fake `gh` fails the first data call
  // and succeeds after; `rate_limit` reports a window that has just reset.
  const dir = await tempDir(t, "crii-gh-");
  const marker = join(dir, "called");
  const reset = Math.floor(Date.now() / 1000) + 1;
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env bash
if [ "$2" = "rate_limit" ]; then
  echo '{"resources":{"core":{"remaining":0,"limit":5000,"reset":${reset}}}}'
  exit 0
fi
if [ -f "${marker}" ]; then echo '{"ok":true}'; exit 0; fi
touch "${marker}"
echo "gh: API rate limit exceeded for user ID 1" >&2
exit 1
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  const slept: number[] = [];
  const realSleep = rateLimitHooks.sleep;
  rateLimitHooks.sleep = async (ms: number) => {
    slept.push(ms);
  };
  try {
    const got = await ghApi<{ ok: boolean }>("repos/o/r/releases/tags/v1");
    assert.deepEqual(got, { ok: true }, "the retry after the reset is what answers");
    assert.equal(slept.length, 1, "it waited exactly once");
  } finally {
    rateLimitHooks.sleep = realSleep;
    process.env.PATH = previousPath;
  }
});

test("a rate limit resetting beyond the cap fails naming the wait", async (t) => {
  const dir = await tempDir(t, "crii-gh-");
  const reset = Math.floor(Date.now() / 1000) + 3600;
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env bash
if [ "$2" = "rate_limit" ]; then
  echo '{"resources":{"core":{"remaining":0,"limit":5000,"reset":${reset}}}}'
  exit 0
fi
echo "gh: API rate limit exceeded for user ID 1" >&2
exit 1
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  try {
    await assert.rejects(
      () => ghApi("repos/o/r/releases/tags/v1"),
      // The message has to carry both halves: how long, and that nothing was
      // scored on what did come back.
      (err: Error) =>
        /rate limit/i.test(err.message) &&
        /resets in ~\d+ min/.test(err.message) &&
        /partial data/.test(err.message),
    );
  } finally {
    process.env.PATH = previousPath;
  }
});

test("a refusal the rate_limit endpoint does not admit is the secondary limit", async (t) => {
  // The case that actually happened: twelve parallel workers tripped GitHub's
  // anti-abuse limit while `rate_limit` still reported core at 5000/5000.
  // There is no reset to read, so a run that only trusts the endpoint would
  // give up — but this limit clears in under a minute, so one short wait is
  // the right answer and a hole in the data never is.
  const dir = await tempDir(t, "crii-gh-");
  const marker = join(dir, "called");
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env bash
if [ "$2" = "rate_limit" ]; then
  echo '{"resources":{"core":{"remaining":5000,"limit":5000,"reset":0}}}'
  exit 0
fi
if [ -f "${marker}" ]; then echo '{"ok":true}'; exit 0; fi
touch "${marker}"
echo "gh: You have exceeded a secondary rate limit" >&2
exit 1
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  const slept: number[] = [];
  const realSleep = rateLimitHooks.sleep;
  rateLimitHooks.sleep = async (ms: number) => {
    slept.push(ms);
  };
  try {
    assert.deepEqual(await ghApi<{ ok: boolean }>("repos/o/r/releases/tags/v1"), { ok: true });
    assert.equal(slept.length, 1);
    assert.ok(slept[0] > 0 && slept[0] <= 60_000, `waited ${slept[0]}ms, expected a short bounded wait`);
  } finally {
    rateLimitHooks.sleep = realSleep;
    process.env.PATH = previousPath;
  }
});

test("a compare cut short by the diff budget is marked for the clone; no file loses its opacity flag", () => {
  // Shape of GitHub's compare response once its diff budget runs out (this
  // repo's v0.1.0...v0.14.0): path order, about 1 MiB of patch, then a
  // trailing run of 0/0 files without a patch — text files that changed.
  const nil = (path: string, status = "modified"): DiffFile => ({ path, status, additions: 0, deletions: 0 });
  const big: DiffFile = {
    path: "README.md",
    status: "modified",
    additions: 200_000,
    deletions: 0,
    patch: `@@ -0,0 +1,200000 @@\n${"+x\n".repeat(200_000)}`,
  };
  const inPathOrder = (files: DiffFile[]) => {
    const paths = files.map((f) => f.path);
    assert.deepEqual(paths, [...paths].sort(), "GitHub lists a compare's files in path order");
    return files;
  };
  const files = markOmittedPatches(
    inPathOrder([
      // Too large on its own: no patch, but the counts survive and the run goes on.
      { path: "CHANGELOG.md", status: "modified", additions: 1564, deletions: 70 },
      big,
      nil("bin/helper", "added"), // an extensionless binary before the cut
      { path: "docs/guide.md", status: "added", additions: 40, deletions: 0, patch: "@@ -0,0 +1,40 @@\n+x" },
      nil("lib/vendor.so", "added"),
      nil("src/deps.ts"),
      nil("src/new.ts", "added"),
      nil("test/deps.test.ts"),
    ]),
  );
  assert.deepEqual(
    files.filter((f) => f.patchOmitted).map((f) => f.path),
    ["lib/vendor.so", "src/deps.ts", "src/new.ts", "test/deps.test.ts"],
  );
  assert.deepEqual(
    files.map((f) => [f.path, opacityIssue(f)]).filter(([, o]) => o),
    [
      ["bin/helper", "no reviewable patch"],
      ["lib/vendor.so", "binary file"],
      ["src/deps.ts", "no reviewable patch"],
      ["src/new.ts", "no reviewable patch"],
      ["test/deps.test.ts", "no reviewable patch"],
    ],
    "until the clone loads the real patch, a marked file is still unreviewed",
  );
  // A binary named to sort last after two small patches: nothing near the
  // budget went out, so nothing was cut.
  const small = { status: "modified", additions: 2, deletions: 0, patch: "@@ -1 +1,3 @@\n+a\n+b" };
  const last = markOmittedPatches(
    inPathOrder([{ path: "README.md", ...small }, { path: "src/z.ts", ...small }, nil("tools/helper", "added")]),
  );
  assert.deepEqual(last.filter((f) => f.patchOmitted), []);
  // Files that are 0/0 without a patch on their own cut nothing either,
  // however much patch came before: an empty file, binaries by name.
  const own = markOmittedPatches(
    inPathOrder([big, { ...nil("web/.keep", "added"), empty: true }, nil("web/app.wasm", "added"), nil("web/logo.png", "added")]),
  );
  assert.deepEqual(own.filter((f) => f.patchOmitted), []);
  // A file too large for a patch of its own keeps its counts: the budget
  // was not what stopped its patch, so a compare ending on one was not cut.
  const lock = markOmittedPatches(
    inPathOrder([big, { path: "yarn.lock", status: "modified", additions: 5000, deletions: 3000 }]),
  );
  assert.deepEqual(lock.filter((f) => f.patchOmitted), []);
});

test("loadGithubRelease: a budget cut sends the release to the clone; an empty file or a binary sorting last does not", async (t) => {
  // An empty file is git's empty blob, 0/0 and no patch like a binary. The
  // id is derived, not typed: a mistyped literal on both sides once passed
  // this test while the real forge's empty files stayed flagged.
  const empty = createHash("sha1").update("blob 0\0").digest("hex");
  const blob = (filename: string, sha: string, status = "added") => ({ filename, sha, status, additions: 0, deletions: 0, changes: 0 });
  const patched = (filename: string, lines: number) => ({
    filename,
    sha: "1".repeat(40),
    status: "modified",
    additions: lines,
    deletions: 0,
    changes: lines,
    patch: `@@ -1 +1,${lines + 1} @@\n${"+x\n".repeat(lines)}`,
  });
  const compare = (files: unknown[]) => ({
    total_commits: 1,
    commits: [{ sha: "c1", commit: { message: "m", author: { name: "a" } }, author: null }],
    files,
  });
  const dir = await tempDir(t, "crii-gh-");
  // Path order, as GitHub sends it.
  await writeFile(
    join(dir, "small.json"),
    JSON.stringify(
      compare([
        patched("README.md", 2),
        blob("docs/.nojekyll", empty),
        patched("src/z.ts", 2),
        blob("tools/helper", "2".repeat(40)),
      ]),
    ),
  );
  await writeFile(
    join(dir, "cut.json"),
    JSON.stringify(compare([patched("README.md", 200_000), blob("src/a.ts", "3".repeat(40)), blob("src/b.ts", "4".repeat(40))])),
  );
  await writeFile(
    join(dir, "one.json"),
    JSON.stringify(compare([patched("README.md", 200_000), blob("src/a.ts", "3".repeat(40))])),
  );
  // Emptied, not empty: the new blob is the empty one, the content it lost
  // is what the forge cut.
  await writeFile(
    join(dir, "emptied.json"),
    JSON.stringify(compare([patched("README.md", 200_000), blob("src/auth.ts", empty, "modified")])),
  );
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env bash
case "$2" in
  */compare/v1...v2) cat "${join(dir, "small.json")}" ;;
  */compare/v0...v2) cat "${join(dir, "cut.json")}" ;;
  */compare/v9...v2) cat "${join(dir, "one.json")}" ;;
  */compare/v8...v2) cat "${join(dir, "emptied.json")}" ;;
  */releases/tags/*) echo '{"tag_name":"v2","name":"v2","body":"","prerelease":false,"draft":false}' ;;
  *) echo "unexpected $2" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  try {
    const small = await loadGithubRelease({ repo: "o/r", tag: "v2", base: "v1" });
    assert.deepEqual(
      small.files.map((f) => [f.path, opacityIssue(f)]).filter(([, o]) => o),
      [["tools/helper", "no reviewable patch"]],
      "the empty file is not opaque; the extensionless blob still is",
    );
    assert.equal(small.truncated, false, "nothing was cut from the compare");
    const cut = await loadGithubRelease({ repo: "o/r", tag: "v2", base: "v0" });
    assert.equal(cut.truncated, true, "a budget cut sends the release to the partial-clone fallback");
    assert.ok(
      cut.warnings.some((w) => w.startsWith("Compare API: 2 files: patch omitted by the forge")),
      cut.warnings.join("\n"),
    );
    assert.deepEqual(
      cut.files.map((f) => [f.path, opacityIssue(f)]).filter(([, o]) => o),
      [
        ["src/a.ts", "no reviewable patch"],
        ["src/b.ts", "no reviewable patch"],
      ],
      "should the fallback fail, the cut files are still unreviewed",
    );
    const one = await loadGithubRelease({ repo: "o/r", tag: "v2", base: "v9" });
    assert.ok(
      one.warnings.some((w) => w.startsWith("Compare API: 1 file: patch omitted by the forge")),
      one.warnings.join("\n"),
    );
    const emptied = await loadGithubRelease({ repo: "o/r", tag: "v2", base: "v8" });
    assert.equal(emptied.truncated, true, "a file emptied past the cut still sends the release to the clone");
    assert.deepEqual(
      emptied.files.map((f) => [f.path, opacityIssue(f)]).filter(([, o]) => o),
      [["src/auth.ts", "no reviewable patch"]],
      "should the fallback fail, the emptied file is still unreviewed",
    );
  } finally {
    process.env.PATH = previousPath;
  }
});

test("loadGithubRelease: a commit the forge cut short is read whole from its diff; one it did not cut costs no second request", async (t) => {
  // The commit endpoint pages at 300 files and stops sending patches once
  // its diff budget is spent, keeping most of the later files' counts. The
  // hunks of those files are a claim's evidence, so such a commit is fetched
  // again as a diff. The fake `gh` serves both media types and logs every
  // request.
  const dir = await tempDir(t, "crii-gh-");
  const patched = (filename: string, lines: number) => ({
    filename,
    status: "modified",
    additions: lines,
    deletions: 0,
    patch: `@@ -1 +1,${lines + 1} @@\n${"+x\n".repeat(lines)}`,
  });
  const counted = (filename: string, additions: number, deletions = 0) => ({ filename, status: "modified", additions, deletions });
  const diffOf = (files: Array<{ path: string; lines: number }>) =>
    files
      .map(
        (f) =>
          `diff --git a/${f.path} b/${f.path}\nindex 1111111..2222222 100644\n--- a/${f.path}\n+++ b/${f.path}\n@@ -1 +1,${f.lines + 1} @@\n x\n${"+y\n".repeat(f.lines)}`,
      )
      .join("");
  const emptyBlob = createHash("sha1").update("blob 0\0").digest("hex");
  const commits: Record<string, { json: unknown[]; diff?: string }> = {
    // Measured shape (nextcloud/desktop 171e4c8648): path order, about 1 MiB
    // of patch, then files that lost their patch, most keeping their counts
    // (`wfp.rs` in sandbox-runtime 63bd1a6e82 read 0/0).
    // The diff abbreviates blob ids: `e69de29` names the empty blob, and
    // a binary ground to it too.
    cut: {
      json: [
        patched("README.md", 200_000),
        counted("src/a.ts", 0),
        counted("src/b.ts", 1),
        { filename: "src/empty.ts", status: "added", additions: 0, deletions: 0, sha: emptyBlob },
        { filename: "tools/ground", status: "added", additions: 0, deletions: 0, sha: "5".repeat(40) },
      ],
      diff:
        diffOf([
          { path: "README.md", lines: 200_000 },
          { path: "src/a.ts", lines: 3 },
          { path: "src/b.ts", lines: 1 },
        ]) +
        "diff --git a/src/empty.ts b/src/empty.ts\nnew file mode 100644\nindex 0000000..e69de29\n" +
        "diff --git a/tools/ground b/tools/ground\nnew file mode 100755\nindex 0000000..e69de29\nBinary files /dev/null and b/tools/ground differ\n",
    },
    page: {
      json: Array.from({ length: 300 }, (_, i) => patched(`f${String(i).padStart(3, "0")}.ts`, 1)),
      diff: diffOf(Array.from({ length: 301 }, (_, i) => ({ path: `f${String(i).padStart(3, "0")}.ts`, lines: 1 }))),
    },
    // Not cut: a lockfile too large on its own after little patch text, a
    // commit whose every file is too large on its own, an image closing a
    // large one.
    lock: { json: [patched("README.md", 2), counted("yarn.lock", 5000, 3000)] },
    oversize: { json: [counted("a.json", 90_000), counted("b.json", 80_000)] },
    image: { json: [patched("README.md", 200_000), { filename: "web/logo.png", status: "added", additions: 0, deletions: 0 }] },
    // Cut, but the diff does not come: the JSON is what there is.
    refused: { json: [patched("README.md", 200_000), counted("src/a.ts", 3)] },
    blank: { json: [patched("README.md", 200_000), counted("src/a.ts", 3)], diff: "" },
    limited: { json: [patched("README.md", 200_000), counted("src/a.ts", 3)] },
    huge: { json: [patched("README.md", 200_000), counted("src/a.ts", 3)] },
    // git quotes a non-ASCII path in the diff; the JSON spells it out.
    quoted: {
      json: [...Array.from({ length: 299 }, (_, i) => patched(`f${String(i).padStart(3, "0")}.ts`, 1)), patched("docs/ä.md", 1)],
      diff:
        diffOf(Array.from({ length: 300 }, (_, i) => ({ path: `f${String(i).padStart(3, "0")}.ts`, lines: 1 }))) +
        `diff --git "a/docs/\\303\\244.md" "b/docs/\\303\\244.md"\nindex 1111111..2222222 100644\n--- "a/docs/\\303\\244.md"\n+++ "b/docs/\\303\\244.md"\n@@ -1 +1,2 @@\n x\n+y\n`,
    },
    // As many files as the JSON's page, but `docs/x.md` is not among them:
    // a count would take the diff.
    swapped: {
      json: [...Array.from({ length: 299 }, (_, i) => patched(`f${String(i).padStart(3, "0")}.ts`, 1)), patched("docs/x.md", 1)],
      diff: diffOf(Array.from({ length: 300 }, (_, i) => ({ path: `f${String(i).padStart(3, "0")}.ts`, lines: 1 }))),
    },
  };
  for (const [sha, c] of Object.entries(commits)) {
    await writeFile(join(dir, `${sha}.json`), JSON.stringify({ files: c.json }));
    if (c.diff !== undefined) await writeFile(join(dir, `${sha}.diff`), c.diff);
  }
  await writeFile(
    join(dir, "compare.json"),
    JSON.stringify({
      total_commits: 1,
      commits: [{ sha: "cut", commit: { message: "m", author: { name: "a" } }, author: null }],
      files: [],
    }),
  );
  const log = join(dir, "requests.log");
  const reset = Math.floor(Date.now() / 1000) + 3600;
  await writeFile(
    join(dir, "gh"),
    `#!/usr/bin/env bash
echo "$2 $4" >> "${log}"
sha="\${2##*/}"
if [ "$3 $4" = "-H Accept: application/vnd.github.diff" ]; then
  case "$sha" in
    refused) echo "gh: HTTP 502: Bad Gateway" >&2; exit 1 ;;
    limited) echo "gh: API rate limit exceeded for user ID 1" >&2; exit 1 ;;
    huge) head -c 70000000 /dev/zero; exit 0 ;;
  esac
  [ -f "${dir}/$sha.diff" ] || { echo "unexpected diff request $2" >&2; exit 1; }
  cat "${dir}/$sha.diff"; exit 0
fi
case "$2" in
  rate_limit) echo '{"resources":{"core":{"remaining":0,"limit":5000,"reset":${reset}}}}' ;;
  */compare/v1...v2) cat "${join(dir, "compare.json")}" ;;
  */releases/tags/*) echo '{"tag_name":"v2","name":"v2","body":"","prerelease":false,"draft":false}' ;;
  */commits/*) cat "${dir}/$sha.json" ;;
  *) echo "unexpected $2" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  try {
    const data = await loadGithubRelease({ repo: "o/r", tag: "v2", base: "v1" });
    const cut = await data.commitFiles("cut");
    assert.deepEqual(
      cut.map((f) => [f.path, f.additions, Boolean(f.patch)]),
      [
        ["README.md", 200_000, true],
        ["src/a.ts", 3, true],
        ["src/b.ts", 1, true],
        ["src/empty.ts", 0, false],
        ["tools/ground", 0, false],
      ],
      "the files past the budget carry their hunks",
    );
    assert.deepEqual(
      cut.map((f) => [f.path, opacityIssue(f)]).filter(([, o]) => o),
      [["tools/ground", "no reviewable patch"]],
      "the empty file is known by the JSON's whole blob id, not by the diff's abbreviation",
    );
    assert.equal((await data.commitFiles("page")).length, 301, "the files past the first page are there");
    assert.deepEqual(
      (await data.commitFiles("lock")).map((f) => [f.path, Boolean(f.patch)]),
      [
        ["README.md", true],
        ["yarn.lock", false],
      ],
    );
    assert.equal((await data.commitFiles("oversize")).length, 2);
    assert.equal((await data.commitFiles("image")).length, 2);
    assert.equal(data.truncated, false, "every commit so far was read whole");
    const jsonOnly = async (sha: string) =>
      assert.deepEqual(
        (await data.commitFiles(sha)).map((f) => [f.path, f.additions, Boolean(f.patch)]),
        [
          ["README.md", 200_000, true],
          ["src/a.ts", 3, false],
        ],
        `${sha}: no diff, so the JSON's files stand`,
      );
    await jsonOnly("refused");
    assert.equal(data.truncated, true, "a commit scored on part of its diff leaves the release incomplete");
    const quoted = await data.commitFiles("quoted");
    assert.equal(quoted.length, 301, "a quoted path is read from the diff");
    assert.ok(quoted.find((f) => f.path === "docs/ä.md")?.patch?.includes("+y"));
    const swapped = await data.commitFiles("swapped");
    assert.equal(swapped.length, 300);
    assert.ok(swapped.some((f) => f.path === "docs/x.md"), "a file the diff does not name is not dropped");
    await jsonOnly("blank");
    // Past the output cap a clone's `git show` meets the same cap, and a
    // narrower range is no way out for one commit: no advice is the honest one.
    await jsonOnly("huge");
    assert.ok(
      data.warnings.includes(
        "Commit huge: GitHub may have cut its diff short and the whole diff could not be used (gh produced more output than the 64 MB this tool parses in memory) — scored on what the commit endpoint sent.",
      ),
      data.warnings.join("\n"),
    );
    await assert.rejects(
      () => data.commitFiles("limited"),
      (err: Error) => /rate limit/i.test(err.message),
      "a rate limit is no answer, so it does not pass for the JSON's partial list",
    );
    // A cut diff can read as better documented, so keeping one says so and
    // why, once per commit. The order is the report's to settle (check.ts).
    await data.commitFiles("refused");
    assert.deepEqual(
      data.warnings
        .filter((w) => w.includes("could not be used"))
        .map((w) => w.replace(/ — .*/, ""))
        .sort(),
      [
        "Commit blank: GitHub may have cut its diff short and the whole diff could not be used (the diff does not name every file)",
        "Commit huge: GitHub may have cut its diff short and the whole diff could not be used (gh produced more output than the 64 MB this tool parses in memory)",
        "Commit refused: GitHub may have cut its diff short and the whole diff could not be used (gh: HTTP 502: Bad Gateway)",
        "Commit swapped: GitHub may have cut its diff short and the whole diff could not be used (the diff does not name every file)",
      ],
      data.warnings.join("\n"),
    );
    const diffRequests = (await readFile(log, "utf8"))
      .split("\n")
      .filter((l) => l.endsWith(" Accept: application/vnd.github.diff"))
      .map((l) => l.split(" ")[0].split("/").pop());
    assert.deepEqual(
      diffRequests,
      ["cut", "page", "refused", "quoted", "swapped", "blank", "huge", "limited"],
      "only a cut commit is fetched twice",
    );
  } finally {
    process.env.PATH = previousPath;
  }
});
