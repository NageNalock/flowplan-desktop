// Local MCP for the signed-in desktop. A write is put on disk before it
// receives a receipt. The profile session sends it later with the same key.
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createStore } = require("./capture-store");

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const createIds = { create_page: "pageId", create_database: "pageId", create_record: "recordId", upload_file: "fileId" };
const requestOptions = {
  requestId: { type: "string", minLength: 1, maxLength: 128, description: "Use the same value when retrying the same write." },
  dependsOn: { type: "array", items: { type: "string" }, description: "Operation IDs that must have synced first." },
};
const readSource = { type: "string", enum: ["local", "remote"], description: "Omit to use the instance when reachable, with a local fallback." };
const object = (properties, required = []) => ({ type: "object", properties, required });
const string = { type: "string" };
const receiptSchema = object({
  operationId: string, requestId: string, batchId: string, index: { type: "integer" }, id: string, url: string, tool: string,
  status: { type: "string", enum: ["pending", "waiting_for_dependencies", "synced", "failed"] },
  waitingFor: { type: "array", items: string }, result: { type: "object" },
  error: object({ message: string, status: { type: "integer" }, retryable: { type: "boolean" } }, ["message", "retryable"]),
}, ["operationId", "tool", "status"]);
const operationList = { type: "array", items: receiptSchema };
const readSchema = object({
  dataSource: { type: "string", enum: ["local", "remote"] }, fetchedAt: string,
  nextOffset: { type: ["integer", "null"] }, truncated: { type: "boolean" },
}, ["dataSource"]);
const localTool = (name, description, inputSchema, write = false) => ({
  name, description, inputSchema,
  annotations: { readOnlyHint: !write, destructiveHint: false, openWorldHint: false },
});
const localTools = [
  localTool("get_context", "The desktop connection's account, profile, instance, permissions and scope.", object({})),
  localTool("get_sync_status", "Get receipts by operation ID or batch ID. Omit both for recent writes.", object({ operationId: string, batchId: string })),
  localTool("retry_sync", "Retry a failed operation or all failed items of a batch, using their original request IDs.",
    object({ operationId: string, batchId: string }), true),
  localTool("apply_batch", "Queue up to 200 writes in order. Returns each operation, resource ID and any error. Pass stable request IDs and use IDs chosen by the caller for references within the batch.",
    object({ requestId: requestOptions.requestId, calls: { type: "array", minItems: 1, maxItems: 200, items: object({ name: string, arguments: { type: "object" } }, ["name"]) } }, ["calls"]), true),
  localTool("upload_file", "Queue a local file upload to a page or database. The returned URL can be used in Markdown or its ID in a file field. Relative paths are relative to the MCP process.",
    object({ pageId: string, path: string, fileId: string, ...requestOptions }, ["pageId", "path"]), true),
  localTool("download_file", "Download an accessible Flowplan attachment to a new local file. Returns its path.", object({ fileId: string, readSource }, ["fileId"])),
];
const digest = (value) => createHash("sha256").update(value).digest("hex");
const jsonLine = (stream, value) => stream.write(JSON.stringify(value) + "\n");
const transient = (error) => ["offline", "in-progress", "signed-out"].includes(error.kind) || error.status === 429 || error.status >= 500;
const cacheableFailure = (error) => error.kind === "offline" || error.status === 429 || error.status >= 500;
const scopeKey = (scope) => JSON.stringify([scope.workspaceId ?? null, scope.spaceId ?? null]);
const cleanScope = ({ workspaceId, spaceId } = {}) => ({
  ...(uuid.test(workspaceId) ? { workspaceId } : {}),
  ...(uuid.test(spaceId) ? { spaceId } : {}),
});
const normalize = (value) => ({
  manifest: value.manifest || null,
  reads: Array.isArray(value.reads) ? value.reads : [],
  operations: Array.isArray(value.operations) ? value.operations : [],
});

