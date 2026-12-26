// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MUTANTS } from "../scripts/mutate.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// `pnpm mutate` runs tests once per guard — about two and a half hours at
// ~600 guards — and exits on the FIRST pattern that no longer matches its
// file. Three had gone stale under refactorings (two of them before this
// test existed, unseen because the nightly runs on the release mirror, which
// lags `main`), and the run died at 16 of 94 having measured nothing about
// the other 78. The staleness is readable in milliseconds; only the killing
// needs the hours.
test("every mutant still points at the code it claims to break", async () => {
  // An empty table would pass as "nothing stale".
  assert.ok(MUTANTS.length > 0, "no mutants to check");

  const sources = new Map<string, string>();
  const stale: string[] = [];
  for (const m of MUTANTS) {
    if (!sources.has(m.file)) sources.set(m.file, await readFile(join(ROOT, m.file), "utf8"));
    const occurrences = sources.get(m.file)!.split(m.find).length - 1;
    // The harness itself demands exactly one: two matches would mutate a
    // second site nobody reasoned about, zero would measure nothing.
    if (occurrences !== 1) stale.push(`${occurrences}× in ${m.file} — "${m.guard}"`);
  }
  assert.deepEqual(stale, [], `stale mutant patterns:\n  ${stale.join("\n  ")}`);
});

test("no mutant is a no-op, and every guard is named once", () => {
  // A find equal to its replace patches nothing, so the suite stays green and
  // the harness reports SURVIVED — a guard that reads as untested forever
  // while nothing is wrong with its test.
  assert.deepEqual(
    MUTANTS.filter((m) => m.find === m.replace).map((m) => m.guard),
    [],
    "mutants that change nothing",
  );
  const seen = new Set<string>();
  const duplicates = MUTANTS.filter((m) => !seen.add(m.guard)).map((m) => m.guard);
  assert.deepEqual(duplicates, [], "two mutants under one guard name — the report cannot tell them apart");
});
