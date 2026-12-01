// Entry point for an MCP client's stdio transport. The running desktop
// holds the login and the queue; this process only relays JSON-RPC locally.
const fs = require("node:fs");
const { createConnection } = require("node:net");
const { createInterface } = require("node:readline");
const { parseArgs } = require("node:util");
const { connectionFile } = require("./mcp-server");

function connect() {
  const { values } = parseArgs({ options: {
    "data-dir": { type: "string" },
    profile: { type: "string" },
    workspace: { type: "string" },
    space: { type: "string" },
  } });
  if (!values["data-dir"]) throw new Error("Set --data-dir to the Flowplan desktop user data directory.");
  let binding;
  try {
    binding = JSON.parse(fs.readFileSync(connectionFile(values["data-dir"]), "utf8"));
  } catch {
    throw new Error("Start Flowplan Desktop and enable Local MCP for the profile.");
  }
  const socket = createConnection(binding.address);
  const fail = (error) => {
    process.exitCode = 1;
    process.stderr.write(`Flowplan Local MCP: ${error.message}\n`);
    process.stdin.pause();
    socket.destroy();
  };
  socket.on("error", fail);
  socket.on("close", () => process.stdin.pause());
  socket.on("connect", () => socket.write(JSON.stringify({
    token: binding.token,
    profileId: values.profile,
    scope: { workspaceId: values.workspace, spaceId: values.space },
    cwd: process.cwd(),
  }) + "\n"));
  let ready = false;
  createInterface({ input: socket, crlfDelay: Infinity }).on("line", (line) => {
    if (!ready) {
      const answer = JSON.parse(line);
      if (!answer.ready) return fail(new Error(answer.error || "Desktop connection refused."));
      ready = true;
      process.stdin.pipe(socket);
      return;
    }
    process.stdout.write(line + "\n");
  });
}

try {
  connect();
} catch (error) {
  process.stderr.write(`Flowplan Local MCP: ${error.message}\n`);
  process.exitCode = 1;
}
