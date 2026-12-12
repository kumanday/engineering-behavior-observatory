import {readRunVerification} from "./verification-retained.js";
import {verificationScopeForRun, verificationDigest, type VerificationResult} from "./harness-verification.js";
import {withVerificationContext, currentVerificationResult} from "./verification-context.js";
import {markDeclaredVersion, versionConfidence} from "./retained-version-policy.js";
import type { OutcomeEvidenceInput } from "./outcome-evidence.js";
import { isAtifImportSchema, readImportedBehaviorEvidence } from "./atif-import.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { digestMetadata, inspectRetainedArtifact } from "./artifacts.js";
import { ANTIGRAVITY_HARNESS, ANTIGRAVITY_CLIENT, ANTIGRAVITY_ADAPTER_VERSION, ANTIGRAVITY_CONTRACT_DIGEST, qualifyRetainedAntigravityCapture, describeAndValidateAntigravityDataset } from "./antigravity.js";
import { factoryModelSelection } from "./factory-model.js";
import { FACTORY_HARNESS, qualifyFactoryCapture, describeAndValidateFactoryDataset } from "./factory-droid.js";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLAUDE_AGENT_SDK_HARNESS, readQualifiedRunCapture, createAgentSdkNativeEvidenceResolver } from "./agent-sdk-normalizer.js";
import { projectAgentSdkBehaviorEvidence } from "./behavior-assertions.js";
import { describeAndValidateCodexDataset, CODEX_HARNESS } from "./codex.js";
import { describeAndValidateDevinDataset, DEVIN_HARNESS, qualifyRetainedDevinCapture } from "./devin.js";
import { normalizeOpenHandsCapture, openHandsCapabilityProfile, type OpenHandsNativeRecord } from "./openhands.js";
import { createDeepSeekHarnessAdapter, DEEPSEEK_HARNESS_ID, normalizeDeepSeekCapture, qualifyRetainedDeepSeekCapture, type DeepSeekNativeObservation } from "./deepseek-adapter.js";
import { projectCursorSdkBehaviorEvidence, CURSOR_SDK_HARNESS } from "./cursor-sdk.js";
import { createCapturedNativeEvidenceResolver, describeNormalizedDataset, validateNormalizedDataset, type AdapterCoverageReport, type NormalizedDataset } from "./normalization-integrity.js";
import { readBoundedFile } from "./scheduler.js";
import { assertProtocolObservation, type ProtocolObservation } from "./process-protocol.js";
import type { NormalizationInput, RetainedNormalizationInput, NativeEvidenceResolver } from "./uniform-events.js";
import type { RunManifest } from "./run-bundles.js";
import {
  assertPiNativeRecord,
  normalizePiCapture,
  piCapabilityProfile,
  piNativeType,
  qualifyRetainedPiCapture,
  PI_NORMALIZATION_ADAPTER_VERSION,
  PI_HARNESS,
  type PiNativeRecord,
} from "./pi.js";

export type RetainedBehaviorEvidence = {
  capture: RetainedNormalizationInput<unknown>;
  /** Known source model and route aliases, used together for evaluator blinding. */
  modelAliases?: readonly string[];
  overlayAdjustments?: readonly import("./atif-overlays.js").AtifInterpretationAdjustment[];
  verification?: VerificationResult;
  interpretationRevision?: { changed: boolean; admitted: unknown; current: unknown };
  /** Verified bundle metadata for outcome import; never replaces native session records. */
  outcomeCapture: OutcomeEvidenceInput;
  dataset: NormalizedDataset;
  resolver: NativeEvidenceResolver;
  coverage: AdapterCoverageReport;
};

export type RetainedEvidenceReuseStats = { hits: number; misses: number };
/** A file's content digest, remembered with the stat that identifies the bytes it was computed from. */
type FileDigest = { stat: string; digest: string };
type EvidenceReuse = { stats: RetainedEvidenceReuseStats; entry?: { key: string; evidence: RetainedBehaviorEvidence }; files: Map<string, FileDigest> };
const evidenceReuse = new AsyncLocalStorage<EvidenceReuse>();

