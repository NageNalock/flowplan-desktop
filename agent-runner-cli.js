#!/usr/bin/env node
// Headless Remote Agent Runner daemon entry point for Flowplan Desktop.
// Uses the same agent-runner.js engine and Flowplan config.json, authenticating
// via a Flowplan personal write API token (Authorization: Bearer fp_...), so it
// can run unattended via LaunchAgent/systemd without touching the desktop GUI
// or macOS Keychain dialogs.
const fs = require("node:fs");
const path = require("node:path");
const { createInstanceApi } = require("./instance-api");
const { setupAgentRunner, cleanRunnerConfig, defaultRunnerConfig } = require("./agent-runner");
const pkg = require("./package.json");

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--data-dir" && argv[i + 1]) out.dataDir = argv[++i];
    else if (k === "--profile" && argv[i + 1]) out.profileId = argv[++i];
    else if (k === "--token-file" && argv[i + 1]) out.tokenFile = argv[++i];
    else if (k === "--server" && argv[i + 1]) out.server = argv[++i];
    else if (k === "--version" && argv[i + 1]) out.version = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv);
const dataDir = args.dataDir || process.env.FLOWPLAN_DATA_DIR;
if (!dataDir) {
  console.error("Usage: agent-runner-cli.js --data-dir <dir> [--profile <id>] [--token-file <file>]");
  process.exit(2);
}

const configPath = path.join(dataDir, "config.json");
const readConfig = () => {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return {};
  }
};
const writeConfig = (patch) => {
  const next = { ...readConfig(), ...patch };
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, configPath);
};

const tokenFile = args.tokenFile || path.join(dataDir, "agent-runner-token");
const token = (process.env.FLOWPLAN_AGENT_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8") : "")).trim();
if (!token) {
  console.error("Missing Flowplan API token (set FLOWPLAN_AGENT_TOKEN or create --token-file).");
  process.exit(2);
}

function resolveProfile() {
  const cfg = readConfig();
  const list = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  const wantedId = args.profileId || cfg.activeProfile || list[0]?.id;
  const found = list.find((p) => p && p.id === wantedId) || list[0];
  if (found) return found;
  if (args.server) return { id: wantedId || "default", name: "default", server: args.server };
  return null;
}

const profile = resolveProfile();
if (!profile || !profile.server) {
  console.error("No Flowplan profile found in config.json.");
  process.exit(2);
}

const api = createInstanceApi({
  origin: new URL(profile.server).origin,
  fetch: globalThis.fetch.bind(globalThis),
  bearerToken: token,
});

const runner = setupAgentRunner({
  userData: dataDir,
  version: args.version || process.env.FLOWPLAN_APP_VERSION || pkg.version || "",
  getProfile: (id) => (!id || id === profile.id ? profile : null),
  listProfiles: () => [profile],
  configFor: (id) => {
    const all = readConfig().agentRunner;
    return cleanRunnerConfig(all?.[id], { ...defaultRunnerConfig(), enabled: true });
  },
  saveConfigFor: (id, cfg) => {
    const prev = readConfig().agentRunner;
    const next = prev && typeof prev === "object" ? { ...prev } : {};
    next[id] = cleanRunnerConfig(cfg, defaultRunnerConfig());
    writeConfig({ agentRunner: next });
  },
  api: () => api,
  online: () => true,
  onStateChange: () => {},
});

runner.startProfile(profile.id);
console.log(`[Flowplan Agent Runner CLI] started for profile ${profile.id}`);

const shutdown = () => {
  runner.stopAll();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
