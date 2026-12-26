// SPDX-License-Identifier: GPL-3.0-or-later
// The corpus scripts take a directory beside flags that take values. A flag's
// value read as that directory measures the wrong place without saying so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parseSweepArgs } from "../scripts/sweep.ts";
import { tempDir } from "./temp-dir.ts";

const script = (name: string): string =>
  fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

test("mutate-notes reads the directory, not the value of --parallel or --max-commits", async (t) => {
  const dir = await tempDir(t, "args-notes-");
  for (const flag of ["--parallel", "--max-commits"]) {
    const res = spawnSync(process.execPath, [script("mutate-notes.ts"), flag, "8", dir], {
      encoding: "utf8",
    });
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes(`No usable report JSON under ${dir}.`), `${flag}: ${res.stderr}`);
  }
});

test("corpus-clones reads the directory, not the value of --skip", async (t) => {
  const root = await tempDir(t, "args-clones-");
  await mkdir(join(root, "corpus"));
  await writeFile(
    join(root, "corpus/r.json"),
    JSON.stringify({ repoLabel: "o/r", baseRef: "v1", headRef: "v2", metrics: {}, results: [] }),
  );
  const out = execFileSync(
    process.execPath,
    [script("corpus-clones.ts"), "--skip", "o/r", "corpus", "--dry-run"],
    { cwd: root, env: { ...process.env, XDG_CACHE_HOME: join(root, "cache") }, encoding: "utf8" },
  );
  assert.match(out, /^o\/r: 1\/1 missing — SKIPPED/, out);
});

test("sweep reads the directory after --json", () => {
  assert.equal(parseSweepArgs(["--json", "corpus"]).reportsDir, "corpus");
  assert.equal(parseSweepArgs(["--dial", "lexical-bar", "corpus"]).reportsDir, "corpus");
});
