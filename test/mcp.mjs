import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setupMcp } from "../mcp-server.js";

const dir = mkdtempSync(join(tmpdir(), "flowplan-mcp-test-"));
const profile = { id: "test", name: "Test", server: "http://127.0.0.1:1234" };
const workspaceId = randomUUID();
const account = { id: randomUUID(), name: "Test User" };
const tools = [{
  name: "create_page",
  description: "Create a page",
  inputSchema: { type: "object", properties: { title: { type: "string" }, workspaceId: { type: "string" }, pageId: { type: "string" } }, required: ["title", "workspaceId"] },
  annotations: { readOnlyHint: false },
}];
let online = true;
let mode = "write";
let fingerprint = "session-1";
const submitted = [];
const client = {
  async desktopMcp(message, key) {
    if (!online) throw Object.assign(new Error("Network unavailable"), { kind: "offline" });
    if (!message.name) return { account, tools };
    assert.equal(message.accountId, account.id);
    assert.equal(message.scope.workspaceId, workspaceId);
    submitted.push({ message, key });
    return { id: message.arguments.pageId };
  },
};
const start = async () => {
  const host = setupMcp({
    userData: dir, version: "test", getProfile: () => profile, listProfiles: () => [profile],
    modeFor: () => mode, api: () => client, fingerprint: () => fingerprint, online: () => online,
  });
  await host.start();
  return host;
};
let host, processMcp;
async function connect() {
  processMcp = spawn(process.execPath, [fileURLToPath(new URL("../mcp-stdio.js", import.meta.url)), "--data-dir", dir, "--workspace", workspaceId],
    { stdio: ["pipe", "pipe", "inherit"] });
  const output = createInterface({ input: processMcp.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (method, params = {}) => {
    processMcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: ++id }) + "\n");
    const event = await output.next();
    assert(!event.done, method);
    const reply = JSON.parse(event.value);
    assert.equal(reply.id, id);
    assert(!reply.error, JSON.stringify(reply.error));
    return reply.result;
  };
}

try {
  host = await start();
  let rpc = await connect();
  assert.equal((await rpc("initialize")).serverInfo.name, "flowplan-desktop");
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  assert.equal((await call("get_context")).structuredContent.scope.workspaceId, workspaceId);

  online = false;
  const input = { requestId: "stable-batch", calls: [
    { name: "create_page", arguments: { workspaceId, title: "Queued page" } },
    { name: "create_page", arguments: { workspaceId } },
  ] };
  const { batchId, operations } = (await call("apply_batch", input)).structuredContent;
  assert.deepEqual(operations.map((operation) => operation.status), ["pending", "failed"]);
  assert.equal(submitted.length, 0);
  processMcp.kill();
  host.close();

  host = await start();
  rpc = await connect();
  await rpc("initialize");
  const replay = (await call("apply_batch", input)).structuredContent;
  assert.deepEqual(replay.operations.map((operation) => operation.operationId), operations.map((operation) => operation.operationId));
  online = true;
  await host.flush();
  const result = (await call("get_sync_status", { batchId })).structuredContent;
  assert.deepEqual(result.operations.map((operation) => operation.status), ["synced", "failed"]);
  await host.flush();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].key, operations[0].operationId);
  assert.equal(submitted[0].message.arguments.pageId, operations[0].id);

  mode = "read";
  assert(!(await rpc("tools/list")).tools.some((tool) => tool.name === "create_page"));
  assert.equal((await call("create_page", { workspaceId, title: "Out of scope" })).isError, true);
  fingerprint = "session-2";
  assert.equal((await call("get_sync_status", { batchId })).isError, true);
  console.log("Local MCP: scope and permissions, durable batch receipts, restart and one remote write");
} finally {
  processMcp?.kill();
  host?.close();
  rmSync(dir, { recursive: true, force: true });
}
