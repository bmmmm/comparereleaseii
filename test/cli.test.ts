// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import { tempDir } from "./temp-dir.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const exec = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "src/cli.ts");

test("automatic calibration excludes Laya before making judge requests", async (t) => {
  const dir = await tempDir(t, "crii-model-routing-");
  const preload = join(dir, "fetch.mjs");
  const trace = join(dir, "models.jsonl");
  await writeFile(preload, `
import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  if (!init?.body) return Response.json({ data: [
    { id: "aac6fef/laya-multilingual-mlx" }, { id: "judge-a" }, { id: "judge-b" }
  ] });
  const { model } = JSON.parse(init.body);
  appendFileSync(${JSON.stringify(trace)}, JSON.stringify(model) + "\\n");
  return Response.json({ choices: [{ message: { content: JSON.stringify({
    verdict: "no_evidence", confidence: 0.9, files: [], reasoning: "Test response"
  }) } }] });
};
`);
  const result = await exec(process.execPath, [
    "--import", preload, CLI, "--calibrate", "--engine", "openai",
    "--openai-url", "http://routing-test.invalid/v1", "--no-cache", "--concurrency", "1",
  ]).then(
    (out) => ({ ...out, code: 0 }),
    (err: { code: number; stdout: string; stderr: string }) => err,
  );
  assert.equal(result.code, 1, "the canned judge fails calibration, not model selection");
  assert.match(result.stderr, /Found 2 judge models/);
  assert.match(result.stdout, /judge-a/);
  assert.match(result.stdout, /judge-b/);
  const calls = (await readFile(trace, "utf8")).trim().split("\n").map((s) => JSON.parse(s));
  assert.deepEqual([...new Set(calls)], ["judge-a", "judge-b"]);
  assert.ok(calls.filter((m) => m === "judge-a").length >= 44);
  assert.ok(calls.filter((m) => m === "judge-b").length >= 44);
});

// `--version` is the first thing typed on a tool you were just handed. It used
// to fall through to parseArgs and exit 2 with "Unknown option '--version'",
// whose stock advice — place it after `--` as a positional — is wrong here.
// The value comes from package.json, so asserting it (not merely that
// something was printed) is what catches a version that stops tracking a bump.
test("--version prints the packaged version and exits 0", async () => {
  const { version } = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
    version: string;
  };
  // execFile rejects on a non-zero exit, so reaching the assert is the exit-0 check.
  const { stdout } = await exec(process.execPath, [CLI, "--version"]);
  assert.equal(stdout.trim(), `comparereleaseii ${version}`);
});

// The usage check treats "no repo argument" as an error, so an early return
// for --version is load-bearing: without it the flag parses fine and still
// exits 2 against an empty command line.
test("--version needs no repo argument", async () => {
  const { stdout, stderr } = await exec(process.execPath, [CLI, "--version"]);
  assert.match(stdout, /^comparereleaseii \d+\.\d+\.\d+/);
  assert.equal(stderr, "");
});

// NaN from an unvalidated numeric flag used to flow all the way into
// pooled(items, NaN, ...), which spawns zero workers and "completes" with an
// array of empty slots — silent garbage instead of an error.
test("numeric flags reject non-numbers with an actionable error", async () => {
  for (const [flag, value] of [
    ["--concurrency", "abc"],
    ["--baseline", "abc"],
    ["--suggest-limit", "x"],
    ["--history", "abc"],
    ["--min-coverage", "abc"],
  ]) {
    const res = await exec(process.execPath, [CLI, "owner/repo", flag, value]).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );
    assert.ok(res, `${flag} ${value} exited 0`);
    assert.equal(res.code, 2, `${flag}: exit ${res.code}`);
    assert.match(res.stderr ?? "", new RegExp(`${flag} must be`), `${flag}: ${res.stderr}`);
  }
});

// The counterpart to the numeric check above, and it had none: an unrecognised
// word on a mode flag is the same class of bug — it used to pass the cast and
// become a mode nobody implements. Each rejection has to name the choices, or
// the reader is left guessing which spelling was wanted.
test("mode flags reject unknown words and name the choices", async () => {
  for (const [flag, expected] of [
    ["--judge", /auto, all or off/],
    ["--engine", /claude-cli, api, openai or off/],
    ["--fail-on", /none, contradicted or no-evidence/],
    ["--escalate", /auto, off, claude-cli, api or openai/],
    ["--lens", /operator, integrator, user or all/],
  ] as Array<[string, RegExp]>) {
    const res = await exec(process.execPath, [CLI, "owner/repo", flag, "nonsense"]).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );
    assert.ok(res, `${flag} nonsense exited 0`);
    assert.equal(res.code, 2, `${flag}: exit ${res.code}`);
    assert.match(res.stderr ?? "", new RegExp(`${flag} must be`), `${flag}: ${res.stderr}`);
    assert.match(res.stderr ?? "", expected, `${flag} does not list its choices: ${res.stderr}`);
    assert.match(res.stderr ?? "", /got "nonsense"/, `${flag} does not echo the input`);
  }
});

