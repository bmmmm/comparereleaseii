// SPDX-License-Identifier: GPL-3.0-or-later
import { after, test } from "node:test";
import { tempDir } from "./temp-dir.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  analyzeRelease,
  loadForgeRelease,
  loadGithubReleaseData,
  prepareForgeTarget,
  type CheckSettings,
  type ComponentLoader,
  type ForgeTarget,
} from "../src/check.ts";
import { cloneHistory } from "../src/history.ts";
import { safeSegment } from "../src/paths.ts";
import type { ForgeListing } from "../src/sources/forge.ts";
import type { DiffFile, ReleaseData, RepoContext } from "../src/types.ts";
import { gitReason, loadLocalRange } from "../src/sources/local.ts";
import { run } from "../src/util.ts";

const exec = promisify(execFile);

const CONTEXT: RepoContext = { languages: null, codeBytes: null, releaseCadenceDays: null };

function releaseData(): ReleaseData {
  return {
    repoLabel: "o/r",
    baseRef: "v1.0.0",
    headRef: "v1.1.0",
    notes: "- Fixed the `frobnicate` parser (#1)\n",
    commits: [],
    files: [],
    commitFiles: async () => [],
    warnings: [],
  };
}

// A baseline that fails wholesale (release listing down, not one snapshot)
// used to vanish through a bare `.catch(() => null)` — the report then looked
// identical to "repo has too few releases". The failure must be on the record.
test("a baseline failing wholesale surfaces as a report warning", async () => {
  const report = await analyzeRelease(releaseData(), CONTEXT, null, {
    judgeMode: "off",
    engine: null,
    escalateEngine: null,
    concurrency: 1,
    reverse: false,
    baseline: 5,
    history: {
      cacheKey: "test:o/r",
      slug: "o/r",
      listReleases: async () => {
        throw new Error("gh api exploded");
      },
      loadRange: async () => ({ commits: [], files: [] }),
    },
  });
  assert.equal(report.metrics.baseline, null);
  const warning = report.warnings.find((w) => w.includes("Baseline unavailable"));
  assert.ok(warning, `no baseline warning in ${JSON.stringify(report.warnings)}`);
  assert.ok(warning.includes("gh api exploded"), `cause missing from: ${warning}`);
});

// Commit diffs and the baseline are fetched fanned out, so what they warn
// arrives in the order requests finish; identical input must still read
// identically.
test("warnings raised during analysis are sorted; the load's keep their place", async () => {
  const data = releaseData();
  data.warnings.push("Zeta: a load warning stays first");
  const commit = (sha: string) => ({ sha, subject: "Fix frobnicate (#1)", body: "", author: "a", prNumbers: [1] });
  data.commits = [commit("a".repeat(40)), commit("b".repeat(40))];
  // The earlier sha's diff fails last.
  data.commitFiles = (sha) =>
    new Promise((_, reject) => setTimeout(() => reject(new Error("no diff")), sha.startsWith("a") ? 40 : 1));
  const report = await analyzeRelease(data, CONTEXT, null, {
    judgeMode: "off",
    engine: null,
    escalateEngine: null,
    concurrency: 2,
    reverse: false,
    baseline: 5,
    history: {
      cacheKey: "test:o/r",
      slug: "o/r",
      listReleases: async () => {
        throw new Error("gh api exploded");
      },
      loadRange: async () => ({ commits: [], files: [] }),
    },
  });
  assert.deepEqual(
    report.warnings.map((w) => w.split(" (")[0]),
    [
      "Zeta: a load warning stays first",
      "Baseline unavailable",
      "Could not load the diff of aaaaaaaaaa",
      "Could not load the diff of bbbbbbbbbb",
    ],
  );
});

