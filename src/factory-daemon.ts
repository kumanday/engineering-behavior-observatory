import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type * as DaemonSdk from "@factory/droid-sdk-daemon/node";
import { RequestPermissionRequestSchema, SessionNotificationSchema } from "@factory/droid-sdk";
import { assertNoDuplicateJsonKeys } from "./artifacts.js";
import type { FactoryCaptureRequest } from "./factory-droid.js";
import { spawnProtocolProcess } from "./process-protocol.js";

export const FACTORY_DAEMON_SDK_VERSION = "0.12.0";
export const FACTORY_DAEMON_SOURCE = "factory-droid";
export const FACTORY_DAEMON_CLIENT = "ebo-factory-client";

/** The npm launcher starts the platform executable without forwarding Node IPC. */
export async function factoryDaemonExecutable(executable: string, fixtureArgs?: readonly string[]): Promise<string> {
  if (fixtureArgs !== undefined) return executable;
  const resolvePackage = createRequire(executable).resolve;
  const platformPackage = resolvePackage(`@factory/cli-${process.platform}-${process.arch}/package.json`);
  return realpath(join(dirname(platformPackage), "bin", process.platform === "win32" ? "droid.exe" : "droid"));
}

export class RecordingFactoryDaemon {
  readonly child;
  readonly fatal: Promise<never>;
  sessionId?: string;
  terminal?: Record<string, unknown>;
  private promptId?: string;
  private closing = false;
  private readonly client: InstanceType<typeof DaemonSdk.DaemonClient>;
  private readonly ready = Promise.withResolvers<void>();
  private readonly settled = Promise.withResolvers<void>();
  private readonly failure = Promise.withResolvers<never>();
  private readonly startupDeadline: ReturnType<typeof setTimeout>;

  constructor(
    private readonly request: FactoryCaptureRequest,
    sdk: typeof DaemonSdk,
    env: NodeJS.ProcessEnv,
    private readonly credential: string,
  ) {
    const redact = (raw: string) => raw.replaceAll(JSON.stringify(credential).slice(1, -1), "[REDACTED]");
    this.fatal = this.failure.promise;
    void this.fatal.catch(() => undefined);
    let receive: ((raw: string) => void) | undefined;
    this.child = spawnProtocolProcess({
      command: request.configuration.executable,
      args: [...(request.configuration.executableArgs ?? []), "daemon", "--listen", "ipc",
        "--no-telemetry", "--no-cloud-sync"],
      cwd: request.workspacePath, env, source: FACTORY_DAEMON_SOURCE, evidencePath: request.evidencePath,
      shutdownGraceMs: request.shutdownGraceMs,
      maxLineBytes: request.maxLineBytes, maxInMemoryObservations: request.maxInMemoryObservations,
      ipc: {
        redact,
        onMessage: (payload, raw) => {
          const frame = object(payload);
          if (raw === undefined) {
            if (frame?.type === "factory.daemon.ready" && frame.pid === this.child.pid
              && frame.version === request.configuration.version) this.ready.resolve();
            else this.failure.reject(new Error("Factory daemon sent an unexpected readiness message."));
          } else {
            assertNoDuplicateJsonKeys(raw);
            receive?.(raw);
          }
        },
      },
    });
    this.client = new sdk.DaemonClient({
      machineType: sdk.MachineType.Local,
      transport: new sdk.IpcDaemonClientTransport({
        isAvailable: () => this.child.ipcConnected,
        onDisconnect: (callback) => this.child.onIpcDisconnect(callback),
        onMessage: (callback) => {
          receive = callback;
          return () => { receive = undefined; };
        },
        sendMessage: async (raw) => {
          const frame = JSON.parse(redact(raw)) as Record<string, unknown>;
          const params = object(frame.params);
          const sensitive = frame.method === "daemon.authenticate" || params?.token !== undefined || raw !== redact(raw);
          if (params?.token !== undefined) params.token = "[REDACTED]";
          await this.child.evidence.recordRequest({
            source: FACTORY_DAEMON_CLIENT, method: typeof frame.method === "string" ? frame.method : "jsonrpc-response",
            ...(typeof frame.id === "string" || typeof frame.id === "number" ? { id: frame.id } : {}),
            ...(sensitive ? {} : { raw }), payload: frame,
          });
          await this.child.sendIpc(raw);
        },
      }),
    });
    this.client.onConnectionError(() => this.failure.reject(new Error("Factory daemon IPC connection failed.")));
    this.client.onConnectionClose(() => {
      if (!this.closing) this.failure.reject(new Error("Factory daemon IPC closed before capture settled."));
    });
    this.startupDeadline = setTimeout(() => this.failure.reject(new Error("Factory daemon did not start within 15 seconds.")), 15_000);
    this.startupDeadline.unref();
    this.client.onTransportMessage((frame) => {
      void this.handleFrame(frame, sdk).catch(this.failure.reject);
    });
    void this.child.wait().then(() => {
      if (!this.closing) this.failure.reject(new Error("Factory daemon exited before capture settled."));
    });
  }

