// SPDX-License-Identifier: GPL-3.0-or-later
//
// One golden case through the judge-free ladder. `test/deterministic.test.ts`
// pins the answers and `scripts/sweep.ts` measures them, over the same wiring.
import { parseClaims } from "../src/claims.ts";
import { pinBumps } from "../src/pins.ts";
import { resolveBumpClaims } from "../src/reconcile.ts";
import { verifyClaims } from "../src/verify.ts";
import type { loadGoldenCases } from "../src/calibrate.ts";
import type { ClaimResult, ReleaseData } from "../src/types.ts";

type GoldenCase = Awaited<ReturnType<typeof loadGoldenCases>>[number];

/** `results` stays empty unless the note line parses to exactly one claim. */
export async function ladderResults(gc: GoldenCase): Promise<{ claims: number; results: ClaimResult[] }> {
  const notes = `## ${gc.section}\n\n- ${gc.claim}\n`;
  const claims = parseClaims(notes);
  if (claims.length !== 1) return { claims: claims.length, results: [] };
  const data: ReleaseData = {
    repoLabel: "eval/fixture",
    baseRef: "v1.0.0",
    headRef: "v1.1.0",
    notes,
    commits: [],
    files: gc.hunks.map((h) => ({
      path: h.path,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: h.hunk,
    })),
    commitFiles: async () => [],
    warnings: [],
  };
  // Same wiring as analyzeRelease: the pin join is part of the ladder, so it
  // has to be measured. Passing an empty map would make both callers say
  // something other than what --judge off does.
  const pins = pinBumps(data.files, { repoLabel: data.repoLabel });
  const bumps = new Map(
    resolveBumpClaims(claims, pins)
      .filter((b) => b.observed)
      .map((b) => [claims[b.claim].id, b]),
  );
  const results = await verifyClaims(data, claims, {
    judgeMode: "off",
    engine: null,
    escalateEngine: null,
    concurrency: 4,
    maxHunks: 6,
    maxEvidenceChars: 20000,
    bumps,
  });
  return { claims: claims.length, results };
}
