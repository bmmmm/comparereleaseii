// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  applyJudgeChoice,
  configureLocalJudge,
  cronLine,
  expandHome,
  judgeOptions,
  launchdPlist,
  launchdRunner,
  scheduleSpec,
} from "../src/setup.ts";
import type { WatchConfig, WatchRepoConfig } from "../src/watch-state.ts";

test("scheduleSpec: hours, minutes and daily; nonsense and sub-5m refused", () => {
  assert.deepEqual(scheduleSpec("6h"), { seconds: 21_600, cron: "17 */6 * * *" });
  assert.deepEqual(scheduleSpec("1h"), { seconds: 3600, cron: "17 * * * *" });
  assert.deepEqual(scheduleSpec("30m"), { seconds: 1800, cron: "*/30 * * * *" });
  assert.deepEqual(scheduleSpec("daily"), { seconds: 86_400, cron: "17 6 * * *" });
  assert.deepEqual(scheduleSpec("24h"), scheduleSpec("daily"));
  assert.deepEqual(scheduleSpec("60m"), scheduleSpec("1h"));
  // Under five minutes is polling, not watching; zero and prose are noise.
  assert.equal(scheduleSpec("3m"), null);
  assert.equal(scheduleSpec("0h"), null);
  assert.equal(scheduleSpec("25h"), null);
  assert.equal(scheduleSpec("whenever"), null);
  // Non-divisors would give cron a ragged schedule (`*/7` fires at :56 then
  // :00) that silently diverges from launchd's exact interval.
  assert.equal(scheduleSpec("7m"), null);
  assert.equal(scheduleSpec("7h"), null);
  assert.equal(scheduleSpec("13h"), null);
});

test("applyJudgeChoice clears the other mode's leftovers", () => {
  // An adopted config carrying judge:"off" from an earlier setup must not
  // silently disable the engine picked now — runWatch reads judge first.
  const defaults: Partial<WatchRepoConfig> = { judge: "off", notifyBelow: 50 };
  applyJudgeChoice(defaults, { engine: "claude-cli", note: "" });
  assert.deepEqual(defaults, { engine: "claude-cli", escalate: "auto", notifyBelow: 50 });

  // And the way back: picking off clears the engine trio.
  applyJudgeChoice(defaults, { engine: "off", note: "" });
  assert.deepEqual(defaults, { judge: "off", escalate: "auto", notifyBelow: 50 });

  // A local model's name means nothing to claude-cli/api.
  const local: Partial<WatchRepoConfig> = {
    engine: "openai",
    model: "qwen3.5",
    openaiUrl: "http://127.0.0.1:8010/v1",
  };
  applyJudgeChoice(local, { engine: "api", note: "" });
  assert.deepEqual(local, { engine: "api", escalate: "auto" });
});

test("expandHome expands the tilde a path prompt receives", () => {
  assert.equal(expandHome("~/release-watch"), join(homedir(), "release-watch"));
  assert.equal(expandHome("~"), homedir());
  assert.equal(expandHome("/opt/watch"), "/opt/watch");
  assert.equal(expandHome("not~home"), "not~home");
});

test("judgeOptions: what the machine offers, best first, off always last", () => {
  const all = judgeOptions({
    hasClaude: true,
    env: { ANTHROPIC_API_KEY: "k", OPENAI_BASE_URL: "http://127.0.0.1:8010/v1" },
  });
  assert.deepEqual(
    all.map((o) => o.engine),
    ["claude-cli", "api", "openai", "off"],
  );
  assert.equal(all[2].openaiUrl, "http://127.0.0.1:8010/v1");
  // A bare machine still gets the deterministic path.
  const bare = judgeOptions({ hasClaude: false, env: {} });
  assert.deepEqual(bare.map((o) => o.engine), ["off"]);
});

test("launchd plist: label, interval, log — the program is the named runner, nothing else", () => {
  const plist = launchdPlist({
    label: "comparereleaseii.watch.release-watch",
    program: "/Users/smith & jones/release-watch/comparereleaseii-watch",
    logPath: "/Users/smith & jones/release-watch/watch.log",
    seconds: 21_600,
  });
  assert.ok(
    plist.includes("<string>comparereleaseii.watch.release-watch</string>"),
    "label carries the home dir's name so two watch homes can coexist",
  );
  assert.ok(plist.includes("<integer>21600</integer>"), "interval carried");
  // The program IS the job's user-visible name (launchctl print, Background
  // Items) — a /bin/sh wrapper here would announce the watchdog as "sh".
  assert.ok(
    plist.includes(
      "<string>/Users/smith &amp; jones/release-watch/comparereleaseii-watch</string>",
    ),
    "runner is the program, xml-escaped",
  );
  assert.ok(!plist.includes("/bin/sh"), "no shell wrapper");
  assert.equal(plist.match(/<string>/g)!.length, 4, "label, program, two log paths — nothing else");
});

test("launchd runner: shebang, PATH prefix, exec line — hostile paths stay quoted", () => {
  const runner = launchdRunner({
    node: "/usr/local/bin/node",
    bin: "/Users/o'brien/comparereleaseii/bin/comparerelease.mjs",
    config: "/Users/o'brien/release-watch/watch.json",
  });
  assert.ok(runner.startsWith("#!/bin/sh\n"), "executable shell script");
  // launchd's bare environment knows neither gh nor a package-manager node;
  // the old `sh -l` route read ~/.profile, which zsh users don't have.
  assert.ok(runner.includes('PATH="$HOME/.local/bin:'), "PATH prefix carried by the script itself");
  assert.ok(runner.includes("exec '/usr/local/bin/node'"), "execs node directly");
  // The apostrophe must close-escape-reopen, or the path would end the quote.
  assert.ok(runner.includes("o'\\''brien"), "single quotes escaped for sh");
  assert.ok(runner.includes("watch --config"), "runs watch against the config");
});

