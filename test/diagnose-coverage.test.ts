// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parseClaims } from "../src/claims.ts";
import { cloneDirFor } from "../src/paths.ts";
import { tempDir } from "./temp-dir.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/diagnose-coverage.ts", import.meta.url));

// A PR merge carries its first-parent diff, so it is the biggest commit of its
// release, and coverage never lists it as uncovered. The diagnosis has to
// leave it out the way the omission mutation does, or it explains a commit the
// harness never hid.
test("diagnose-coverage hides the commit the omission mutation hides, never a merge", async (t) => {
  const root = await tempDir(t, "diagnose-");
  const repo = join(root, "repo");
  await mkdir(repo);
  const env = {
    ...process.env,
    XDG_CACHE_HOME: join(root, "cache"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const commit = async (file: string, lines: number, subject: string) => {
    await writeFile(join(repo, file), Array.from({ length: lines }, (_, i) => `v${i} = ${i}\n`).join(""));
    git("add", file);
    git("commit", "-qm", subject);
  };
  git("init", "-q", "-b", "main");
  await commit("base.py", 1, "base");
  git("tag", "v1");
  git("checkout", "-qb", "feature");
  await commit("big.py", 40, "add the big table (#2)");
  await commit("extra.py", 20, "extend the big table");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "Merge pull request #2 from someone/feature", "feature");
  await commit("small.py", 3, "add the small table (#3)");
  git("tag", "v2");

  const url = "https://example.invalid/o/r";
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME;
  const clone = await cloneDirFor(url);
  if (previous === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previous;
  assert.ok(clone, "no clone directory for the fixture");
  git("clone", "-q", repo, clone);

  const claims = parseClaims("## Changes\n\n* Big table (#2)\n* Small table (#3)\n");
  await mkdir(join(root, "tmp/corpus"), { recursive: true });
  await writeFile(
    join(root, "tmp/corpus/r.json"),
    JSON.stringify({
      repoLabel: "o/r",
      baseRef: "v1",
      headRef: "v2",
      linkBase: url,
      metrics: {},
      results: claims.map((claim) => ({ claim })),
    }),
  );

  const out = execFileSync(process.execPath, [SCRIPT, "o/r@v2"], { cwd: root, env, encoding: "utf8" });
  assert.doesNotMatch(out, /^ {2}Merge pull request/m, out);
  assert.match(out, /^ {2}add the big table \(#2\)$/m, out);
});