// The compare API truncating is the one case where check data switches source
// mid-load: diff and commits come from a clone while everything else stays
// API-shaped. The rewrite must say so, drop the stale truncation warning, and
// mark the author identities as unmatchable (git names vs API logins).
test("truncation fallback: clone replaces the diff, warnings rewritten, sources marked mixed", async () => {
  const calls: string[] = [];
  const truncated = releaseData();
  truncated.truncated = true;
  truncated.warnings.push("Compare API truncated the file list (300 of 612 files)");
  const { data } = await loadGithubReleaseData(
    "o/r",
    {},
    {
      loadGithubRelease: async () => truncated,
      fetchGithubContext: async () => CONTEXT,
      cloneDirFor: async (url) => {
        calls.push(`dir:${url}`);
        return "/tmp/fake-clone";
      },
      ensureClone: async (url, dir) => {
        calls.push(`clone:${url}:${dir}`);
      },
      loadLocalRange: async () => ({
        commits: [
          {
            sha: "a".repeat(40),
            subject: "s",
            body: "",
            author: "Jane Doe",
            email: "jane@example.com",
            prNumbers: [],
          },
        ],
        files: [{ path: "src/x.ts", status: "modified", additions: 2, deletions: 1 }],
        commitFiles: async () => [],
      }),
    },
  );
  assert.deepEqual(calls, [
    "dir:https://github.com/o/r.git",
    "clone:https://github.com/o/r.git:/tmp/fake-clone",
  ]);
  assert.equal(data.truncated, false);
  assert.equal(data.commits[0].author, "Jane Doe");
  // The clone carries the email — the cross-source identity key that lets
  // baselineFlags match these commits against an API-built baseline.
  assert.equal(data.commits[0].email, "jane@example.com");
  assert.ok(!data.warnings.some((w) => w.startsWith("Compare API")), "stale truncation warning kept");
  assert.ok(data.warnings.some((w) => w.includes("local partial clone")), "no fallback notice");
});

test("truncation fallback failing keeps the truncated data and says why", async () => {
  const truncated = releaseData();
  truncated.truncated = true;
  const { data } = await loadGithubReleaseData(
    "o/r",
    {},
    {
      loadGithubRelease: async () => truncated,
      fetchGithubContext: async () => CONTEXT,
      cloneDirFor: async () => "/tmp/fake-clone",
      ensureClone: async () => {
        throw new Error("git clone exploded");
      },
      loadLocalRange: async () => {
        throw new Error("unreachable");
      },
    },
  );
  assert.equal(data.truncated, true);
  const warning = data.warnings.find((w) => w.includes("Partial-clone fallback failed"));
  assert.ok(warning, `no failure warning in ${JSON.stringify(data.warnings)}`);
  assert.ok(warning.includes("git clone exploded"), `cause missing from: ${warning}`);
});

test("truncation fallback failing shows git's whole reason, not run()'s wrapping", async (t) => {
  // run() puts "<git> clone --quiet --filter=blob:none… failed: " in front of
  // git's text, and the warning kept 120 characters of the whole. A git that
  // refuses the clone with a reason wrapped over two lines, as git wraps a
  // long one; its end is what proves nothing was cut.
  const reason = [
    "fatal: simulated refusal standing in for whatever stops the clone fallback",
    "on the machine of the person running the check [end]",
  ];
  const bin = await tempDir(t, "crii-fake-git-");
  const fakeGit = join(bin, "git");
  await writeFile(fakeGit, `#!/bin/sh\n${reason.map((l) => `echo "${l}" >&2\n`).join("")}exit 128\n`, {
    mode: 0o755,
  });
  const truncated = releaseData();
  truncated.truncated = true;
  const { data } = await loadGithubReleaseData(
    "o/r",
    {},
    {
      loadGithubRelease: async () => truncated,
      fetchGithubContext: async () => CONTEXT,
      cloneDirFor: async () => join(bin, "clone"),
      ensureClone: async (url, dir) => {
        await run(fakeGit, ["clone", "--quiet", "--filter=blob:none", url, dir]);
      },
      loadLocalRange: async () => {
        throw new Error("unreachable");
      },
    },
  );
  const warning = data.warnings.find((w) => w.startsWith("Partial-clone fallback failed")) ?? "";
  assert.ok(warning.includes(reason.join(" ")), `git's whole reason, got: ${warning}`);
  assert.ok(!warning.includes("… failed:"), `git's reason, not run()'s wrapping: ${warning}`);
});

