// SPDX-License-Identifier: GPL-3.0-or-later
import { test, type TestContext } from "node:test";
import { tempDir } from "./temp-dir.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { opacityIssue } from "../src/deps.ts";
import type { DiffFile } from "../src/types.ts";
import {
  assertCloneUrl,
  ensureClone,
  parseUnifiedDiff,
  extractChangelogSection,
  loadLocalRange,
  loadLocalRelease,
  localRepoContext,
  EMPTY_TREE,
} from "../src/sources/local.ts";

const exec = promisify(execFile);

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 line
+added line
-removed line
diff --git a/new.txt b/new.txt
new file mode 100644
index 000..333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,1 @@
+hello
`;

test("parseUnifiedDiff splits files, counts changes, detects status", () => {
  const files = parseUnifiedDiff(DIFF);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, "src/a.ts");
  assert.equal(files[0].status, "modified");
  assert.equal(files[0].additions, 1);
  assert.equal(files[0].deletions, 1);
  assert.ok(files[0].patch?.startsWith("@@"));
  assert.equal(files[1].path, "new.txt");
  assert.equal(files[1].status, "added");
});

const CHANGELOG = `# Changelog

## [1.2.0] - 2026-07-01

- Added feature X
- Fixed bug Y

## [1.1.0] - 2026-06-01

- Old stuff
`;

test("extractChangelogSection returns only the tagged section", () => {
  const section = extractChangelogSection(CHANGELOG, "1.2.0");
  assert.ok(section);
  assert.ok(section.includes("feature X"));
  assert.ok(!section.includes("Old stuff"));
});

test("extractChangelogSection returns null for unknown tags", () => {
  assert.equal(extractChangelogSection(CHANGELOG, "9.9.9"), null);
});

test("extractChangelogSection keeps content after a fenced block with # lines", () => {
  const changelog = [
    "# Changelog",
    "",
    "## 0.2.0 — 2026-07-26",
    "",
    "- Added the frobnicator (#12)",
    "",
    "Example upgrade:",
    "",
    "```bash",
    "# install the new version",
    "brew upgrade foo",
    "```",
    "",
    "- Second real entry after the code block (#13)",
    "",
    "## 0.1.0 — 2026-07-01",
    "",
    "- Initial release",
    "",
  ].join("\n");
  const section = extractChangelogSection(changelog, "0.2.0");
  assert.ok(section?.includes("Second real entry"), `section cut at the fence: ${JSON.stringify(section)}`);
  assert.ok(section?.includes("# install the new version"));
  assert.ok(!section?.includes("Initial release"));
});

test("extractChangelogSection matches bare and v-prefixed headings", () => {
  const bare = "# Changelog\n\n## 0.1.0 — 2026-07-26\n\n- Initial release\n";
  assert.ok(extractChangelogSection(bare, "0.1.0")?.includes("Initial release"));

  const prefixed = "# Changelog\n\n## v1.2.0\n\n- Feature\n\n## v1.1.0\n\n- Old\n";
  const section = extractChangelogSection(prefixed, "v1.2.0");
  assert.ok(section?.includes("Feature"));
  assert.ok(!section?.includes("Old"));

  // "0.1.0" must not match inside "10.1.0".
  const trap = "# Changelog\n\n## 10.1.0\n\n- Wrong section\n";
  assert.equal(extractChangelogSection(trap, "0.1.0"), null);

  // The dogfood gate asks for "Unreleased" by name once package.json's
  // version is already tagged — otherwise it would check shipped notes
  // against the diff that came after them, and blame the notes for it.
  const wip = "# Changelog\n\n## Unreleased\n\n- In flight\n\n## 0.1.2 — 2026-07-26\n\n- Shipped\n";
  const unreleased = extractChangelogSection(wip, "Unreleased");
  assert.ok(unreleased?.includes("In flight"));
  assert.ok(!unreleased?.includes("Shipped"));
});

