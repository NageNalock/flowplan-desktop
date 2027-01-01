// Controlled one-click local environment & dataset sync for Quant Lab (#quant-lab).
// Security model:
// - Strictly NO arbitrary command execution / NO remote control.
// - Writes ONLY inside the user-chosen local directory (never '/' or home root).
// - All dataset paths are validated against manifest entries & containment-checked.
// - Secrets are written atomically to .env with mode 0600 and never logged.
// - Dependency sync runs fixed execFile (shell: false) with optional NO_PROXY=* for PyPI mirrors.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const DEFAULT_LOCAL_DIR = path.join(os.homedir(), "quant-lab");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function expandUserDir(raw) {
  const txt = typeof raw === "string" ? raw.trim() : "";
  if (!txt) return DEFAULT_LOCAL_DIR;
  if (txt === "~") return os.homedir();
  if (txt.startsWith("~/") || txt.startsWith("~\\")) {
    return path.resolve(os.homedir(), txt.slice(2));
  }
  return path.resolve(txt);
}

function validateTargetDir(raw) {
  const dir = expandUserDir(raw);
  const home = path.resolve(os.homedir());
  const root = path.parse(dir).root;
  if (dir === root || dir === home) {
    throw new Error("为防止误写，不能直接选择根目录或用户主目录作为回测同步目录。");
  }
  return dir;
}

function safeDatasetPath(datasetsRoot, relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.startsWith("/") || relPath.includes("\\")) {
    throw new Error(`非法数据集路径: ${relPath}`);
  }
  const parts = relPath.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`非法数据集路径片段: ${relPath}`);
  }
  const root = path.resolve(datasetsRoot);
  const target = path.resolve(root, relPath);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`数据集路径越界: ${relPath}`);
  }
  return target;
}

function safePipIndexUrl(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("无效的 PyPI 镜像地址");
  }
  if (u.protocol !== "https:") throw new Error("PyPI 镜像地址必须使用 https://");
  if (u.username || u.password) throw new Error("PyPI 镜像地址不允许包含账号密码");
  return u.href;
}

function sha256FileSync(filePath) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function findBinary(candidates) {
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extraDirs =
    process.platform === "darwin"
      ? [path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
      : [path.join(os.homedir(), ".local", "bin"), "/usr/local/bin"];
  const allDirs = [...new Set([...pathDirs, ...extraDirs])];
  for (const name of candidates) {
    for (const dir of allDirs) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {}
    }
  }
  return null;
}

function walkParquetStats(dir) {
  let count = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return { count, bytes };
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith(".parquet")) {
        try {
          bytes += fs.statSync(full).size;
          count += 1;
        } catch {}
      }
    }
  }
  return { count, bytes };
}

function writePrivateEnv(envPath, envMap) {
  const lines = ["# Managed by NekoDeck Quant Lab one-click sync — DO NOT COMMIT"];
  for (const key of Object.keys(envMap || {}).sort()) {
    if (!ENV_KEY_RE.test(key)) continue;
    const val = String(envMap[key] ?? "").replace(/[\r\n\0]/g, "").trim();
    if (!val) continue;
    lines.push(`${key}=${val}`);
  }
  const dir = path.dirname(envPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${envPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, envPath);
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {}
}

function runExecFile(bin, args, { cwd, env, timeoutMs = 300_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, shell: false }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || "").trim().slice(0, 400);
        rejectPromise(new Error(detail || `${path.basename(bin)} 执行失败`));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });
}