test("truncation fallback failing on a missing blob keeps the advice to delete the clone", async (t) => {
  // git()'s own message for a promisor fetch that failed names the cache dir
  // twice and ends in what to do; with a long cache path it is well over the
  // 200 characters git's text is capped at, and the cap took the advice.
  const bin = await tempDir(t, "crii-fake-git-");
  await writeFile(join(bin, "git"), '#!/bin/sh\necho "fatal: could not fetch 1234abcd from promisor remote" >&2\nexit 128\n', {
    mode: 0o755,
  });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const dir = join(bin, "a-cache-directory-whose-path-is-as-long-as-a-real-xdg-cache-path", "https_github.com_o_r-0123abcd");
  const truncated = releaseData();
  truncated.truncated = true;
  const { data } = await loadGithubReleaseData(
    "o/r",
    {},
    {
      loadGithubRelease: async () => truncated,
      fetchGithubContext: async () => CONTEXT,
      cloneDirFor: async () => dir,
      ensureClone: async () => {},
      loadLocalRange,
    },
  );
  const warning = data.warnings.find((w) => w.startsWith("Partial-clone fallback failed")) ?? "";
  assert.ok(warning.endsWith(`delete ${dir} to clone again.`), `the advice survives: ${warning}`);
  assert.ok(warning.length > 200 + "Partial-clone fallback failed: ".length, `the case needs a long message: ${warning}`);
});

test("git's own text in a warning is capped, the tool's own is not", () => {
  const long = "x".repeat(300);
  assert.equal(gitReason(new Error(`git -C /c fetch --tags… failed: fatal: ${long}`)).length, 200);
  assert.equal(gitReason(new Error(`The cached clone at /c ${long}`)), `The cached clone at /c ${long}`);
});

