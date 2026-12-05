// Unit tests for Flowplan Desktop Remote Agent Runner (agent-runner.js).
// Runs with plain Node – no Electron, no network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const runner = require("../agent-runner.js");

// 1. Config sanitization & defaults
{
  const def = runner.defaultRunnerConfig();
  assert.equal(def.enabled, false);
  assert.equal(def.proxyMode, "auto");
  const cleaned = runner.cleanRunnerConfig({
    enabled: true,
    nodeId: "node-1234abcd",
    name: "Studio Mac",
    proxyMode: "custom",
    proxyUrl: "http://127.0.0.1:7890",
    workspaces: [
      { id: "w1", label: "Notes", path: "/example/notes" },
      { id: "w2", label: "Dup", path: "/example/notes" },
      { id: "w3", label: "", path: "/example/code" },
    ],
    stallTimeoutSec: 10,
  });
  assert.equal(cleaned.enabled, true);
  assert.equal(cleaned.proxyUrl, "http://127.0.0.1:7890");
  assert.equal(cleaned.workspaces.length, 2);
  assert.equal(cleaned.workspaces[1].label, "code");
  assert.equal(cleaned.stallTimeoutSec, 60, "clamped to minimum 60s");

  const badProxy = runner.cleanRunnerConfig({ proxyMode: "custom", proxyUrl: "javascript:alert(1)" });
  assert.equal(badProxy.proxyUrl, "");
  console.log("✔ Runner config sanitization");
}

// 2. macOS scutil --proxy parsing
{
  const parsed = runner.parseScutilProxy(`
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 8080
  HTTPSProxy : 127.0.0.1
}`);
  assert.deepEqual(parsed, { url: "http://127.0.0.1:8080", label: "127.0.0.1:8080" });

  const socksOnly = runner.parseScutilProxy(`
<dictionary> {
  HTTPEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}`);
  assert.deepEqual(socksOnly, { url: "socks5://127.0.0.1:1080", label: "socks5://127.0.0.1:1080" });
  console.log("✔ Proxy parser");
}