test("cron line: schedule, PATH prefix, quoted paths, log redirect", () => {
  const line = cronLine({
    node: "/usr/bin/node",
    bin: "/srv/comparereleaseii/bin/comparerelease.mjs",
    config: "/srv/release-watch/watch.json",
    logPath: "/srv/release-watch/watch.log",
    cron: "17 */6 * * *",
  });
  assert.ok(line.startsWith("17 */6 * * * "), "cron expression first");
  assert.ok(line.includes('PATH="$HOME/.local/bin:'), "PATH prefix for cron's bare environment");
  assert.ok(line.includes("'/srv/release-watch/watch.json'"), "config quoted");
  assert.ok(line.endsWith(">> '/srv/release-watch/watch.log' 2>&1"), "log redirect last");
});

test("expandHome leaves ~user paths to the shell's own rules", () => {
  assert.equal(expandHome("~root/x"), "~root/x");
  assert.equal(expandHome("~x"), "~x");
});

test("scheduleSpec: four minutes is still polling; 24 hours spelled out is daily", () => {
  assert.equal(scheduleSpec("4m"), null);
  assert.deepEqual(scheduleSpec("5m"), { seconds: 300, cron: "*/5 * * * *" });
  assert.deepEqual(scheduleSpec("24 hours"), scheduleSpec("daily"));
  assert.deepEqual(scheduleSpec("12 h"), { seconds: 43_200, cron: "17 */12 * * *" });
});

test("applyJudgeChoice keeps an adopted escalate and a local model's settings", () => {
  const adopted: Partial<WatchRepoConfig> = { escalate: "off" };
  applyJudgeChoice(adopted, { engine: "api", note: "" });
  assert.equal(adopted.escalate, "off", "a user's escalate choice survives a re-pick");

  const local: Partial<WatchRepoConfig> = { model: "qwen3.5", openaiUrl: "http://127.0.0.1:8010/v1" };
  applyJudgeChoice(local, { engine: "openai", openaiUrl: "http://127.0.0.1:8010/v1", note: "" });
  assert.deepEqual(local, {
    engine: "openai",
    escalate: "auto",
    model: "qwen3.5",
    openaiUrl: "http://127.0.0.1:8010/v1",
  });
});

test("judgeOptions: an empty ANTHROPIC_API_KEY or OPENAI_BASE_URL offers nothing", () => {
  const opts = judgeOptions({
    hasClaude: false,
    env: { ANTHROPIC_API_KEY: "", OPENAI_BASE_URL: "" },
  });
  assert.deepEqual(opts.map((o) => o.engine), ["off"]);
});

test("watch setup never picks Laya as the judge, alone or beside other models", async (t) => {
  const messages: string[] = [];
  t.mock.method(console, "error", (message: string) => messages.push(message));
  let models: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: models.map((id) => ({ id })) }));
  const pick = async (listed: string[], answers: Record<string, string | string[]>) => {
    models = listed;
    const asked: string[] = [];
    const config: WatchConfig = { repos: [], defaults: {} };
    const code = await configureLocalJudge(
      config,
      "http://x/v1",
      async (q) => {
        asked.push(q);
        const key = Object.keys(answers).find((k) => q.startsWith(k));
        if (key === undefined) return null;
        const answer = answers[key]!;
        return Array.isArray(answer) ? (answer.shift() ?? null) : answer;
      },
      (s) => s === "y",
    );
    assert.equal(code, undefined, `cancelled after ${JSON.stringify(asked)}`);
    return { model: config.defaults!.model, asked };
  };
  const calibration = { "Run the calibration gate": "n" };

  // Laya beside one generative model: that model, without a pick prompt.
  let r = await pick(["laya-multilingual", "qwen3:8b"], calibration);
  assert.equal(r.model, "qwen3:8b");
  assert.ok(!r.asked.some((q) => q.startsWith("Which model")), "one candidate needs no pick");
  assert.ok(messages.some((m) => m.includes("One text-generating model on the server: qwen3:8b")));

  // Laya among several: the pick list leaves it out and numbers the rest.
  messages.length = 0;
  r = await pick(["aac6fef/laya-multilingual-mlx", "gemma3", "qwen3:8b"], { ...calibration, "Which model": "2" });
  assert.equal(r.model, "qwen3:8b");
  assert.ok(r.asked.includes("Which model judges? (1-2)"));
  assert.ok(messages.every((m) => !m.includes("laya")));

  // Laya alone: said so, and the name is asked for instead of taken — and
  // typing Laya's name there does not get it in either.
  messages.length = 0;
  r = await pick(["laya-multilingual"], { ...calibration, "Model name": ["laya-multilingual", "", "qwen3:8b"] });
  assert.equal(r.model, "qwen3:8b");
  assert.equal(r.asked.filter((q) => q.startsWith("Model name")).length, 3);
  assert.ok(messages.some((m) => /only Laya.*cannot judge/.test(m)));
  assert.ok(messages.every((m) => !m.includes("did not list any")), "the server did list a model");
});
