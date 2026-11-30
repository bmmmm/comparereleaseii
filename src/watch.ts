// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { assertRepoSlug, ghApi, pickBaseRelease, type GhRelease } from "./sources/github.ts";
import {
  fetchForgeReleasePage,
  fetchForgeReleases,
  parseRepoUrl,
  type ForgeListing,
} from "./sources/forge.ts";
import { assertCloneUrl } from "./sources/local.ts";
import { resolveEngines, type EngineOptions } from "./judge.ts";
import { judgeCallStats, resetJudgeStats } from "./cache.ts";
import { runNotify, writeJsonAtomic } from "./util.ts";
import { toWatchAtomFeed, toWatchIndexHtml } from "./watch-index.ts";
import {
  analyzeRelease,
  componentLoader,
  loadForgeRelease,
  loadGithubReleaseData,
  prepareForgeTarget,
  type CheckSettings,
  type ForgeTarget,
  type RepoLink,
} from "./check.ts";
import { githubHistory } from "./history.ts";
import { unjudgedClaims } from "./metrics.ts";
import { toMarkdown, exitCode } from "./report.ts";
import { toHtml } from "./html.ts";
import { reportDirOf, reportNavFor, toRepoDetailHtml } from "./watch-detail.ts";
import { safeSegment } from "./paths.ts";
import {
  DEFAULT_HISTORY_LIMIT,
  BASELINE_MIN_CHECKS,
  FINDING_KINDS,
  MAX_AUTHOR_LEDGER,
  MAX_CHECK_ATTEMPTS,
  MAX_PROMISE_LEDGER,
  RULE_ENV_PREFIX,
  RULE_SURFACE_LAYERS,
  alertDecision,
  baselineLevel,
  capLedger,
  carriedFromLedger,
  countSkipped,
  eligibleRelease,
  entryKey,
  evaluateRules,
  markRepeatedRuleHits,
  newRuleHits,
  pickBackfillReleases,
  pickNewReleases,
  recordCheckFailure,
  recordChecked,
  recordSkip,
  releaseWebUrl,
  updateAuthorLedger,
  worstExit,
  type CheckedRelease,
  type ReleaseInfo,
  type RepoState,
  type WatchConfig,
  type WatchRepoConfig,
  type WatchRule,
  type WatchState,
  type WatchedEntry,
} from "./watch-state.ts";

import { acquireStateLock } from "./watch-lock.ts";

import type { PromiseCheck, Report } from "./types.ts";
import type { CarriedPromise } from "./promises.ts";


function defaultStatePath(): string {
  const stateHome =
    process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateHome, "comparereleaseii", "watch-state.json");
}

async function loadState(path: string): Promise<WatchState> {
  try {
    const state = JSON.parse(await readFile(path, "utf8")) as WatchState;
    if (state.version !== 1 || typeof state.repos !== "object") {
      throw new Error("unrecognized shape");
    }
    return state;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `State file ${path} is unreadable (${(err as Error).message}) — delete it to start fresh or pass --state <file>.`,
      );
    }
    return { version: 1, repos: {} };
  }
}

const saveState = (path: string, state: WatchState): Promise<void> =>
  writeJsonAtomic(path, state);

export function sanitizeTag(tag: string): string {
  const base = tag.replace(/[^\w.@-]+/g, "_");
  // "index" is the one basename the dashboard owns inside every report
  // directory — the history page. A release tagged `index` would have its
  // report overwritten by that page on the next write, taking the evidence
  // with it; the tag is attacker-chosen, the filename must not be. APFS
  // and NTFS are case-insensitive, so INDEX collides just the same.
  return /^index$/i.test(base) ? `${base}_` : base;
}

export function validateWatchConfig(config: WatchConfig): void {
  if (!Array.isArray(config.repos) || !config.repos.length) {
    throw new Error('Watch config needs a non-empty "repos" array — see docs/watchdog.md.');
  }
  // A repository name in defaults would merge into EVERY entry — the
  // per-entry validation below could then never see a clean entry again,
  // and `{...defaults, ...entry}` would silently give repo-entries a
  // repoUrl too (two different state keys for one entry).
  if (config.defaults?.repo || config.defaults?.repoUrl) {
    throw new Error(
      'Watch config: "defaults" cannot name a repository — "repo"/"repoUrl" belong on the entries.',
    );
  }
  if (
    config.historyLimit !== undefined &&
    (!Number.isInteger(config.historyLimit) || config.historyLimit < BASELINE_MIN_CHECKS)
  ) {
    throw new Error(
      `Watch config: "historyLimit" must be an integer ≥ ${BASELINE_MIN_CHECKS} (got ${JSON.stringify(config.historyLimit)}).`,
    );
  }
  for (const r of config.repos) {
    if (r.repo && r.repoUrl) {
      throw new Error(
        `Watch config: "repo" and "repoUrl" name the same thing — pass one per entry (got both for ${JSON.stringify(r.repo)}).`,
      );
    }
    if (r.repoUrl) {
      assertCloneUrl(r.repoUrl);
      if (!parseRepoUrl(r.repoUrl)) {
        throw new Error(
          `Watch config: cannot read owner/repo from "repoUrl": ${JSON.stringify(r.repoUrl)} — ` +
            "use the forge's https URL (https://forge.example.com/owner/repo) or the " +
            "git@host:owner/repo form; an ssh:// clone URL carries no web origin for the release API.",
        );
      }
    } else if (!r.repo?.includes("/")) {
      throw new Error(
        `Watch config: every repos[] entry needs "repo": "owner/name" (GitHub) or "repoUrl": "https://forge.example.com/owner/repo" (got ${JSON.stringify(r.repo)}).`,
      );
    }
  }
  // Fail on a broken tagPattern here, once — the pickers compile it on
  // every poll and would otherwise throw mid-run on every single release.
  // Anything that is not a string (or the explicit null opt-out) would
  // stringify into a regex that silently matches nothing, forever.
  const perEntry = (field: "tagPattern" | "minCoverage") =>
    [
      ["defaults", config.defaults?.[field]] as const,
      ...config.repos.map((r) => [r.repo ?? r.repoUrl ?? "?", r[field]] as const),
    ].filter(([, v]) => v !== undefined);
  for (const [where, pattern] of perEntry("tagPattern")) {
    if (pattern === null) continue; // an entry switching a defaults pattern off
    if (typeof pattern !== "string") {
      throw new Error(
        `Watch config: "tagPattern" (${where}) must be a string or null (got ${JSON.stringify(pattern)}).`,
      );
    }
    try {
      new RegExp(pattern);
    } catch (err) {
      throw new Error(
        `Watch config: "tagPattern" ${JSON.stringify(pattern)} (${where}) is not a valid regular expression — ${(err as Error).message}`,
      );
    }
  }
  // The CLI rejects --min-coverage outside 0–100; the config file must not
  // be the back door that accepts it.
  for (const [where, min] of perEntry("minCoverage")) {
    if (typeof min !== "number" || !Number.isInteger(min) || min < 0 || min > 100) {
      throw new Error(
        `Watch config: "minCoverage" (${where}) must be an integer 0–100 (got ${JSON.stringify(min)}).`,
      );
    }
  }
  validateWatchRules(config);
}