// `cache` is a subcommand, so it never reaches the flag parser above: a typo
// there used to be the repo argument of an ordinary check, which would then
// go and talk to a forge about a repository called "gc".
test("cache reports the directory it would collect, and rejects a subcommand it has not got", async (t) => {
  const home = await tempDir(t, "crii-cli-cache-");
  const env = { ...process.env, XDG_CACHE_HOME: home };
  const { stdout } = await exec(process.execPath, [CLI, "cache", "stats"], { env });
  assert.match(stdout, /verdict cache — .*verdicts/);
  assert.match(stdout, /0 entries/);

  const empty = await exec(process.execPath, [CLI, "cache", "gc"], { env });
  assert.match(empty.stdout, /Removed 0 entries.*0 kept/);

  const res = await exec(process.execPath, [CLI, "cache", "bogus"], { env }).then(
    () => null,
    (err: { code?: number; stderr?: string }) => err,
  );
  assert.ok(res, "an unknown cache subcommand exited 0");
  assert.equal(res.code, 2, `exit ${res.code}`);
  assert.match(res.stderr ?? "", /expected stats or gc/);
  t.diagnostic(`cache home ${home}`);
});

test("--min-coverage rejects values above 100", async () => {
  const res = await exec(process.execPath, [CLI, "owner/repo", "--min-coverage", "150"]).then(
    () => null,
    (err: { code?: number; stderr?: string }) => err,
  );
  assert.ok(res, "--min-coverage 150 exited 0");
  assert.equal(res.code, 2, `exit ${res.code}`);
  assert.match(res.stderr ?? "", /percentage 0–100/);
});

// The baseline's snapshot cache was keyed by the --local argument as typed,
// so `--local .` — checking the repo you stand in — gave every repo the same
// key. A second repo with the same tag names was then measured against the
// first one's past releases, and its exit code depended on which repo had
// run before it.
test("--local . keys the baseline cache by the repo, not by the path as typed", async (t) => {
  // A long parent, too: the key becomes one path segment, and safeSegment
  // cuts at 120 characters — two repos below it must still not share a key.
  const root = join(await tempDir(t, "crii-cli-local-key-"), "x".repeat(130));
  await mkdir(root);
  const makeRepo = async (name: string, ships: (i: number) => string): Promise<string> => {
    const repo = join(root, name);
    await mkdir(repo);
    const git = (args: string[], env?: NodeJS.ProcessEnv) => exec("git", ["-C", repo, ...args], { env });
    await git(["init", "-q"]);
    await git(["config", "user.email", "test@example.invalid"]);
    await git(["config", "user.name", "test"]);
    const sections = [4, 3, 2, 1, 0].map((i) => `## v1.${i}.0\n\n- Added \`feature${i}\` support\n`);
    await writeFile(join(repo, "CHANGELOG.md"), `# Changelog\n\n${sections.join("\n")}`);
    for (let i = 0; i < 5; i++) {
      await writeFile(join(repo, `f${i}.ts`), `export function ${ships(i)}() {}\n`);
      await git(["add", "-A"]);
      // Distinct dates: tags of one second would tie in the release order.
      const date = `2024-01-0${i + 1}T12:00:00Z`;
      await git(["commit", "-q", "-m", `release v1.${i}.0`], { ...process.env, GIT_COMMITTER_DATE: date });
      await git(["tag", `v1.${i}.0`]);
    }
    return repo;
  };
  // Ships what its notes name, except the last note, which is invented.
  const honest = await makeRepo("honest", (i) => (i < 4 ? `feature${i}` : "unrelated"));
  // Never ships what its notes name: notes about code that lives elsewhere.
  const elsewhere = await makeRepo("elsewhere", (i) => `somethingElse${i}`);
  const run = (repo: string, cache: string): Promise<number> =>
    exec(process.execPath, [CLI, "--local", ".", "--judge", "off", "--engine", "off", "--head", "v1.4.0"], {
      cwd: repo,
      env: { ...process.env, XDG_CACHE_HOME: cache, NO_COLOR: "1" },
    }).then(
      () => 0,
      (err: { code: number }) => err.code,
    );

  const alone = await run(honest, join(root, "cache-alone"));
  const shared = join(root, "cache-shared");
  const other = await run(elsewhere, shared);
  assert.notEqual(other, alone, "the two repos must disagree on their own, or this proves nothing");
  assert.equal(await run(honest, shared), alone, "the other repo's cached history decided this run");
});
