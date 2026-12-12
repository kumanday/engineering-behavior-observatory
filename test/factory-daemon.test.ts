import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { captureFactoryDroid, describeAndValidateFactoryDataset, FACTORY_CLI_VERSION, qualifyFactoryCapture } from "../src/factory-droid.js";
import { FACTORY_DAEMON_SDK_VERSION } from "../src/factory-daemon.js";
import { captureFactoryDroidRun } from "../src/factory-run.js";
import { createRetainedBehaviorEvidence } from "../src/retained-evidence.js";
import { withStudyRuntime } from "../src/runtime-context.js";
import { assertNativeV2RetainedBundle } from "./native-v2-contract-helper.js";
import { createConformanceRuntimeFixture } from "./with-runtime-fixture.js";

const fixture = resolve("test/fixtures/factory/fake-daemon.mjs");
const keyName = "EBO_DAEMON_FIXTURE_KEY";
const key = "ebo-factory-daemon-fixture-credential";
process.env[keyName] = key;
const config = (mode: string) => ({
  executable: process.execPath, executableArgs: [fixture, `--mode=${mode}`],
  model: "fixture-model", credentialEnv: keyName, version: FACTORY_CLI_VERSION, sdkVersion: FACTORY_DAEMON_SDK_VERSION,
  reasoningEffort: "low", autonomyLevel: "off", permissionDecision: "proceed_once",
} as const);

test("Factory SDK daemon captures before parsing, binds the turn, and closes its IPC child", async (t) => {
  const sdkEntry = fileURLToPath(import.meta.resolve("@factory/droid-sdk-daemon"));
  const binding = await createConformanceRuntimeFixture("factory-droid", false, undefined, "", sdkEntry);
  t.after(async () => rm(binding.studyRoot, { recursive: true, force: true }));
  for (const mode of ["success", "permission", "malformed", "foreign-init", "foreign-terminal", "duplicate-terminal", "interrupt", "no-ready"]) {
    await t.test(mode, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "ebo-factory-daemon-test-")));
      const evidencePath = join(root, "session.jsonl");
      const controller = new AbortController();
      let watchdog: NodeJS.Timeout | undefined;
      const capture = withStudyRuntime({ ...binding, role: "factory-droid" }, () => captureFactoryDroid({
        runId: "daemon-run", attemptId: mode, workspacePath: root, prompt: "Create the proof file.", evidencePath,
        shutdownGraceMs: 250, signal: controller.signal,
        configuration: config(mode),
      }));
      void capture.catch(() => undefined);
      try {
        if (mode === "interrupt") {
          const deadline = Date.now() + 10_000;
          let active = false;
          while (!active && Date.now() < deadline) {
            active = (await readFile(evidencePath, "utf8").catch(() => "")).includes('"type":"tool_call"');
            if (!active) await delay(20);
          }
          assert.ok(active, "The child must start the native tool before cancellation.");
          controller.abort();
        } else {
          watchdog = setTimeout(() => controller.abort(), mode === "no-ready" ? 2_000 : 7_000);
        }
        const result = await capture;
        const raw = await readFile(evidencePath, "utf8");
        assert.ok(result.process.launch.pid);
        assert.throws(() => process.kill(result.process.launch.pid!, 0), { code: "ESRCH" });
        assert.equal(raw.includes(key), false);
        if (mode === "success" || mode === "permission") {
          assert.equal(result.terminalStatus, "completed", JSON.stringify({ gaps: result.gaps, error: result.process.error, protocolError: result.process.protocolError, launch: result.process.launch }));
          const qualified = qualifyFactoryCapture(result, {
            sessionId: result.sessionId, expectsCompletion: true, cliVersion: FACTORY_CLI_VERSION, sdkVersion: FACTORY_DAEMON_SDK_VERSION,
          });
          assert.equal(qualified.terminal?.turnId, result.turnId);
          assert.equal((await readFile(join(root, "factory-proof.txt"), "utf8")).trim(), "created in the owned workspace");
          const { dataset } = await describeAndValidateFactoryDataset(qualified);
          assert.equal(dataset.events.filter(({ family }) => family === "outcome").length, 1);
          assert.equal(dataset.events.filter(({ family }) => family === "tool").length, 2);
          if (mode === "success") assert.ok(raw.includes("unknown_daemon_notification"));
          else assert.equal(JSON.parse(await readFile(join(root, "permission.json"), "utf8")).selectedOption, "proceed_once");
        } else if (mode === "interrupt") {
          assert.equal(result.terminalStatus, "interrupted");
          assert.equal(result.terminal?.reason, "cancelled");
        } else if (mode === "no-ready") assert.equal(result.terminalStatus, "interrupted");
        else {
          assert.equal(result.terminalStatus, "failed", JSON.stringify(result.gaps));
          if (mode === "malformed") assert.ok(result.records.some(({ record }) => record.stream === "ipc"
            && record.parseError && record.raw === "{malformed native IPC"));
        }
      } finally {
        clearTimeout(watchdog);
        controller.abort();
        await capture.catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    });
  }
  await t.test("retained bundle reopens through the usual Factory reader", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ebo-factory-daemon-bundle-")));
    try {
      const baseline = join(root, "baseline"), workspace = join(root, "workspace"), bundleRoot = join(root, "bundle");
      await Promise.all([mkdir(baseline), mkdir(workspace)]);
      const digest = `sha256:${"1".repeat(64)}` as const;
      const result = await withStudyRuntime({ ...binding, role: "factory-droid" }, () => captureFactoryDroidRun({
        definition: {
          bundleRoot, bundleId: "daemon-bundle", attempt: { id: "daemon-attempt", number: 1 },
          run: { id: "daemon-run", assessmentMode: "observational", task: { id: "fixture" },
            fixture: { id: "fixture", digest }, model: { provider: "factory", id: "fixture-model" },
            harness: { id: "factory-droid", version: FACTORY_CLI_VERSION }, runtime: [] },
          configuration: { digest, budgetDigest: digest, toolPolicyDigest: digest, captureProfileDigest: digest },
        },
        startingWorkspacePath: baseline,
        workspace: { setup: () => ({ status: "ready", path: workspace, artifactId: "workspace", retained: true }) },
        configuration: config("success"), prompt: "Create the proof file.", signal: AbortSignal.timeout(10_000),
      }));
      assert.equal(result.manifest.terminal.state, "completed", JSON.stringify(result.capture?.gaps));
      const retained = await createRetainedBehaviorEvidence(bundleRoot);
      assert.ok(retained.dataset.events.some(event => event.source.nativeType === "daemon.add_user_message"));
      await assertNativeV2RetainedBundle(bundleRoot);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