/**
 * Rules decide what alerts, and every bad shape here fails the same way: the
 * subscription is silently off. A layer this build does not know, a rule
 * that names nothing, two rules under one name — none of them throws at
 * check time, they just never fire, and an operator reading a quiet
 * dashboard concludes the area did not move. So the config is rejected.
 */
function validateWatchRules(config: WatchConfig): void {
  const lists: Array<readonly [string, WatchRule[] | undefined]> = [
    ["defaults", config.defaults?.rules],
    ...config.repos.map((r) => [r.repo ?? r.repoUrl ?? "?", r.rules] as const),
  ];
  const layers = [...RULE_SURFACE_LAYERS, `${RULE_ENV_PREFIX}NAME`].join(", ");
  for (const [where, rules] of lists) {
    if (rules === undefined) continue;
    if (!Array.isArray(rules)) {
      throw new Error(`Watch config: "rules" (${where}) must be an array of rule objects.`);
    }
    const seen = new Set<string>();
    for (const rule of rules) {
      const name = rule?.name;
      if (typeof name !== "string" || !name.trim()) {
        throw new Error(
          `Watch config: every "rules" entry (${where}) needs a non-empty "name" — the alert says which rule fired.`,
        );
      }
      if (seen.has(name)) {
        throw new Error(
          `Watch config: duplicate rule name ${JSON.stringify(name)} (${where}) — a hit is reported under its name, so names must be unique within the list.`,
        );
      }
      seen.add(name);
      const paths = rule.paths ?? [];
      const surface = rule.surface ?? [];
      const kinds = rule.findingKinds ?? [];
      if (!paths.length && !surface.length && !kinds.length) {
        throw new Error(
          `Watch config: rule ${JSON.stringify(name)} (${where}) subscribes to nothing — give it "paths" (directory globs), "surface" (${layers}) or "findingKinds" (${FINDING_KINDS.join(", ")}).`,
        );
      }
      for (const p of paths) {
        if (typeof p !== "string" || !p.trim()) {
          throw new Error(
            `Watch config: rule ${JSON.stringify(name)} (${where}) has an empty "paths" entry — a path glob is a directory anchor like "src/auth" or "**/migrations".`,
          );
        }
      }
      for (const layer of surface) {
        const named =
          typeof layer === "string" &&
          (RULE_SURFACE_LAYERS.includes(layer as (typeof RULE_SURFACE_LAYERS)[number]) ||
            (layer.startsWith(RULE_ENV_PREFIX) && layer.length > RULE_ENV_PREFIX.length));
        if (!named) {
          throw new Error(
            `Watch config: rule ${JSON.stringify(name)} (${where}) names an unknown surface layer ${JSON.stringify(layer)} — known layers are ${layers}.`,
          );
        }
      }
      for (const kind of kinds) {
        if (!FINDING_KINDS.includes(kind)) {
          throw new Error(
            `Watch config: rule ${JSON.stringify(name)} (${where}) names an unknown finding kind ${JSON.stringify(kind)} — known kinds are ${FINDING_KINDS.join(", ")}.`,
          );
        }
      }
    }
  }
}

/** CLI overrides resolve against the working directory, config-file paths
 * against the config file's own directory (stable under cron). */
function resolveWatchPaths(
  config: WatchConfig,
  opts: { configPath: string; stateFile?: string; reportsDir?: string },
): { configDir: string; reportsDir: string; statePath: string } {
  const configDir = dirname(resolve(opts.configPath));
  const reportsDir = opts.reportsDir
    ? resolve(opts.reportsDir)
    : resolve(configDir, config.reportsDir ?? "reports");
  const statePath = opts.stateFile
    ? resolve(opts.stateFile)
    : config.stateFile
      ? resolve(configDir, config.stateFile)
      : defaultStatePath();
  return { configDir, reportsDir, statePath };
}

/** The configured watchlist as the renderers see it. The rules ride along
 * because they are config, not state: a rule that has never fired exists
 * nowhere in the state file, and its silence is what the history page is
 * supposed to report. Exported so that inheritance — an entry's list
 * REPLACES the defaults' — is testable where it happens. */
export function configuredEntries(config: WatchConfig): WatchedEntry[] {
  return config.repos.map((entry) => {
    const rc: WatchRepoConfig = { ...config.defaults, ...entry };
    const rules = rc.rules?.length ? { rules: rc.rules } : {};
    if (rc.repoUrl) {
      const parsed = parseRepoUrl(rc.repoUrl);
      return {
        key: entryKey(rc),
        repo: parsed ? `${parsed.owner}/${parsed.repo}` : rc.repoUrl,
        ...(parsed ? { url: `${parsed.origin}/${parsed.owner}/${parsed.repo}` } : {}),
        ...rules,
      };
    }
    return { key: entryKey(rc), repo: rc.repo!, ...rules };
  });
}

type EngineResolver = (eo: EngineOptions) => ReturnType<typeof resolveEngines>;

function makeEngineResolver(): EngineResolver {
  const engineCache = new Map<string, ReturnType<typeof resolveEngines>>();
  return (eo: EngineOptions) => {
    const key = JSON.stringify(eo);
    let p = engineCache.get(key);
    if (!p) {
      p = resolveEngines(eo);
      engineCache.set(key, p);
    }
    return p;
  };
}

/** Regenerated after every check, not just at the end — a long run over
 * many repos should have a live dashboard, not a blank page. The per-repo
 * history pages ride along: they render from the same state, so
 * regenerating them here is what keeps every page's numbers in step. */
async function writeIndexFiles(
  reportsDir: string,
  state: WatchState,
  configured: WatchedEntry[],
  clock: () => Date = () => new Date(),
): Promise<void> {
  await mkdir(reportsDir, { recursive: true });
  const now = clock().toISOString();
  await writeFile(join(reportsDir, "index.html"), toWatchIndexHtml(state, now, configured));
  await writeFile(join(reportsDir, "feed.xml"), toWatchAtomFeed(state, now, configured));
  for (const e of configured) {
    const rs = state.repos[e.key];
    if (!rs?.latest) continue;
    // Same derivation as the index's history link — the page must land
    // where the link points, whatever layout the state was written under.
    const dir = join(reportsDir, reportDirOf(rs, e.key));
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "index.html"),
      toRepoDetailHtml(e, rs, baselineLevel(rs.history), now),
    );
  }
}