function connectionFile(userData) {
  return path.join(userData, "mcp", "connection.json");
}
function socketAddress(userData) {
  const name = `flowplan-mcp-${digest(path.resolve(userData)).slice(0, 16)}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(tmpdir(), name, "socket");
}

function setupMcp({ userData, cipher, version, getProfile, listProfiles, modeFor, api, fingerprint, online }) {
  const directory = path.join(userData, "mcp");
  const store = createStore({ dir: directory, cipher, normalize });
  const states = new Map();
  const sessions = new Set();
  const nextTry = new Map();
  const address = socketAddress(userData);
  const token = randomBytes(32).toString("hex");
  let server;
  let starting;
  let timer;
  let flushing = false;

  function stateFor(profile) {
    if (!states.has(profile.id)) states.set(profile.id, store.load(profile.id));
    return states.get(profile.id);
  }
  const save = (profile) => store.save(profile.id, stateFor(profile));
  const filePath = (profile, id) => path.join(directory, "uploads", profile.id, id);

  async function bind(options) {
    if ((options.scope?.workspaceId && !uuid.test(options.scope.workspaceId)) || (options.scope?.spaceId && !uuid.test(options.scope.spaceId)))
      throw new Error("Workspace and space must be Flowplan UUIDs.");
    const profile = getProfile(options.profileId);
    if (!profile || modeFor(profile.id) === "off") throw new Error("Enable Local MCP for the Flowplan profile in desktop settings.");
    const sessionFingerprint = await fingerprint(profile);
    if (!sessionFingerprint) throw new Error("Sign in to the Flowplan desktop profile.");
    const state = stateFor(profile);
    try {
      const manifest = await api(profile).desktopMcp({});
      if (state.manifest?.account.id !== manifest.account.id || state.manifest?.origin !== profile.server) state.reads = [];
      state.manifest = { ...manifest, fingerprint: sessionFingerprint, origin: profile.server };
      save(profile);
    } catch (error) {
      if (!cacheableFailure(error) || state.manifest?.fingerprint !== sessionFingerprint || state.manifest?.origin !== profile.server) throw error;
    }
    return { profile, manifest: state.manifest, scope: cleanScope(options.scope), cwd: options.cwd || process.cwd() };
  }

  function toolsFor(connection) {
    const access = modeFor(connection.profile.id);
    return [...connection.manifest.tools.map((tool) => ({
      ...tool,
      inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...(tool.annotations.readOnlyHint ? { readSource } : requestOptions) } },
    })), ...localTools].filter((tool) => access === "write" || tool.annotations.readOnlyHint).map((tool) => ({
      ...tool,
      outputSchema: tool.name === "apply_batch" ? object({ batchId: string, operations: operationList }, ["batchId", "operations"])
        : ["get_sync_status", "retry_sync"].includes(tool.name) ? object({ operations: operationList, truncated: { type: "boolean" } }, ["operations"])
        : tool.name === "get_context" ? object({ profileId: string, instance: string, account: object({ id: string, name: string }), access: string, online: { type: "boolean" } }, ["profileId", "instance", "account", "access", "online"])
        : tool.annotations.readOnlyHint ? readSchema : receiptSchema,
    }));
  }
  function toolFor(connection, name) {
    const tool = localTools.find((item) => item.name === name) ?? connection.manifest.tools.find((item) => item.name === name);
    return tool && (tool.annotations.readOnlyHint || modeFor(connection.profile.id) === "write") ? tool : null;
  }

  function envelope(connection, name, args) {
    return { accountId: connection.manifest.account.id, scope: connection.scope, name, arguments: args };
  }
  function owned(connection, operation) {
    return operation.accountId === connection.manifest.account.id && operation.origin === connection.profile.server &&
      scopeKey(operation.scope) === scopeKey(connection.scope);
  }
  function receipt(operation, all) {
    const dependencies = operation.dependsOn.filter((id) => all.find((item) => item.operationId === id)?.status !== "synced");
    return {
      operationId: operation.operationId, requestId: operation.requestId, batchId: operation.batchId, index: operation.index,
      ...(operation.resourceId ? { id: operation.resourceId } : {}),
      ...(operation.name === "upload_file" ? { url: `/api/files/${operation.resourceId}` } : {}),
      tool: operation.name,
      status: operation.status === "pending" && dependencies.length ? "waiting_for_dependencies" : operation.status,
      ...(dependencies.length ? { waitingFor: dependencies } : {}),
      ...(operation.result ? { result: operation.result } : {}),
      ...(operation.error ? { error: operation.error } : {}),
    };
  }

  function enqueue(connection, name, input, operations) {
    const { requestId, dependsOn = [], ...args } = input;
    const descriptor = toolFor(connection, name);
    if (!descriptor || descriptor.annotations.readOnlyHint || ["apply_batch", "retry_sync"].includes(name))
      throw new Error(`Unknown or unavailable write tool: ${name}`);
    for (const required of descriptor.inputSchema.required ?? [])
      if (args[required] === undefined) throw new Error(`Missing ${required} for ${name}.`);
    if (requestId !== undefined && (typeof requestId !== "string" || !requestId || requestId.length > 128))
      throw new Error("requestId must be a nonempty string of up to 128 characters.");
    if (!Array.isArray(dependsOn) || dependsOn.some((id) => typeof id !== "string")) throw new Error("dependsOn must contain operation IDs.");
    const hash = digest(JSON.stringify([name, args, dependsOn]));
    const previous = requestId && operations.find((item) => owned(connection, item) && item.requestId === requestId);
    if (previous) {
      if (previous.hash !== hash) throw new Error("This requestId already belongs to a different write.");
      return previous;
    }
    const related = operations.filter((item) => owned(connection, item));
    if (dependsOn.some((id) => !related.some((item) => item.operationId === id))) throw new Error("Unknown dependency operation.");
    // Page, record, parent, and attachment IDs in the payload refer to the
    // matching earlier creation, even when they were queued separately.
    const references = new Set(JSON.stringify(args).match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi) ?? []);
    const dependencies = new Set(dependsOn);
    for (const item of related)
      if (item.resourceId && references.has(item.resourceId) && item.status !== "synced") dependencies.add(item.operationId);
    const operationId = randomUUID();
    const resourceKey = createIds[name];
    if (resourceKey && args[resourceKey] !== undefined && !uuid.test(args[resourceKey])) throw new Error(`${resourceKey} must be a UUID.`);
    const resourceId = resourceKey && (args[resourceKey] ?? randomUUID());
    if (resourceKey) args[resourceKey] = resourceId;
    if (name === "upload_file") {
      if (!uuid.test(args.pageId) || typeof args.path !== "string") throw new Error("Provide a page ID and a local file path.");
      const source = path.resolve(connection.cwd, args.path);
      const stat = fs.statSync(source);
      if (!stat.isFile()) throw new Error("Choose a local file to upload.");
      const destination = filePath(connection.profile, operationId);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.copyFileSync(source, destination);
      fs.chmodSync(destination, 0o600);
      args.filename = path.basename(source);
      delete args.path;
    }
    const operation = {
      operationId, requestId, resourceId, name, args, hash, dependsOn: [...dependencies],
      scope: connection.scope, accountId: connection.manifest.account.id, origin: connection.profile.server,
      status: "pending",
    };
    operations.push(operation);
    return operation;
  }
  function queue(connection, items, batch) {
    const { profile } = connection;
    const state = stateFor(profile);
    const operations = state.operations.slice();
    const writes = items.map(({ name, arguments: input }, index) => {
      const args = batch ? { ...input, requestId: `${batch.id}-${index}` } : input ?? {};
      try {
        const operation = enqueue(connection, name, args, operations);
        if (batch) Object.assign(operation, { batchId: batch.id, batchHash: batch.hash, index });
        return operation;
      } catch (error) {
        if (!batch) throw error;
        const operation = {
          operationId: randomUUID(), requestId: args.requestId, batchId: batch.id, batchHash: batch.hash, index,
          name, status: "failed", error: { message: error.message, retryable: false }, dependsOn: [],
          accountId: connection.manifest.account.id, scope: connection.scope, origin: profile.server,
        };
        operations.push(operation);
        return operation;
      }
    });
    try {
      store.save(profile.id, { ...state, operations });
    } catch (error) {
      for (const op of operations.slice(state.operations.length))
        if (op.name === "upload_file") fs.rmSync(filePath(profile, op.operationId), { force: true });
      throw error;
    }
    state.operations = operations;
    nextTry.delete(profile.id);
    void flush();
    return writes.map((operation) => receipt(operation, operations));
  }

  async function flush() {
    if (flushing || !online()) return;
    flushing = true;
    try {
      for (const profile of listProfiles()) {
        if (modeFor(profile.id) !== "write" || Date.now() < (nextTry.get(profile.id) || 0)) continue;
        const state = stateFor(profile);
        const operations = state.operations;
        for (const op of operations) {
          if (!online() || modeFor(profile.id) !== "write") break;
          if (op.status !== "pending" || op.origin !== profile.server ||
              !op.dependsOn.every((id) => operations.find((item) => item.operationId === id)?.status === "synced")) continue;
          const target = api(profile);
          try {
            const { accountId, scope, args } = op;
            op.result = op.name === "upload_file"
              ? await target.desktopMcpUpload({
                  accountId, scope, pageId: args.pageId, fileId: args.fileId, key: op.operationId,
                  file: { name: args.filename, blob: await fs.openAsBlob(filePath(profile, op.operationId)) },
                })
              : await target.desktopMcp({ name: op.name, accountId, scope, arguments: args }, op.operationId);
          } catch (error) {
            if (!getProfile(profile.id)) break;
            if (transient(error)) {
              nextTry.set(profile.id, Date.now() + 5000);
              break;
            }
            op.status = "failed";
            op.error = { message: error.message, status: error.status ?? 0, retryable: [0, 403, 404, 409, 423].includes(error.status ?? 0) };
            save(profile);
            continue;
          }
          if (!getProfile(profile.id)) break;
          op.status = "synced";
          delete op.args;
          delete op.error;
          save(profile);
          if (op.name === "upload_file") fs.rmSync(filePath(profile, op.operationId), { force: true });
          // Keep the last observed state for offline reads, but never use
          // it when callers explicitly ask for a server read.
        }
      }
    } catch (error) {
      console.error("Flowplan MCP sync:", error.message);
    } finally {
      flushing = false;
    }
  }

  function localAddition(connection, name, args) {
    const key = { read_page: "pageId", get_database: "databaseId", get_record: "recordId" }[name];
    if (!key || (name === "read_page" && args.scope && args.scope !== "full")) return null;
    const operation = stateFor(connection.profile).operations.find((item) => owned(connection, item) && item.status === "pending" &&
      item.resourceId === args[key] && createIds[item.name] === key.replace("database", "page") && item.args);
    if (!operation) return null;
    const value = operation.args;
    const url = connection.profile.server + "/#page=" + (value.databaseId ?? operation.resourceId) + (name === "get_record" ? "&row=" + operation.resourceId : "");
    return {
      id: operation.resourceId, url, status: "pending", dataSource: "local",
      ...(name === "read_page" ? { title: value.title, kind: value.kind || (operation.name === "create_database" ? "database" : "document"), parentId: value.parentId, markdown: value.markdown ?? "" }
        : name === "get_database" ? { title: value.title, fields: value.fields ?? [], views: value.views ?? [] }
        : { databaseId: value.databaseId, properties: value.properties ?? {}, document: value.document ?? "" }),
    };
  }

  async function download(connection, args) {
    if (!uuid.test(args.fileId)) throw new Error("Provide an attachment UUID.");
    const response = await api(connection.profile).desktopMcpDownload({ ...envelope(connection), fileId: args.fileId });
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get("content-disposition") || "")?.[1];
    const filename = path.basename(encoded ? decodeURIComponent(encoded) : args.fileId).replace(/[\\/:*?"<>|]/g, "_") || args.fileId;
    const target = path.join(directory, "downloads");
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    const file = path.join(fs.mkdtempSync(path.join(target, "file-")), filename);
    try {
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(file, { mode: 0o600 }));
    } catch (error) {
      fs.rmSync(file, { force: true });
      throw error;
    }
    return { id: args.fileId, path: file, filename, mime: response.headers.get("content-type") };
  }

  async function read(connection, name, { readSource: source, ...args }) {
    const state = stateFor(connection.profile);
    const key = digest(JSON.stringify(envelope(connection, name, args)));
    const cached = () => localAddition(connection, name, args) ??
      state.reads.find((entry) => entry.key === key)?.value ?? null;
    if (source === "local") {
      const value = cached();
      if (value !== null) return { ...value, dataSource: "local" };
      throw new Error("There is no local result for this request.");
    }
    try {
      const value = name === "download_file" ? await download(connection, args) : await api(connection.profile).desktopMcp(envelope(connection, name, args));
      const result = { ...value, dataSource: "remote", fetchedAt: new Date().toISOString() };
      state.reads = [...state.reads.filter((entry) => entry.key !== key).slice(-79), { key, value: result }];
      save(connection.profile);
      return result;
    } catch (error) {
      const local = source !== "remote" && cacheableFailure(error) && cached();
      if (local) return { ...local, dataSource: "local" };
      throw error;
    }
  }

  async function call(connection, name, args) {
    const { profile, manifest, scope } = connection;
    const access = modeFor(profile.id);
    if (getProfile(profile.id)?.server !== profile.server || access === "off" || await fingerprint(profile) !== manifest.fingerprint)
      throw new Error("The Flowplan profile or login changed. Reconnect to Local MCP.");
    if (name === "get_context") return { profileId: profile.id, profile: profile.name, instance: profile.server, account: manifest.account, scope, access, online: online() };
    const descriptor = toolFor(connection, name);
    if (!descriptor) throw new Error(`Unknown or unavailable tool: ${name}`);
    const operations = stateFor(profile).operations;
    if (name === "get_sync_status" || name === "retry_sync") {
      if (name === "retry_sync" && !args.operationId && !args.batchId) throw new Error("Specify an operation ID or batch ID.");
      const found = operations.filter((op) => owned(connection, op) && (!args.operationId || args.operationId === op.operationId) && (!args.batchId || args.batchId === op.batchId));
      if ((args.operationId || args.batchId) && !found.length) throw new Error("Operation or batch not found.");
      if (name === "retry_sync") {
        for (const op of found) if (op.status === "failed" && op.error?.retryable) {
          op.status = "pending";
          delete op.error;
        }
        save(profile);
        nextTry.delete(profile.id);
        void flush();
      }
      return { operations: (args.operationId || args.batchId ? found : found.slice(-100)).map((op) => receipt(op, operations)), truncated: !args.operationId && !args.batchId && found.length > 100 };
    }
    if (name === "apply_batch") {
      if (!Array.isArray(args.calls) || !args.calls.length || args.calls.length > 200 || args.calls.some((c) => !c || typeof c.name !== "string"))
        throw new Error("Provide 1–200 write calls.");
      const batchId = args.requestId ? digest(JSON.stringify([manifest.account.id, scopeKey(scope), args.requestId])) : randomUUID();
      const hash = digest(JSON.stringify(args.calls));
      const previous = operations.filter((item) => owned(connection, item) && item.batchId === batchId);
      if (previous.length && previous[0].batchHash !== hash) throw new Error("This requestId already belongs to a different batch.");
      return { batchId, operations: previous.length ? previous.map((op) => receipt(op, operations)) : queue(connection, args.calls, { id: batchId, hash }) };
    }
    if (!descriptor.annotations.readOnlyHint) return queue(connection, [{ name, arguments: args }])[0];
    return await read(connection, name, args);
  }

  async function respond(connection, message) {
    const { id, method, params = {} } = message;
    if (id === undefined) return;
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      serverInfo: { name: "flowplan-desktop", title: "Flowplan Desktop", version },
      capabilities: { tools: {} },
      instructions: "Writes return a local receipt. Check get_sync_status, then read the result with readSource: remote to verify it on the instance.",
    });
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: toolsFor(connection) });
    if (method === "tools/call") {
      try {
        const data = await call(connection, params.name, params.arguments ?? {});
        return reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        return reply({ isError: true, content: [{ type: "text", text: error.message }] });
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found." } };
  }

  async function socketClient(socket) {
    sessions.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sessions.delete(socket));
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    let connection;
    try {
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (!connection) {
          if (message.token !== token) throw new Error("Invalid local connection.");
          connection = await bind(message);
          jsonLine(socket, { ready: true });
        } else {
          const answer = await respond(connection, message);
          if (answer) jsonLine(socket, answer);
        }
      }
    } catch (error) {
      socket.end(JSON.stringify({ error: error.message }) + "\n");
    }
  }

  function start() {
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      if (process.platform !== "win32") {
        const parent = path.dirname(address);
        fs.mkdirSync(parent, { mode: 0o700, recursive: true });
        const info = fs.statSync(parent);
        if (info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error("The Local MCP socket directory must be private.");
        fs.rmSync(address, { force: true });
      }
      server = createServer((socket) => void socketClient(socket));
      server.once("error", reject);
      server.listen(address, () => {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.writeFileSync(connectionFile(userData), JSON.stringify({ address, token }), { mode: 0o600 });
        timer = setInterval(() => void flush(), 2500);
        timer.unref();
        void flush();
        resolve();
      });
    }).catch((error) => {
      starting = null;
      throw error;
    });
    return starting;
  }
  function close() {
    clearInterval(timer);
    for (const socket of sessions) socket.destroy();
    if (server) {
      server.close();
      fs.rmSync(connectionFile(userData), { force: true });
    }
  }
  function forgetProfile(id) {
    states.delete(id);
    nextTry.delete(id);
    store.remove(id);
    fs.rmSync(path.join(directory, "uploads", id), { recursive: true, force: true });
  }
  return { start, close, flush, forgetProfile };
}

module.exports = { setupMcp, connectionFile };