  async create(modelId: string, sdk: typeof DaemonSdk): Promise<{
    id: string;
    settings: { modelId?: string; reasoningEffort?: string; autonomyLevel?: string; interactionMode?: string };
    interrupt: () => Promise<unknown>;
    close: () => Promise<unknown>;
  }> {
    const { configuration, workspacePath } = this.request;
    await this.ready.promise;
    await this.client.connect(sdk.IPC_DAEMON_URL);
    await this.client.authenticate({ caller: "cli", apiKey: this.credential });
    const id = randomUUID();
    const session = await this.client.initializeSession({
      sessionId: id, machineId: sdk.LOCAL_MACHINE_ID, cwd: workspacePath, token: this.credential,
      modelId, reasoningEffort: configuration.reasoningEffort as DaemonSdk.ReasoningEffort,
      autonomyLevel: configuration.autonomyLevel as DaemonSdk.AutonomyLevel,
      interactionMode: sdk.DroidInteractionMode.Auto,
    });
    clearTimeout(this.startupDeadline);
    if (session.sessionId !== id) throw new Error("Factory daemon returned a foreign session identity.");
    this.sessionId = id;
    return {
      id, settings: session.settings,
      interrupt: () => this.client.interruptSession({ sessionId: id }),
      close: () => this.client.closeSession({ sessionId: id }),
    };
  }

  async turn(prompt: string) {
    if (this.sessionId === undefined || this.promptId !== undefined) throw new Error("Factory daemon requires one owned prompt.");
    this.promptId = randomUUID();
    await this.client.addUserMessage({ sessionId: this.sessionId, messageId: this.promptId, text: prompt, withdrawable: true });
    await this.settled.promise;
  }

  async close() {
    this.closing = true;
    clearTimeout(this.startupDeadline);
    this.client.destroy();
    this.child.disconnectIpc();
    await Promise.race([this.child.wait(), delay(this.request.shutdownGraceMs, undefined, { ref: false })]);
    await this.child.shutdown();
  }

  private async handleFrame(message: unknown, sdk: typeof DaemonSdk) {
    const frame = object(message);
    const params = object(frame?.params);
    if (this.sessionId === undefined || params?.sessionId !== this.sessionId) return;
    if (frame?.method === "daemon.session_notification" && !params.observed) {
      const notification = object(params.notification);
      if (notification?.type === "agent_turn_completed" && this.promptId !== undefined && notification.turnId === this.promptId) {
        if (this.terminal !== undefined || !SessionNotificationSchema.safeParse({ ...frame, method: "droid.session_notification" }).success) {
          throw new Error("Factory daemon emitted duplicate or invalid owned turn evidence.");
        }
        this.terminal = notification;
        this.settled.resolve();
      }
    } else if (frame?.method === "daemon.request_permission" && typeof frame.id === "string") {
      const parsed = RequestPermissionRequestSchema.safeParse({ ...frame, method: "droid.request_permission" });
      if (!parsed.success) throw new Error("Factory daemon sent an invalid owned permission request.");
      const allowed = this.request.configuration.permissionDecision === "proceed_once"
        && parsed.data.params.options.some(({ value }) => value === sdk.ToolConfirmationOutcome.ProceedOnce);
      await this.client.sendConfirmedPermissionResponse(frame.id, {
        sessionId: this.sessionId,
        selectedOption: allowed ? sdk.ToolConfirmationOutcome.ProceedOnce : sdk.ToolConfirmationOutcome.Cancel,
      });
    } else if (frame?.method === "daemon.ask_user" && typeof frame.id === "string") {
      await this.client.sendConfirmedAskUserResponse(frame.id, { sessionId: this.sessionId, cancelled: true, answers: [] });
    }
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