/** Cap and persist the promise ledger after a check — announced, never silent. */
function storePromiseLedger(
  key: string,
  repoState: RepoState,
  promises: PromiseCheck[] | undefined,
): void {
  if (!promises?.length && !repoState.promises?.length) return;
  const ledger = promises ?? [];
  if (ledger.length > MAX_PROMISE_LEDGER) {
    console.error(
      `${key}: promise ledger capped at ${MAX_PROMISE_LEDGER} entries ` +
        `(${ledger.length} tracked) — dropping the oldest carried promises.`,
    );
  }
  repoState.promises = capLedger(ledger);
}

export interface CheckOutcome {
  checked: CheckedRelease;
  /** The full promise ledger this check produced — the caller decides
   * whether it becomes the state's (backfill only stores the thread that
   * reached the present). */
  promises: PromiseCheck[] | undefined;
  ec: number;
  flagged: boolean;
  drifted: boolean;
  /** Consecutive checks judged without a judge, this one included — 0 when
   * the judge answered. Reported by the run, not stored: the record keeps the
   * per-check fact, the streak is a rule over it. */
  softeningStreak: number;
  jsonPath: string;
}

/**
 * A watched repo's own config, translated into the settings one check runs
 * under. Every `??` here is a watch default standing in for a CLI flag's —
 * they are the same decisions the CLI makes, made from a config file instead.
 */
async function settingsFor(
  rc: WatchRepoConfig,
  args: { engines: EngineResolver; cache: boolean; carried: CarriedPromise[]; target?: ForgeTarget },
): Promise<CheckSettings> {
  const { engine, escalate } = await args.engines({
    judgeMode: rc.judge ?? "auto",
    engine: rc.engine ?? "claude-cli",
    model: rc.model,
    openaiUrl: rc.openaiUrl,
    escalate: rc.escalate ?? "auto",
    escalateModel: rc.escalateModel,
    cache: args.cache,
  });
  return {
    judgeMode: rc.judge ?? "auto",
    engine,
    escalateEngine: escalate,
    concurrency: rc.concurrency ?? 4,
    reverse: true,
    baseline: rc.baseline ?? 5,
    history: args.target ? args.target.history : githubHistory(rc.repo!),
    tagPattern: rc.tagPattern,
    // Promises older than the base release live only here: the caller
    // carries every still-open one until a later diff resolves it — or
    // until it ages out as stale (checkPromises counts the carries).
    carriedPromises: args.carried,
    components: rc.components,
    expand: rc.expand === false ? undefined : componentLoader,
    findings: rc.findings,
    audience: rc.audience,
  };
}

/**
 * The three report files for one checked release. Returns the paths the state
 * and the alert refer to afterwards.
 *
 * The tag goes through a sanitizer and the key did not — a config with
 * `label: "../.."` wrote outside the reports directory.
 */
export async function writeReportFiles(args: {
  report: Report;
  key: string;
  tag: string;
  reportsDir: string;
  repoState: RepoState;
}): Promise<{ dirKey: string; base: string; jsonPath: string }> {
  const dirKey = safeSegment(args.key);
  const dir = join(args.reportsDir, dirKey);
  await mkdir(dir, { recursive: true });
  const base = sanitizeTag(args.tag);
  const jsonPath = join(dir, `${base}.json`);
  await writeFile(jsonPath, JSON.stringify(args.report, null, 2));
  await writeFile(join(dir, `${base}.md`), toMarkdown(args.report));
  await writeFile(
    join(dir, `${base}.html`),
    toHtml(args.report, reportNavFor(args.reportsDir, dir, args.repoState, args.key)),
  );
  return { dirKey, base, jsonPath };
}

/**
 * The network load and pipeline pass for one release: which loader runs
 * depends on whether the entry is a forge clone or a GitHub repo, and both
 * feed the same `analyzeRelease`. Pulled out of `checkAndRecord` on its own
 * so a test can swap it for a fabricated `{ report, link }` — the assembly
 * below, `checkAndRecord`'s own job, does not care where the report came
 * from.
 */
async function loadAndAnalyzeRelease(args: {
  rc: WatchRepoConfig;
  rel: ReleaseInfo;
  target: ForgeTarget | undefined;
  base?: string;
  notesFile?: string;
  settings: CheckSettings;
}): Promise<{ report: Report; link: RepoLink | null }> {
  const { rc, rel, target, base, notesFile, settings } = args;
  let data;
  let context;
  let link: RepoLink | null;
  if (target) {
    ({ data, context } = await loadForgeRelease(target, {
      head: rel.tag,
      base,
      notesFile,
      tagPattern: settings.tagPattern,
    }));
    link = target.link;
  } else {
    ({ data, context } = await loadGithubReleaseData(rc.repo!, {
      tag: rel.tag,
      base,
      notesFile,
      tagPattern: settings.tagPattern,
    }));
    link = { base: `https://github.com/${rc.repo}`, style: "github" };
  }
  const report = await analyzeRelease(data, context, link, settings);
  return { report, link };
}

/**
 * Check one release and fold the result into the repo's state — the one
 * code path both the watch loop and backfill run. Report files land in the
 * reports directory; state persistence and the index rewrite stay with the
 * caller (they decide when to flush).
 */
