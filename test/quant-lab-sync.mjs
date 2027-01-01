import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createQuantLabSync, safeDatasetPath, safePipIndexUrl, validateTargetDir } = require("../quant-lab-sync.js");

const WID = "11111111-2222-4333-8444-555555555555";

test("quant-lab-sync path and URL guards", () => {
  const root = "/tmp/ql-root/data/datasets";
  assert.equal(safeDatasetPath(root, "SPY/equity_1m/2026-12.parquet"), path.resolve(root, "SPY/equity_1m/2026-12.parquet"));
  assert.throws(() => safeDatasetPath(root, "../.env"));
  assert.throws(() => safeDatasetPath(root, "/etc/passwd"));
  assert.throws(() => safeDatasetPath(root, "SPY\\equity_1m\\a.parquet"));
  assert.throws(() => validateTargetDir("/"));
  assert.throws(() => validateTargetDir(os.homedir()));
  assert.equal(safePipIndexUrl("https://mirrors.aliyun.com/pypi/simple/"), "https://mirrors.aliyun.com/pypi/simple/");
  assert.throws(() => safePipIndexUrl("http://insecure.example/simple/"));
  assert.throws(() => safePipIndexUrl("file:///etc/passwd"));
});

test("quant-lab-sync writes chmod 600 .env and incrementally syncs SHA-256 verified files", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ql-desk-"));
  const targetDir = path.join(tmp, "local-backtest");
  const sampleBuf = Buffer.from("PAR1-mock-parquet-bytes");
  const sampleSha = crypto.createHash("sha256").update(sampleBuf).digest("hex");

  let downloadCalls = 0;
  const fakeFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/quant-lab/sync-bundle") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          env: {
            DATABENTO_API_KEY: "db-fake-key-1234",
            ALPACA_API_KEY: "PKFAKE",
            ALPACA_API_SECRET: "SECFAKE",
          },
          envSpec: { python_version: "3.12", pyproject_toml: "[project]\nname='x'\n", pip_index_url: "", no_proxy_for_mirror: true },
        }),
      };
    }
    if (u.pathname === "/api/quant-lab/manifest") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          schema_version: 1,
          updated_at_utc: "2027-01-01T16:00:00Z",
          total_bytes: sampleBuf.length,
          file_count: 1,
          files: [{ path: "SPY/equity_1m/2026-12.parquet", bytes: sampleBuf.length, sha256: sampleSha, mtime_utc: "2027-01-01T16:00:00Z" }],
        }),
      };
    }
    if (u.pathname === "/api/quant-lab/dataset-file") {
      downloadCalls += 1;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => sampleBuf,
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  };

  try {
    const ql = createQuantLabSync();
    const res1 = await ql.sync({
      origin: "https://desk.example",
      fetch: fakeFetch,
      workspaceId: WID,
      localDir: targetDir,
      syncSecrets: true,
      syncEnv: false,
      syncData: true,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.secretsWritten, true);
    assert.equal(res1.downloadedFiles, 1);
    assert.equal(res1.skippedFiles, 0);
    assert.equal(downloadCalls, 1);

    const envText = fs.readFileSync(path.join(targetDir, ".env"), "utf8");
    assert.match(envText, /DATABENTO_API_KEY=db-fake-key-1234/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(targetDir, ".env")).mode & 0o777, 0o600);
    }

    // Second run must be 100% idempotent (0 downloads, 1 skipped)
    const res2 = await ql.sync({
      origin: "https://desk.example",
      fetch: fakeFetch,
      workspaceId: WID,
      localDir: targetDir,
      syncSecrets: true,
      syncEnv: false,
      syncData: true,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.downloadedFiles, 0);
    assert.equal(res2.skippedFiles, 1);
    assert.equal(downloadCalls, 1);

    const st = ql.getStatus(targetDir);
    assert.equal(st.envPresent, true);
    assert.equal(st.localFiles, 1);
    assert.equal(st.localBytes, sampleBuf.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