/**
 * Let one operation (a build) reuse the evidence it has just validated instead of rebuilding it for each
 * assertion of the same attempt. The scope holds one attempt's evidence at a time and ends with the
 * operation; nothing is shared process-wide. Every lookup hashes the current manifest and keys on the
 * content digest of each bound artifact. A digest is recomputed whenever the file's device, inode, size,
 * modification or change time differs from when it was hashed, so changed sources are never reused.
 */
export async function withRetainedEvidenceReuse<T>(operation: () => Promise<T>,
  stats: RetainedEvidenceReuseStats = { hits: 0, misses: 0 }): Promise<T> {
  // A nested operation shares the enclosing scope, so evidence validated by an outer build is not rebuilt.
  if (evidenceReuse.getStore() !== undefined) return operation();
  const state: EvidenceReuse = { stats, files: new Map() };
  try { return await evidenceReuse.run(state, operation); }
  finally { state.entry = undefined; state.files.clear(); }
}

/**
 * Current bytes of a bundle's manifest and of everything it binds: every listed artifact of a run bundle, or the
 * admitted source, inspection and interpretation of an ATIF import. Undefined when they cannot all be hashed.
 */
async function evidenceSourceKey(bundleRoot: string, files: Map<string, FileDigest>): Promise<string | undefined> {
  const remembered = async (path: string, compute: () => Promise<string> | string): Promise<string> => {
    const s = lstatSync(path, { bigint: true });
    const stat = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    const known = files.get(path);
    if (known?.stat === stat) return known.digest;
    const digest = await compute();
    files.set(path, { stat, digest });
    return digest;
  };
  try {
    const manifestBytes = readBoundedFile(join(bundleRoot, "manifest.json"), "Run manifest");
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as Partial<RunManifest> & { schemaVersion?: string; source?: { path?: unknown }; inspection?: { path?: unknown }; interpretation?: { path?: unknown } };
    const hash = createHash("sha256").update(resolve(bundleRoot)).update("\0").update(manifestBytes);
    if (isAtifImportSchema(manifest.schemaVersion)) {
      for (const path of [manifest.source?.path, manifest.inspection?.path, manifest.interpretation?.path]) {
        if (typeof path !== "string") return undefined;
        const file = join(bundleRoot, path);
        hash.update(`\0${path}\0`).update(await remembered(file, () => createHash("sha256").update(readBoundedFile(file, "Imported artifact", undefined, 1024 * 1024 * 1024)).digest("hex")));
      }
      return hash.digest("hex");
    }
    if (!Array.isArray(manifest.evidence)) return undefined;
    for (const { relativePath } of manifest.evidence) {
      hash.update(`\0${relativePath}\0`).update(await remembered(join(bundleRoot, relativePath), async () => {
        const { digest, sizeBytes } = await inspectRetainedArtifact(bundleRoot, relativePath);
        return `${digest.value}\0${String(sizeBytes)}`;
      }));
    }
    return hash.digest("hex");
  } catch { return undefined; }
}

let evidenceBuilds = 0;
/** How many times retained evidence has been built from its sources in this process; a test hook for reuse. */
export function retainedEvidenceBuildCount(): number { return evidenceBuilds; }

export async function createRetainedBehaviorEvidence(bundleRoot: string): Promise<RetainedBehaviorEvidence> {
  const reuse = evidenceReuse.getStore();
  const key = reuse && await evidenceSourceKey(bundleRoot, reuse.files);
  // Bundles whose bytes cannot all be hashed are always rebuilt, so their failures stay explicit.
  if (!reuse || key === undefined) return buildRetainedBehaviorEvidence(bundleRoot);
  if (reuse.entry?.key === key) { reuse.stats.hits++; return reuse.entry.evidence; }
  reuse.stats.misses++;
  // Release the previous attempt's capture before constructing the next one.
  reuse.entry = undefined;
  const evidence = await buildRetainedBehaviorEvidence(bundleRoot);
  if (await evidenceSourceKey(bundleRoot, reuse.files) === key) reuse.entry = { key, evidence };
  return evidence;
}