function createQuantLabSync() {
  let syncing = false;

  function getStatus(rawDir) {
    const localDir = expandUserDir(rawDir);
    const dirExists = fs.existsSync(localDir);
    const venvPy =
      process.platform === "win32"
        ? path.join(localDir, ".venv", "Scripts", "python.exe")
        : path.join(localDir, ".venv", "bin", "python");
    const dsDir = path.join(localDir, "data", "datasets");
    const pq = dirExists ? walkParquetStats(dsDir) : { count: 0, bytes: 0 };
    let localManifestUpdatedAt = null;
    try {
      const mPath = path.join(dsDir, "manifest.json");
      if (fs.existsSync(mPath)) {
        const m = JSON.parse(fs.readFileSync(mPath, "utf8"));
        if (typeof m?.updated_at_utc === "string") localManifestUpdatedAt = m.updated_at_utc;
      }
    } catch {}
    return {
      supported: true,
      localDir,
      dirExists,
      envPresent: dirExists && fs.existsSync(path.join(localDir, ".env")),
      venvPresent: dirExists && fs.existsSync(venvPy),
      pyprojectPresent: dirExists && fs.existsSync(path.join(localDir, "pyproject.toml")),
      uvAvailable: Boolean(findBinary(["uv"])),
      localFiles: pq.count,
      localBytes: pq.bytes,
      localManifestUpdatedAt,
      syncing,
    };
  }

  async function sync({
    origin,
    fetch,
    workspaceId,
    localDir: rawDir,
    syncSecrets = true,
    syncEnv = true,
    syncData = true,
    onProgress = () => {},
  }) {
    if (syncing) return { ok: false, error: "已有同步任务正在运行，请等待完成。" };
    if (!origin) return { ok: false, error: "未连接到 NekoDeck 实例。" };
    if (!UUID_RE.test(String(workspaceId || ""))) return { ok: false, error: "无效的工作区 ID。" };

    let targetDir;
    try {
      targetDir = validateTargetDir(rawDir);
    } catch (e) {
      return { ok: false, error: e.message };
    }

    syncing = true;
    const emit = (payload) => {
      try {
        onProgress(payload);
      } catch {}
    };

    try {
      fs.mkdirSync(targetDir, { recursive: true });
      emit({ phase: "starting", message: "正在获取服务端配置与加密密钥包…" });

      const bundleUrl = new URL(`/api/quant-lab/sync-bundle?workspaceId=${encodeURIComponent(workspaceId)}`, origin);
      if (bundleUrl.origin !== origin) throw new Error("服务端地址不匹配");
      const bundleRes = await fetch(bundleUrl.href, {
        method: "POST",
        headers: { Origin: origin, Accept: "application/json", "Content-Type": "application/json" },
        body: "{}",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(30_000),
      });
      const bundle = await bundleRes.json().catch(() => null);
      if (!bundleRes.ok || !bundle) {
        throw new Error(bundle?.error || `获取同步包失败 (HTTP ${bundleRes.status})`);
      }

      let secretsWritten = false;
      if (syncSecrets && bundle.env && typeof bundle.env === "object" && Object.keys(bundle.env).length > 0) {
        emit({ phase: "secrets", message: "正在写入加密同步的 .env（chmod 600）…" });
        writePrivateEnv(path.join(targetDir, ".env"), bundle.env);
        secretsWritten = true;
      }

      let venvSynced = false;
      const envSpec = bundle.envSpec || {};
      if (syncEnv && typeof envSpec.pyproject_toml === "string" && envSpec.pyproject_toml.trim()) {
        emit({ phase: "env", message: "正在同步 pyproject.toml 与 Python .venv 环境…" });
        const pypPath = path.join(targetDir, "pyproject.toml");
        if (!fs.existsSync(pypPath) || fs.readFileSync(pypPath, "utf8") !== envSpec.pyproject_toml) {
          fs.writeFileSync(pypPath, envSpec.pyproject_toml, "utf8");
        }
        const childEnv = { ...process.env };
        delete childEnv.ELECTRON_RUN_AS_NODE;
        if (envSpec.no_proxy_for_mirror !== false) {
          for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
            childEnv[k] = "";
          }
          childEnv.NO_PROXY = "*";
          childEnv.no_proxy = "*";
        }
        const pipIndex = safePipIndexUrl(envSpec.pip_index_url || "");
        const venvDir = path.join(targetDir, ".venv");
        const venvPy =
          process.platform === "win32"
            ? path.join(venvDir, "Scripts", "python.exe")
            : path.join(venvDir, "bin", "python");
        const uvBin = findBinary(["uv"]);
        if (uvBin) {
          if (!fs.existsSync(venvPy)) {
            emit({ phase: "env", message: "正在用 uv 创建 Python 3.12 虚拟环境…" });
            await runExecFile(uvBin, ["venv", "--python", String(envSpec.python_version || "3.12"), venvDir], {
              cwd: targetDir,
              env: childEnv,
            });
          }
          emit({ phase: "env", message: "正在通过国内镜像同步 Python 依赖（uv pip install）…" });
          const pipArgs = ["pip", "install", "--python", venvPy];
          if (pipIndex) pipArgs.push("-i", pipIndex);
          pipArgs.push("-r", pypPath);
          await runExecFile(uvBin, pipArgs, { cwd: targetDir, env: childEnv });
          venvSynced = true;
        } else {
          const pyBin = findBinary(["python3.12", "python3.11", "python3"]);
          if (!pyBin) throw new Error("本机未找到 uv 或 python3，请先安装 uv 或 Python 3.11+");
          if (!fs.existsSync(venvPy)) {
            await runExecFile(pyBin, ["-m", "venv", venvDir], { cwd: targetDir, env: childEnv });
          }
          const pipArgs = ["-m", "pip", "install"];
          if (pipIndex) pipArgs.push("-i", pipIndex);
          pipArgs.push("-e", targetDir);
          await runExecFile(venvPy, pipArgs, { cwd: targetDir, env: childEnv });
          venvSynced = true;
        }
      }

      let downloadedFiles = 0;
      let skippedFiles = 0;
      let downloadedBytes = 0;

      if (syncData) {
        emit({ phase: "datasets", message: "正在拉取远程数据集 manifest 清单…" });
        const manifestUrl = new URL(`/api/quant-lab/manifest?workspaceId=${encodeURIComponent(workspaceId)}`, origin);
        const manifestRes = await fetch(manifestUrl.href, {
          method: "GET",
          headers: { Accept: "application/json" },
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(30_000),
        });
        const manifest = await manifestRes.json().catch(() => null);
        if (!manifestRes.ok || !manifest) {
          throw new Error(manifest?.error || `读取数据清单失败 (HTTP ${manifestRes.status})`);
        }
        const files = Array.isArray(manifest.files) ? manifest.files : [];
        const dsRoot = path.join(targetDir, "data", "datasets");
        fs.mkdirSync(dsRoot, { recursive: true });
        const bytesTotal = files.reduce((s, f) => s + Number(f.bytes || 0), 0);
        let bytesDone = 0;

        const toDownload = [];
        for (const f of files) {
          const dest = safeDatasetPath(dsRoot, f.path);
          const expectedBytes = Number(f.bytes || 0);
          const expectedSha = String(f.sha256 || "");
          if (fs.existsSync(dest)) {
            try {
              const st = fs.statSync(dest);
              if (st.size === expectedBytes && sha256FileSync(dest) === expectedSha) {
                skippedFiles += 1;
                bytesDone += expectedBytes;
                continue;
              }
            } catch {}
          }
          toDownload.push({ f, dest, expectedSha });
        }

        const concurrency = Math.min(4, Math.max(1, toDownload.length));
        let cursor = 0;
        let completedDownloads = 0;
        const worker = async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= toDownload.length) return;
            const { f, dest, expectedSha } = toDownload[idx];
            emit({
              phase: "datasets",
              message: `正在并行同步 ${f.path} (${completedDownloads + skippedFiles + 1}/${files.length})…`,
              current: completedDownloads + skippedFiles + 1,
              total: files.length,
              bytesDone,
              bytesTotal,
            });
            const fileUrl = new URL(
              `/api/quant-lab/dataset-file?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent(f.path)}`,
              origin,
            );
            const resp = await fetch(fileUrl.href, {
              method: "GET",
              redirect: "error",
              cache: "no-store",
              signal: AbortSignal.timeout(180_000),
            });
            if (!resp.ok) throw new Error(`下载 ${f.path} 失败 (HTTP ${resp.status})`);
            const arr = Buffer.from(await resp.arrayBuffer());
            const gotSha = crypto.createHash("sha256").update(arr).digest("hex");
            if (expectedSha && gotSha !== expectedSha) {
              throw new Error(`文件 ${f.path} SHA-256 校验失败，已终止写入。`);
            }
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const tmp = `${dest}.${crypto.randomBytes(4).toString("hex")}.part`;
            fs.writeFileSync(tmp, arr);
            fs.renameSync(tmp, dest);
            downloadedFiles += 1;
            completedDownloads += 1;
            downloadedBytes += arr.length;
            bytesDone += arr.length;
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));

        fs.writeFileSync(path.join(dsRoot, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
      }

      emit({
        phase: "done",
        message: `同步完成：下载 ${downloadedFiles} 个新/变更文件，跳过 ${skippedFiles} 个已最新文件。`,
        current: downloadedFiles + skippedFiles,
        total: downloadedFiles + skippedFiles,
      });

      return {
        ok: true,
        localDir: targetDir,
        secretsWritten,
        venvSynced,
        downloadedFiles,
        skippedFiles,
        downloadedBytes,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || "同步失败");
      emit({ phase: "error", message });
      return { ok: false, error: message };
    } finally {
      syncing = false;
    }
  }

  return {
    getStatus,
    sync,
    expandUserDir,
    validateTargetDir,
    safeDatasetPath,
    safePipIndexUrl,
  };
}

module.exports = {
  createQuantLabSync,
  expandUserDir,
  validateTargetDir,
  safeDatasetPath,
  safePipIndexUrl,
  DEFAULT_LOCAL_DIR,
};
