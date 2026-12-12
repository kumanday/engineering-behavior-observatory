import { writeFileSync } from "node:fs";

const mode = process.argv.find(arg => arg.startsWith("--mode="))?.slice(7) ?? "success";
if (!process.argv.includes("daemon") || !process.argv.includes("ipc") || !process.send) process.exit(2);
const frame = value => process.send(JSON.stringify({
  jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: "1.417.0", ...value,
}));
const usage = { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheCreationTokens: 0, thinkingTokens: 0 };
let sessionId;
let turnId;
let permissionId;
function notify(notification, id = sessionId) {
  frame({ type: "notification", method: "daemon.session_notification", params: { sessionId: id, notification } });
}
function terminal(reason, id = sessionId, turn = turnId) {
  notify({ type: "agent_turn_completed", turnId: turn, reason, tokenUsage: usage }, id);
}
function finish() {
  notify({ type: "tool_result", toolUseId: "fixture-tool", messageId: "fixture-result", content: "created", isError: false });
  terminal("completed", "foreign-session");
  terminal("completed", sessionId, "foreign-turn");
  if (mode === "foreign-terminal") {
    setTimeout(() => process.exit(0), 50);
    return;
  }
  terminal("completed");
  if (mode === "duplicate-terminal") terminal("completed");
}
process.on("message", (raw) => {
  const request = JSON.parse(raw);
  if (request.type === "response" && request.id === permissionId) {
    writeFileSync("permission.json", JSON.stringify(request.result));
    if (request.result.selectedOption === "cancel") terminal("permission_rejected");
    else finish();
    return;
  }
  if (request.type !== "request") return;
  let result = {};
  if (request.method === "daemon.authenticate") {
    if (request.params.apiKey !== process.env.FACTORY_API_KEY) process.exit(3);
    result = { userId: "fixture-user", orgId: "fixture-org" };
  }
  if (request.method === "daemon.initialize_session") {
    if (request.params.token !== process.env.FACTORY_API_KEY || request.params.cwd !== process.cwd()) process.exit(4);
    const { modelId, reasoningEffort, autonomyLevel, interactionMode } = request.params;
    sessionId = request.params.sessionId;
    result = { sessionId: mode === "foreign-init" ? "foreign-session" : sessionId,
      session: { messages: [] }, settings: { modelId, reasoningEffort, autonomyLevel, interactionMode } };
  }
  if (request.method === "daemon.add_user_message") result = { success: true };
  frame({ type: "response", id: request.id, result });
  if (request.method === "daemon.close_session") { setImmediate(() => process.exit(0)); return; }
  if (request.method === "daemon.interrupt_session") { terminal("cancelled"); return; }
  if (request.method !== "daemon.add_user_message") return;
  if (request.params.sessionId !== sessionId) process.exit(5);
  turnId = request.params.messageId;
  writeFileSync("factory-proof.txt", "created in the owned workspace\n");
  notify({ type: "tool_call", toolUse: { type: "tool_use", id: "fixture-tool", name: "Create", input: { path: "factory-proof.txt" } } });
  if (mode === "malformed") { process.send("{malformed native IPC"); return; }
  if (mode === "interrupt") return;
  if (mode === "permission") {
    permissionId = "fixture-permission";
    frame({ type: "request", id: permissionId, method: "daemon.request_permission", params: {
      sessionId, toolUses: [], options: [{ value: "proceed_once", label: "Proceed once" }, { value: "cancel", label: "Cancel" }],
    } });
    return;
  }
  notify({ type: "unknown_daemon_notification", marker: "retained before validation" });
  finish();
});
if (mode !== "no-ready") process.send({ type: "factory.daemon.ready", pid: process.pid, version: "1.31.0" });