async function buildRetainedBehaviorEvidence(bundleRoot: string): Promise<RetainedBehaviorEvidence> {
  evidenceBuilds += 1;
  const manifest = JSON.parse(readBoundedFile(join(bundleRoot, "manifest.json"), "Run manifest").toString("utf8")) as RunManifest;
  if (isAtifImportSchema(manifest.schemaVersion)) return readRetainedBehaviorEvidence(bundleRoot);
  const recorded = readRunVerification(bundleRoot, manifest);
  const scope = verificationScopeForRun(manifest.run, manifest.configuration);
  const nativeHarness = manifest.runtimeLock?.role ?? (manifest.run.harness.id === "agent-sdk" ? "claude-agent-sdk" : manifest.run.harness.id);
  if (recorded && (recorded.subject.harness !== nativeHarness
      || verificationDigest(recorded.scope) !== verificationDigest(scope))) throw new Error("HARNESS_VERIFICATION_INVALID: run scope differs from retained verification.");
  return withVerificationContext(recorded?.snapshot ?? undefined, async () => {
    const evidence = await readRetainedBehaviorEvidence(bundleRoot);
    if (evidence.capture.qualification === "imported") return evidence;
    const harness = nativeHarness;
    const declaredHarness = manifest.run.harness.id;
    let profile = evidence.dataset.capabilityProfile;
    const componentVersions = manifest.run.runtime.filter(({name, source}) => name === declaredHarness || source === declaredHarness || ["agent-sdk", "claude-agent-sdk"].includes(declaredHarness) && ["agent-sdk", "claude-agent-sdk"].includes(name)).map(({version}) => version);
    const confidence = markDeclaredVersion(evidence.capture, manifest.run.harness.version, componentVersions);
    if (confidence.sourceLimitations?.length) profile = {...profile, limitations: [...new Set([...(profile.limitations ?? []), ...confidence.sourceLimitations])]};
    const probeConflict = retainedRuntimeProbeConflict(bundleRoot, manifest);
    if (probeConflict) profile = {...profile, limitations: [...new Set([...(profile.limitations ?? []), "HARNESS_VERSION_UNVERIFIED", "HARNESS_VERSION_CONFLICT"])]};
    const dataset = {...evidence.dataset, capabilityProfile: profile};
    // DeepSeek identifies server and client separately: compare the client version its composition record states
    // with the retained client component, not with the harness declaration.
    const clientVersion = manifest.run.runtime.find(component => component.name === "@deepseek-ai/dsh-sdk-client")?.version
      ?? recorded?.subject.components.find(component => component.name === "@deepseek-ai/dsh-sdk-client")?.version ?? manifest.run.harness.version;
    const nativeConflict = harness === DEEPSEEK_HARNESS_ID ? evidence.capture.records.some(({record}) => {
      const observation = record as {kind?: string; payload?: {runtime?: {clientVersion?: unknown}}};
      const actual = observation.payload?.runtime?.clientVersion;
      return observation.kind === "composition" && typeof actual === "string" && actual !== clientVersion;
    }) : profile.limitations?.includes("HARNESS_VERSION_CONFLICT");
    const conflict = probeConflict || nativeConflict, result = currentVerificationResult();
    const unverified = conflict || versionConfidence(harness, manifest.run.harness.version).includes("HARNESS_VERSION_UNVERIFIED");
    const verification = {...result, ...(unverified ? {state: "unverified" as const} : {}), limitations: [...new Set([...result.limitations,
      ...unverified ? ["HARNESS_VERSION_UNVERIFIED"] : [], ...conflict ? ["HARNESS_VERSION_CONFLICT"] : []])]};
    return {...evidence, capture: conflict ? {...confidence, sourceLimitations: profile.limitations} : confidence, dataset,
      verification, coverage: await validateNormalizedDataset(dataset, evidence.resolver)};
  }, scope, recorded?.subject);
}