export async function checkAndRecord(args: {
  key: string;
  rc: WatchRepoConfig;
  rel: ReleaseInfo;
  repoState: RepoState;
  target: ForgeTarget | undefined;
  /** Explicit base for GitHub entries — backfill picks it from its deep
   * listing, since the loader's own list only reaches the newest 100. */
  base?: string;
  carried: CarriedPromise[];
  configDir: string;
  reportsDir: string;
  engines: EngineResolver;
  cache: boolean;
  historyLimit: number;
  /** Marks the CheckedRelease as a backfill result (recorded, never alerted). */
  backfilled?: boolean;
  /**
   * Test seam: replaces the network load and pipeline pass with a fabricated
   * `{ report, link }`. Every production caller leaves this undefined, which
   * falls back to `loadAndAnalyzeRelease` — so nothing here changes what a
   * real run does. Exists so the assembly below can be driven with no
   * network, no `gh`/git subprocess and no judge; see test/watch.test.ts.
   */
  loadAndAnalyze?: typeof loadAndAnalyzeRelease;
  /** The run's clock — one time source for a whole run. */
  now?: () => Date;
}): Promise<CheckOutcome> {
  const { key, rc, rel, repoState, target } = args;
  const settings = await settingsFor(rc, {
    engines: args.engines,
    cache: args.cache,
    carried: args.carried,
    target,
  });
  const notesFile = rc.notesFile ? resolve(args.configDir, rc.notesFile) : undefined;
  const { report, link } = await (args.loadAndAnalyze ?? loadAndAnalyzeRelease)({
    rc,
    rel,
    target,
    base: args.base,
    notesFile,
    settings,
  });
  // A labeled entry is not the repo's own release (e.g. a fabricated
  // negative control, or draft notes) — say so in the report header
  // instead of pinning the result on the innocent upstream repo.
  if (rc.label) report.repoLabel = `${rc.repo ?? target?.slug ?? rc.repoUrl} (${rc.label})`;

  const { dirKey, base, jsonPath } = await writeReportFiles({
    report,
    key,
    tag: rel.tag,
    reportsDir: args.reportsDir,
    repoState,
  });

  // Watch default is lenient: honest releases often carry unprovable
  // claims (private advisories) — alerting on every one is fatigue.
  // Critical flags and the score threshold still catch attack shapes.
  const ec = exitCode(report, rc.failOn ?? "contradicted", rc.minCoverage);
  const critical = report.metrics.flags.filter((f) => f.severity === "critical").length;
  // The repo's level comes from the checks BEFORE this release — in release
  // order, not check order: a backfilled past release must be measured
  // against its own past, not against checks of releases that came after it.
  // Including the current score would let a slow slide redefine "normal".
  const past = repoState.history.filter(
    (h) => (h.publishedAt ?? h.checkedAt) < (rel.publishedAt ?? "￿"),
  );
  const checkedAt = (args.now ?? (() => new Date()))().toISOString();
  const unjudged = unjudgedClaims(report.results);
  // Evaluated for every check, backfilled ones included — the record says
  // what moved. Whether that record NOTIFIES is the run loop's business,
  // and backfill never notifies.
  const predecessor = past.filter(
    (h) => h.tag !== rel.tag && (h.publishedAt ?? h.checkedAt) < (rel.publishedAt ?? checkedAt),
  ).reduce<CheckedRelease | undefined>(
    (latest, h) => !latest || (h.publishedAt ?? h.checkedAt) > (latest.publishedAt ?? latest.checkedAt)
      ? h : latest,
    undefined,
  );
  const ruleHits = rc.rules?.length
    ? markRepeatedRuleHits(evaluateRules(rc.rules, {
        files: report.metrics.files.map((f) => f.path),
        surface: report.surface,
        findings: report.findings?.findings,
      }), predecessor?.ruleHits)
    : undefined;
  const { flagged, drifted, softeningStreak, scoreLevel } = alertDecision({
    score: report.metrics.scores.overall,
    exitCode: ec,
    criticalFlags: critical,
    notifyBelow: rc.notifyBelow,
    past,
    runs: [...repoState.history, { checkedAt, unjudged }],
    ruleHits,
  });
  const verdicts = {
    verified: report.results.filter((r) => r.verdict === "verified").length,
    partial: report.results.filter((r) => r.verdict === "partial").length,
    noEvidence: report.results.filter((r) => r.verdict === "no-evidence").length,
    contradicted: report.results.filter((r) => r.verdict === "contradicted").length,
  };
  const releaseUrl = releaseWebUrl(link, rel.tag);
  // The ledger update precedes the CheckedRelease so "new" means "new
  // to everything this watcher has seen", not "new to this run".
  const authorUpdate = updateAuthorLedger(repoState.authors, report.authors, rel.tag);
  if (authorUpdate.dropped > 0) {
    repoState.authorsEvicted = true;
    console.error(
      `${key}: author ledger capped at ${MAX_AUTHOR_LEDGER} identities ` +
        `(${authorUpdate.dropped} least-active dropped — later "new author" counts may overcount).`,
    );
  }
  repoState.authors = authorUpdate.ledger;
  const totalCommits = (report.authors ?? []).reduce((s, a) => s + a.commits, 0);
  const checkedRelease: CheckedRelease = {
    tag: rel.tag,
    publishedAt: rel.publishedAt,
    checkedAt,
    score: report.metrics.scores.overall,
    scoreLabel: report.metrics.scores.label,
    components: {
      correctness: report.metrics.scores.correctness,
      completeness: report.metrics.scores.completeness,
      risk: report.metrics.scores.risk,
    },
    ...(report.scoringGeneration !== undefined
      ? { scoringGeneration: report.scoringGeneration }
      : {}),
    exitCode: ec,
    criticalFlags: critical,
    flagCount: report.metrics.flags.length,
    flagged,
    ...(report.warnings.length ? { warnings: report.warnings } : {}),
    ...(report.promises?.some((p) => p.status === "broken")
      ? { brokenPromises: report.promises.filter((p) => p.status === "broken").length }
      : {}),
    engine: report.engine,
    ...(unjudged ? { unjudged } : {}),
    verdicts,
    ...(report.authors?.length
      ? {
          authors: {
            total: report.authors.length,
            new: authorUpdate.newAuthors,
            top1Share:
              Math.round(((report.authors[0]?.commits ?? 0) / (totalCommits || 1)) * 100) / 100,
            ...(report.authors[0] ? { top1Name: report.authors[0].name } : {}),
          },
        }
      : {}),
    unverifiable: report.metrics.unverifiable?.kind,
    scoreLevel,
    ...(ruleHits ? { ruleHits } : {}),
    report: `${dirKey}/${base}.html`,
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(args.backfilled ? { backfilled: true } : {}),
  };
  recordChecked(repoState, checkedRelease, args.historyLimit);
  return { checked: checkedRelease, promises: report.promises, ec, flagged, drifted, softeningStreak, jsonPath };
}

interface RunWatchOptions {
  configPath: string;
  notify?: string;
  stateFile?: string;
  reportsDir?: string;
  cache: boolean;
  /** Injectable clock; defaults to the wall clock. */
  now?: () => Date;
}

/**
 * A run owns its state file from the first read to the last write. Skipping
 * is the right answer to a lock someone else holds: the hourly job comes
 * around again, and a queue of runs stacking up behind a long backfill would
 * each finish against a state that moved under them.
 */
export async function runWatch(config: WatchConfig, opts: RunWatchOptions): Promise<number> {
  validateWatchConfig(config);
  const { statePath } = resolveWatchPaths(config, opts);
  const lock = await acquireStateLock(statePath);
  if (!lock.ok) {
    console.error(`watch: ${lock.message}`);
    return 0;
  }
  try {
    return await watchLocked(config, opts);
  } finally {
    await lock.release();
  }
}