// 3. agy models output parsing
{
  const parsed = runner.parseAgyModelsOutput(`
\x1b[2K⠋ Fetching available models...
gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)
gemini-4-carbon-low            Gemini 4 Carbon (Low)
claude-opus-5-5-high           Claude Opus 5.5 (High)
`);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" });
  assert.deepEqual(parsed[2], { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" });
  // Non-TTY pipe format uses single tabs
  const tabbed = runner.parseAgyModelsOutput("gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n");
  assert.equal(tabbed.length, 2);
  assert.deepEqual(tabbed[0], { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" });
  console.log("✔ agy models output parser");
}

// 4. Command builders across agents, scenes, models, efforts, and resume
{
  const codexNew = runner.buildAgentCommand({
    agentKind: "codex",
    binary: "/usr/bin/codex",
    scene: "draw",
    model: "gpt-test",
    effort: "xhigh",
    sessionId: "",
    outputDir: "/tmp/out",
    inputImages: ["/tmp/in/a.png"],
    lastMsgFile: "/tmp/last.md",
    fullPrompt: "Draw a chart",
  });
  assert.equal(codexNew.args[0], "exec");
  assert.ok(codexNew.args.includes("-m") && codexNew.args.includes("gpt-test"));
  assert.ok(codexNew.args.includes('model_reasoning_effort="xhigh"'));
  assert.ok(codexNew.args.includes("-s") && codexNew.args.includes("danger-full-access"));
  assert.ok(codexNew.args.includes("-i") && codexNew.args.includes("/tmp/in/a.png"));
  assert.equal(codexNew.stdinText, "Draw a chart");

  const codexEdit = runner.buildAgentCommand({
    agentKind: "codex",
    binary: "/usr/bin/codex",
    scene: "code_edit",
    model: "",
    effort: "",
    sessionId: "",
    outputDir: "/tmp/out",
    inputImages: [],
    lastMsgFile: "/tmp/last.md",
    fullPrompt: "Edit code",
  });
  assert.ok(codexEdit.args.includes("-s") && codexEdit.args.includes("workspace-write"));

  const codexResume = runner.buildAgentCommand({
    agentKind: "codex",
    binary: "/usr/bin/codex",
    scene: "code_review",
    model: "",
    effort: "high",
    sessionId: "thread-999",
    outputDir: "/tmp/out",
    inputImages: [],
    lastMsgFile: "/tmp/last.md",
    fullPrompt: "Follow-up question",
  });
  assert.equal(codexResume.args[0], "exec");
  assert.equal(codexResume.args[1], "resume");
  assert.ok(!codexResume.args.includes("-s"), "resume uses -c sandbox_mode instead of -s");
  assert.ok(codexResume.args.includes('sandbox_mode="read-only"'));
  assert.equal(codexResume.args.at(-2), "thread-999");
  assert.equal(codexResume.args.at(-1), "-");

  const hakimiCmd = runner.buildAgentCommand({
    agentKind: "hakimi",
    binary: "/usr/bin/agy",
    scene: "code_review",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sessionId: "conv-123",
    outputDir: "/tmp/out",
    fullPrompt: "Review repo",
  });
  assert.ok(hakimiCmd.args.includes("--disable-slash-commands"));
  assert.ok(hakimiCmd.args.includes("--mode") && hakimiCmd.args.includes("auto"));
  assert.ok(hakimiCmd.args.includes("--sandbox"));
  assert.ok(hakimiCmd.args.includes("--conversation") && hakimiCmd.args.includes("conv-123"));
  assert.ok(!hakimiCmd.args.includes("--effort"), "skip redundant --effort when model suffix already encodes it");

  const hakimiResearch = runner.buildAgentCommand({
    agentKind: "hakimi",
    binary: "/usr/bin/agy",
    scene: "research",
    model: "gemini-pro-orchestrator-neon",
    effort: "high",
    sessionId: "",
    outputDir: "/tmp/out",
    fullPrompt: "Check local logs",
  });
  assert.ok(hakimiResearch.args.includes("--effort") && hakimiResearch.args.includes("high"));
  assert.ok(!hakimiResearch.args.includes("--sandbox"), "research scene allows local inspection without sandbox");

  const dshCmd = runner.buildAgentCommand({
    agentKind: "dsh",
    binary: "/usr/bin/dsh",
    scene: "code_edit",
    sessionId: "sess-1",
    outputDir: "/tmp/out",
    fullPrompt: "Fix test",
  });
  assert.ok(dshCmd.args.includes("--approval-policy") && dshCmd.args.includes("never"));
  assert.ok(dshCmd.args.includes("--session-id") && dshCmd.args.includes("sess-1"));
  console.log("✔ Command builders for Codex, Hakimi (agy), and DSH");
}

// 5. Image capture & Markdown URL rewriting
{
  const tmp = mkdtempSync(join(tmpdir(), "fp-agent-img-"));
  try {
    const outDir = join(tmp, "outputs");
    const inDir = join(tmp, "inputs");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(inDir, { recursive: true });
    const imgIn = join(inDir, "input.png");
    const imgOut = join(outDir, "chart.png");
    writeFileSync(imgIn, Buffer.from("in-png"));
    writeFileSync(imgOut, Buffer.from("out-png"));

    const found = runner.collectGeneratedImages({
      outputDir: outDir,
      runCwd: outDir,
      responseMarkdown: `Here is the plot:\n![Chart](chart.png)\nAlso input: ${imgIn}`,
      eventLogText: "",
      startedAtMs: Date.now() - 5000,
      inputLocalPaths: [imgIn],
    });
    assert.equal(found.length, 1);
    assert.equal(found[0].name, "chart.png");

    const rewritten = runner.rewriteMarkdownImagePaths(`![Chart](chart.png)\n[Report](<${imgOut}>)\nPath: ${imgOut}`, [
      { ...found[0], fileId: "11111111-1111-4111-8111-111111111111" },
    ]);
    assert.match(rewritten, /!\[Chart\]\(\/api\/files\/11111111-1111-4111-8111-111111111111\)/);
    assert.match(rewritten, /\[Report\]\(\/api\/files\/11111111-1111-4111-8111-111111111111\)/);
    assert.ok(!rewritten.includes(imgOut));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("✔ Generated image capture & Markdown rewrite");
}

// 7. Non-blocking directory probe & bounded image reader
{
  const tmp = mkdtempSync(join(tmpdir(), "fp-probe-"));
  try {
    const ok = await runner.probeDirAccessible(tmp, 2000);
    assert.equal(ok.ok, true);
    const missing = await runner.probeDirAccessible(join(tmp, "does-not-exist"), 2000);
    assert.equal(missing.ok, false);

    const imgFile = join(tmp, "sample.png");
    writeFileSync(imgFile, Buffer.from("png-bytes-123"));
    // Direct safe-root read
    const directBuf = await runner.readFileBounded(imgFile, { safeRoots: [tmp], timeoutMs: 3000 });
    assert.equal(directBuf.toString("utf8"), "png-bytes-123");
    // Child-process bounded read on an external file (outside tmpdir/safeRoots)
    const extBuf = await runner.readFileBounded(join(process.cwd(), "package.json"), { safeRoots: [], timeoutMs: 3000 });
    assert.match(extBuf.toString("utf8"), /flowplan-desktop/);
    await assert.rejects(() => runner.readFileBounded(join(tmp, "missing.png"), { safeRoots: [], timeoutMs: 2000 }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("✔ Directory accessibility probe & bounded file reader");
}

// 6. Isolated runner CODEX_HOME preparation, models_cache parsing, and generated_images capture
{
  const tmp = mkdtempSync(join(tmpdir(), "fp-codex-home-"));
  try {
    const fakeRealCodex = join(tmp, "real-codex");
    const fakeUserData = join(tmp, "user-data");
    mkdirSync(fakeRealCodex, { recursive: true });
    mkdirSync(fakeUserData, { recursive: true });
    writeFileSync(join(fakeRealCodex, "auth.json"), JSON.stringify({ token: "test-auth" }));
    writeFileSync(join(fakeRealCodex, "config.toml"), 'model = "gpt-demo-1"\nmodel_reasoning_effort = "high"\n');
    writeFileSync(
      join(fakeRealCodex, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-demo-1", display_name: "GPT Demo 1", visibility: "list" },
          { slug: "gpt-demo-2", display_name: "GPT Demo 2", visibility: "list" },
          { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide" },
        ],
      })
    );

    const defaults = runner.readCodexDefaults(fakeRealCodex);
    assert.equal(defaults.defaultModel, "gpt-demo-1");
    assert.equal(defaults.defaultEffort, "high");
    assert.deepEqual(
      defaults.models.map((m) => m.id),
      ["gpt-demo-1", "gpt-demo-2"]
    );

    const isolated = runner.prepareCodexHome(fakeUserData, fakeRealCodex);
    assert.ok(isolated.endsWith("agent-codex-home"));
    assert.ok(existsSync(join(isolated, "auth.json")));
    assert.match(readFileSync(join(isolated, "auth.json"), "utf8"), /test-auth/);
    assert.match(readFileSync(join(isolated, "config.toml"), "utf8"), /respect_system_proxy = true/);

    // Native Codex image generation under isolated CODEX_HOME/generated_images
    const genDir = join(isolated, "generated_images", "thread-1");
    const outDir = join(tmp, "out");
    mkdirSync(genDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    const genPng = join(genDir, "exec-img.png");
    writeFileSync(genPng, Buffer.from("fake-png-bytes"));
    const captured = runner.collectGeneratedImages({
      outputDir: outDir,
      runCwd: outDir,
      responseMarkdown: "Done",
      eventLogText: "",
      startedAtMs: Date.now() - 1000,
      inputLocalPaths: [],
      codexHome: isolated,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].name, "exec-img.png");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("✔ Isolated CODEX_HOME, models_cache parsing & generated_images capture");
}