async function readRetainedBehaviorEvidence(bundleRoot: string): Promise<RetainedBehaviorEvidence> {
  const manifest = JSON.parse(readBoundedFile(join(bundleRoot, "manifest.json"), "Run manifest").toString("utf8")) as RunManifest;
  if (isAtifImportSchema((manifest as unknown as { schemaVersion: string }).schemaVersion)) return readImportedBehaviorEvidence(bundleRoot);
  const harness = manifest.run.harness.id;
  if (harness === CURSOR_SDK_HARNESS) return projectCursorSdkBehaviorEvidence(bundleRoot);
  const isAgentSdk = [CLAUDE_AGENT_SDK_HARNESS, "agent-sdk"].includes(harness)
    || manifest.run.runtime.some(({ source, name }) => source === "anthropic" && [CLAUDE_AGENT_SDK_HARNESS, "agent-sdk"].includes(name));
  if (isAgentSdk) {
    const evidence = await projectAgentSdkBehaviorEvidence(bundleRoot);
    return { ...evidence, outcomeCapture: evidence.capture };
  }
  if (![CODEX_HARNESS, DEVIN_HARNESS, ANTIGRAVITY_HARNESS, FACTORY_HARNESS, "openhands-agent-server", DEEPSEEK_HARNESS_ID, PI_HARNESS].includes(harness)) {
    throw new Error(`Unsupported retained harness ${harness}; refusing Agent SDK fallback normalization.`);
  }
  if (harness === "openhands-agent-server") openHandsCapabilityProfile(manifest.run.harness.version);
  if (harness === PI_HARNESS) {
    const expected = new Map([
      ["pi-coding-agent", { source: "earendil-works", version: manifest.run.harness.version }],
      [PI_HARNESS, { source: "EBO", version: manifest.run.harness.version }],
    ]);
    for (const [name, identity] of expected) {
      const matches = manifest.run.runtime.filter((runtime) => runtime.name === name);
      if (matches.length !== 1 || matches[0]!.source !== identity.source) {
        throw new Error(`Retained Pi runtime identity ${name} differs from the pinned adapter manifest.`);
      }
    }
    const adapters = manifest.run.runtime.filter(({ name }) => name === "pi-sdk-adapter");
    if (adapters.length !== 1 || adapters[0]!.source !== "EBO") {
      throw new Error("Retained Pi runtime identity pi-sdk-adapter differs from the supported capture adapter manifest.");
    }
  }
  const outcomeCapture = await readQualifiedRunCapture(bundleRoot);
  // A verifier task failure also presupposes a normally completed native run.
  const expectsCompletion = manifest.terminal.state === "completed" || manifest.terminal.failureClass === "task";
  let capture: NormalizationInput<unknown> = {
    ...outcomeCapture,
    records: outcomeCapture.records.filter(({ record }) => record.kind === "session")
      .map(({ reference, record }) => {
        const line = Number(reference.recordLocator.match(/^line:(\d+)$/u)?.[1]);
        if (harness === PI_HARNESS) assertPiNativeRecord(record.document, line);
        else assertNativeEnvelope(harness, record.document, line);
        return { reference, record: record.document };
      }),
  };
  const resolver = createCapturedNativeEvidenceResolver(capture, createAgentSdkNativeEvidenceResolver({ ...outcomeCapture,
    records: outcomeCapture.records.filter(({ record }) => record.kind !== "session" && record.kind !== "hook"),
  }));
  let dataset: NormalizedDataset;
  if (harness === PI_HARNESS) {
    // The manifest's runtime identity must agree with the one composition record the capture wrote natively.
    const compositions = capture.records.filter(({ record }) => {
      const value = record as Record<string, unknown>;
      return value.channel === "adapter" && value.nativeType === "session_created";
    }).map(({ record }) => record as { payload?: { sdk?: { version?: unknown } } });
    if (compositions.length !== 1) throw new Error(`Retained Pi capture has ${String(compositions.length)} native composition records; expected exactly one.`);
    capture = markDeclaredVersion(capture, manifest.run.harness.version, [compositions[0]!.payload?.sdk?.version]);
    const native = qualifyRetainedPiCapture(capture as NormalizationInput<PiNativeRecord>, manifest.run.native?.sessionId, expectsCompletion);
    capture.qualification = native.qualification;
    outcomeCapture.qualification = native.qualification;
    dataset = describeNormalizedDataset({
      capture: native,
      normalization: await normalizePiCapture(native),
      capabilityProfile: piCapabilityProfile,
      adapterVersion: PI_NORMALIZATION_ADAPTER_VERSION,
      nativeType: piNativeType,
    });
  } else if (harness === CODEX_HARNESS) {
    let native = capture as NormalizationInput<ProtocolObservation> & { threadId?: string; turnId?: string };
    const handshakeVersions = native.records.filter(({ record }) => record.kind === "response" && record.source === CODEX_HARNESS && record.method === "initialize")
      .map(({ record }) => String((record.payload as Record<string, unknown> | undefined)?.userAgent ?? "").match(/^[^\s/]+\/([^\s]+)/u)?.[1]);
    const telemetryVersions = outcomeCapture.records.flatMap(({ record }) => {
      const document = record.document as Record<string, any> | undefined;
      return document?.schemaVersion === "ebo.codex-telemetry/v1" ? [document.runtime?.version] : [];
    });
    native = markDeclaredVersion(native, manifest.run.harness.version, [...handshakeVersions, ...telemetryVersions,
      ...manifest.run.runtime.filter(({ name }) => name === CODEX_HARNESS).map(({ version }) => version)]);
    capture = native;
    let acceptedStartSequence = 0;
    const identities = (method: string, key: "thread" | "turn"): string | undefined => {
      const accepted = native.records.filter(({ record }) => {
        const payload = record.payload as Record<string, any> | undefined;
        return record.kind === "response" && record.source === CODEX_HARNESS && record.method === method
          && typeof payload?.[key]?.id === "string" && payload[key].id.trim() !== "";
      });
      const optionalPartialTurn = key === "turn" && !expectsCompletion;
      if (accepted.length === 0 && optionalPartialTurn) return undefined;
      if (accepted.length !== 1) throw new Error(`Retained Codex ${method} requires one owned identity.`);
      const response = accepted[0]!.record;
      const requests = native.records.filter(({ record }) => record.kind === "request" && record.source === "ebo-codex-client" && record.id === response.id);
      const responses = native.records.filter(({ record }) => record.kind === "response" && record.source === CODEX_HARNESS && record.id === response.id);
      const request = requests[0]?.record;
      const payload = response.payload as Record<string, any>;
      if (response.id === undefined || response.id === null || requests.length !== 1 || responses.length !== 1
        || request?.method !== method || request.sequence <= acceptedStartSequence || request.sequence >= response.sequence
        || key === "turn" && ((request.payload as Record<string, unknown> | undefined)?.threadId !== native.threadId
          || payload.turn.threadId !== undefined && payload.turn.threadId !== native.threadId)) {
        throw new Error(`Retained Codex ${method} requires a unique ordered owned request/response pair.`);
      }
      acceptedStartSequence = response.sequence;
      return payload[key].id as string;
    };
    native.threadId = identities("thread/start", "thread");
    native.turnId = identities("turn/start", "turn");
    if (native.threadId !== manifest.run.native?.sessionId) throw new Error("Retained Codex thread identity differs from the run manifest.");
    const terminals = native.records.filter(({ record }) => {
      const payload = record.payload as Record<string, any> | undefined;
      return record.kind === "notification" && record.source === CODEX_HARNESS && record.method === "turn/completed"
        && payload?.threadId === native.threadId && payload?.turn?.id === native.turnId;
    });
    if (terminals.length > 1 || terminals.some(({ record }) => record.sequence <= acceptedStartSequence)
      || expectsCompletion && (terminals[0]?.record.payload as Record<string, any> | undefined)?.turn?.status !== "completed") {
      throw new Error("Retained Codex capture requires unambiguous matching owned terminal evidence.");
    }
    dataset = (await describeAndValidateCodexDataset(native)).dataset;
  } else if (harness === FACTORY_HARNESS) {
    const expected = new Map([[FACTORY_HARNESS, { source: "Factory", version: manifest.run.harness.version }]]);
    for (const [name, identity] of expected) {
      const matches = manifest.run.runtime.filter((runtime) => runtime.name === name);
      if (matches.length !== 1 || matches[0]!.source !== identity.source) {
        throw new Error(`Retained Factory runtime identity ${name} differs from the manifest.`);
      }
    }
    const adapters = manifest.run.runtime.filter(({ name }) => name === "factory-adapter");
    const sdks = manifest.run.runtime.filter(({ name }) => name === "@factory/droid-sdk");
    if (adapters.length !== 1 || adapters[0]!.source !== "EBO"
      || sdks.length !== 1 || sdks[0]!.source !== "Factory") {
      throw new Error("Retained Factory runtime composition requires one EBO adapter and one Factory SDK identity.");
    }
    const captureAdapterVersion = adapters[0]!.version;
    const captureSdkVersion = sdks[0]!.version;
    const runtimeDocuments = outcomeCapture.records.filter(({ record }) => record.kind === "telemetry")
      .map(({ record }) => record.document as Record<string, any> | undefined);
    const runtime = runtimeDocuments[0]?.runtime;
    if (runtimeDocuments.length !== 1 || runtimeDocuments[0]?.schemaVersion !== "ebo.factory-runtime/v1" || !runtime || typeof runtime !== "object") throw new Error("Retained Factory runtime document has an invalid capture format.");
    capture = markDeclaredVersion(capture, manifest.run.harness.version, [runtime.version]);
    capture = markDeclaredVersion(capture, captureSdkVersion, [runtime.sdkVersion]);
    capture = markDeclaredVersion(capture, captureAdapterVersion, [runtime.adapterVersion]);
    if (runtimeDocuments[0]?.effectiveConfiguration?.model !== manifest.run.model.id) throw new Error("Retained Factory model differs from the run manifest.");
    const native = qualifyFactoryCapture(capture as NormalizationInput<ProtocolObservation>, {
      sessionId: manifest.run.native?.sessionId, expectsCompletion, cliVersion: manifest.run.harness.version, sdkVersion: captureSdkVersion,
      adapterVersion: captureAdapterVersion,
    });
    const initialization = native.records.find(({ record }) => record.source === "ebo-factory-client"
      && (record.method === "droid.initialize_session" || record.method === "daemon.initialize_session"))?.record;
    const effective = runtimeDocuments[0]!.effectiveConfiguration;
    const selection = effective.modelSelection === undefined ? factoryModelSelection(manifest.run.model.id)
      : factoryModelSelection(effective.modelSelection.model, effective.modelSelection.route);
    if (selection.model !== manifest.run.model.id || effective.modelSelection !== undefined
      && digestMetadata(selection).value !== digestMetadata(effective.modelSelection).value) throw new Error("Retained Factory model route is invalid.");
    if (effective.settings?.modelId !== undefined && effective.settings.modelId !== selection.nativeModelId) throw new Error("Retained Factory effective selector differs from its route.");
    if (initialization !== undefined && (initialization.payload as Record<string, any>)?.params?.modelId !== selection.nativeModelId) throw new Error("Retained Factory initialization model differs from the manifest.");
    const composition = native.records.find(({ record }) => record.capability === "runtime-composition")?.record.evidence as Record<string, unknown> | undefined;
    if (selection.route.kind === "byok" && (effective.customModelSource !== "attempt-settings-override"
      || composition?.customModelSource !== "attempt-settings-override")) throw new Error("Retained Factory BYOK route lacks an attempt-owned settings override.");
    if (effective.modelSelection !== undefined && digestMetadata(composition?.modelSelection ?? null).value !== digestMetadata(selection).value) throw new Error("Retained Factory route differs from recorded composition.");
    if (composition?.binaryDigest !== runtime.binaryDigest) {
      throw new Error("Retained Factory runtime digest differs from native composition.");
    }
    dataset = (await describeAndValidateFactoryDataset(native)).dataset;
  } else if (harness === ANTIGRAVITY_HARNESS) {
    const documents = outcomeCapture.records.filter(r => r.record.kind === "telemetry").map(r => r.record.document as Record<string, any>);
    const runtime = documents[0]?.runtime;
    const versions = manifest.run.runtime.filter(r => r.name === ANTIGRAVITY_HARNESS);
    if (documents.length !== 1 || documents[0]?.schemaVersion !== "ebo.antigravity-runtime/v1" || versions.length !== 1
      || versions[0]!.source !== "Google" || runtime?.adapterVersion !== ANTIGRAVITY_ADAPTER_VERSION
      || runtime?.contractDigest !== ANTIGRAVITY_CONTRACT_DIGEST || manifest.run.model.provider !== "google"
      || documents[0]?.effectiveConfiguration?.model !== manifest.run.model.id
      || documents[0]?.effectiveConfiguration?.authentication !== "google-account") throw new Error("Retained Antigravity runtime document differs from the manifest.");
    const native = qualifyRetainedAntigravityCapture(capture as NormalizationInput<ProtocolObservation>, {
      sessionId: manifest.run.native?.sessionId, expectsCompletion, harnessVersion: manifest.run.harness.version,
      runtimeVersions: [runtime?.version, versions[0]!.version],
    });
    const init = native.records.find(r => r.record.kind === "frame" && (r.record.payload as any)?.event === "init")?.record.payload as any;
    if (init && init.init?.model !== manifest.run.model.id) throw new Error("Retained Antigravity native model differs from the manifest.");
    if (init && init.init?.permission_mode !== documents[0]?.effectiveConfiguration?.permissionMode) throw new Error("Retained Antigravity permission policy differs from its runtime evidence.");
    dataset = (await describeAndValidateAntigravityDataset(native)).dataset;
  } else if (harness === DEVIN_HARNESS) {
    // The native runtime document is the only runtime-version evidence; never fall back to the manifest pin alone.
    const telemetryDocuments = outcomeCapture.records.filter(({ record }) => record.kind === "telemetry").map(({ record }) => record.document as Record<string, any> | undefined);
    if (telemetryDocuments.length !== 1 || telemetryDocuments[0]?.schemaVersion !== "ebo.devin-telemetry/v1") {
      throw new Error("Retained Devin capture requires exactly one recognized ebo.devin-telemetry/v1 runtime document.");
    }
    const telemetryVersion = telemetryDocuments[0].runtime?.version;
    const runtimeVersions = manifest.run.runtime.filter(({ name }) => name === DEVIN_HARNESS).map(({ version }) => version);
    const native = qualifyRetainedDevinCapture(capture as NormalizationInput<ProtocolObservation>, {
      sessionId: manifest.run.native?.sessionId,
      expectsCompletion,
      harnessVersion: manifest.run.harness.version,
      runtimeVersions: [telemetryVersion, ...runtimeVersions],
    });
    dataset = (await describeAndValidateDevinDataset(native)).dataset;
  } else if (harness === "openhands-agent-server") {
    const native = capture as NormalizationInput<OpenHandsNativeRecord>;
    const sessionId = manifest.run.native?.sessionId;
    const serverInfo = native.records.filter(({ record }) => record.channel === "server-info");
    if (serverInfo.length !== 1) throw new Error("Retained OpenHands capture requires exactly one native server-info record.");
    for (const { record } of native.records) {
      if (record.channel === "server-info") capture = markDeclaredVersion(capture, manifest.run.harness.version, [record.payload.version]);
      if (record.session_id !== undefined && record.session_id !== sessionId
        || ["conversation-created", "websocket-status", "websocket-event", "rest-event", "conversation-final"].includes(record.channel)
          && (sessionId === undefined || record.session_id !== sessionId)
        || ["conversation-created", "conversation-final"].includes(record.channel) && record.payload.id !== sessionId) {
        throw new Error("Retained OpenHands conversation identity differs from the run manifest.");
      }
    }
    const finals = native.records.filter(({ record }) => record.channel === "conversation-final");
    if (expectsCompletion && (finals.length !== 1 || finals[0]!.record.payload.execution_status !== "finished")) {
      throw new Error("Completed retained OpenHands capture lacks owned finished conversation evidence.");
    }
    dataset = describeNormalizedDataset({ capture: { ...native, sourceLimitations: capture.sourceLimitations }, normalization: await normalizeOpenHandsCapture({ ...native, sourceLimitations: capture.sourceLimitations }),
      capabilityProfile: openHandsCapabilityProfile(manifest.run.harness.version), adapterVersion: manifest.run.harness.version,
      nativeType: (record) => typeof record.payload.kind === "string" ? record.payload.kind : record.channel });
  } else {
    const native = qualifyRetainedDeepSeekCapture(capture as NormalizationInput<DeepSeekNativeObservation>,
      manifest.run.native?.sessionId, expectsCompletion,
      manifest.run.runtime.find((component) => component.name === "@deepseek-ai/dsh-sdk-client")?.version ?? manifest.run.harness.version);
    capture.qualification = native.qualification;
    outcomeCapture.qualification = native.qualification;
    dataset = describeNormalizedDataset({ capture: native, normalization: normalizeDeepSeekCapture(native),
      capabilityProfile: createDeepSeekHarnessAdapter().normalization.capabilityProfile, adapterVersion: manifest.run.harness.version,
      nativeType: (record) => record.method ?? record.kind });
  }
  const coverage = await validateNormalizedDataset(dataset, resolver);
  return { capture, outcomeCapture, dataset, resolver, coverage };
}