/**
 * The poll: one release listing per repo, from whichever API the entry names.
 * It stays one call either way — a repoUrl entry's clone happens only once a
 * new release is actually there to check. The forge listing rides along
 * because preparing that clone can reuse it.
 *
 * Throws with a message naming the repo's own problem; the caller decides what
 * a repo that cannot be polled does to the run.
 */
async function listRepoReleases(
  rc: WatchRepoConfig,
): Promise<{ releases: ReleaseInfo[]; forge: ForgeListing | null }> {
  if (rc.repoUrl) {
    const forge = await fetchForgeReleases(parseRepoUrl(rc.repoUrl)!);
    if (!forge) {
      throw new Error(
        `no Forgejo/Gitea or GitLab release API answered for ${rc.repoUrl} — watch polls the ` +
          "release list, so it needs one. A private repo needs FORGEJO_TOKEN/GITEA_TOKEN or " +
          `GITLAB_TOKEN exported; a host without the API can still be checked one-off with --repo-url.`,
      );
    }
    return {
      forge,
      releases: forge.releases.map((r) => ({
        tag: r.tag_name,
        publishedAt: r.published_at ?? null,
        prerelease: r.prerelease,
        draft: r.draft,
      })),
    };
  }
  const raw = await ghApi<
    Array<{ tag_name: string; published_at: string | null; prerelease: boolean; draft: boolean }>
  >(`repos/${assertRepoSlug(rc.repo!)}/releases?per_page=30`);
  return {
    forge: null,
    releases: raw.map((r) => ({
      tag: r.tag_name,
      publishedAt: r.published_at,
      prerelease: r.prerelease,
      draft: r.draft,
    })),
  };
}

/**
 * The warning for a tagPattern that matches none of the repo's releases, or
 * null when the pattern is doing its job. A typo'd pattern looks exactly like
 * a quiet repo — nothing matches, nothing is new — and both watch and backfill
 * have to tell the two apart the same way, or one of them lies.
 */
function deadTagPatternWarning(
  key: string,
  rc: WatchRepoConfig,
  releases: ReleaseInfo[],
): string | null {
  const matchesNothing =
    rc.tagPattern != null &&
    releases.length > 0 &&
    !releases.some((r) =>
      eligibleRelease(r, { includePrerelease: rc.includePrerelease, tagPattern: rc.tagPattern }),
    );
  return matchesNothing
    ? `${key}: no release tag matches tagPattern ${JSON.stringify(rc.tagPattern)} — check the pattern against the repo's tags`
    : null;
}

/**
 * The warning for a release listing that came back empty although this repo's
 * state has already seen a release, or null when the empty list is believable.
 * A repository cannot go from released to never-released, so this answer is
 * the API failing to load the list (GitHub's REST release list did exactly
 * that on 2026-08-17, for every repository, while the rest of the API
 * answered) — and not answering must never look better than answering. The
 * caller counts it like a failed listing and leaves the poll cursor
 * untouched; only a repo with no recorded history keeps reading an empty
 * list as a legitimate "never released".
 */
export function emptyListingWarning(
  key: string,
  releases: ReleaseInfo[],
  repoState: RepoState,
): string | null {
  // `failing`/`skipped` count as "seen": both exist only for a release that
  // was on a listing once, even when no check ever succeeded.
  const seenRelease =
    repoState.lastTag !== null ||
    repoState.lastPublishedAt !== null ||
    repoState.history.length > 0 ||
    repoState.failing !== undefined ||
    (repoState.skipped?.length ?? 0) > 0;
  if (releases.length > 0 || !seenRelease) return null;
  return (
    `${key}: the release list came back empty, but ${repoState.lastTag ?? "a release"} has been ` +
    `seen here before — a repository cannot go from released to never-released. Counting this ` +
    `as a load failure; the state stays put and the next run retries.`
  );
}

/** What to print for a watched repo with nothing new. */
export function nothingNewMessage(
  key: string,
  rc: WatchRepoConfig,
  releases: ReleaseInfo[],
  lastTag: string | null,
): string {
  return (
    deadTagPatternWarning(key, rc, releases) ?? `${key}: up to date (${lastTag ?? "no releases"})`
  );
}

