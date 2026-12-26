// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reading a watch home's stored reports: the one loop every corpus script
// starts with. The counting rules live in `corpus-aggregate.ts`, which stays
// free of I/O.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Report } from "../src/types.ts";
import { dedupeReports } from "./corpus-aggregate.ts";

/** Every `.json` under `root`. A directory that cannot be read holds none. */
export async function findReports(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Sorted: dedupeReports keeps the first read of a duplicate, so the winner
    // must not depend on the filesystem's iteration order.
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith(".json")) found.push(p);
    }
  }
  await walk(root);
  return found;
}

export interface Corpus {
  /** JSON files found, usable or not. */
  files: number;
  /** Files that are not a usable report: unparsable or missing a field. */
  unreadable: number;
  reports: Report[];
}

/**
 * The deduplicated reports under `root`. `needsBase` drops those without a
 * `baseRef`, for scripts that rebuild the release range.
 */
export async function loadReports(root: string, { needsBase = false } = {}): Promise<Corpus> {
  const files = await findReports(root);
  const parsed: Report[] = [];
  for (const f of files) {
    try {
      const r = JSON.parse(await readFile(f, "utf8")) as Report;
      if (r?.repoLabel && r.headRef && r.metrics && (!needsBase || r.baseRef)) parsed.push(r);
    } catch {
      /* not a report */
    }
  }
  return { files: files.length, unreadable: files.length - parsed.length, reports: dedupeReports(parsed) };
}