test("loadLocalRange with the empty tree covers the full history", async (t) => {
  const repo = await tempDir(t, "crii-local-test-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "first\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first commit");
  await writeFile(join(repo, "b.txt"), "second\n");
  await git("add", "b.txt");
  await git("commit", "-q", "-m", "second commit");

  const range = await loadLocalRange(repo, EMPTY_TREE, "HEAD");
  assert.equal(range.commits.length, 2);
  assert.deepEqual(
    range.files.map((f) => f.path).sort(),
    ["a.txt", "b.txt"],
  );
  assert.ok(range.files.every((f) => f.status === "added"));
  // The git-header email rides along — it is the cross-source identity key.
  assert.ok(range.commits.every((c) => c.email === "test@example.invalid"));
});

test("a commit body carrying field separators cannot desync commit parsing", async (t) => {
  const repo = await tempDir(t, "crii-local-sep-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "first\n");
  await git("add", "a.txt");
  // \x1f is the field separator, \x1e the old record separator — a body
  // containing them used to split into extra/truncated commit records.
  await git("commit", "-q", "-m", "subject one", "-m", "body with \x1f and \x1e inside");
  await writeFile(join(repo, "b.txt"), "second\n");
  await git("add", "b.txt");
  await git("commit", "-q", "-m", "subject two");

  const range = await loadLocalRange(repo, EMPTY_TREE, "HEAD");
  assert.equal(range.commits.length, 2, "separator in a body split the record stream");
  const one = range.commits.find((c) => c.subject === "subject one");
  assert.ok(one, "the poisoned commit lost its subject");
  // The whole body, separators included — a field split that truncates at
  // the first \x1f still "has a body" but lost everything after it.
  assert.equal(one.body, "body with \x1f and \x1e inside");
  assert.ok(range.commits.every((c) => c.author === "test" && c.sha.length === 40));
});

// Whoever cuts a release names its tags. `git tag` refuses a leading dash,
// but update-ref writes one and a clone's `fetch --tags` carries it in. As
// the base of `<base>..<head>`, a tag named `--output=<path>` was an option
// to git log and git diff: both wrote to that path, read no range, and the
// release passed as "0 commits, 0 files".
test("a tag shaped like a git option is read as a revision, never as an option", async (t) => {
  const repo = await tempDir(t, "crii-local-dash-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "first\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first commit");
  const sink = join(repo, "sink");
  await git("update-ref", `refs/tags/--output=${sink}`, "HEAD");
  await writeFile(join(repo, "b.txt"), "second\n");
  await git("add", "b.txt");
  await git("commit", "-q", "-m", "second commit");
  await git("tag", "v1.1.0");

  const range = await loadLocalRange(repo, `--output=${sink}`, "v1.1.0");
  assert.deepEqual(range.commits.map((c) => c.subject), ["second commit"]);
  assert.deepEqual(range.files.map((f) => f.path), ["b.txt"]);
  for (const written of [`${sink}..v1.1.0`, `${sink}...v1.1.0`]) {
    await assert.rejects(stat(written), { code: "ENOENT" }, `git wrote ${written}`);
  }
});

// The describe walk and the language census name the release's tags too. As
// an option, `--exclude=zz^` made describe answer for HEAD instead of the
// parent, so the base became the head itself and the release checked an
// empty range; ls-tree refused the option and the languages went missing.
test("a dash-shaped tag cannot redirect the base walk or blank the languages", async (t) => {
  const repo = await tempDir(t, "crii-local-dash-walk-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  const notesFile = join(repo, "NOTES.md");
  await writeFile(notesFile, "- Second\n");
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  await git("add", "a.ts");
  await git("commit", "-q", "-m", "first commit");
  await git("tag", "v1.0.0");
  await writeFile(join(repo, "b.ts"), "export const b = 2;\n");
  await git("add", "b.ts");
  await git("commit", "-q", "-m", "second commit");
  await git("update-ref", "refs/tags/--exclude=zz", "HEAD");

  const head = await loadLocalRelease({ repo, head: "--exclude=zz", notesFile });
  assert.equal(head.baseRef, "v1.0.0");
  assert.deepEqual(head.commits.map((c) => c.subject), ["second commit"]);

  const dashed = await localRepoContext(repo, "--exclude=zz");
  assert.ok(dashed.languages, "ls-tree read the tag as an option");
  assert.deepEqual(dashed.languages, (await localRepoContext(repo, "HEAD")).languages);

  // Stable head, rc parent: the walk steps past `--exclude=zz-rc1` by
  // describing its parent, which as an option would have named v1.1.0.
  await git("update-ref", "-d", "refs/tags/--exclude=zz");
  await git("update-ref", "refs/tags/--exclude=zz-rc1", "HEAD");
  await writeFile(join(repo, "c.ts"), "export const c = 3;\n");
  await git("add", "c.ts");
  await git("commit", "-q", "-m", "third commit");
  await git("tag", "v1.1.0");
  const walked = await loadLocalRelease({ repo, head: "v1.1.0", notesFile });
  assert.equal(walked.baseRef, "v1.0.0");
});

// Diff prefixes are a user preference. With diff.noprefix the headers read
// `diff --git x x`, the parse matched none of them, and every release came
// out as "0 files" — sourceless, so a fabricated note passed with exit 0.
test("a user's diff prefix setting cannot empty the diff", async (t) => {
  const repo = await tempDir(t, "crii-local-prefix-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await git("config", "diff.noprefix", "true");
  await writeFile(join(repo, "a.txt"), "first\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first commit");
  await git("tag", "v1.0.0");
  await writeFile(join(repo, "b.txt"), "second\n");
  await git("add", "b.txt");
  await git("commit", "-q", "-m", "second commit");

  const range = await loadLocalRange(repo, "v1.0.0", "HEAD");
  assert.deepEqual(range.files.map((f) => f.path), ["b.txt"]);
  const [commit] = range.commits;
  assert.deepEqual((await range.commitFiles!(commit.sha)).map((f) => f.path), ["b.txt"]);
});

// An external diff driver is a user preference too. With diff.external set,
// `git diff` handed every file to that program instead of printing a patch,
// the release came out as "0 files", and a fabricated note passed with exit 0.
test("a user's external diff driver cannot empty the diff", async (t) => {
  const repo = await tempDir(t, "crii-local-extdiff-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await git("config", "diff.external", "true");
  await writeFile(join(repo, "a.txt"), "first\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first commit");
  await git("tag", "v1.0.0");
  await writeFile(join(repo, "b.txt"), "second\n");
  await git("add", "b.txt");
  await git("commit", "-q", "-m", "second commit");

  const range = await loadLocalRange(repo, "v1.0.0", "HEAD");
  assert.deepEqual(range.files.map((f) => f.path), ["b.txt"]);
  const [commit] = range.commits;
  assert.deepEqual((await range.commitFiles!(commit.sha)).map((f) => f.path), ["b.txt"]);
});

test("assertCloneUrl refuses what git would run instead of clone", () => {
  // `ext::` is a transport helper: git executes the rest. A leading dash is
  // an option, and `--upload-pack=` runs a command too. Neither needs a shell,
  // so passing argv instead of a shell string is not what stops them.
  assert.throws(() => assertCloneUrl("ext::sh -c 'touch /tmp/pwned'"), /transport helper/);
  assert.throws(() => assertCloneUrl("--upload-pack=touch /tmp/pwned"), /may not start with/);
  assert.throws(() => assertCloneUrl("-u"), /may not start with/);
  assert.throws(() => assertCloneUrl("git.example.com/team/app"), /Not a repository URL/);
  assert.throws(() => assertCloneUrl(""), /Not a repository URL/);

  // The ordinary forms every forge prints stay accepted.
  for (const url of [
    "https://forgejo.example.com/your-org/app.git",
    "http://localhost:3000/team/app.git",
    "ssh://git@gitlab.example.com:2222/group/proj.git",
    "git://git.example.com/app.git",
    "file:///srv/mirrors/app.git",
    "git@github.com:bmmmm/comparereleaseii.git",
  ]) {
    assert.equal(assertCloneUrl(url), url, url);
  }
});

test("--repo-url checks a forge nobody wrote an API client for", async (t) => {
  // The whole point of 4.2a: a clone answers the diff, the commits, the
  // subjects, the authors and the tags. Only the notes live on the forge, so
  // they come from the CHANGELOG section — and this test never touches one.
  const origin = await tempDir(t, "crii-origin-");
  const git = (...args: string[]) => exec("git", ["-C", origin, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(origin, "app.ts"), "export const parseToken = () => 1;\n");
  await writeFile(
    join(origin, "CHANGELOG.md"),
    "# Changelog\n\n## 1.1.0\n\n- Added `parseToken` to the public API\n\n## 1.0.0\n\n- First\n",
  );
  await git("add", ".");
  await git("commit", "-q", "-m", "first release");
  await git("tag", "1.0.0");
  await writeFile(join(origin, "app.ts"), "export const parseToken = () => 2;\nexport const rotate = () => 0;\n");
  await git("commit", "-qam", "Add rotate and change parseToken");
  await git("tag", "1.1.0");

  const clone = join(await tempDir(t, "crii-clone-"), "app");
  const url = `file://${origin}`;
  await ensureClone(url, clone);
  // Second call is the cached path — fetch, not clone, and still fine.
  await ensureClone(url, clone);

  const data = await loadLocalRelease({ repo: clone, head: "1.1.0" });
  assert.equal(data.headRef, "1.1.0");
  assert.equal(data.baseRef, "1.0.0");
  assert.equal(data.commits.length, 1);
  assert.match(data.commits[0].subject, /Add rotate/);
  assert.deepEqual(data.files.map((f) => f.path), ["app.ts"]);
  // Notes came from the CHANGELOG section for the head tag, no forge API.
  assert.match(data.notes, /parseToken/);
  assert.ok(!data.notes.includes("First"), "only the section for this release");
  // The base release's section rides along from the same CHANGELOG — that is
  // what carried-over dedupe and promise tracking compare against.
  assert.match(data.baseNotes ?? "", /First/);
  assert.ok(!data.baseNotes?.includes("parseToken"), "base notes are the base's section only");
});

/** Skips the test on a git older than 2.<minor>, saying what that git cannot do. */
async function skipBelowGit(t: TestContext, minor: number, cannot: string): Promise<boolean> {
  const { stdout } = await exec("git", ["--version"]);
  const [, major, actual] = stdout.match(/(\d+)\.(\d+)/) ?? [];
  if (Number(major) * 1000 + Number(actual) >= 2000 + minor) return false;
  t.skip(`${stdout.trim()} ${cannot}`);
  return true;
}

/** git < 2.53 cannot repack promisor packs geometrically; ensureClone leaves those alone. */
const skipBelowGit2_53 = (t: TestContext) =>
  skipBelowGit(t, 53, "cannot repack promisor packs geometrically and still auto-gcs");

/**
 * Runs every git call of the test — its own and ensureClone's — against
 * `globalConfig` instead of the user's global and system config: a
 * `pack.writeBitmaps` or a low `gc.autoPackLimit` there would decide these
 * tests, not the code under test. Auto maintenance is off for the same
 * reason: a git whose auto maintenance merged promisor packs again would
 * pass the pack counts with no merge of ensureClone's.
 */
async function isolateGitConfig(t: TestContext, globalConfig = ""): Promise<void> {
  const file = join(await tempDir(t, "crii-gitconfig-"), "gitconfig");
  await writeFile(file, `[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n${globalConfig}`);
  const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = file;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/**
 * A cached clone of a 12-commit history after `git show` diffed its `diffed`
 * newest commits (all but the three oldest by default). Each per-commit diff
 * of a blob:none clone downloads its blobs on demand, and each download is a
 * promisor pack of its own — the shape a 645-commit check left behind 645
 * times over. The two oldest revisions of a.txt were never needed, so they
 * are still missing.
 */
async function lazyFetchedClone(t: TestContext, diffed = 9) {
  const origin = await tempDir(t, "crii-origin-packs-");
  const git = (...args: string[]) => exec("git", ["-C", origin, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await git("config", "uploadpack.allowFilter", "true");
  for (let i = 0; i < 12; i++) {
    await writeFile(join(origin, "a.txt"), `revision ${i}\n`);
    await git("add", ".");
    await git("commit", "-q", "-m", `change ${i}`);
  }
  await git("tag", "1.0.0");

  const url = `file://${origin}`;
  const clone = join(await tempDir(t, "crii-clone-packs-"), "app");
  const inClone = async (...args: string[]) => (await exec("git", ["-C", clone, ...args])).stdout;
  await ensureClone(url, clone);
  const shas = (await inClone("rev-list", "1.0.0")).split("\n").filter(Boolean); // newest first
  for (const sha of shas.slice(0, diffed)) await inClone("show", "--patch", "--format=", sha);
  return {
    url,
    clone,
    oldest: shas[shas.length - 1],
    /** The commit that wrote "revision i". */
    revision: (i: number) => shas[shas.length - 1 - i],
    packs: async () => Number((await inClone("count-objects", "-v")).match(/^packs: (\d+)$/m)?.[1]),
    // --missing=print lists what is absent without fetching it.
    missing: async () =>
      (await inClone("rev-list", "--objects", "--all", "--missing=print"))
        .split("\n")
        .filter((l) => l.startsWith("?")).length,
  };
}

test("the cached clone does not keep one pack per lazy fetch", async (t) => {
  if (await skipBelowGit2_53(t)) return;
  await isolateGitConfig(t);
  const c = await lazyFetchedClone(t);
  assert.ok((await c.packs()) > 10, "the fixture produces one pack per lazy fetch");
  const missing = await c.missing();
  assert.ok(missing > 0, "the fixture leaves blobs for a later check to fetch");

  await ensureClone(c.url, c.clone);
  assert.ok((await c.packs()) <= 2, `packs merged on the next run, got ${await c.packs()}`);
  // Still a partial clone. Every pack left is a promisor pack — otherwise the
  // trees in it point at blobs nobody may fetch and fsck calls them missing —
  // the repack fetched nothing, and a diff that needs a missing blob still
  // gets it on demand.
  const packDir = await readdir(join(c.clone, ".git/objects/pack"));
  for (const pack of packDir.filter((f) => f.endsWith(".pack"))) {
    assert.ok(packDir.includes(pack.replace(/\.pack$/, ".promisor")), `${pack} keeps its promisor marker`);
  }
  await exec("git", ["-C", c.clone, "fsck", "--no-progress"]);
  assert.equal(await c.missing(), missing, "the merge downloads nothing");
  const range = await loadLocalRange(c.clone, EMPTY_TREE, "1.0.0");
  const [file] = await range.commitFiles(c.oldest);
  assert.equal(file?.path, "a.txt");
  assert.match(file?.patch ?? "", /^\+revision 0$/m, "the oldest diff reads a blob that was missing");
  assert.ok((await c.missing()) < missing, "and fetched it on demand");
});

test("a bitmap setting in the user's git config does not stop the merge", async (t) => {
  if (await skipBelowGit2_53(t)) return;
  // Either key makes git refuse any incremental repack: "Incremental repacks
  // are incompatible with bitmap indexes".
  await isolateGitConfig(t, "[pack]\n\twriteBitmaps = true\n[repack]\n\twriteBitmaps = true\n");
  const c = await lazyFetchedClone(t);
  await ensureClone(c.url, c.clone);
  assert.ok((await c.packs()) <= 2, `packs merged on the next run, got ${await c.packs()}`);
});

test("the diffs of the commits a pass is about to read are fetched in one request", async (t) => {
  if (await skipBelowGit(t, 45, "cannot ask about a missing object without fetching it")) return;
  await isolateGitConfig(t);
  // All 12 commits, and only those after the one that wrote revision 3.
  for (const after of [-1, 3]) {
    const at = after < 0 ? "every commit" : `the commits after revision ${after}`;
    const c = await lazyFetchedClone(t, 0);
    const range = await loadLocalRange(c.clone, EMPTY_TREE, "1.0.0");
    const commits = range.commits.slice(after + 1); // oldest first
    const before = await c.packs();
    await range.prefetchCommitFiles?.(commits.map((commit) => commit.sha));
    assert.equal((await c.packs()) - before, 1, `${at}: one request`);
    // Their diffs read revisions `after` to 11, and nothing older comes along.
    assert.equal(await c.missing(), Math.max(after, 0), `${at}: what their diffs read, no more`);
    const files = await Promise.all(commits.map((commit) => range.commitFiles(commit.sha)));
    assert.equal((await c.packs()) - before, 1, `${at}: the diffs need nothing else`);
    assert.deepEqual(
      files.map((f) => Number(f[0]?.patch?.match(/^\+revision (\d+)$/m)?.[1])),
      Array.from({ length: 11 - after }, (_, i) => after + 1 + i),
      `${at}: each diff still reads its own commit`,
    );
  }
});

/**
 * A blob:none clone, without a checkout, of the history `build` commits in
 * an origin of its own: no blob is local until something reads it. Tag the
 * end of that history 1.0.0.
 */
async function coldClone(t: TestContext, build: (origin: string, git: (...args: string[]) => Promise<string>) => Promise<void>) {
  const origin = await tempDir(t, "crii-origin-cold-");
  const git = async (...args: string[]) => (await exec("git", ["-C", origin, ...args])).stdout;
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await git("config", "uploadpack.allowFilter", "true");
  await build(origin, git);
  const clone = join(await tempDir(t, "crii-clone-cold-"), "app");
  await exec("git", ["clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${origin}`, clone]);
  const inClone = async (...args: string[]) => (await exec("git", ["-C", clone, ...args])).stdout;
  return {
    clone,
    /** The commit whose subject is `subject`. */
    commit: async (subject: string) => (await inClone("log", "--format=%H", "-F", `--grep=${subject}`, "1.0.0")).trim(),
    packs: async () => Number((await inClone("count-objects", "-v")).match(/^packs: (\d+)$/m)?.[1]),
  };
}

/**
 * Prefetches `shas`, then diffs them: the prefetch is one request, and the
 * diffs need nothing more. Returns the diffs.
 */
async function prefetchedInOneRequest(c: Awaited<ReturnType<typeof coldClone>>, shas: string[]) {
  const range = await loadLocalRange(c.clone, EMPTY_TREE, "1.0.0");
  const before = await c.packs();
  await range.prefetchCommitFiles?.(shas);
  assert.equal((await c.packs()) - before, 1, "the prefetch is one request");
  const files = await Promise.all(shas.map((sha) => range.commitFiles(sha)));
  assert.equal((await c.packs()) - before, 1, "the diffs need nothing else");
  return files;
}

test("the prefetch leaves a submodule's commit out of its request", async (t) => {
  if (await skipBelowGit(t, 45, "cannot ask about a missing object without fetching it")) return;
  await isolateGitConfig(t);
  // A gitlink names a commit of another repository. Asked for it, the
  // server refuses the whole request ("not our ref").
  const c = await coldClone(t, async (origin, git) => {
    for (const [i, gitlink] of ["1", "2"].map((d, i) => [i, d.repeat(40)] as const)) {
      await writeFile(join(origin, "a.txt"), `revision ${i}\n`);
      await git("add", "a.txt");
      await git("update-index", "--add", "--cacheinfo", `160000,${gitlink},vendor/lib`);
      await git("commit", "-q", "-m", `change ${i}`);
    }
    await writeFile(join(origin, "a.txt"), "revision 2\n");
    await git("commit", "-qam", "change 2");
    await git("tag", "1.0.0");
  });
  const files = await prefetchedInOneRequest(c, [await c.commit("change 0"), await c.commit("change 1")]);
  assert.deepEqual(
    files.map((f) => f.map((file) => file.path).sort()),
    [["a.txt", "vendor/lib"], ["a.txt", "vendor/lib"]],
  );
});

test("the prefetch reads a merge against its first parent, as the diff does", async (t) => {
  if (await skipBelowGit(t, 45, "cannot ask about a missing object without fetching it")) return;
  await isolateGitConfig(t);
  // Without --diff-merges, `git log --raw` lists no change for a merge.
  const c = await coldClone(t, async (origin, git) => {
    const commit = async (subject: string, contents: Record<string, string>) => {
      for (const [path, text] of Object.entries(contents)) await writeFile(join(origin, path), text);
      await git("add", ".");
      await git("commit", "-q", "-m", subject);
    };
    await commit("base", { "a.txt": "a 0\n", "b.txt": "b 0\n" });
    await git("checkout", "-q", "-b", "side");
    await commit("side", { "b.txt": "b 1\n" });
    await git("checkout", "-q", "main");
    await commit("main", { "a.txt": "a 1\n" });
    await git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    // Past the merge, so that the range diff reads none of its blobs.
    await commit("after", { "a.txt": "a 2\n", "b.txt": "b 2\n" });
    await git("tag", "1.0.0");
  });
  const [files] = await prefetchedInOneRequest(c, [await c.commit("merge side")]);
  assert.deepEqual(files.map((f) => f.path), ["b.txt"]);
  assert.match(files[0].patch ?? "", /^-b 0\n\+b 1$/m);
});

test("listing what the prefetch fetches fetches nothing itself", async (t) => {
  if (await skipBelowGit(t, 45, "cannot ask about a missing object without fetching it")) return;
  await isolateGitConfig(t);
  // Rename detection reads both blobs of a candidate pair, and in a partial
  // clone reading is fetching: one request per commit that renames a file
  // and changes it, before the prefetch has asked for anything.
  const lines = (changed: number) =>
    Array.from({ length: 40 }, (_, i) => (i === changed ? `changed ${i}` : `line ${i}`)).join("\n") + "\n";
  const c = await coldClone(t, async (origin, git) => {
    await writeFile(join(origin, "a.txt"), lines(-1));
    await git("add", ".");
    await git("commit", "-q", "-m", "add a");
    for (const [from, to, changed] of [["a", "b", 1], ["b", "c", 2]] as const) {
      await git("mv", `${from}.txt`, `${to}.txt`);
      await writeFile(join(origin, `${to}.txt`), lines(changed));
      await git("commit", "-qam", `rename ${from} to ${to}`);
    }
    // Past the renames, so that the range diff reads none of their blobs.
    await writeFile(join(origin, "c.txt"), lines(3));
    await git("commit", "-qam", "after");
    await git("tag", "1.0.0");
  });
  const files = await prefetchedInOneRequest(c, [await c.commit("rename a to b"), await c.commit("rename b to c")]);
  assert.deepEqual(
    files.map((f) => f.map((file) => `${file.status} ${file.path}`)),
    [["renamed b.txt"], ["renamed c.txt"]],
    "the diffs still detect the renames",
  );
});

test("a merge that fails warns with git's own reason, and the check goes on", async (t) => {
  if (await skipBelowGit2_53(t)) return;
  await isolateGitConfig(t);
  const c = await lazyFetchedClone(t);
  // A git that refuses only the repack, wrapping its reason over two lines as
  // git does. The reason outruns any fixed cut that also has to fit run()'s
  // "git -C <dir> repack… failed: " prefix, and its end is what proves
  // nothing was cut.
  const reason = [
    "fatal: simulated refusal standing in for whatever git rejects on the machine",
    "of the person running the check [end]",
  ];
  const bin = await tempDir(t, "crii-fake-git-");
  const realGit = (await exec("sh", ["-c", "command -v git"])).stdout.trim();
  const refuse = reason.map((line) => `echo "${line}" >&2; `).join("");
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = repack ]; then ${refuse}exit 128; fi\ndone\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 },
  );
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    await ensureClone(c.url, c.clone);
  } finally {
    process.env.PATH = previousPath;
    console.error = orig;
  }
  const warnings = lines.filter((l) => l.includes("could not merge the packs"));
  assert.equal(warnings.length, 1, `one warning, got: ${JSON.stringify(lines)}`);
  assert.ok(warnings[0].includes(reason.join(" ")), `git's whole reason, got: ${warnings[0]}`);
  assert.ok(!warnings[0].includes("… failed:"), `git's reason, not run()'s wrapping: ${warnings[0]}`);
  assert.ok((await c.packs()) > 10, "the refused merge left the packs as they were");
  // The check goes on against the clone as it is.
  const range = await loadLocalRange(c.clone, EMPTY_TREE, "1.0.0");
  assert.equal(range.commits.length, 12);
  assert.equal((await range.commitFiles(c.oldest))[0]?.path, "a.txt");
});

test("a fetch that fails costs freshness, not the cached clone", async (t) => {
  const origin = await tempDir(t, "crii-origin2-");
  const git = (...args: string[]) => exec("git", ["-C", origin, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(origin, "a.txt"), "one\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first");
  await git("tag", "1.0.0");

  // As long as a real cache entry's path, which the warning repeats.
  const clone = join(await tempDir(t, "crii-clone2-"), "https_github.com_example-owner_example-repo-0123abcd");
  await ensureClone(`file://${origin}`, clone);

  // Whatever makes the update fail — offline, expired token, a credential
  // helper that cannot write — the clone on disk is still the answer. Before,
  // this took the `git clone` branch and died on a non-empty directory.
  await exec("git", ["-C", clone, "remote", "set-url", "origin", "file:///nonexistent-crii"]);
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  try {
    await ensureClone(`file://${origin}`, clone);
  } finally {
    console.error = orig;
  }
  const { stdout } = await exec("git", ["-C", clone, "tag", "-l"]);
  assert.match(stdout, /1\.0\.0/, "the cached clone survived and still answers");
  const warning = lines.find((l) => l.includes("could not update the cached clone")) ?? "";
  assert.match(warning, /does not appear to be a git repository/, `git's reason, got: ${warning}`);
});

test("loadLocalRelease skips prerelease tags when picking the base for a stable head", async (t) => {
  const repo = await tempDir(t, "crii-local-test-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "one\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first");
  await git("tag", "v0.1.0");
  await writeFile(join(repo, "b.txt"), "two\n");
  await git("add", "b.txt");
  await git("commit", "-q", "-m", "rc work");
  await git("tag", "v0.2.0-rc1");
  await writeFile(join(repo, "c.txt"), "three\n");
  await git("add", "c.txt");
  await git("commit", "-q", "-m", "stable work");
  await git("tag", "v0.2.0");
  await writeFile(
    join(repo, "CHANGELOG.md"),
    "# Changelog\n\n## 0.2.0\n\n- Added b.txt and c.txt support (#1)\n\n## 0.1.0\n\n- First\n",
  );

  // The GitHub path never baselines a stable release against an rc — the
  // clone path must not either, or the diff shrinks to rc..stable while the
  // notes describe everything since the last stable.
  const data = await loadLocalRelease({ repo, head: "v0.2.0" });
  assert.equal(data.baseRef, "v0.1.0");
  assert.equal(data.commits.length, 2);

  // A prerelease head keeps the nearest tag, prerelease or not — same as
  // pickBaseRelease, which only filters prereleases for stable targets.
  const rc = await loadLocalRelease({
    repo,
    head: "v0.2.0-rc1",
    notesFile: join(repo, "CHANGELOG.md"),
  });
  assert.equal(rc.baseRef, "v0.1.0");
  // Notes from a file have no base counterpart to compare against.
  assert.equal(rc.baseNotes, undefined);

  // Forge-supplied notes resolve their base notes from the forge's own
  // release list — against the base the load actually used (here git
  // describe picked v0.1.0), never mixed with the CHANGELOG's wording.
  const forge = await loadLocalRelease({
    repo,
    head: "v0.2.0",
    notes: "- from the API",
    publishedReleases: [
      { tag: "v0.2.0", notes: "- from the API" },
      { tag: "v0.1.0", notes: "- base from the API" },
    ],
  });
  assert.equal(forge.baseRef, "v0.1.0");
  assert.equal(forge.baseNotes, "- base from the API");
  assert.equal(forge.warnings.length, 0);

  // A base the list does not carry (outside the fetched window, or a tag
  // that never was a release): the checks going quiet is said out loud.
  const outsideWindow = await loadLocalRelease({
    repo,
    head: "v0.2.0",
    notes: "- from the API",
    publishedReleases: [{ tag: "v0.2.0", notes: "- from the API" }],
  });
  assert.equal(outsideWindow.baseNotes, undefined);
  assert.match(outsideWindow.warnings.join("\n"), /No published notes for base v0\.1\.0/);

  // No forge list at all: nothing to resolve against, and nothing to warn
  // about either — a plain notes override is not a forge.
  const forgeWithoutBase = await loadLocalRelease({ repo, head: "v0.2.0", notes: "- from the API" });
  assert.equal(forgeWithoutBase.baseNotes, undefined);
  assert.equal(forgeWithoutBase.warnings.length, 0);
});

test("loadLocalRelease: a watch entry's tagPattern scopes the git-describe base walk", async (t) => {
  const repo = await tempDir(t, "crii-local-test-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  for (const tag of ["v0.1.0", "nightly-20260803", "nightly-20260804", "v0.2.0"]) {
    await writeFile(join(repo, `${tag}.txt`), `${tag}\n`);
    await git("add", "-A");
    await git("commit", "-q", "-m", tag);
    await git("tag", tag);
  }
  const load = (head: string, tagPattern?: string | null) =>
    loadLocalRelease({ repo, head, notes: "- notes", tagPattern });

  // `nightly-` carries no suffix PRERELEASE_TAG knows, so the walk takes it.
  assert.equal((await load("v0.2.0")).baseRef, "nightly-20260804");
  const scoped = await load("v0.2.0", "^v\\d");
  assert.equal(scoped.baseRef, "v0.1.0");
  assert.equal(scoped.commits.length, 3);
  // null is the opt-out: today's walk.
  assert.equal((await load("v0.2.0", null)).baseRef, "nightly-20260804");
  // A head the pattern does not admit walks by the old rules alone.
  assert.equal((await load("nightly-20260804", "^v\\d")).baseRef, "nightly-20260803");
  // No earlier tag matches: the first-release fallback, naming the pattern.
  const first = await load("v0.2.0", "^v0\\.2");
  assert.equal(first.baseRef, EMPTY_TREE);
  assert.deepEqual(first.warnings, [
    `No stable tag matching tagPattern ${JSON.stringify("^v0\\.2")} before v0.2.0 — treating it as the first release and checking against the full history.`,
  ]);
  // describe names an annotated tag over a lightweight one on the same
  // commit: the matching sibling must still be found there.
  await git("tag", "-a", "nightly-20260805", "-m", "nightly", "v0.1.0");
  assert.equal((await load("v0.2.0", "^v\\d")).baseRef, "v0.1.0");
  // A sibling the pattern admits but a stable head skips (an rc) is no base:
  // the walk goes on past that commit.
  await git("tag", "-a", "nightly-20260806", "-m", "nightly", "nightly-20260804");
  await git("tag", "v0.2.0-rc.1", "nightly-20260804");
  assert.equal((await load("v0.2.0", "^v\\d")).baseRef, "v0.1.0");
});

test("added lines whose content starts with ++ or -- are still counted", () => {
  // `++i;` added => diff line `+++i;`, which the header guard used to eat.
  const diff = `diff --git a/x.c b/x.c
index 111..222 100644
--- a/x.c
+++ b/x.c
@@ -1,2 +1,3 @@
 int i = 0;
+++i;
+--j;
@@ -10,1 +11,1 @@
-old line
+new line
`;
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.additions, 3, "++i; and +--j; must count as additions");
  assert.equal(file.deletions, 1);
});

test("the repo label resolves the path before taking its basename", async (t) => {
  const repo = await tempDir(t, "crii-label-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, "CHANGELOG.md"), "# Changelog\n\n## 1.0.0\n\n- First (#1)\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first");
  await git("tag", "1.0.0");

  // `--local .` used to report the repo as "." (basename of the raw path).
  const dotted = await loadLocalRelease({ repo: `${repo}/.`, head: "1.0.0" });
  assert.notEqual(dotted.repoLabel, ".");
  assert.equal(dotted.repoLabel, repo.split("/").pop());
});

test("a bare tag finds its v-prefixed changelog heading", async (t) => {
  const repo = await tempDir(t, "crii-vprefix-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "one\n");
  // Tag without v, heading with v — the mismatch nobody normalized until now.
  await writeFile(join(repo, "CHANGELOG.md"), "# Changelog\n\n## v1.0.0\n\n- First (#1)\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first");
  await git("tag", "1.0.0");

  const data = await loadLocalRelease({ repo, head: "1.0.0" });
  assert.ok(data.notes.includes("First"), `notes not found: ${JSON.stringify(data.notes)}`);
});

test("commitFiles reads a merge commit against its first parent, as the GitHub source does", async (t) => {
  const repo = await tempDir(t, "crii-local-test-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "first\n");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first commit");
  await git("checkout", "-q", "-b", "topic");
  await writeFile(join(repo, "t.txt"), "topic\n");
  await git("add", "t.txt");
  await git("commit", "-q", "-m", "topic commit");
  await git("checkout", "-q", "main");
  await writeFile(join(repo, "m.txt"), "main\n");
  await git("add", "m.txt");
  await git("commit", "-q", "-m", "main moves on");
  await git("merge", "-q", "--no-ff", "topic", "-m", "merge topic");

  const range = await loadLocalRange(repo, EMPTY_TREE, "HEAD");
  const merge = range.commits.find((c) => c.subject === "merge topic");
  assert.ok(merge);
  // `git show` prints no patch for a merge; what the merge brought in is its
  // diff against the first parent — the files the GitHub commit endpoint lists.
  const files = await range.commitFiles(merge.sha);
  assert.deepEqual(files.map((f) => f.path), ["t.txt"]);
  assert.ok(files[0]!.patch?.includes("+topic"));
  const plain = await range.commitFiles(range.commits.find((c) => c.subject === "topic commit")!.sha);
  assert.deepEqual(plain.map((f) => f.path), ["t.txt"]);
});

test("an empty file in a clone's diff is not an opaque change; a binary still is", async (t) => {
  const repo = await tempDir(t, "crii-local-test-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(join(repo, "a.txt"), "first\n");
  await writeFile(join(repo, "gone"), "");
  await writeFile(join(repo, "payload"), "");
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 0, 2]);
  await writeFile(join(repo, "zapped"), elf);
  await git("add", ".");
  await git("commit", "-q", "-m", "first commit");
  await git("tag", "v1");
  await mkdir(join(repo, "docs"));
  await mkdir(join(repo, "tools"));
  await writeFile(join(repo, "docs", ".nojekyll"), "");
  await writeFile(join(repo, "tools", "helper"), elf);
  // Was empty, now a binary: the old blob is the empty one, the new is not.
  await writeFile(join(repo, "payload"), elf);
  // Was a binary, now empty: the new blob is the empty one, but the old
  // content is gone unseen.
  await writeFile(join(repo, "zapped"), "");
  await writeFile(join(repo, "a.txt"), "second\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "second commit");
  await git("tag", "v2");
  // On its own commit: beside the added empty file, git pairs the two as a rename.
  await git("rm", "-q", "gone");
  await git("commit", "-q", "-m", "third commit");

  // Both are 0/0 without a hunk; only the blob id (the old one for a removed
  // file) says the empty files have nothing in them to review.
  const opaque = (files: DiffFile[]) => files.map((f) => [f.path, opacityIssue(f)]).filter(([, o]) => o);
  const binaries = [
    ["payload", "no reviewable patch"],
    ["tools/helper", "no reviewable patch"],
    ["zapped", "no reviewable patch"],
  ];
  const range = await loadLocalRange(repo, "v1", "v2");
  assert.deepEqual(opaque(range.files), binaries);
  const added = await range.commitFiles(range.commits[0]!.sha);
  assert.deepEqual(opaque(added), binaries);
  const removed = await range.commitFiles((await git("rev-parse", "HEAD")).stdout.trim());
  assert.deepEqual(removed.map((f) => [f.path, f.status, opacityIssue(f)]), [["gone", "removed", null]]);
});

// git quotes a path it will not print raw (non-ASCII under the default
// core.quotePath, a tab, a quote, a backslash), and a path holding " b/"
// makes the header ambiguous. The parser skipped the first and misread the
// second, so the file left the diff unseen.
test("a quoted path, or one holding ' b/', keeps its file in a clone's diff", async (t) => {
  const repo = await tempDir(t, "crii-local-test-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await mkdir(join(repo, "p b"));
  await mkdir(join(repo, "x b"));
  for (const name of ["ä.md", "p b/q.txt", "tab\tname.txt", 'quo"te.txt', "back\\slash.txt", "x b/old.txt", "ü.txt"]) {
    await writeFile(join(repo, name), `${name}\n`);
  }
  await git("add", ".");
  await git("commit", "-q", "-m", "first commit");
  // A rename names two paths, so its header cannot split in half.
  await git("mv", "x b/old.txt", "x b/new.txt");
  await git("mv", "ü.txt", "ö.txt");
  await git("commit", "-q", "-m", "second commit");

  const range = await loadLocalRange(repo, EMPTY_TREE, "HEAD");
  assert.deepEqual(
    range.files.map((f) => [f.path, f.additions]).sort(),
    [
      ["back\\slash.txt", 1],
      ["p b/q.txt", 1],
      ['quo"te.txt', 1],
      ["tab\tname.txt", 1],
      ["x b/new.txt", 1],
      ["ä.md", 1],
      ["ö.txt", 1],
    ],
  );
  const moved = await range.commitFiles((await git("rev-parse", "HEAD")).stdout.trim());
  assert.deepEqual(
    moved.map((f) => [f.path, f.status]).sort(),
    [
      ["x b/new.txt", "renamed"],
      ["ö.txt", "renamed"],
    ],
  );
});