async function watchLocked(config: WatchConfig, opts: RunWatchOptions): Promise<number> {
  const clock = opts.now ?? (() => new Date());
  const startedAt = clock();
  console.error(`watch: run started ${startedAt.toISOString()}`);
  resetJudgeStats();
  const { configDir, reportsDir, statePath } = resolveWatchPaths(config, opts);
  const notifyCmd = opts.notify ?? config.notify;
  const historyLimit = config.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  const state = await loadState(statePath);
  const engines = makeEngineResolver();

  const codes: number[] = [];
  let checked = 0;
  let flaggedTotal = 0;

  const configured = configuredEntries(config);
  const writeIndex = () => writeIndexFiles(reportsDir, state, configured, clock);

  for (const entry of config.repos) {
    const rc: WatchRepoConfig = { ...config.defaults, ...entry };
    const key = entryKey(rc);
    const repoState: RepoState = state.repos[key] ?? {
      lastPublishedAt: null,
      lastTag: null,
      history: [],
    };
    let releases: ReleaseInfo[];
    let forge: ForgeListing | null;
    try {
      ({ releases, forge } = await listRepoReleases(rc));
    } catch (err) {
      console.error(`${key}: listing releases failed — ${(err as Error).message}`);
      codes.push(2);
      continue;
    }
    const emptyWarning = emptyListingWarning(key, releases, repoState);
    if (emptyWarning) {
      console.error(emptyWarning);
      codes.push(2);
      continue;
    }
    const cap = config.maxPerRun ?? 3;
    const fresh = pickNewReleases(releases, repoState.lastPublishedAt, {
      includePrerelease: rc.includePrerelease,
      tagPattern: rc.tagPattern,
      cap,
    });
    if (!fresh.length) {
      console.error(nothingNewMessage(key, rc, releases, repoState.lastTag));
      state.repos[key] = repoState;
      continue;
    }
    const skipped = countSkipped(releases, repoState.lastPublishedAt, {
      includePrerelease: rc.includePrerelease,
      tagPattern: rc.tagPattern,
      cap,
    });
    if (skipped > 0) {
      console.error(
        `${key}: ${skipped} older new release(s) skipped (maxPerRun ${cap} — raise it to backfill).`,
      );
    }

    let target: ForgeTarget | undefined;
    for (const rel of fresh) {
      console.error(`${key}: checking ${rel.tag}… (${isoSeconds(clock())})`);
      try {
        // The clone is per repo, not per release — the first fresh release
        // pays it, later ones in the same batch reuse it.
        if (rc.repoUrl && !target) target = await prepareForgeTarget(rc.repoUrl, { forge });
        const outcome = await checkAndRecord({
          now: clock,
          key,
          rc,
          rel,
          repoState,
          target,
          carried: carriedFromLedger(repoState.promises),
          configDir,
          reportsDir,
          engines,
          cache: opts.cache,
          historyLimit,
        });
        // The ledger is replaced wholesale: carried promises were all
        // re-checked this run, resolved ones keep their final status here and
        // only still-open entries ride along to the next release. The cap
        // bounds it — the dedupe key is normalized text, so notes that reword
        // a promise every release would otherwise multiply entries without
        // limit. Report order puts this release's own promises first, so the
        // oldest carried entries (nearest to stale anyway) are what drops.
        storePromiseLedger(key, repoState, outcome.promises);
        state.repos[key] = repoState;
        codes.push(outcome.ec);
        checked++;
        const freshHits = newRuleHits(outcome.checked.ruleHits);
        console.error(
          `${key}: ${rel.tag} → score ${outcome.checked.score} (${outcome.checked.scoreLabel})` +
            (outcome.flagged ? " — FLAGGED" : "") +
            (outcome.drifted ? " (this repo's own level has been sliding)" : "") +
            (outcome.softeningStreak
              ? ` (${outcome.softeningStreak} checks in a row fell back to the deterministic reading — the judge has not been answering, and that fallback is the milder one; these scores read better than the evidence supports)`
              : "") +
            (freshHits.length
              ? ` (rules moved: ${freshHits
                  .map((h) => `${h.rule}${h.judgeBased ? " — from findings, i.e. judge output" : ""}`)
                  .join(", ")})`
              : ""),
        );
        if (outcome.flagged) {
          flaggedTotal++;
          if (notifyCmd) await runNotify(notifyCmd, outcome.jsonPath);
          else if (flaggedTotal === 1) {
            console.error(
              "watch: warning: flagged releases found, but no notify command is configured — " +
                "set notify in the watch config or pass --notify to deliver alerts.",
            );
          }
        }
        // Persist after every successful check so a crash never re-alerts.
        await saveState(statePath, state);
        await writeIndex();
      } catch (err) {
        const msg = (err as Error).message;
        codes.push(2);
        const move = recordCheckFailure(repoState, rel, msg, clock().toISOString());
        state.repos[key] = repoState;
        if (move === "retry") {
          console.error(
            `${key}: checking ${rel.tag} failed (attempt ${repoState.failing!.attempts}/${MAX_CHECK_ATTEMPTS}) — ${msg}`,
          );
          break; // transient until proven otherwise; state stays put, retried next run
        }
        console.error(
          `${key}: giving up on ${rel.tag} after ${MAX_CHECK_ATTEMPTS} failed runs — ${msg}. ` +
            `Skipping past it so newer releases get checked; it stays listed as unchecked on the history page.`,
        );
        await saveState(statePath, state);
        await writeIndex();
        continue; // newer releases in this batch still get their check
      }
    }
  }

  await writeIndex();
  await saveState(statePath, state);
  const exit = worstExit(codes);
  console.error(
    `watch: ${config.repos.length} repos · ${checked} new release(s) checked · ${flaggedTotal} flagged · ${judgeBalance()}index ${join(reportsDir, "index.html")} · exit ${exit}${finishedSuffix(startedAt, clock())}`,
  );
  return exit;
}

/** Whole-second UTC stamp for the per-release log line. */
const isoSeconds = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Summary-line tail: when the run ended and how long it took, in seconds. */
function finishedSuffix(started: Date, finished: Date): string {
  const secs = Math.max(0, Math.round((finished.getTime() - started.getTime()) / 1000));
  return ` · finished ${finished.toISOString()} · ${secs}s`;
}

/** The run's judge bill, for the summary line — the cost question every
 * long run gets asked. Empty when no judge ran (deterministic-only). */
function judgeBalance(): string {
  const { fresh, cached } = judgeCallStats();
  return fresh || cached ? `judge calls: ${fresh} fresh · ${cached} from cache · ` : "";
}

/** One listing page — GitHub and the forges both speak 100 per page. */
const LISTING_PAGE = 100;
/** Hard bound on the deep listing: 2000 releases is far beyond any scope a
 * backfill can afford to judge; announced when it bites, never silent. */
const MAX_LISTING_PAGES = 20;

/**
 * The deep release listing backfill selects from — paginated until the
 * scope is covered plus one older release (the base pick needs the
 * predecessor of the oldest release in scope). The watch poll's single
 * newest-30 page is exactly what backfill exists to see past.
 */
async function listReleasesDeep(
  rc: WatchRepoConfig,
  scope: {
    releases?: number;
    since?: string;
    includePrerelease?: boolean;
    tagPattern?: string | null;
  },
): Promise<{ releases: ReleaseInfo[]; gh: GhRelease[] | null; forge: ForgeListing | null }> {
  // Pattern-filtered tags must not count toward "scope covered" — a repo
  // whose newest page is all nightlies would otherwise stop paging before
  // reaching the releases the pattern actually asks for.
  const eligibleCount = (rels: ReleaseInfo[]) => rels.filter((r) => eligibleRelease(r, scope));
  // More pages are needed while the scope is not covered: for --releases N
  // until N+1 eligible ones are loaded, for --since until one eligible
  // release predates the date (then everything since it is on the list).
  const needMore = (rels: ReleaseInfo[]): boolean => {
    const eligible = eligibleCount(rels);
    if (scope.since !== undefined) return !eligible.some((r) => r.publishedAt! < scope.since!);
    return eligible.length <= (scope.releases ?? 0);
  };
  const toInfo = (r: GhRelease): ReleaseInfo => ({
    tag: r.tag_name,
    publishedAt: r.published_at ?? null,
    prerelease: r.prerelease,
    draft: r.draft,
  });

  if (rc.repoUrl) {
    const target = parseRepoUrl(rc.repoUrl)!;
    const first = await fetchForgeReleases(target, { limit: LISTING_PAGE });
    if (!first) {
      throw new Error(
        `no Forgejo/Gitea or GitLab release API answered for ${rc.repoUrl} — backfill lists past ` +
          "releases over that API. A private repo needs FORGEJO_TOKEN/GITEA_TOKEN or GITLAB_TOKEN exported.",
      );
    }
    const all = [...first.releases];
    let page = 1;
    while (
      all.length === page * LISTING_PAGE &&
      needMore(all.map(toInfo)) &&
      page < MAX_LISTING_PAGES
    ) {
      page++;
      const next = await fetchForgeReleasePage(target, first.kind, {
        limit: LISTING_PAGE,
        page,
      });
      if (!next?.length) break;
      all.push(...next);
    }
    if (page >= MAX_LISTING_PAGES && needMore(all.map(toInfo))) {
      console.error(
        `${rc.repoUrl}: release listing stopped at ${all.length} releases (${MAX_LISTING_PAGES} pages) — the scope may not be fully covered.`,
      );
    }
    return { releases: all.map(toInfo), gh: null, forge: { kind: first.kind, releases: all } };
  }

  const slug = assertRepoSlug(rc.repo!);
  const all: GhRelease[] = [];
  for (let page = 1; page <= MAX_LISTING_PAGES; page++) {
    const batch = await ghApi<GhRelease[]>(
      `repos/${slug}/releases?per_page=${LISTING_PAGE}&page=${page}`,
    );
    all.push(...batch);
    if (batch.length < LISTING_PAGE || !needMore(all.map(toInfo))) break;
    if (page === MAX_LISTING_PAGES) {
      console.error(
        `${slug}: release listing stopped at ${all.length} releases (${MAX_LISTING_PAGES} pages) — the scope may not be fully covered.`,
      );
    }
  }
  return { releases: all.map(toInfo), gh: all, forge: null };
}