function assertNativeEnvelope(harness: string, value: unknown, line: number): void {
  const fail = (): never => { throw new Error(`Invalid retained ${harness} native envelope at line ${line}.`); };
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail();
  const record = value as Record<string, unknown>;
  if (!Number.isSafeInteger(line) || line < 1 || record.sequence !== line) fail();
  if (harness === FACTORY_HARNESS) {
    assertProtocolObservation(value, line);
    if (value.source !== FACTORY_HARNESS && value.source !== "ebo-factory-client") fail();
    return;
  }
  if (harness === ANTIGRAVITY_HARNESS) {
    assertProtocolObservation(value, line);
    if (value.source !== ANTIGRAVITY_HARNESS && value.source !== ANTIGRAVITY_CLIENT) fail();
    if (value.source === ANTIGRAVITY_CLIENT && (value.kind !== "request" || value.method !== "user")) fail();
    return;
  }
  if (harness === DEVIN_HARNESS) {
    assertProtocolObservation(value, line);
    if (value.source !== DEVIN_HARNESS && value.source !== "ebo-devin-client") fail();
    if (value.source === "ebo-devin-client" && (!["request", "response", "notification"].includes(value.kind)
      || value.kind === "notification" && value.method !== "session/cancel")) fail();
    return;
  }
  if (harness === CODEX_HARNESS) {
    assertProtocolObservation(value, line);
    if (value.source !== CODEX_HARNESS && value.source !== "ebo-codex-client") fail();
    if (value.source === "ebo-codex-client" && (!["request", "response", "notification"].includes(value.kind)
      || value.kind === "notification" && value.method !== "initialized")) fail();
    return;
  }
  const optionalText = (fields: string[]) => fields.every((field) => record[field] === undefined
    || typeof record[field] === "string" && (record[field] as string).trim() !== "");
  if (harness === "openhands-agent-server") {
    if (record.schemaVersion !== "ebo.openhands-native-record/v1"
      || !["server-info", "conversation-create-response", "conversation-created", "websocket-status", "websocket-event", "conversation-final", "rest-event", "capture-error", "cleanup"].includes(String(record.channel))
      || record.payload === null || typeof record.payload !== "object" || Array.isArray(record.payload)
      || !optionalText(["session_id"]) || record.channelSequence !== undefined
        && (typeof record.channelSequence !== "number" || !Number.isSafeInteger(record.channelSequence) || record.channelSequence < 0)) fail();
    return;
  }
  if (record.schemaVersion !== "ebo.deepseek-native-observation/v1"
    || !["composition", "capability", "request", "response", "notification", "diagnostic", "error"].includes(String(record.kind))
    || typeof record.observedAt !== "string" || record.observedAt.trim() === ""
    || !optionalText(["method", "sessionId", "sourceIdentity"]) || record.stream !== undefined && record.stream !== "stderr"
    || ["request", "response", "notification"].includes(String(record.kind)) && typeof record.method !== "string") fail();
}

/** Retained observations qualify confidence; version disagreement never rejects reading. */
function retainedRuntimeProbeConflict(bundleRoot: string, manifest: RunManifest): boolean {
  if (!manifest.runtimeLock) return false;
  const descriptor = manifest.evidence.find((descriptor) => descriptor.id === manifest.runtimeLock!.launchArtifactId);
  if (!descriptor) return false; // Structural validation reports a missing diagnostic.
  const launch = JSON.parse(readBoundedFile(join(bundleRoot, descriptor.relativePath), "Retained runtime launch").toString("utf8")) as {
    role: string; roots?: {id: string}[]; probes?: {componentId: string; package: string; expectedVersion: string; actualVersion: string}[]};
  const primary = launch.roots?.[0]?.id;
  return (launch.probes ?? []).some((probe) => {
    const declarations = manifest.run.runtime.filter((component) => component.name === probe.package || component.name === probe.componentId
      || probe.componentId === primary && component.name === launch.role).map((component) => component.version);
    if (probe.componentId === primary) declarations.push(manifest.run.harness.version);
    return probe.expectedVersion !== probe.actualVersion || declarations.some((version) => version !== probe.actualVersion);
  });
}
