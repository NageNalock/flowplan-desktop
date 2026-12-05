// Local Remote Agent Runner for Flowplan Desktop.
// Pure Node.js (no Electron imports) so unit tests can verify every part directly.
// Polls the signed-in Flowplan instance for personal agent tasks, executes local
// CLI agents (Codex, Hakimi / agy, DeepSeek Harness) non-interactively with scene
// guardrails and dual timeout watchdogs, captures generated images, and uploads
// results back to Flowplan.
const { spawn, execFile } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "venv", "__pycache__", ".cache"]);
const HEARTBEAT_MS = 45_000;
const POLL_IDLE_MS = 3_000;
const PROGRESS_MS = 3_000;
const MODELS_CACHE_MS = 10 * 60_000;
const MAX_UPLOAD_IMAGES = 20;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_PROGRESS_TAIL = 24_000;

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
};

function defaultRunnerConfig() {
  return {
    enabled: false,
    nodeId: "",
    name: "",
    proxyMode: "auto", // "auto" | "custom" | "off"
    proxyUrl: "",
    workspaces: [],
    defaultWorkdir: "",
    stallTimeoutSec: 360,
  };
}

function isValidProxyUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const u = new URL(value.trim());
    return ["http:", "https:", "socks5:", "socks5h:"].includes(u.protocol) && !!u.hostname;
  } catch {
    return false;
  }
}

function cleanWorkspaces(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const p = typeof item.path === "string" ? item.path.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 400) : "";
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60)
        : path.basename(p) || p;
    const id =
      typeof item.id === "string" && item.id.trim()
        ? item.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)
        : `ws-${out.length + 1}`;
    out.push({ id, label, path: p });
    if (out.length >= 20) break;
  }
  return out;
}

function cleanRunnerConfig(raw, fallback = defaultRunnerConfig()) {
  const src = raw && typeof raw === "object" ? raw : {};
  const proxyMode = ["auto", "custom", "off"].includes(src.proxyMode) ? src.proxyMode : fallback.proxyMode;
  const stall = Number(src.stallTimeoutSec);
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : fallback.enabled,
    nodeId: typeof src.nodeId === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(src.nodeId) ? src.nodeId : fallback.nodeId,
    name: typeof src.name === "string" ? src.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) : fallback.name,
    proxyMode,
    proxyUrl: typeof src.proxyUrl === "string" && isValidProxyUrl(src.proxyUrl) ? src.proxyUrl.trim().slice(0, 200) : proxyMode === "custom" ? fallback.proxyUrl : "",
    workspaces: Array.isArray(src.workspaces) ? cleanWorkspaces(src.workspaces) : fallback.workspaces,
    defaultWorkdir: typeof src.defaultWorkdir === "string" ? src.defaultWorkdir.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 400) : fallback.defaultWorkdir,
    stallTimeoutSec: Number.isFinite(stall) ? Math.max(60, Math.min(3600, Math.round(stall))) : fallback.stallTimeoutSec,
  };
}