test("a check that runs the coverage pass fetches the range's diffs in one request, before any pass diffs", async () => {
  // A partial clone fetches each commit's blobs on its first diff unless a
  // pass names its commits up front. The bump pass diffs the commit its
  // unmatched bump claim anchors to, the anchor pass the anchored ones, the
  // coverage pass all of them.
  const sha = (c: string) => c.repeat(40);
  const commits = [
    { sha: sha("a"), subject: "Fix the cache (#7)", body: "", author: "dev", prNumbers: [7] },
    { sha: sha("b"), subject: "Bump golang.org/x/text from 0.1.0 to 0.2.0 (#5)", body: "", author: "dev", prNumbers: [5] },
    { sha: sha("c"), subject: "Unrelated", body: "", author: "dev", prNumbers: [] },
  ];
  const file = { path: "src/cache.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n+cache\n" };
  const events: string[] = [];
  const data = (): ReleaseData => ({
    ...releaseData(),
    notes: "- Fix the cache (#7)\n- Bump golang.org/x/text from 0.1.0 to 0.2.0 (#5)\n",
    commits,
    files: [file],
    commitFiles: async (s: string) => {
      events.push(`diff ${s[0]}`);
      return [file];
    },
    prefetchCommitFiles: async (shas: string[]) => {
      events.push(`prefetch ${shas.map((s) => s[0]).join(",")}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push("prefetched");
    },
  });
  const settings = (reverse: boolean): CheckSettings => ({
    judgeMode: "off",
    engine: null,
    escalateEngine: null,
    concurrency: 2,
    reverse,
    baseline: 0,
  });

  await analyzeRelease(data(), CONTEXT, null, settings(true));
  // Finished, not just started: a prefetch nobody awaits races the diffs.
  assert.deepEqual(events.slice(0, 2), ["prefetch a,b,c", "prefetched"], `the whole range, before any diff: ${JSON.stringify(events)}`);

  // Without the coverage pass, "c" is never diffed: no request may name it.
  events.length = 0;
  await analyzeRelease(data(), CONTEXT, null, settings(false));
  const diffed = new Set(events.filter((e) => e.startsWith("diff ")).map((e) => e.slice(5)));
  const prefetched = events.filter((e) => e.startsWith("prefetch ")).flatMap((e) => e.slice(9).split(","));
  assert.deepEqual(prefetched.filter((s) => !diffed.has(s)), [], `prefetched but never diffed: ${JSON.stringify(events)}`);
});

/** A two-release repo with tags and a CHANGELOG — a stand-in for any forge clone. */
async function taggedRepo(): Promise<string> {
  const repo = await tempDir({ after }, "crii-forge-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  await writeFile(
    join(repo, "CHANGELOG.md"),
    "# Changelog\n\n## v1.1.0\n\n- Changelog wording of `beta`\n\n## v1.0.0\n\n- Changelog wording of `alpha`\n",
  );
  await writeFile(join(repo, "alpha.txt"), "alpha\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "add alpha");
  await git("tag", "v1.0.0");
  await writeFile(join(repo, "beta.txt"), "beta\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "add beta");
  await git("tag", "v1.1.0");
  return repo;
}

function forgeTarget(dir: string, forge: ForgeListing | null): ForgeTarget {
  const releases = forge
    ? forge.releases
        .filter((r) => !r.draft && !r.prerelease)
        .map((r) => ({ tag: r.tag_name, notes: r.body, date: r.published_at?.slice(0, 10) ?? null }))
    : undefined;
  return {
    url: "https://forge.example/owner/app",
    dir,
    slug: "owner/app",
    origin: "https://forge.example",
    link: { base: "https://forge.example/owner/app", style: "github" },
    forge,
    releases,
    history: cloneHistory({
      dir,
      slug: "owner/app",
      cacheKey: "https://forge.example/owner/app",
      releases,
    }),
  };
}

const FORGE: ForgeListing = {
  kind: "forgejo",
  releases: [
    {
      tag_name: "v1.1.0",
      name: "v1.1.0",
      body: "- Published notes for `beta`",
      draft: false,
      prerelease: false,
      published_at: "2026-07-20T00:00:00Z",
    },
    {
      tag_name: "v1.0.0",
      name: "v1.0.0",
      body: "- Published notes for `alpha`",
      draft: false,
      prerelease: false,
      published_at: "2026-07-01T00:00:00Z",
    },
  ],
};

test("loadForgeRelease: published notes, the forge's base pick, and its base notes", async () => {
  const repo = await taggedRepo();
  const { data, context } = await loadForgeRelease(forgeTarget(repo, FORGE), { head: "v1.1.0" });
  assert.equal(data.repoLabel, "owner/app");
  assert.equal(data.headRef, "v1.1.0");
  assert.equal(data.baseRef, "v1.0.0", "base comes from the forge's release order");
  assert.equal(data.notes, "- Published notes for `beta`", "notes come from the API, not the CHANGELOG");
  assert.equal(data.baseNotes, "- Published notes for `alpha`", "base notes ride along from the same list");
  assert.equal(data.commits.length, 1);
  assert.ok(context, "repo context loaded from the clone");
});

test("loadForgeRelease without a head checks the newest stable release", async () => {
  const repo = await taggedRepo();
  const { data } = await loadForgeRelease(forgeTarget(repo, FORGE), {});
  assert.equal(data.headRef, "v1.1.0");
  assert.equal(data.notes, "- Published notes for `beta`");
});

test("loadForgeRelease: a tag the forge never published falls back to the CHANGELOG", async () => {
  const repo = await taggedRepo();
  const onlyOld: ForgeListing = { kind: "forgejo", releases: [FORGE.releases[1]] };
  const { data } = await loadForgeRelease(forgeTarget(repo, onlyOld), { head: "v1.1.0" });
  assert.equal(data.notes, "- Changelog wording of `beta`");
  // Media never mix: CHANGELOG head notes take CHANGELOG base notes.
  assert.equal(data.baseNotes, "- Changelog wording of `alpha`");
});

test("loadForgeRelease: a tagPattern scopes the forge's base pick and the clone's describe walk", async () => {
  const repo = await tempDir({ after }, "crii-forge-pattern-");
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "test");
  const tags = ["v1.0.0", "nightly-20260803", "v1.0.99-nightly.1", "v1.1.0"];
  for (const tag of tags) {
    await writeFile(join(repo, `${tag}.txt`), `${tag}\n`);
    await git("add", "-A");
    await git("commit", "-q", "-m", tag);
    await git("tag", tag);
  }
  const published = (tag: string) => ({
    tag_name: tag,
    name: tag,
    body: `- Published notes for \`${tag}\``,
    draft: false,
    prerelease: false,
    published_at: "2026-07-01T00:00:00Z",
  });
  const pattern = "^v\\d+\\.\\d+\\.\\d+$";
  const load = (releases: string[], tagPattern?: string | null) =>
    loadForgeRelease(
      forgeTarget(repo, { kind: "forgejo", releases: [...releases].reverse().map(published) }),
      { head: "v1.1.0", tagPattern },
    ).then(({ data }) => data.baseRef);

  // The forge lists the nightly as a full release: same prefix, same line.
  assert.equal(await load(tags), "v1.0.99-nightly.1");
  assert.equal(await load(tags, pattern), "v1.0.0");
  assert.equal(await load(tags, null), "v1.0.99-nightly.1");
  // A listing that holds no base hands the pick to git describe, which
  // must obey the same pattern — nightly-20260803 has no suffix the
  // prerelease walk knows.
  assert.equal(await load(["v1.1.0"]), "nightly-20260803");
  assert.equal(await load(["v1.1.0"], pattern), "v1.0.0");
});

test("loadGithubReleaseData hands a watch entry's tagPattern to the GitHub base pick", async () => {
  const seen: unknown[] = [];
  await loadGithubReleaseData(
    "o/r",
    { tag: "v1.1.0", tagPattern: "^v\\d" },
    {
      loadGithubRelease: async (opts) => {
        seen.push(opts);
        return releaseData();
      },
      fetchGithubContext: async () => CONTEXT,
      cloneDirFor: async () => null,
      ensureClone: async () => {},
      loadLocalRange: async () => ({ commits: [], files: [], commitFiles: async () => [] }),
    },
  );
  assert.deepEqual(seen, [{ repo: "o/r", tag: "v1.1.0", base: undefined, tagPattern: "^v\\d" }]);
});

// ---------- first-party expansion: depth-1 component sub-checks ----------

const GH_LINK = { base: "https://github.com/acme/app", style: "github" as const };

function pinFile(name: string, from: string, to: string): DiffFile {
  return {
    path: "Makefile",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: `@@ -1,2 +1,2 @@\n-${name}=${from}\n+${name}=${to}\n unrelated line\n`,
  };
}

function parentData(over: Partial<ReleaseData> = {}): ReleaseData {
  return {
    repoLabel: "acme/app",
    baseRef: "v1.0.0",
    headRef: "v1.1.0",
    notes: "- Bump web to `v2.1.0`\n",
    commits: [
      { sha: "b".repeat(40), subject: "bump web", body: "", author: "dev", prNumbers: [] },
    ],
    files: [pinFile("WEB_VERSION", "v2.0.0", "v2.1.0")],
    commitFiles: async () => [],
    warnings: [],
    ...over,
  };
}

/** The component release the loader hands back — has its own claims, a
 * source file with a symbol and an env read, and a first-party go.mod pin
 * of its own (the depth-1 trap). */
function childData(over: Partial<ReleaseData> = {}): ReleaseData {
  return {
    repoLabel: "acme/web",
    baseRef: "v2.0.0",
    headRef: "v2.1.0",
    notes: "- Faster `render` pipeline\n",
    commits: [
      { sha: "c".repeat(40), subject: "speed up render", body: "", author: "dev", prNumbers: [] },
      { sha: "d".repeat(40), subject: "chore", body: "", author: "dev", prNumbers: [] },
    ],
    files: [
      {
        path: "src/render.go",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: `@@ -1,4 +1,4 @@ func render()\n-old\n+new render path\n+\tcache := os.Getenv("WEB_CACHE")\n`,
      },
      {
        path: "go.mod",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: `@@ -1,1 +1,1 @@\n-\tgithub.com/acme/lib v1.0.0\n+\tgithub.com/acme/lib v1.1.0\n`,
      },
    ],
    commitFiles: async () => [],
    warnings: [],
    ...over,
  };
}

function expandSettings(over: Partial<CheckSettings> = {}): CheckSettings {
  return {
    judgeMode: "off",
    engine: null,
    escalateEngine: null,
    concurrency: 1,
    reverse: true,
    baseline: 0,
    components: { WEB_VERSION: "acme/web" },
    ...over,
  };
}

function stubLoader(data: () => ReleaseData = childData): {
  calls: Array<{ url: string; tag: string; base: string }>;
  load: ComponentLoader;
} {
  const calls: Array<{ url: string; tag: string; base: string }> = [];
  return {
    calls,
    load: async (url, opts) => {
      calls.push({ url, tag: opts.tag, base: opts.base });
      return { data: data(), context: CONTEXT };
    },
  };
}

test("a first-party pin expands into a component summary — and only one level deep", async () => {
  const loader = stubLoader();
  const report = await analyzeRelease(parentData(), CONTEXT, GH_LINK, expandSettings({ expand: loader.load }));
  // The child's own first-party pin (github.com/acme/lib) must never load:
  // depth stays 1, so exactly one call, and it is the configured component.
  assert.deepEqual(loader.calls, [
    { url: "https://github.com/acme/web", tag: "v2.1.0", base: "v2.0.0" },
  ]);
  assert.equal(report.components?.length, 1);
  const comp = report.components![0];
  assert.equal(comp.name, "web");
  assert.equal(comp.repo, "acme/web");
  assert.equal(comp.from, "v2.0.0");
  assert.equal(comp.to, "v2.1.0");
  assert.equal(comp.headRef, "v2.1.0");
  assert.equal(comp.error, undefined);
  assert.equal(typeof comp.score, "number");
  assert.ok(comp.claims && comp.claims.verified + comp.claims.partial + comp.claims["no-evidence"] + comp.claims.contradicted + comp.claims.skipped > 0);
  assert.equal(comp.stats?.commits, 2);
  assert.ok(
    comp.surface?.categories.some((t) => t.category === "source"),
    "child surface missing",
  );
  assert.ok(comp.surface?.envVars.added.includes("WEB_CACHE"));
  // The child's own pins are listed nowhere in the summary — and were not expanded.
  assert.ok(!loader.calls.some((call) => call.url.includes("acme/lib")));
});

test("third-party pins never expand, even with a loadable github repo", async () => {
  const loader = stubLoader();
  const data = parentData({
    notes: "- Bump zerolog\n",
    files: [
      {
        path: "go.mod",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: `@@ -1,1 +1,1 @@\n-\tgithub.com/rs/zerolog v1.31.0\n+\tgithub.com/rs/zerolog v1.32.0\n`,
      },
    ],
  });
  const report = await analyzeRelease(data, CONTEXT, GH_LINK, expandSettings({ components: undefined, expand: loader.load }));
  assert.ok(report.pins?.length, "the third-party bump itself is still listed");
  assert.equal(loader.calls.length, 0);
  assert.equal(report.components, undefined);
});

test("expansion is score-neutral: identical metrics and verdicts with and without it", async () => {
  const base = await analyzeRelease(parentData(), CONTEXT, GH_LINK, expandSettings());
  const expanded = await analyzeRelease(
    parentData(),
    CONTEXT,
    GH_LINK,
    expandSettings({ expand: stubLoader().load }),
  );
  assert.equal(base.components, undefined);
  assert.ok(expanded.components);
  assert.deepEqual(expanded.metrics, base.metrics);
  assert.deepEqual(expanded.results, base.results);
});

test("a v-prefix mismatch between pin and tags retries once, toggled", async () => {
  const tags: string[] = [];
  const load: ComponentLoader = async (_url, opts) => {
    tags.push(opts.tag);
    if (opts.tag.startsWith("v")) throw new Error("no such tag");
    return { data: childData({ baseRef: "2.0.0", headRef: "2.1.0" }), context: CONTEXT };
  };
  const report = await analyzeRelease(parentData(), CONTEXT, GH_LINK, expandSettings({ expand: load }));
  assert.deepEqual(tags, ["v2.1.0", "2.1.0"]);
  const comp = report.components![0];
  assert.equal(comp.error, undefined);
  assert.equal(comp.headRef, "2.1.0");
});

test("a component that fails to load becomes an actionable entry, not a crash", async () => {
  const load: ComponentLoader = async () => {
    throw new Error("clone exploded");
  };
  const report = await analyzeRelease(parentData(), CONTEXT, GH_LINK, expandSettings({ expand: load }));
  const comp = report.components![0];
  assert.ok(comp.error?.includes("clone exploded"), `cause missing from: ${comp.error}`);
  assert.ok(comp.error?.includes("tried v2.1.0 and 2.1.0"), `retry not declared: ${comp.error}`);
  assert.ok(comp.error?.includes("https://github.com/acme/web"), `source missing: ${comp.error}`);
  assert.equal(comp.score, undefined);
  // The parent check stands regardless.
  assert.ok(report.results.length > 0);
});

test("a notes-less component still reports its deterministic surface", async () => {
  const loader = stubLoader(() => childData({ notes: "" }));
  const report = await analyzeRelease(parentData(), CONTEXT, GH_LINK, expandSettings({ expand: loader.load }));
  const comp = report.components![0];
  assert.equal(comp.noNotes, true);
  assert.equal(comp.score, undefined);
  assert.equal(comp.error, undefined);
  assert.equal(comp.stats?.commits, 2);
  assert.ok(comp.surface?.categories.some((t) => t.category === "source"));
});

// The done-when behind "an immediate re-run pays zero additional judge
// calls": the verdict cache keys on the exact prompt, so a re-run is free
// iff an expanded check asks byte-identical questions both times. Ordering
// may vary under concurrency — the cache doesn't care — so the comparison
// is over sorted prompt lists.
test("an expanded check asks byte-identical judge questions on a re-run", async () => {
  const runPrompts = async (): Promise<string[]> => {
    const prompts: string[] = [];
    await analyzeRelease(
      parentData(),
      CONTEXT,
      GH_LINK,
      expandSettings({
        judgeMode: "all",
        concurrency: 4,
        engine: {
          name: "recorder",
          judge: async (p: string) => {
            prompts.push(p);
            return '{"verdict":"partial","confidence":0.5,"files":[],"reasoning":"stub"}';
          },
        },
        expand: stubLoader().load,
      }),
    );
    return prompts.sort();
  };
  const first = await runPrompts();
  const second = await runPrompts();
  assert.ok(first.length > 0, "the stub judge was never consulted");
  assert.deepEqual(second, first);
});

test("a pin on the checked repo itself never self-expands", async () => {
  const loader = stubLoader();
  const data = parentData({
    notes: "- Bump our own pinned installer version\n",
    files: [pinFile("SELF_VERSION", "v1.0.0", "v1.1.0")],
  });
  const report = await analyzeRelease(
    data,
    CONTEXT,
    GH_LINK,
    expandSettings({ components: { SELF_VERSION: "acme/app" }, expand: loader.load }),
  );
  assert.equal(loader.calls.length, 0);
  assert.equal(report.components, undefined);
  assert.equal(report.pins?.[0].firstParty, true, "the pin itself still renders as first-party");
});

// ---------- analyzeRelease: the switches that shape the report ----------

const OFF: CheckSettings = {
  judgeMode: "off",
  engine: null,
  escalateEngine: null,
  concurrency: 1,
  reverse: false,
  baseline: 0,
};

/** One release with a commit that no note line anchors, plus the file it touched. */
function undocumentedCommit(): ReleaseData {
  const file: DiffFile = {
    path: "src/scheduler.ts",
    status: "modified",
    additions: 40,
    deletions: 10,
    patch: "@@ -1,2 +1,3 @@\n-old\n+export function reschedule() { return 1; }\n+const x = 2;\n",
  };
  return {
    ...releaseData(),
    commits: [
      { sha: "e".repeat(40), subject: "Rework scheduler internals", body: "", author: "dev", prNumbers: [] },
    ],
    files: [file],
    commitFiles: async () => [file],
  };
}

test("release notes with no claims abort the check", async () => {
  await assert.rejects(
    analyzeRelease({ ...releaseData(), notes: "" }, CONTEXT, null, OFF),
    /No claims found/,
  );
});

test("a baseline of zero releases never reads the history source", async () => {
  let listed = 0;
  const history = {
    cacheKey: "test:check-zero",
    slug: "o/r",
    listReleases: async () => {
      listed++;
      return [];
    },
    loadRange: async () => ({ commits: [], files: [] }),
  };
  await analyzeRelease(releaseData(), CONTEXT, null, { ...OFF, history, baseline: 0 });
  assert.equal(listed, 0, "baseline 0 must not even list releases");
  await analyzeRelease(releaseData(), CONTEXT, null, { ...OFF, history, baseline: 3 });
  assert.equal(listed, 1, "the control: a positive baseline does read it");
});

test("reverse coverage runs only when asked for", async () => {
  const forward = await analyzeRelease(undocumentedCommit(), CONTEXT, null, { ...OFF, reverse: true });
  assert.ok(forward.uncovered.length > 0, "the fixture must leave a commit undocumented");
  assert.equal(forward.reverseChecked, true);

  const off = await analyzeRelease(undocumentedCommit(), CONTEXT, null, { ...OFF, reverse: false });
  assert.equal(off.reverseChecked, false);
  assert.deepEqual(off.uncovered, []);
});

test("findings: false skips the findings pass even with an engine and a diff", async () => {
  const engine = {
    name: "stub",
    judge: async () =>
      '{"verdict":"no_evidence","confidence":0.5,"files":[],"reasoning":"x","findings":[]}',
  };
  const on = await analyzeRelease(undocumentedCommit(), CONTEXT, null, {
    ...OFF,
    judgeMode: "auto",
    engine,
  });
  assert.ok(on.findings, "the control: an engine and a diff run the findings pass");
  const off = await analyzeRelease(undocumentedCommit(), CONTEXT, null, {
    ...OFF,
    judgeMode: "auto",
    engine,
    findings: false,
  });
  assert.equal(off.findings, undefined);
});

test("a release with no pins, no promises and no diff carries none of those fields", async () => {
  const report = await analyzeRelease(releaseData(), CONTEXT, null, OFF);
  assert.equal(report.pins, undefined);
  assert.equal(report.promises, undefined);
  assert.equal(report.surface, undefined);
});

test("a compare API that did not truncate never triggers the clone fallback", async () => {
  const calls: string[] = [];
  const { data } = await loadGithubReleaseData(
    "o/r",
    {},
    {
      loadGithubRelease: async () => releaseData(),
      fetchGithubContext: async () => CONTEXT,
      cloneDirFor: async () => {
        calls.push("dir");
        return "/tmp/fake-clone";
      },
      ensureClone: async () => {
        calls.push("clone");
      },
      loadLocalRange: async () => {
        calls.push("range");
        return { commits: [], files: [], commitFiles: async () => [] };
      },
    },
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(data.warnings, []);
});

test("an explicit notes file replaces the published notes on the GitHub route", async () => {
  const dir = await tempDir({ after }, "crii-notes-file-");
  const notesFile = join(dir, "notes.md");
  await writeFile(notesFile, "- Added `frobnicate` flag\n");
  const deps = {
    loadGithubRelease: async () => releaseData(),
    fetchGithubContext: async () => CONTEXT,
    cloneDirFor: async () => null,
    ensureClone: async () => {},
    loadLocalRange: async () => ({ commits: [], files: [], commitFiles: async () => [] }),
  };
  const withFile = await loadGithubReleaseData("o/r", { notesFile }, deps);
  assert.equal(withFile.data.notes, "- Added `frobnicate` flag\n");
  const without = await loadGithubReleaseData("o/r", {}, deps);
  assert.equal(without.data.notes, releaseData().notes);
});

// The snapshot file name runs the key through safeSegment, which folds every
// run of separators to `_` and cuts at 120 characters. Keyed by the bare URL,
// `…/o/r_x` and `…/o_r/x` shared one baseline: the second repo was measured
// against the first one's past releases.
test("two clone URLs that fold to one path segment keep their own baseline cache", async (t) => {
  const root = await tempDir(t, "crii-forge-key-");
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = join(root, "cache");
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = saved;
  });
  // Past the cut as well, so a hash appended after the URL is lost to it.
  const parent = join(root, "p".repeat(130));
  const urls: string[] = [];
  for (const path of [join(parent, "o", "r_x"), join(parent, "o_r", "x")]) {
    await mkdir(path, { recursive: true });
    const git = (...args: string[]) => exec("git", ["-C", path, ...args]);
    await git("init", "-q");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "test");
    await writeFile(join(path, "a.txt"), "a\n");
    await git("add", "a.txt");
    await git("commit", "-q", "-m", "first");
    urls.push(`file://${path}`);
  }
  assert.equal(safeSegment(urls[0]), safeSegment(urls[1]), "the URLs no longer fold — the test proves nothing");
  const [a, b] = await Promise.all(urls.map((u) => prepareForgeTarget(u, { forge: null })));
  assert.notEqual(safeSegment(a.history.cacheKey), safeSegment(b.history.cacheKey));
});