async function promptYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new Error(
      "backfill wants a confirmation before spending judge time, and there is no terminal to ask on — re-run with --yes.",
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export interface BackfillOptions {
  configPath: string;
  stateFile?: string;
  reportsDir?: string;
  cache: boolean;
  /** Exactly one of `releases` and `since`. */
  releases?: number;
  since?: string;
  /** Skip the cost confirmation — for scripts. */
  yes: boolean;
  /** Restrict to these entries (state key, owner/repo or repoUrl); empty = all. */
  only: string[];
  /** Injection seam for tests — production asks on the terminal. */
  confirm?: (question: string) => Promise<boolean>;
  /** Injectable clock; defaults to the wall clock. */
  now?: () => Date;
}

/**
 * `watch backfill` — solve the cold start honestly: check the PAST releases
 * the state never saw, gap-free and oldest-first, so a fresh watch entry has
 * a median, drift detection and a filled author ledger after one command
 * instead of after most of a year. Deliberately its own mode: the catch-up
 * (`pickNewReleases`) prioritizes the newest releases when behind, which is
 * right for alerting and the exact opposite of backfill. No sampling — each
 * check verifies notes against its own diff, so skipped releases would leave
 * commits no checked diff covers and holes in promise resolution and the
 * author ledger; display resolution is the long view's concern, not the
 * record's. Resumable by construction (state saves after every check, checked
 * releases are never re-checked) and silent toward `--notify`: historical
 * alerts are noise, `flagged` stays in the record.
 */
/** Does this `backfill [repo…]` selector name that entry? */
const selects = (rc: WatchRepoConfig, sel: string): boolean =>
  sel === entryKey(rc) || sel === rc.repo || sel === rc.repoUrl;

function assertKnownSelectors(config: WatchConfig, only: string[]): void {
  for (const sel of only) {
    if (!config.repos.some((entry) => selects({ ...config.defaults, ...entry }, sel))) {
      throw new Error(
        `backfill: "${sel}" is not in the watch config — watched entries: ${config.repos
          .map((entry) => entryKey({ ...config.defaults, ...entry }))
          .join(", ")}.`,
      );
    }
  }
}

export async function runBackfill(config: WatchConfig, opts: BackfillOptions): Promise<number> {
  // Everything an argument alone can settle is settled before the lock: a
  // misspelled scope must not be able to interrupt a running check.
  validateWatchConfig(config);
  if ((opts.releases === undefined) === (opts.since === undefined)) {
    throw new Error(
      "backfill needs exactly one scope: --releases <n> (the newest n releases) or --since <date>.",
    );
  }
  if (opts.since !== undefined && !/^\d{4}-\d{2}-\d{2}/.test(opts.since)) {
    throw new Error(`--since must be a date like 2024-01-01 (got "${opts.since}").`);
  }
  assertKnownSelectors(config, opts.only);
  const { statePath } = resolveWatchPaths(config, opts);
  const lock = await acquireStateLock(statePath);
  if (!lock.ok) {
    console.error(`backfill: ${lock.message}`);
    return 0;
  }
  try {
    return await backfillLocked(config, opts);
  } finally {
    await lock.release();
  }
}

export interface BackfillPlan {
  rc: WatchRepoConfig;
  key: string;
  plan: ReleaseInfo[];
  gh: GhRelease[] | null;
  forge: ForgeListing | null;
}

/**
 * What a backfill would check, per repo, before it checks anything: the cost
 * statement has to precede the first paid check, and it cannot be stated
 * without doing the listing work first.
 *
 * A repo whose listing fails contributes an exit code and drops out; the run
 * still plans and checks the rest.
 */
async function planBackfill(
  entries: WatchRepoConfig[],
  state: WatchState,
  scope: (rc: WatchRepoConfig) => Parameters<typeof pickBackfillReleases>[2],
): Promise<{ plans: BackfillPlan[]; codes: number[] }> {
  const plans: BackfillPlan[] = [];
  const codes: number[] = [];
  for (const rc of entries) {
    const key = entryKey(rc);
    try {
      const listing = await listReleasesDeep(rc, scope(rc));
      const repoState = state.repos[key] ?? { lastPublishedAt: null, lastTag: null, history: [] };
      // The same contradiction the watch poll refuses: an empty deep listing
      // for a repo whose state has seen releases would plan zero checks and
      // read as "already covered" — count it as the load failure it is.
      const emptyWarning = emptyListingWarning(key, listing.releases, repoState);
      if (emptyWarning) {
        console.error(emptyWarning);
        codes.push(2);
        continue;
      }
      const plan = pickBackfillReleases(listing.releases, repoState, scope(rc));
      const deadPattern = !plan.length && deadTagPatternWarning(key, rc, listing.releases);
      if (deadPattern) console.error(deadPattern);
      plans.push({ rc, key, plan, gh: listing.gh, forge: listing.forge });
    } catch (err) {
      console.error(`${key}: listing releases failed — ${(err as Error).message}`);
      codes.push(2);
    }
  }
  return { plans, codes };
}

/**
 * The cost statement, printed before anything is paid for: what each repo will
 * check, what history the limit will drop, and roughly how long a judged run
 * takes. Returns the total so the caller can stop when there is nothing to do.
 */
export function announceBackfill(
  plans: BackfillPlan[],
  entries: WatchRepoConfig[],
  historyLimit: number,
  state: WatchState,
): number {
  const total = plans.reduce((s, p) => s + p.plan.length, 0);
  if (!total) return 0;
  for (const { key, plan } of plans) {
    if (!plan.length) continue;
    console.error(
      `${key}: ${plan.length} release(s) to check — ${plan[0].tag} … ${plan[plan.length - 1].tag}`,
    );
    const kept = (state.repos[key]?.history.length ?? 0) + plan.length;
    if (kept > historyLimit) {
      console.error(
        `${key}: note — historyLimit ${historyLimit} keeps only the newest ${historyLimit} of ${kept} checks; raise "historyLimit" in the config to keep the full series.`,
      );
    }
  }
  const judged = entries.some((rc) => (rc.judge ?? "auto") !== "off");
  console.error(
    `backfill: ${total} release(s) total — est. ${
      judged
        ? `~${Math.max(1, total * 2)} min judge time (rough 2 min per release)`
        : "deterministic only (judge off), seconds per release"
    }. Checked releases never re-check; state saves after every one, so an interrupted run resumes.`,
  );
  return total;
}

async function backfillLocked(config: WatchConfig, opts: BackfillOptions): Promise<number> {
  const clock = opts.now ?? (() => new Date());
  const startedAt = clock();
  console.error(`backfill: run started ${startedAt.toISOString()}`);
  resetJudgeStats();
  const { configDir, reportsDir, statePath } = resolveWatchPaths(config, opts);
  const historyLimit = config.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  const state = await loadState(statePath);
  const engines = makeEngineResolver();
  const configured = configuredEntries(config);
  const writeIndex = () => writeIndexFiles(reportsDir, state, configured, clock);

  const entries = config.repos
    .map((entry) => ({ ...config.defaults, ...entry }) as WatchRepoConfig)
    .filter((rc) => !opts.only.length || opts.only.some((sel) => selects(rc, sel)));

  const scope = (rc: WatchRepoConfig) => ({
    releases: opts.releases,
    since: opts.since,
    includePrerelease: rc.includePrerelease,
    tagPattern: rc.tagPattern,
  });

  // Plan first — the cost statement must precede the first paid check.
  const { plans, codes } = await planBackfill(entries, state, scope);
  const total = announceBackfill(plans, entries, historyLimit, state);
  if (!total) {
    console.error(
      "backfill: nothing to do — every release in scope is already checked or on the skipped record.",
    );
    return worstExit(codes);
  }
  if (!opts.yes) {
    const ok = await (opts.confirm ?? promptYesNo)(`Check ${total} release(s) now?`);
    if (!ok) {
      console.error("backfill cancelled — nothing checked.");
      return 1;
    }
  }

  let checked = 0;
  let flaggedTotal = 0;
  let gaveUp = 0;
  for (const { rc, key, plan, gh, forge } of plans) {
    if (!plan.length) continue;
    const repoState: RepoState = state.repos[key] ?? {
      lastPublishedAt: null,
      lastTag: null,
      history: [],
    };
    state.repos[key] = repoState;
    let target: ForgeTarget | undefined;
    try {
      // The paginated listing rides into the target: notes, base picks and
      // baseline snapshots then reach as far back as the scope does, not
      // just the newest page.
      if (rc.repoUrl) target = await prepareForgeTarget(rc.repoUrl, { forge });
    } catch (err) {
      console.error(`${key}: preparing the clone failed — ${(err as Error).message}`);
      codes.push(2);
      continue;
    }
    // The promise thread starts empty and runs chronologically through this
    // backfill; it becomes the state's ledger only when it reaches the
    // present (the check that ends up as `latest`). An existing ledger
    // belongs to the newest checks and stays untouched by pure-past runs.
    let carried: CarriedPromise[] = [];
    let consecutiveFailures = 0;
    for (const rel of plan) {
      let base: string | undefined;
      let deterministicFailure: string | null = null;
      if (gh) {
        try {
          base = pickBaseRelease(gh, rel.tag, { tagPattern: rc.tagPattern }) ?? undefined;
        } catch (err) {
          deterministicFailure = (err as Error).message;
        }
      }
      let outcome: CheckOutcome | null = null;
      let lastError = deterministicFailure ?? "";
      let attempts = deterministicFailure ? 1 : 0;
      if (!deterministicFailure) {
        for (attempts = 1; attempts <= MAX_CHECK_ATTEMPTS; attempts++) {
          console.error(`${key}: checking ${rel.tag}… (${isoSeconds(clock())})`);
          try {
            outcome = await checkAndRecord({
              now: clock,
              key,
              rc,
              rel,
              repoState,
              target,
              base,
              carried,
              configDir,
              reportsDir,
              engines,
              cache: opts.cache,
              historyLimit,
              backfilled: true,
            });
            break;
          } catch (err) {
            lastError = (err as Error).message;
            console.error(
              `${key}: checking ${rel.tag} failed (attempt ${attempts}/${MAX_CHECK_ATTEMPTS}) — ${lastError}`,
            );
          }
        }
      }
      if (outcome) {
        consecutiveFailures = 0;
        carried = carriedFromLedger(outcome.promises);
        if (repoState.latest === outcome.checked) {
          storePromiseLedger(key, repoState, outcome.promises);
        }
        codes.push(outcome.ec);
        checked++;
        if (outcome.flagged) flaggedTotal++;
        console.error(
          `${key}: ${rel.tag} → score ${outcome.checked.score} (${outcome.checked.scoreLabel})` +
            (outcome.flagged ? " — flagged (recorded; backfill never notifies)" : "") +
            (outcome.softeningStreak
              ? ` (${outcome.softeningStreak} checks in a row judged without a judge — every score in this backfill is the milder deterministic reading)`
              : ""),
        );
        await saveState(statePath, state);
        await writeIndex();
        continue;
      }
      // Give up on this release: recorded as unchecked, never retried — the
      // wedge guard for broken old releases.
      recordSkip(repoState, rel, Math.min(attempts, MAX_CHECK_ATTEMPTS), lastError, clock().toISOString());
      gaveUp++;
      consecutiveFailures++;
      codes.push(1);
      console.error(
        `${key}: giving up on ${rel.tag} — ${lastError}. It stays listed as unchecked on the history page.`,
      );
      await saveState(statePath, state);
      await writeIndex();
      if (consecutiveFailures >= 3) {
        console.error(
          `${key}: ${consecutiveFailures} releases in a row failed every attempt — that looks systemic (network, rate limit, auth), not like broken releases. Aborting; state is saved, re-run to resume.`,
        );
        return worstExit([...codes, 1]);
      }
    }
  }

  await writeIndex();
  await saveState(statePath, state);
  const exit = worstExit(codes);
  console.error(
    `backfill: ${checked} release(s) checked · ${flaggedTotal} flagged (recorded, never notified) · ${gaveUp} given up · ${judgeBalance()}index ${join(reportsDir, "index.html")} · exit ${exit}${finishedSuffix(startedAt, clock())}`,
  );
  return exit;
}
