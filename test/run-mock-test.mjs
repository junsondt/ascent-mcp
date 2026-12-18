// 端到端测试：启动本地模拟 Ascent 服务，再通过 MCP 客户端调用打包后的 dist/ascent-mcp.mjs。
// 不访问真实 API，不需要真实 API Key。用法：npm test
import http from "node:http";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "sk-test-key";
const VIDEO_BYTES = Buffer.from("fake-mp4-bytes-0123456789");

// ---------- 模拟服务 ----------
const state = { tasks: new Map(), keys: new Map(), flaky: 0, uploads: [] };

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(body === undefined ? "" : JSON.stringify(body));
}
const apiError = (res, status, code, message) => send(res, status, { error: { code, message, requestId: "req_mock" } });

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  const raw = await readBody(req);

  if (p === "/oss") {
    state.uploads.push({ auth: req.headers.authorization, raw: raw.toString("latin1"), ctype: req.headers["content-type"] });
    res.writeHead(204);
    return res.end();
  }
  if (p.startsWith("/storage/")) {
    if (req.headers.authorization) return apiError(res, 400, "AUTH_LEAKED", "storage must not receive API key");
    res.writeHead(200, { "Content-Type": "video/mp4" });
    return res.end(VIDEO_BYTES);
  }
  if (!p.startsWith("/api/v1")) return apiError(res, 404, "NOT_FOUND", "no route");
  if (req.headers.authorization !== `Bearer ${KEY}`) return apiError(res, 401, "INVALID_API_KEY", "bad key");
  const route = p.slice("/api/v1".length);
  const body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
  const base = `http://127.0.0.1:${server.address().port}`;

  if (req.method === "GET" && route === "/models") {
    return send(res, 200, [
      { model: "ascent-x3-standard-t2v", label: "Ascent X3 标准版", provider: "ascent", outputType: "VIDEO", open: true, durations: [6, 8], ratios: ["16:9", "9:16"], resolutions: [{ id: "720p", megapixels: 0.2, upscaled: true }] },
      { model: "ascent-tts", label: "Ascent TTS", provider: "ascent", outputType: "AUDIO", open: true, durations: [], audioMin: 1, audioMax: 1, durationAdjustable: false },
    ]);
  }
  if (req.method === "POST" && route === "/generations/quote") {
    return send(res, 200, { ...body, unitPrice: 0.3, amount: Math.round(30 * (body.duration || 1)) / 100, currency: "CNY", billingType: "PER_SECOND" });
  }
  if (req.method === "POST" && route === "/assets/upload-url") {
    assert.ok(body.sizeBytes > 0 && body.contentType && body.filename);
    return send(res, 200, {
      method: "POST",
      uploadUrl: `${base}/oss`,
      fields: { key: `api-uploads/1/${body.filename}`, "Content-Type": body.contentType, success_action_status: "204", policy: "cG9saWN5", Signature: "sig" },
      assetUrl: `${base}/storage/${body.filename}?Expires=1`,
      assetId: body.contentType.startsWith("image/") ? "api_img_mock" : undefined,
      assetExpiresAt: "2099-01-01T00:00:00Z",
    });
  }
  if (req.method === "POST" && route === "/prompts/optimize") {
    return send(res, 200, { originalPrompt: body.prompt, optimizedPrompt: `优化：${body.prompt}`, model: body.model });
  }
  if (req.method === "POST" && route === "/videos") {
    const key = req.headers["idempotency-key"];
    if (!key) return apiError(res, 400, "VALIDATION_ERROR", "test requires key");
    if (body.model === "bad") return apiError(res, 400, "VALIDATION_ERROR", "时长不合法");
    if (body.model === "flaky" && state.flaky++ === 0) return apiError(res, 503, "PROVIDER_UNAVAILABLE", "try later");
    const fp = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const existing = state.keys.get(key);
    if (existing) {
      if (existing.fp !== fp) return apiError(res, 409, "IDEMPOTENCY_KEY_REUSED", "different params");
      return send(res, 202, { taskId: existing.taskId, status: "PROCESSING", requestId: "req_mock" });
    }
    const taskId = `tsk_${state.tasks.size + 1}`;
    state.keys.set(key, { fp, taskId });
    state.tasks.set(taskId, { taskId, model: body.model, polls: 0, body });
    return send(res, 202, { taskId, status: "PROCESSING", requestId: "req_mock" });
  }
  if (req.method === "GET" && route === "/videos/docs") {
    res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
    return res.end("# Ascent docs (mock)");
  }
  if (req.method === "GET" && route === "/videos") {
    const records = [...state.tasks.values()].map((t) => ({ taskId: t.taskId, model: t.model }));
    return send(res, 200, { records, total: records.length, size: Number(url.searchParams.get("size") || 10), current: 1, pages: 1 });
  }
  let m;
  if (req.method === "GET" && (m = route.match(/^\/videos\/by-request\/([^/]+)$/))) {
    const hit = state.keys.get(decodeURIComponent(m[1]));
    return hit ? send(res, 200, { taskId: hit.taskId, status: "PROCESSING" }) : apiError(res, 404, "TASK_NOT_FOUND", "none");
  }
  if (req.method === "GET" && (m = route.match(/^\/videos\/([^/]+)\/content$/))) {
    const t = state.tasks.get(m[1]);
    if (!t) return apiError(res, 404, "TASK_NOT_FOUND", "none");
    res.writeHead(302, { Location: `${base}/storage/${t.taskId}.mp4?sig=1` });
    return res.end();
  }
  if (req.method === "GET" && (m = route.match(/^\/videos\/([^/]+)$/))) {
    const t = state.tasks.get(m[1]);
    if (!t) return apiError(res, 404, "TASK_NOT_FOUND", "none");
    t.polls++;
    const done = t.polls > 2;
    return send(res, 200, {
      taskId: t.taskId, model: t.model, outputType: "VIDEO",
      status: done ? "SUCCESS" : "PROCESSING",
      processingState: done ? null : "GENERATING",
      videoUrl: done ? `${t.taskId}.mp4` : null, artifactExpired: false, costAmount: done ? 1.8 : null,
    });
  }
  if (req.method === "GET" && route === "/account/balance") return send(res, 200, { available: 98.2, frozen: 1.8, total: 100, currency: "CNY" });
  if (req.method === "GET" && route === "/account/key-budget") return send(res, 200, { limit: null, consumed: 0, remaining: null, currency: "CNY" });
  return apiError(res, 404, "NOT_FOUND", "no route");
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/api/v1`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ascent-mcp-test-"));

async function connect(env) {
  const childEnv = { ...process.env, ASCENT_BASE_URL: BASE, ASCENT_OUTPUT_DIR: path.join(tmp, "out"), ...env };
  if (!env.ASCENT_API_KEY) delete childEnv.ASCENT_API_KEY;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "dist", "ascent-mcp.mjs")],
    env: childEnv,
    stderr: "pipe",
  });
  const client = new Client({ name: "ascent-mock-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { isError: Boolean(r.isError), data };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

const client = await connect({ ASCENT_API_KEY: KEY });
try {
  await test("tools/list 暴露全部工具", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "ascent_create_task", "ascent_download", "ascent_generate", "ascent_get_balance", "ascent_get_docs",
      "ascent_get_key_budget", "ascent_get_task", "ascent_get_task_by_request", "ascent_list_models",
      "ascent_list_tasks", "ascent_optimize_prompt", "ascent_quote", "ascent_upload_asset", "ascent_wait_task",
    ]);
    assert.ok(client.getInstructions()?.includes("idempotencyKey"));
  });

  await test("list_models 筛选", async () => {
    const r = await call(client, "ascent_list_models", { outputType: "AUDIO" });
    assert.equal(r.isError, false);
    assert.equal(r.data.count, 1);
    assert.equal(r.data.models[0].model, "ascent-tts");
  });

  await test("quote / balance / budget / docs", async () => {
    const q = await call(client, "ascent_quote", { model: "ascent-x3-standard-t2v", duration: 6, resolution: "720p" });
    assert.equal(q.data.amount, 1.8);
    assert.equal((await call(client, "ascent_get_balance")).data.available, 98.2);
    assert.equal((await call(client, "ascent_get_key_budget")).data.limit, null);
    assert.match((await call(client, "ascent_get_docs")).data, /Ascent docs/);
  });

  await test("upload_asset：字段原样转发、file 在最后、不泄露 Key", async () => {
    const png = path.join(tmp, "首帧.png");
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const r = await call(client, "ascent_upload_asset", { filePath: png });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.field, "images");
    assert.equal(r.data.ref, "api_img_mock");
    const up = state.uploads.at(-1);
    assert.equal(up.auth, undefined);
    assert.match(up.ctype, /multipart\/form-data/);
    const names = [...up.raw.matchAll(/; name="([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(names, ["key", "Content-Type", "success_action_status", "policy", "Signature", "file"]);

    const wav = path.join(tmp, "voice.wav");
    fs.writeFileSync(wav, Buffer.from("RIFFxxxxWAVE"));
    const a = await call(client, "ascent_upload_asset", { filePath: wav });
    assert.equal(a.data.field, "audios");
    assert.match(a.data.ref, /\/storage\/voice\.wav/);

    const bad = await call(client, "ascent_upload_asset", { filePath: path.join(tmp, "x.txt") });
    assert.equal(bad.isError, true);
    assert.equal(bad.data.error.code, "UNSUPPORTED_FILE_TYPE");
  });

  await test("optimize_prompt", async () => {
    const r = await call(client, "ascent_optimize_prompt", { prompt: "雨夜跑车", model: "ascent-x3-standard-t2v" });
    assert.equal(r.data.optimizedPrompt, "优化：雨夜跑车");
  });

  let taskId, key;
  await test("create_task 自动生成幂等键；同键同参恢复同一任务；同键异参 409", async () => {
    const params = { model: "ascent-x3-standard-t2v", prompt: "雨夜跑车", duration: 6, ratio: "16:9", resolution: "720p" };
    const r = await call(client, "ascent_create_task", params);
    assert.equal(r.isError, false);
    ({ taskId, idempotencyKey: key } = r.data);
    assert.match(key, /^[0-9a-f-]{36}$/);
    const again = await call(client, "ascent_create_task", { ...params, idempotencyKey: key });
    assert.equal(again.data.taskId, taskId);
    const reused = await call(client, "ascent_create_task", { ...params, prompt: "别的", idempotencyKey: key });
    assert.equal(reused.isError, true);
    assert.equal(reused.data.error.code, "IDEMPOTENCY_KEY_REUSED");
    assert.ok(reused.data.error.hint);
    const byReq = await call(client, "ascent_get_task_by_request", { idempotencyKey: key });
    assert.equal(byReq.data.taskId, taskId);
  });

  await test("create_task 遇 503 用同一键自动重试", async () => {
    const r = await call(client, "ascent_create_task", { model: "flaky", prompt: "x" });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(state.flaky, 2);
  });

  await test("参数错误返回错误码和提示", async () => {
    const r = await call(client, "ascent_create_task", { model: "bad", prompt: "x" });
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, "VALIDATION_ERROR");
    assert.equal(r.data.error.httpStatus, 400);
    assert.ok(r.data.error.idempotencyKey);
  });

  await test("wait_task 轮询到 SUCCESS", async () => {
    const r = await call(client, "ascent_wait_task", { taskId, pollSeconds: 2, maxWaitSeconds: 30 });
    assert.equal(r.data.finished, true);
    assert.equal(r.data.task.status, "SUCCESS");
  });

  await test("download：跟随重定向、不带 Key、写入文件；mode=url 返回签名链接", async () => {
    const r = await call(client, "ascent_download", { taskId });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.ok(r.data.path.endsWith(`${taskId}.mp4`));
    assert.deepEqual(fs.readFileSync(r.data.path), VIDEO_BYTES);
    const u = await call(client, "ascent_download", { taskId, mode: "url" });
    assert.match(u.data.signedUrl, /\/storage\/.+\.mp4\?sig=1$/);
    const missing = await call(client, "ascent_download", { taskId: "tsk_nope" });
    assert.equal(missing.data.error.code, "TASK_NOT_FOUND");
  });

  await test("generate 一步完成并下载到指定路径", async () => {
    const out = path.join(tmp, "custom", "result.mp4");
    const r = await call(client, "ascent_generate", { model: "ascent-x3-standard-t2v", prompt: "海边日落", duration: 8, outputPath: out });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.task.status, "SUCCESS");
    assert.equal(r.data.download.path, out);
    assert.ok(fs.existsSync(out));
  });

  await test("list_tasks 分页参数", async () => {
    const r = await call(client, "ascent_list_tasks", { current: 1, size: 5 });
    assert.equal(r.data.size, 5);
    assert.ok(r.data.records.length >= 2);
  });
} finally {
  await client.close();
}

const noKey = await connect({});
try {
  await test("未配置 ASCENT_API_KEY 时给出明确提示", async () => {
    const r = await call(noKey, "ascent_get_balance");
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, "MISSING_API_KEY");
    assert.match(r.data.error.hint, /ASCENT_API_KEY/);
  });
} finally {
  await noKey.close();
}

server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n全部 ${passed} 项通过`);