function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== "string") return "";
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function execFileAsync(bin, args, options = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000, maxBuffer: 2 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error ? error.code : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function buildAugmentedPath(basePath = process.env.PATH || "") {
  const home = os.homedir();
  const extras = [
    path.join(home, ".local", "bin"),
    path.join(home, ".antigravity", "antigravity", "bin"),
    path.join(home, ".gemini", "antigravity", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const parts = [...extras, ...String(basePath).split(path.delimiter)].filter(Boolean);
  return [...new Set(parts)].join(path.delimiter);
}

function parseScutilProxy(output) {
  const map = {};
  for (const line of String(output || "").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (m) map[m[1]] = m[2];
  }
  if (map.HTTPSEnable === "1" && map.HTTPSProxy && map.HTTPSPort) {
    return { url: `http://${map.HTTPSProxy}:${map.HTTPSPort}`, label: `${map.HTTPSProxy}:${map.HTTPSPort}` };
  }
  if (map.HTTPEnable === "1" && map.HTTPProxy && map.HTTPPort) {
    return { url: `http://${map.HTTPProxy}:${map.HTTPPort}`, label: `${map.HTTPProxy}:${map.HTTPPort}` };
  }
  if (map.SOCKSEnable === "1" && map.SOCKSProxy && map.SOCKSPort) {
    return { url: `socks5://${map.SOCKSProxy}:${map.SOCKSPort}`, label: `socks5://${map.SOCKSProxy}:${map.SOCKSPort}` };
  }
  return null;
}

async function resolveProxyEnv(config, baseEnv = process.env) {
  const env = { ...baseEnv, PATH: buildAugmentedPath(baseEnv.PATH) };
  // Never leak ELECTRON_RUN_AS_NODE into child agent CLIs or their spawned tools/MCP servers.
  delete env.ELECTRON_RUN_AS_NODE;
  const mode = config?.proxyMode || "auto";
  const clearProxy = () => {
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete env[k];
  };
  const setProxy = (url) => {
    env.HTTP_PROXY = url;
    env.HTTPS_PROXY = url;
    env.ALL_PROXY = url;
    env.http_proxy = url;
    env.https_proxy = url;
    env.all_proxy = url;
    env.NO_PROXY = env.NO_PROXY || "localhost,127.0.0.1,::1";
    env.no_proxy = env.no_proxy || "localhost,127.0.0.1,::1";
  };

  if (mode === "off") {
    clearProxy();
    return { env, proxy: { mode: "off", active: false, label: "off" } };
  }
  if (mode === "custom" && isValidProxyUrl(config?.proxyUrl)) {
    const url = config.proxyUrl.trim();
    setProxy(url);
    return { env, proxy: { mode: "custom", active: true, label: url.replace(/^https?:\/\//, "") } };
  }
  // Auto mode: detect macOS system proxy via scutil, or inherit existing env vars
  if (process.platform === "darwin") {
    const res = await execFileAsync("/usr/sbin/scutil", ["--proxy"], { timeout: 2500 });
    const parsed = res.ok ? parseScutilProxy(res.stdout) : null;
    if (parsed) {
      setProxy(parsed.url);
      return { env, proxy: { mode: "auto", active: true, label: parsed.label } };
    }
  }
  const inherited = baseEnv.HTTPS_PROXY || baseEnv.https_proxy || baseEnv.HTTP_PROXY || baseEnv.http_proxy || "";
  if (inherited && isValidProxyUrl(inherited)) {
    setProxy(inherited);
    return { env, proxy: { mode: "auto", active: true, label: inherited.replace(/^https?:\/\//, "") } };
  }
  return { env, proxy: { mode: "auto", active: false, label: "direct" } };
}

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(name, envPath) {
  for (const dir of String(envPath || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function findAgentBinary(kind, envPath = buildAugmentedPath()) {
  const home = os.homedir();
  if (kind === "codex") {
    const fromPath = findInPath("codex", envPath);
    if (fromPath) return fromPath;
    const candidates = [
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
      path.join(home, ".local", "bin", "codex"),
    ];
    return candidates.find(isExecutable) || null;
  }
  if (kind === "hakimi" || kind === "agy") {
    const fromPath = findInPath("agy", envPath);
    if (fromPath) return fromPath;
    const candidates = [
      path.join(home, ".local", "bin", "agy"),
      path.join(home, ".antigravity", "antigravity", "bin", "agy"),
      path.join(home, ".gemini", "antigravity", "bin", "agy"),
    ];
    return candidates.find(isExecutable) || null;
  }
  if (kind === "dsh") {
    const fromPath = findInPath("dsh", envPath);
    if (fromPath) return fromPath;
    const candidates = [path.join(home, ".local", "bin", "dsh")];
    return candidates.find(isExecutable) || null;
  }
  return null;
}

function readCodexDefaults(realCodexHome = "") {
  const baseDir = realCodexHome || (process.env.CODEX_HOME ? expandHome(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex"));
  let defaultModel = "";
  let defaultEffort = "";
  try {
    const text = fs.readFileSync(path.join(baseDir, "config.toml"), "utf8");
    const modelMatch = /^\s*model\s*=\s*"([^"\n]+)"/m.exec(text);
    const effortMatch = /^\s*model_reasoning_effort\s*=\s*"([^"\n]+)"/m.exec(text);
    if (modelMatch) defaultModel = modelMatch[1].trim();
    if (effortMatch) defaultEffort = effortMatch[1].trim();
  } catch {}

  const models = [];
  const seen = new Set();
  const pushModel = (id, label) => {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({ id: cleanId, label: label || cleanId });
  };

  if (defaultModel) pushModel(defaultModel, `${defaultModel} (local default)`);

  try {
    const raw = JSON.parse(fs.readFileSync(path.join(baseDir, "models_cache.json"), "utf8"));
    for (const m of Array.isArray(raw?.models) ? raw.models : []) {
      if (!m || typeof m.slug !== "string") continue;
      if (m.visibility && m.visibility !== "list") continue;
      const slug = m.slug.trim();
      const name = typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : slug;
      pushModel(slug, name === slug ? slug : `${name} (${slug})`);
    }
  } catch {}

  return { defaultModel, defaultEffort, models };
}

function prepareCodexHome(userData, realCodexHome = "") {
  if (!userData) return "";
  const runnerHome = path.join(userData, "agent-codex-home");
  fs.mkdirSync(runnerHome, { recursive: true });

  const sourceHome = realCodexHome || (process.env.CODEX_HOME ? expandHome(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex"));
  const srcAuth = path.join(sourceHome, "auth.json");
  const dstAuth = path.join(runnerHome, "auth.json");
  if (sourceHome && path.resolve(sourceHome) !== path.resolve(runnerHome) && fs.existsSync(srcAuth)) {
    let needLink = false;
    try {
      const st = fs.lstatSync(dstAuth);
      if (st.isSymbolicLink()) {
        if (fs.readlinkSync(dstAuth) !== srcAuth) {
          fs.unlinkSync(dstAuth);
          needLink = true;
        }
      } else {
        const srcStat = fs.statSync(srcAuth);
        if (srcStat.mtimeMs > st.mtimeMs) {
          fs.copyFileSync(srcAuth, dstAuth);
          if (process.platform !== "win32") {
            try {
              fs.chmodSync(dstAuth, 0o600);
            } catch {}
          }
        }
      }
    } catch {
      needLink = true;
    }
    if (needLink) {
      try {
        fs.symlinkSync(srcAuth, dstAuth);
      } catch {
        fs.copyFileSync(srcAuth, dstAuth);
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(dstAuth, 0o600);
          } catch {}
        }
      }
    }
  }

  const cfgPath = path.join(runnerHome, "config.toml");
  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(cfgPath, "[features]\nrespect_system_proxy = true\n", { mode: 0o600 });
  }
  return runnerHome;
}

function parseAgyModelsOutput(raw) {
  const cleaned = String(raw || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "\n");
  const models = [];
  const seen = new Set();
  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /fetching available models/i.test(trimmed)) continue;
    const m = /^([a-z0-9][a-z0-9._-]{2,80})(?:\t+|\s{2,})(.+)$/.exec(trimmed);
    if (!m) continue;
    const id = m[1].trim();
    const label = m[2].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

function buildScenePreamble({ scene, outputDir, inputFiles, workdir, isResume }) {
  const lines = [
    "[Flowplan Remote Agent Execution Context]",
    "- You are executing non-interactively for the user via Flowplan Remote Agent Runner.",
    "- Do NOT ask interactive approval questions or wait for stdin; complete the task autonomously within your permissions and summarize clearly in Markdown.",
    `- Dedicated artifact output directory: ${outputDir}`,
    "- If you create or generate any images, diagrams, charts, or screenshots (including AI-generated images, Python plots, SVG/PNG exports), save or copy them into the artifact output directory above and reference their filename/path in your Markdown answer. You may also use ```mermaid fenced code blocks which Flowplan renders natively.",
  ];
  if (inputFiles && inputFiles.length) {
    lines.push("- User attached local reference files:");
    for (const f of inputFiles) lines.push(`  - ${f.name}: ${f.localPath}`);
  }
  if (!isResume) {
    switch (scene) {
      case "research":
        lines.push("- Scene: Research & Local Check (inspect local files, logs, processes, and local services as needed; do NOT modify existing project source files, and write any generated charts/reports only into the artifact output directory).");
        break;
      case "draw":
        lines.push("- Scene: Draw & Visuals (focus on creating clear, high-resolution images/charts/diagrams and saving every output image file into the artifact output directory).");
        break;
      case "code_review":
        lines.push("- Scene: Code Review (strict read-only; do not modify repository files; report findings with concrete file paths and recommendations).");
        break;
      case "code_edit":
        lines.push(`- Scene: Code Edit in isolated workspace (${workdir}). Implement the requested changes, run relevant checks/tests if feasible, and summarize modified files.`);
        break;
      case "ops":
        lines.push("- Scene: Elevated Local Execution. Be careful, avoid destructive commands unless explicitly requested, and report exact outcomes.");
        break;
    }
  }
  return lines.join("\n");
}

function codexSandboxForScene(scene) {
  // On macOS, Codex `read-only` Seatbelt blocks `ps`, Unix domain sockets, /tmp temp files,
  // and even writing artifacts to `outputDir`. Reserve strict `read-only` for `code_review`,
  // `workspace-write` for isolated git worktree `code_edit`, and `danger-full-access` for
  // `research`/`draw` (with prompt guardrails keeping project files untouched).
  if (scene === "code_review") return "read-only";
  if (scene === "code_edit") return "workspace-write";
  return "danger-full-access";
}

function buildAgentCommand({ agentKind, binary, scene, model, effort, sessionId, outputDir, inputImages, lastMsgFile, fullPrompt }) {
  const cleanModel = typeof model === "string" ? model.trim() : "";
  const cleanEffort = ["low", "medium", "high", "xhigh", "max"].includes(effort) ? effort : "";

  if (agentKind === "codex") {
    const common = ["--json", "--skip-git-repo-check"];
    if (lastMsgFile) common.push("-o", lastMsgFile);
    if (cleanModel) common.push("-m", cleanModel);
    if (cleanEffort) common.push("-c", `model_reasoning_effort="${cleanEffort}"`);
    for (const img of inputImages || []) common.push("-i", img);

    if (sessionId) {
      const args = ["exec", "resume", ...common];
      if (scene === "ops") {
        args.push("--dangerously-bypass-approvals-and-sandbox");
      } else {
        args.push("-c", 'approval_policy="never"');
        args.push("-c", `sandbox_mode="${codexSandboxForScene(scene)}"`);
      }
      args.push(sessionId, "-");
      return { bin: binary, args, stdinText: fullPrompt };
    }

    const args = ["exec", ...common, "--add-dir", outputDir];
    if (scene === "ops") {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    } else {
      args.push("-c", 'approval_policy="never"');
      args.push("-s", codexSandboxForScene(scene));
    }
    args.push("-");
    return { bin: binary, args, stdinText: fullPrompt };
  }

  if (agentKind === "hakimi") {
    const args = ["-p", fullPrompt, "--output-format", "stream-json", "--disable-slash-commands", "--add-dir", outputDir];
    if (scene === "code_review" || scene === "code_edit") {
      // Note: `--mode plan` makes agy stop and ask for plan approval; use `auto` + `--sandbox` for repo tasks.
      args.push("--mode", "auto", "--sandbox", "--dangerously-skip-permissions");
    } else {
      args.push("--mode", "auto", "--dangerously-skip-permissions");
    }
    if (cleanModel) args.push("--model", cleanModel);
    // Only pass --effort if explicitly selected and not already encoded in the model name suffix
    if (cleanEffort && !cleanModel.endsWith(`-${cleanEffort}`)) {
      args.push("--effort", cleanEffort);
    }
    if (sessionId) args.push("--conversation", sessionId);
    return { bin: binary, args, stdinText: null };
  }

  if (agentKind === "dsh") {
    const args = ["--profile", "headless", "--json", "--approval-policy", "never", "--add-dir", outputDir];
    if (scene === "code_review") {
      args.push("--permission-mode", "read-only");
    } else if (scene === "research" || scene === "draw" || scene === "code_edit") {
      args.push("--permission-mode", "workspace-write");
    }
    if (sessionId) args.push("--session-id", sessionId);
    args.push("-");
    return { bin: binary, args, stdinText: fullPrompt };
  }

  throw new Error(`Unsupported agent kind: ${agentKind}`);
}

function runnerNodeEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

function isUnderRoot(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  try {
    const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

// Non-blocking, timeout-guarded directory readability probe.
// Runs `readdirSync` inside a short-lived child so a macOS TCC prompt/block can NEVER freeze
// the runner event loop or force a 360s task stall.
function probeDirAccessible(dirPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const target = expandHome(dirPath);
    if (!target) {
      resolve({ ok: false, reason: "empty path" });
      return;
    }
    const child = spawn(
      process.execPath,
      ["-e", 'const fs=require("node:fs");fs.readdirSync(process.argv[1]);', target],
      {
        env: runnerNodeEnv(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let settled = false;
    let errText = "";
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
      finish({ ok: false, reason: "timeout" });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stderr.on("data", (d) => {
      errText += d.toString("utf8");
      if (errText.length > 500) errText = errText.slice(-500);
    });
    child.on("error", (err) => finish({ ok: false, reason: String(err?.message || err) }));
    child.on("close", (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, reason: errText.trim().split(/\r?\n/).pop() || `exit ${code}` });
    });
  });
}

// Timeout-guarded file reader for image uploads.
// Files inside safe roots (userData / tmpdir) are read directly; any external path
// (e.g. a Markdown link pointing into ~/Documents) is read inside a short-lived child with a
// hard timeout so macOS TCC can NEVER deadlock the runner main event loop.
function readFileBounded(filePath, { maxBytes = MAX_IMAGE_BYTES, timeoutMs = 5000, safeRoots = [] } = {}) {
  const resolved = path.resolve(filePath);
  const allSafe = [os.tmpdir(), "/private/tmp", ...safeRoots].filter(Boolean);
  if (allSafe.some((root) => isUnderRoot(resolved, root))) {
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
        return Promise.reject(new Error(`Invalid file size (${st.size})`));
      }
      return Promise.resolve(fs.readFileSync(resolved));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        'const fs=require("node:fs");const p=process.argv[1];const max=Number(process.argv[2]);const st=fs.statSync(p);if(!st.isFile()||st.size<=0||st.size>max){process.exit(3);}process.stdout.write(fs.readFileSync(p));',
        resolved,
        String(maxBytes),
      ],
      {
        env: runnerNodeEnv(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let settled = false;
    const chunks = [];
    let total = 0;
    let errText = "";
    const killHard = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buf);
    };
    const timer = setTimeout(() => {
      killHard();
      finish(new Error(`Timed out reading file after ${timeoutMs}ms (macOS folder permission may be missing)`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stdout.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        killHard();
        finish(new Error(`File exceeds max size (${maxBytes} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (d) => {
      errText += d.toString("utf8");
      if (errText.length > 400) errText = errText.slice(-400);
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (code === 0 && total > 0) finish(null, Buffer.concat(chunks, total));
      else finish(new Error(errText.trim().split(/\r?\n/).pop() || `Unreadable file (exit ${code})`));
    });
  });
}

function killProcessGroup(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {}
  const timer = setTimeout(() => {
    try {
      if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  }, 4000);
  if (timer.unref) timer.unref();
}

function walkImages(dir, maxDepth, minMtimeMs, results, depth = 0) {
  if (depth > maxDepth || results.length >= MAX_UPLOAD_IMAGES * 2) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && depth > 0) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkImages(full, maxDepth, minMtimeMs, results, depth + 1);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) continue;
      try {
        const st = fs.statSync(full);
        if (st.size > 0 && st.size <= MAX_IMAGE_BYTES && (!minMtimeMs || st.mtimeMs >= minMtimeMs)) {
          results.push(full);
        }
      } catch {}
    }
  }
}

function extractImagePathsFromText(text, cwd) {
  if (!text) return [];
  const found = [];
  // Match absolute paths, file:// URLs, angle-bracket links (<...>), and Markdown image targets pointing to local image files
  const patterns = [
    /!?\[[^\]]*\]\(<((?:file:\/\/|\/)[^>\r\n]+\.(?:png|jpe?g|webp|gif|svg|avif))>\)/gi,
    /!\[[^\]]*\]\((file:\/\/[^)\s]+|\/[^)\s]+|[^)\s]+\.(?:png|jpe?g|webp|gif|svg|avif))\)/gi,
    /(?:file:\/\/)?(\/(?:Users|home|tmp|var|private)[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp|gif|svg|avif))/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      let candidate = m[1] || "";
      if (!candidate || /^https?:\/\/|^\/api\/files\//i.test(candidate)) continue;
      if (candidate.startsWith("file://")) {
        try {
          candidate = decodeURIComponent(new URL(candidate).pathname);
        } catch {
          continue;
        }
      } else {
        candidate = expandHome(candidate);
        if (!path.isAbsolute(candidate) && cwd) candidate = path.resolve(cwd, candidate);
      }
      if (fs.existsSync(candidate)) {
        try {
          const st = fs.statSync(candidate);
          if (st.isFile() && st.size > 0 && st.size <= MAX_IMAGE_BYTES) found.push(candidate);
        } catch {}
      }
    }
  }
  return found;
}

function collectGeneratedImages({ outputDir, runCwd, responseMarkdown, eventLogText, startedAtMs, inputLocalPaths, sessionId, scanRunCwd = false, codexHome = "" }) {
  const inputReal = new Set();
  for (const p of inputLocalPaths || []) {
    try {
      inputReal.add(fs.realpathSync(p));
    } catch {}
  }

  const candidates = [];
  // 1. Dedicated output directory (always inside userData; never triggers macOS Documents TCC)
  walkImages(outputDir, 3, 0, candidates);
  // 2. Explicit local image paths referenced in agent response or JSONL tool events
  candidates.push(...extractImagePathsFromText(responseMarkdown, runCwd));
  candidates.push(...extractImagePathsFromText(eventLogText, runCwd));
  // 3. Newly written images in Codex generated_images, agy brain dir, and (only when safe) runCwd
  const cutoff = startedAtMs - 2000;
  if (scanRunCwd && runCwd && runCwd !== outputDir) walkImages(runCwd, 2, cutoff, candidates);
  const codexGenDirs = [path.join(os.homedir(), ".codex", "generated_images")];
  if (codexHome) codexGenDirs.unshift(path.join(codexHome, "generated_images"));
  for (const codexGenDir of codexGenDirs) {
    if (fs.existsSync(codexGenDir)) walkImages(codexGenDir, 2, cutoff, candidates);
  }
  if (sessionId) {
    for (const root of [
      path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", sessionId),
      path.join(os.homedir(), ".gemini", "antigravity", "brain", sessionId),
    ]) {
      if (fs.existsSync(root)) walkImages(root, 2, cutoff, candidates);
    }
  }

  const unique = [];
  const seen = new Set();
  for (const p of candidates) {
    let real;
    try {
      real = fs.realpathSync(p);
    } catch {
      continue;
    }
    if (seen.has(real) || inputReal.has(real)) continue;
    seen.add(real);
    unique.push({ origPath: p, realPath: real, name: path.basename(real) });
    if (unique.length >= MAX_UPLOAD_IMAGES) break;
  }
  return unique;
}

function rewriteMarkdownImagePaths(markdown, uploadedList) {
  let out = String(markdown || "");
  for (const item of uploadedList) {
    const fileUrl = `/api/files/${item.fileId}`;
    const rawVariants = [...new Set([item.origPath, item.realPath, `file://${item.realPath}`, `file://${item.origPath}`])];
    const variants = [];
    for (const v of rawVariants) {
      if (!v) continue;
      variants.push(`<${v}>`, v);
    }
    for (const v of variants) {
      if (v && out.includes(v)) {
        out = out.split(v).join(fileUrl);
      }
    }
    // Replace markdown relative filename reference like ![alt](chart.png)
    const escName = item.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(!\\[[^\\]]*\\]\\()(\\.\\/)?${escName}(\\))`, "g"), `$1${fileUrl}$3`);
  }
  return out;
}

async function prepareCodeEditWorkdir(userData, taskId, requestedCwd) {
  const probe = await execFileAsync("git", ["-C", requestedCwd, "rev-parse", "--show-toplevel"], { timeout: 5000 });
  if (!probe.ok || !probe.stdout.trim()) return { cwd: requestedCwd, gitBranch: "", worktreePath: "" };
  const repoRoot = probe.stdout.trim();
  const shortId = String(taskId).replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const branch = `flowplan-agent/${shortId}`;
  const wtRoot = path.join(userData, "agent-worktrees");
  const wtPath = path.join(wtRoot, shortId);
  fs.mkdirSync(wtRoot, { recursive: true });

  if (fs.existsSync(wtPath)) {
    return { cwd: wtPath, gitBranch: branch, worktreePath: wtPath };
  }
  // Create worktree on a new branch (or attach existing branch if task was retried)
  let res = await execFileAsync("git", ["-C", repoRoot, "worktree", "add", "-b", branch, wtPath, "HEAD"], { timeout: 15_000 });
  if (!res.ok) {
    res = await execFileAsync("git", ["-C", repoRoot, "worktree", "add", wtPath, branch], { timeout: 15_000 });
  }
  if (!res.ok) return { cwd: requestedCwd, gitBranch: "", worktreePath: "" };
  return { cwd: wtPath, gitBranch: branch, worktreePath: wtPath };
}

async function collectGitSummary(cwd, gitBranch) {
  if (!cwd) return {};
  const st = await execFileAsync("git", ["-C", cwd, "status", "--short"], { timeout: 5000 });
  const diff = await execFileAsync("git", ["-C", cwd, "diff", "--stat"], { timeout: 5000 });
  const statText = [st.stdout.trim(), diff.stdout.trim()].filter(Boolean).join("\n---\n").slice(0, 4000);
  if (!gitBranch && !statText) return {};
  return {
    ...(gitBranch ? { gitBranch } : {}),
    ...(statText ? { gitDiffStat: statText } : {}),
  };
}

function appendProgress(lines, line) {
  if (!line) return;
  const clean = String(line).replace(/\r/g, "").trimEnd();
  if (!clean) return;
  lines.push(clean);
  while (lines.length > 120) lines.shift();
}

function formatProgressTail(lines) {
  const joined = lines.join("\n");
  return joined.length > MAX_PROGRESS_TAIL ? joined.slice(-MAX_PROGRESS_TAIL) : joined;
}

function setupAgentRunner(deps) {
  // deps: { userData, version, getProfile, listProfiles, configFor(profileId), saveConfigFor(profileId, cfg), api(profile), online(), onStateChange() }
  const states = new Map(); // profileId -> runtime state
  let modelsCache = { at: 0, agyModels: [] };

  async function probeCapabilities(config, forceRefresh = false) {
    const { env, proxy } = await resolveProxyEnv(config);
    const codexBin = findAgentBinary("codex", env.PATH);
    const agyBin = findAgentBinary("hakimi", env.PATH);
    const dshBin = findAgentBinary("dsh", env.PATH);

    const codexDefaults = readCodexDefaults();
    const codexModels = codexDefaults.models;

    let agyModels = modelsCache.agyModels;
    if (agyBin && (forceRefresh || Date.now() - modelsCache.at > MODELS_CACHE_MS || !agyModels.length)) {
      const res = await execFileAsync(agyBin, ["models"], { env, timeout: 18_000 });
      const parsed = parseAgyModelsOutput(res.stdout + "\n" + res.stderr);
      if (parsed.length) {
        agyModels = parsed;
        modelsCache = { at: Date.now(), agyModels };
      }
    }

    const agents = [
      {
        kind: "codex",
        label: "Codex",
        available: !!codexBin,
        defaultModel: codexDefaults.defaultModel || "",
        defaultEffort: codexDefaults.defaultEffort || "",
        models: codexModels,
        efforts: ["", "low", "medium", "high", "xhigh", "max"],
        supportsImages: true,
        supportsResume: true,
      },
      {
        kind: "hakimi",
        label: "Hakimi (agy)",
        available: !!agyBin,
        defaultModel: agyModels[0]?.id || "",
        models: agyModels,
        efforts: ["", "low", "medium", "high", "xhigh", "max"],
        supportsImages: true,
        supportsResume: true,
      },
      {
        kind: "dsh",
        label: "DeepSeek Harness",
        available: !!dshBin,
        models: [],
        efforts: [""],
        supportsImages: false,
        supportsResume: true,
      },
    ];

    const rawWorkspaces = (config.workspaces || []).slice();
    if (!rawWorkspaces.length) {
      const docsDir = path.join(os.homedir(), "Documents");
      if (fs.existsSync(docsDir)) rawWorkspaces.push({ id: "documents", label: "Documents", path: docsDir });
    }
    const workspaces = await Promise.all(
      rawWorkspaces.map(async (ws) => {
        const check = await probeDirAccessible(ws.path, 1500);
        return { ...ws, accessible: check.ok };
      }),
    );

    return {
      env,
      binaries: { codex: codexBin, hakimi: agyBin, dsh: dshBin },
      capabilities: {
        agents,
        workspaces,
        proxy,
        hostname: os.hostname(),
      },
    };
  }

  function ensureRuntime(profileId) {
    let rt = states.get(profileId);
    if (!rt) {
      rt = {
        profileId,
        running: false,
        bootstrapped: false,
        workspaceId: null,
        recoveredOnce: false,
        lastHeartbeatAt: 0,
        lastError: "",
        activeTask: null, // { taskId, turnId, title, child, cancelledByStop }
        capabilities: null,
        hbTimer: null,
        pollTimer: null,
        polling: false,
      };
      states.set(profileId, rt);
    }
    return rt;
  }

  function notifyChange() {
    try {
      deps.onStateChange?.();
    } catch {}
  }

  async function resolveWorkspaceId(profile, rt) {
    if (rt.workspaceId) return rt.workspaceId;
    const api = deps.api(profile);
    const boot = await api.bootstrap();
    const wid = boot.workspace || boot.workspaces?.[0]?.id || null;
    if (wid) rt.workspaceId = wid;
    return wid;
  }

  function ensureNodeId(profileId, cfg) {
    if (cfg.nodeId) return cfg;
    const next = { ...cfg, nodeId: `node-${randomUUID().slice(0, 12)}` };
    deps.saveConfigFor(profileId, next);
    return next;
  }

  async function sendHeartbeat(profileId, { forceProbe = false } = {}) {
    const profile = deps.getProfile(profileId);
    if (!profile) return;
    let cfg = ensureNodeId(profileId, cleanRunnerConfig(deps.configFor(profileId)));
    if (!cfg.enabled) return;
    const rt = ensureRuntime(profileId);
    if (!deps.online()) {
      rt.lastError = "offline";
      notifyChange();
      return;
    }
    try {
      const wid = await resolveWorkspaceId(profile, rt);
      if (!wid) return;
      const probed = await probeCapabilities(cfg, forceProbe);
      rt.capabilities = probed.capabilities;
      const api = deps.api(profile);
      await api.agentHeartbeat({
        workspaceId: wid,
        nodeId: cfg.nodeId,
        name: cfg.name || os.hostname() || "Desktop Runner",
        platform: `${process.platform}-${process.arch}`,
        appVersion: deps.version || "",
        status: rt.activeTask ? "busy" : "idle",
        activeTaskId: rt.activeTask?.taskId || null,
        activeTaskTitle: rt.activeTask?.title || null,
        activeTurnId: rt.activeTask?.turnId || null,
        capabilities: probed.capabilities,
        recoverStale: !rt.recoveredOnce,
      });
      rt.recoveredOnce = true;
      rt.lastHeartbeatAt = Date.now();
      rt.lastError = "";
      notifyChange();
    } catch (e) {
      rt.lastError = String(e?.detail || e?.message || e);
      console.error("[Flowplan Agent Runner] heartbeat error:", rt.lastError);
      notifyChange();
    }
  }

  async function executeClaimedTurn(profile, rt, cfg, wid, claimed) {
    const { task, turn, inputAttachments } = claimed;
    const api = deps.api(profile);
    const startedAtMs = Date.now();
    const turnDir = path.join(deps.userData, "agent-artifacts", task.id, turn.id);
    const inputDir = path.join(turnDir, "inputs");
    const outputDir = path.join(turnDir, "outputs");
    const lastMsgFile = path.join(turnDir, "last-message.md");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });

    const progressLines = [];
    const eventLogLines = [];
    let detectedSessionId = task.sessionId || "";
    let finalMarkdown = "";
    let usageMeta = {};
    let timedOut = false;
    let stalled = false;
    let cancelled = false;
    let runError = "";
    let exitCode = null;
    let gitBranch = "";
    let worktreePath = "";
    let runCwd = outputDir;

    rt.activeTask = {
      taskId: task.id,
      turnId: turn.id,
      title: task.title,
      child: null,
      cancelledByStop: false,
    };
    notifyChange();

    try {
      const probed = await probeCapabilities(cfg, false);
      const effectiveAgent = turn.agentKind || task.agentKind || "codex";
      const binary = probed.binaries[effectiveAgent];
      if (!binary) {
        throw new Error(`CLI binary for "${effectiveAgent}" not found on this machine.`);
      }

      // Download input attachments locally
      const downloadedInputs = [];
      const inputImages = [];
      for (const att of inputAttachments || []) {
        try {
          const bytes = await api.agentDownloadFile(att.fileId);
          const safeName = `${att.fileId.slice(0, 8)}-${path.basename(att.name).replace(/[^a-zA-Z0-9._-]/g, "_")}`;
          const localPath = path.join(inputDir, safeName);
          fs.writeFileSync(localPath, bytes);
          downloadedInputs.push({ name: att.name, localPath, isImage: !!att.isImage });
          if (att.isImage) inputImages.push(localPath);
        } catch (err) {
          appendProgress(progressLines, `[warn] Failed to download attachment ${att.name}: ${err?.message || err}`);
        }
      }

      // Resolve working directory safely & run non-blocking readability preflight (fails fast in <=2s if macOS TCC blocks it)
      const fallbackWorkdir = expandHome(cfg.defaultWorkdir) || (cfg.workspaces?.[0]?.path ? expandHome(cfg.workspaces[0].path) : "") || path.join(os.homedir(), "Documents");
      const requestedDir = expandHome(task.workdir) || fallbackWorkdir;
      const validDir = requestedDir && fs.existsSync(requestedDir) && fs.statSync(requestedDir).isDirectory() ? requestedDir : os.homedir();

      if (task.scene === "draw") {
        runCwd = outputDir;
      } else {
        const dirCheck = await probeDirAccessible(validDir, 2000);
        if (!dirCheck.ok) {
          const hint =
            dirCheck.reason === "timeout"
              ? "timed out waiting for macOS privacy/folder permission"
              : dirCheck.reason;
          throw new Error(
            `Working directory "${validDir}" is not accessible by the local runner (${hint}). Grant folder access on the host Mac or choose an accessible workspace.`,
          );
        }
        if (task.scene === "code_edit") {
          const prepared = await prepareCodeEditWorkdir(deps.userData, task.id, validDir);
          runCwd = prepared.cwd;
          gitBranch = prepared.gitBranch;
          worktreePath = prepared.worktreePath;
          if (gitBranch) appendProgress(progressLines, `[git] Isolated worktree branch: ${gitBranch}`);
        } else {
          runCwd = validDir;
        }
      }

      const preamble = buildScenePreamble({
        scene: task.scene,
        outputDir,
        inputFiles: downloadedInputs,
        workdir: runCwd,
        isResume: !!task.sessionId,
      });
      const fullPrompt = `${preamble}\n\n---\n\n${turn.prompt}`;

      const effectiveModel = turn.model !== undefined && turn.model !== "" ? turn.model : task.model;
      const effectiveEffort = turn.effort !== undefined && turn.effort !== "" ? turn.effort : task.effort;

      const cmd = buildAgentCommand({
        agentKind: effectiveAgent,
        binary,
        scene: task.scene,
        model: effectiveModel,
        effort: effectiveEffort,
        sessionId: task.sessionId || "",
        outputDir,
        inputImages,
        lastMsgFile,
        fullPrompt,
      });

      const spawnEnv = { ...probed.env };
      let runnerCodexHome = "";
      if (effectiveAgent === "codex") {
        // Isolate headless Codex runs into userData/agent-codex-home (linking auth.json from ~/.codex)
        // so desktop MCP servers, notify hooks, or ~/.codex/skills symlinks into TCC-gated folders
        // cannot block non-interactive runs, while keeping persistent sessions/ for multi-turn resume.
        runnerCodexHome = prepareCodexHome(deps.userData);
        if (runnerCodexHome) spawnEnv.CODEX_HOME = runnerCodexHome;
      }

      appendProgress(progressLines, `[start] ${effectiveAgent} · scene=${task.scene}${effectiveModel ? ` · model=${effectiveModel}` : ""}${effectiveEffort ? ` · effort=${effectiveEffort}` : ""}`);
      appendProgress(progressLines, `[cwd] ${runCwd}`);

      const child = spawn(cmd.bin, cmd.args, {
        cwd: runCwd,
        env: spawnEnv,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      rt.activeTask.child = child;

      if (cmd.stdinText !== null && cmd.stdinText !== undefined) {
        child.stdin.write(cmd.stdinText);
      }
      child.stdin.end();

      let lastActivityAt = Date.now();
      let stdoutBuf = "";
      let streamDeltaAcc = "";
      let lastAgentMsg = "";

      const handleJsonLine = (rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        eventLogLines.push(trimmed);
        if (eventLogLines.length > 400) eventLogLines.shift();
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          appendProgress(progressLines, trimmed.slice(0, 400));
          return;
        }
        // Codex JSONL events
        if (ev.type === "thread.started" && ev.thread_id) {
          detectedSessionId = String(ev.thread_id);
          appendProgress(progressLines, `[codex] session ${detectedSessionId.slice(0, 12)}…`);
          return;
        }
        if (ev.type === "item.completed" && ev.item) {
          if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
            lastAgentMsg = ev.item.text;
            appendProgress(progressLines, `[codex] ${ev.item.text.slice(0, 240)}`);
          } else if (ev.item.type === "command_execution") {
            appendProgress(progressLines, `[cmd] ${ev.item.command || ev.item.status || "ran command"}`);
          } else if (ev.item.type === "reasoning" && ev.item.text) {
            appendProgress(progressLines, `[think] ${String(ev.item.text).slice(0, 200)}`);
          } else if (ev.item.type) {
            appendProgress(progressLines, `[item] ${ev.item.type}`);
          }
          return;
        }
        if (ev.type === "turn.completed" && ev.usage) {
          usageMeta = {
            inputTokens: Number(ev.usage.input_tokens || 0),
            outputTokens: Number(ev.usage.output_tokens || 0),
            cachedTokens: Number(ev.usage.cached_input_tokens || 0),
            reasoningTokens: Number(ev.usage.reasoning_output_tokens || 0),
          };
          return;
        }
        // Hakimi (agy) stream-json events
        if (ev.event === "init" && ev.conversation_id) {
          detectedSessionId = String(ev.conversation_id);
          appendProgress(progressLines, `[hakimi] session ${detectedSessionId.slice(0, 12)}… (${ev.init?.model || "default"})`);
          return;
        }
        if (ev.event === "step_update" && ev.step_update) {
          const su = ev.step_update;
          if (su.conversation_id) detectedSessionId = String(su.conversation_id);
          if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
            streamDeltaAcc += su.text_delta;
            if (su.state === "DONE") appendProgress(progressLines, `[hakimi] response ready (${streamDeltaAcc.length} chars)`);
          } else if (su.step_type && su.step_type !== "user_input") {
            appendProgress(progressLines, `[hakimi] ${su.step_type} (${su.state || ""})`);
          }
          return;
        }
        if (ev.event === "result" && ev.result) {
          if (ev.result.conversation_id) detectedSessionId = String(ev.result.conversation_id);
          if (typeof ev.result.response === "string") lastAgentMsg = ev.result.response;
          if (ev.result.usage) {
            usageMeta = {
              inputTokens: Number(ev.result.usage.input_tokens || 0),
              outputTokens: Number(ev.result.usage.output_tokens || 0),
              cachedTokens: Number(ev.result.usage.cache_read_tokens || 0),
              reasoningTokens: Number(ev.result.usage.thinking_tokens || 0),
            };
          }
          return;
        }
        // Generic / DSH JSON events
        if (ev.session_id || ev.sessionId) detectedSessionId = String(ev.session_id || ev.sessionId);
        if (typeof ev.message === "string") lastAgentMsg = ev.message;
        if (typeof ev.text === "string" && ev.role === "assistant") lastAgentMsg = ev.text;
        if (typeof ev.result === "string") lastAgentMsg = ev.result;
      };

      child.stdout.on("data", (chunk) => {
        lastActivityAt = Date.now();
        stdoutBuf += chunk.toString("utf8");
        let idx;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleJsonLine(line);
        }
      });

      const stderrTail = [];
      child.stderr.on("data", (chunk) => {
        lastActivityAt = Date.now();
        const text = chunk.toString("utf8");
        for (const line of text.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean) continue;
          // Suppress harmless Codex rollout noise that otherwise drowns real command progress
          if (/codex_core::session: failed to record rollout items:/i.test(clean)) continue;
          stderrTail.push(clean);
          if (stderrTail.length > 60) stderrTail.shift();
          appendProgress(progressLines, `[stderr] ${clean.slice(0, 300)}`);
        }
      });

      const hardTimeoutMs = Math.max(60, Math.min(7200, Number(task.timeoutSec) || 1200)) * 1000;
      const stallTimeoutMs = Math.max(60, Number(cfg.stallTimeoutSec) || 360) * 1000;

      let progressTimer = null;
      const exitResult = await new Promise((resolve) => {
        let settled = false;
        const done = (code, signal, err) => {
          if (settled) return;
          settled = true;
          clearTimeout(hardTimer);
          clearInterval(watchdogTimer);
          if (progressTimer) clearInterval(progressTimer);
          resolve({ code, signal, err });
        };

        const hardTimer = setTimeout(() => {
          timedOut = true;
          appendProgress(progressLines, `[watchdog] Hard timeout (${Math.round(hardTimeoutMs / 1000)}s) reached; terminating process group.`);
          killProcessGroup(child);
        }, hardTimeoutMs);

        const watchdogTimer = setInterval(() => {
          if (Date.now() - lastActivityAt > stallTimeoutMs) {
            stalled = true;
            appendProgress(progressLines, `[watchdog] No output for ${Math.round(stallTimeoutMs / 1000)}s; terminating stalled process group.`);
            killProcessGroup(child);
          }
        }, 5000);

        progressTimer = setInterval(() => {
          void api
            .agentProgress({
              workspaceId: wid,
              nodeId: cfg.nodeId,
              taskId: task.id,
              turnId: turn.id,
              progressText: formatProgressTail(progressLines),
              sessionId: detectedSessionId || undefined,
            })
            .then((res) => {
              if (res?.shouldCancel && !cancelled) {
                cancelled = true;
                appendProgress(progressLines, "[cancel] Remote cancellation received; terminating process group.");
                killProcessGroup(child);
              }
            })
            .catch((err) => {
              // If the task was deleted while running (404), cancel immediately so the runner never leaks an active slot.
              if (err?.status === 404 && !cancelled) {
                cancelled = true;
                appendProgress(progressLines, "[cancel] Task deleted remotely; terminating process group.");
                killProcessGroup(child);
              }
            });
        }, PROGRESS_MS);

        child.on("error", (err) => done(null, null, err));
        child.on("close", (code, signal) => done(code, signal, null));
      });

      if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
      exitCode = exitResult.code;
      if (rt.activeTask?.cancelledByStop) cancelled = true;

      if (exitResult.err) {
        runError = String(exitResult.err.message || exitResult.err);
      }

      // Extract best final Markdown answer
      if (fs.existsSync(lastMsgFile)) {
        try {
          const fromFile = fs.readFileSync(lastMsgFile, "utf8").trim();
          if (fromFile) finalMarkdown = fromFile;
        } catch {}
      }
      if (!finalMarkdown) finalMarkdown = (lastAgentMsg || streamDeltaAcc || "").trim();

      // Capture & upload generated images (3-way capture)
      const captured = collectGeneratedImages({
        outputDir,
        runCwd,
        responseMarkdown: finalMarkdown,
        eventLogText: eventLogLines.join("\n"),
        startedAtMs,
        inputLocalPaths: inputImages,
        sessionId: detectedSessionId,
        scanRunCwd: runCwd.startsWith(deps.userData),
        codexHome: runnerCodexHome,
      });

      const uploaded = [];
      const safeImageRoots = [outputDir, deps.userData, runnerCodexHome].filter(Boolean);
      for (const img of captured) {
        try {
          const ext = path.extname(img.name).toLowerCase();
          const mime = MIME_BY_EXT[ext] || "application/octet-stream";
          const bytes = await readFileBounded(img.realPath, {
            maxBytes: MAX_IMAGE_BYTES,
            timeoutMs: 5000,
            safeRoots: safeImageRoots,
          });
          const upRes = await api.agentUpload({
            workspaceId: wid,
            taskId: task.id,
            turnId: turn.id,
            direction: "output",
            file: { name: img.name, type: mime, bytes },
          });
          if (upRes?.attachment?.fileId) {
            uploaded.push({ ...img, fileId: upRes.attachment.fileId });
          }
        } catch (err) {
          appendProgress(progressLines, `[warn] Skipped unreadable/failed image ${img.name}: ${err?.message || err}`);
        }
      }

      if (uploaded.length) {
        finalMarkdown = rewriteMarkdownImagePaths(finalMarkdown, uploaded);
      }

      const gitSummary = task.scene === "code_edit" ? await collectGitSummary(runCwd, gitBranch) : {};
      const durationMs = Date.now() - startedAtMs;

      let finalStatus = "completed";
      if (cancelled) {
        finalStatus = "cancelled";
        runError = runError || "Cancelled by user.";
      } else if (timedOut) {
        finalStatus = "failed";
        runError = `Task timed out after ${Math.round(hardTimeoutMs / 1000)}s.`;
      } else if (stalled) {
        finalStatus = "failed";
        runError = `Task stalled (no output for ${Math.round(stallTimeoutMs / 1000)}s) and was stopped automatically.`;
      } else if (runError || (exitCode !== 0 && exitCode !== null)) {
        finalStatus = "failed";
        const tailErr = stderrTail.slice(-15).join("\n");
        runError = runError || tailErr || `Agent exited with code ${exitCode}.`;
      }

      if (!finalMarkdown && finalStatus === "completed" && uploaded.length) {
        finalMarkdown = uploaded.map((u) => `![${u.name}](/api/files/${u.fileId})`).join("\n\n");
      }

      await api.agentComplete({
        workspaceId: wid,
        nodeId: cfg.nodeId,
        taskId: task.id,
        turnId: turn.id,
        status: finalStatus,
        responseMarkdown: finalMarkdown,
        progressText: formatProgressTail(progressLines),
        sessionId: detectedSessionId || undefined,
        summary: {
          durationMs,
          exitCode,
          model: effectiveModel || undefined,
          effort: effectiveEffort || undefined,
          timedOut: timedOut || undefined,
          stalled: stalled || undefined,
          ...(worktreePath ? { worktreePath } : {}),
          ...usageMeta,
          ...gitSummary,
        },
        error: runError,
        outputFileIds: uploaded.map((u) => u.fileId),
      });
    } catch (err) {
      const msg = String(err?.detail || err?.message || err);
      await api
        .agentComplete({
          workspaceId: wid,
          nodeId: cfg.nodeId,
          taskId: task.id,
          turnId: turn.id,
          status: cancelled ? "cancelled" : "failed",
          responseMarkdown: finalMarkdown,
          progressText: formatProgressTail(progressLines),
          sessionId: detectedSessionId || undefined,
          summary: { durationMs: Date.now() - startedAtMs },
          error: msg,
        })
        .catch(() => {});
    } finally {
      rt.activeTask = null;
      notifyChange();
      void sendHeartbeat(profile.id);
    }
  }

  async function pollOnce(profileId) {
    const profile = deps.getProfile(profileId);
    if (!profile) return;
    const cfg = ensureNodeId(profileId, cleanRunnerConfig(deps.configFor(profileId)));
    if (!cfg.enabled) return;
    const rt = ensureRuntime(profileId);
    if (rt.polling || rt.activeTask || !deps.online()) return;
    rt.polling = true;
    try {
      const wid = await resolveWorkspaceId(profile, rt);
      if (!wid) return;
      if (!rt.recoveredOnce) await sendHeartbeat(profileId);
      const api = deps.api(profile);
      const claimed = await api.agentClaim({ workspaceId: wid, nodeId: cfg.nodeId });
      if (claimed?.turn && claimed?.task) {
        await executeClaimedTurn(profile, rt, cfg, wid, claimed);
      }
    } catch (e) {
      // Quietly track offline / sign-in errors without spamming crashes
      if (e?.kind && e.kind !== "offline") {
        rt.lastError = String(e?.detail || e?.message || e);
        notifyChange();
      }
    } finally {
      rt.polling = false;
    }
  }

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function acquireNodeLock(nodeId) {
    if (!deps.userData || !nodeId) return true;
    const lockPath = path.join(deps.userData, `agent-runner-${nodeId}.lock`);
    try {
      if (fs.existsSync(lockPath)) {
        const existingPid = Number(fs.readFileSync(lockPath, "utf8").trim());
        if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
          return false;
        }
      }
      fs.mkdirSync(deps.userData, { recursive: true });
      fs.writeFileSync(lockPath, String(process.pid), "utf8");
      return true;
    } catch {
      return true;
    }
  }

  function releaseNodeLock(nodeId) {
    if (!deps.userData || !nodeId) return;
    const lockPath = path.join(deps.userData, `agent-runner-${nodeId}.lock`);
    try {
      if (fs.existsSync(lockPath) && Number(fs.readFileSync(lockPath, "utf8").trim()) === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }

  function startProfile(profileId) {
    const profile = deps.getProfile(profileId);
    if (!profile) return;
    const cfg = ensureNodeId(profileId, cleanRunnerConfig(deps.configFor(profileId)));
    if (!cfg.enabled) return stopProfile(profileId);
    const rt = ensureRuntime(profileId);
    if (rt.running) return;
    if (!acquireNodeLock(cfg.nodeId)) {
      rt.lastError = "Active in standalone background runner";
      notifyChange();
      return;
    }
    rt.lockNodeId = cfg.nodeId;
    rt.running = true;
    void sendHeartbeat(profileId, { forceProbe: true }).then(() => void pollOnce(profileId));
    rt.hbTimer = setInterval(() => void sendHeartbeat(profileId), HEARTBEAT_MS);
    rt.pollTimer = setInterval(() => void pollOnce(profileId), POLL_IDLE_MS);
    notifyChange();
  }

  function stopProfile(profileId, { killActive = false } = {}) {
    const rt = states.get(profileId);
    if (!rt) return;
    rt.running = false;
    if (rt.hbTimer) clearInterval(rt.hbTimer);
    if (rt.pollTimer) clearInterval(rt.pollTimer);
    rt.hbTimer = null;
    rt.pollTimer = null;
    if (rt.lockNodeId) {
      releaseNodeLock(rt.lockNodeId);
      rt.lockNodeId = null;
    }
    if (killActive && rt.activeTask?.child) {
      rt.activeTask.cancelledByStop = true;
      killProcessGroup(rt.activeTask.child);
    }
    notifyChange();
  }

  function syncAll() {
    const profilesList = deps.listProfiles();
    const validIds = new Set(profilesList.map((p) => p.id));
    for (const id of [...states.keys()]) {
      if (!validIds.has(id)) {
        stopProfile(id, { killActive: true });
        states.delete(id);
      }
    }
    for (const profile of profilesList) {
      const cfg = cleanRunnerConfig(deps.configFor(profile.id));
      if (cfg.enabled) startProfile(profile.id);
      else stopProfile(profile.id);
    }
  }

  function onWake() {
    for (const profile of deps.listProfiles()) {
      const cfg = cleanRunnerConfig(deps.configFor(profile.id));
      if (cfg.enabled) {
        void sendHeartbeat(profile.id).then(() => void pollOnce(profile.id));
      }
    }
  }

  function stopActiveFor(profileId) {
    const rt = states.get(profileId);
    if (!rt?.activeTask?.child) return false;
    rt.activeTask.cancelledByStop = true;
    killProcessGroup(rt.activeTask.child);
    return true;
  }

  function statusFor(profileId) {
    const cfg = cleanRunnerConfig(deps.configFor(profileId));
    const rt = states.get(profileId);
    return {
      config: {
        ...cfg,
        name: cfg.name || os.hostname() || "Desktop Runner",
      },
      running: !!rt?.running,
      busy: !!rt?.activeTask,
      activeTaskTitle: rt?.activeTask?.title || "",
      lastHeartbeatAt: rt?.lastHeartbeatAt || 0,
      lastError: rt?.lastError || "",
      capabilities: rt?.capabilities || null,
    };
  }

  function stopAll() {
    for (const id of [...states.keys()]) stopProfile(id, { killActive: true });
  }

  function forgetProfile(profileId) {
    stopProfile(profileId, { killActive: true });
    states.delete(profileId);
  }

  return {
    syncAll,
    startProfile,
    stopProfile,
    onWake,
    stopActiveFor,
    probeNow: (profileId) => sendHeartbeat(profileId, { forceProbe: true }),
    probeCapabilities,
    statusFor,
    stopAll,
    forgetProfile,
  };
}

module.exports = {
  defaultRunnerConfig,
  cleanRunnerConfig,
  cleanWorkspaces,
  isValidProxyUrl,
  parseScutilProxy,
  resolveProxyEnv,
  findAgentBinary,
  readCodexDefaults,
  prepareCodexHome,
  parseAgyModelsOutput,
  buildScenePreamble,
  codexSandboxForScene,
  buildAgentCommand,
  probeDirAccessible,
  readFileBounded,
  collectGeneratedImages,
  rewriteMarkdownImagePaths,
  setupAgentRunner,
};
