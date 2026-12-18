#!/usr/bin/env node
// Ascent 图片 / 视频 / 音频生成 API 的 MCP 服务端（stdio）。
// 配置全部来自环境变量，API Key 只从 ASCENT_API_KEY 读取，不写入任何文件或日志。

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const VERSION = "0.1.0";
const DEFAULT_BASE_URL = "https://api-generate.creator.ascent-ai.cn/api/v1";
const BASE_URL = (process.env.ASCENT_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
const OUTPUT_DIR = path.resolve(process.env.ASCENT_OUTPUT_DIR || path.join(os.homedir(), "ascent-outputs"));
const REQUEST_TIMEOUT_MS = Number(process.env.ASCENT_TIMEOUT_MS) || 90_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const MAX_ASSET_BYTES = 30 * 1024 * 1024;

// 上传支持的素材类型：扩展名 -> [MIME, 生成请求中的字段]
const ASSET_TYPES = {
  ".jpg": ["image/jpeg", "images"],
  ".jpeg": ["image/jpeg", "images"],
  ".png": ["image/png", "images"],
  ".webp": ["image/webp", "images"],
  ".mp4": ["video/mp4", "videos"],
  ".webm": ["video/webm", "videos"],
  ".mp3": ["audio/mpeg", "audios"],
  ".wav": ["audio/wav", "audios"],
  ".m4a": ["audio/mp4", "audios"],
};

const EXT_BY_MIME = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
};

const HINTS = {
  MISSING_API_KEY: "在 MCP 配置的 env 中设置 ASCENT_API_KEY=sk-...，然后重启客户端。",
  INVALID_API_KEY: "API Key 不存在或格式错误，检查 ASCENT_API_KEY。",
  VALIDATION_ERROR: "参数不符合模型能力：用 ascent_list_models 核对该模型的 durations / ratios / resolutions / 素材数量后修改参数。",
  MODEL_NOT_FOUND: "模型标识不存在：用 ascent_list_models 取得准确的 model 字段。",
  MODEL_NOT_OPEN: "该模型当前未开放：换一个 open=true 的模型。",
  INSUFFICIENT_BALANCE: "账号可用余额不足，需要用户充值后再试。",
  API_KEY_SPENDING_LIMIT_EXCEEDED: "当前 Key 的月度预算不足，需在控制台调整预算或等待下月重置。",
  CONCURRENCY_LIMITED: "在途任务额度已满：等已有任务完成后，用同一个 idempotencyKey 和同样参数重试。",
  CONCURRENCY_LIMIT: "在途任务额度已满：等已有任务完成后，用同一个 idempotencyKey 和同样参数重试。",
  RATE_LIMITED: "触发频率限制：按 retryAfterSeconds 等待后，用同一个 idempotencyKey 重试。",
  REQUEST_IN_PROGRESS: "同一幂等键的请求仍在处理：稍后用同一个 idempotencyKey 和同样参数重试。",
  IDEMPOTENCY_KEY_REUSED: "这个 idempotencyKey 已用于不同参数。新创作请不传 idempotencyKey（会自动生成新键）。",
  ADMISSION_OUTCOME_UNKNOWN: "任务可能已创建：先用 ascent_get_task_by_request 查询该 idempotencyKey；未查到再用同一个键和同样参数重试，不要换新键。",
  ARTIFACT_EXPIRED: "产物已超过保留期，无法下载；需要时只能重新生成（会再次计费）。",
  CONTENT_BLOCKED: "产物被内容治理禁止交付，无法下载。",
  TASK_NOT_FOUND: "任务不存在，或不是当前 API Key 创建的。",
  PAYLOAD_TOO_LARGE: "请求体超过 64KiB：缩短提示词或减少长链接。",
  UNSUPPORTED_FILE_TYPE: "仅支持 jpg/jpeg/png/webp/mp4/webm/mp3/wav/m4a。",
};

// 这些错误可以用同样的请求（同一幂等键）退避重试
const RETRYABLE_CODES = new Set([
  "REQUEST_IN_PROGRESS",
  "RATE_LIMITED",
  "ADMISSION_OUTCOME_UNKNOWN",
  "ADMISSION_UNAVAILABLE",
  "RATE_LIMIT_UNAVAILABLE",
  "UPLOAD_CREDENTIAL_UNAVAILABLE",
  "PROMPT_OPTIMIZE_UNAVAILABLE",
  "PROVIDER_UNAVAILABLE",
  "INTERNAL_ERROR",
]);

class AscentError extends Error {
  constructor({ status = 0, code, message, requestId, details, retryAfter }) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiKey() {
  const key = (process.env.ASCENT_API_KEY || "").trim();
  if (!key) {
    throw new AscentError({ code: "MISSING_API_KEY", message: "未设置环境变量 ASCENT_API_KEY" });
  }
  return key;
}

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

async function toAscentError(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    // 非 JSON 错误页
  }
  const err = (body && body.error) || {};
  const retryAfter = res.headers.get("retry-after");
  return new AscentError({
    status: res.status,
    code: err.code || `HTTP_${res.status}`,
    message: err.message || res.statusText || "请求失败",
    requestId: err.requestId,
    details: err.details,
    retryAfter: retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined,
  });
}

function isRetryable(e) {
  if (e instanceof AscentError) {
    if (e.code === "CONCURRENCY_LIMITED" || e.code === "CONCURRENCY_LIMIT") return false;
    if (e.status === 0) return false;
    return RETRYABLE_CODES.has(e.code) || [429, 500, 502, 503, 504].includes(e.status);
  }
  return true; // 网络错误或超时：结果不确定，用同样请求重试
}

async function api(method, pathname, { query, body, headers = {}, attempts = 3, text = false } = {}) {
  const key = apiKey();
  const url = new URL(BASE_URL + pathname);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: text ? "text/markdown, text/plain, */*" : "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw await toAscentError(res);
      const raw = await res.text();
      if (text) return raw;
      try {
        return raw ? JSON.parse(raw) : null;
      } catch {
        throw new AscentError({ status: res.status, code: "INVALID_RESPONSE", message: "服务端返回了非 JSON 内容" });
      }
    } catch (e) {
      lastError = e;
      if (!isRetryable(e) || attempt === attempts - 1) break;
      if (e.retryAfter && e.retryAfter > 30) break; // 等待太久，交给调用方决定
      await sleep(Math.min(Math.max(1000 * 2 ** attempt, (e.retryAfter || 0) * 1000), 30_000));
    }
  }
  throw lastError;
}

// ---------- 业务操作 ----------

async function uploadAsset(filePath) {
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase();
  const type = ASSET_TYPES[ext];
  if (!type) {
    throw new AscentError({ code: "UNSUPPORTED_FILE_TYPE", message: `不支持的素材扩展名：${ext || "(无)"}` });
  }
  const [contentType, field] = type;
  const stat = await fsp.stat(abs);
  if (!stat.isFile()) throw new AscentError({ code: "NOT_A_FILE", message: `不是文件：${abs}` });
  if (stat.size === 0) throw new AscentError({ code: "EMPTY_FILE", message: `文件为空：${abs}` });
  if (stat.size > MAX_ASSET_BYTES) {
    throw new AscentError({ code: "FILE_TOO_LARGE", message: `单个素材最大 30 MiB，当前 ${stat.size} 字节` });
  }

  const filename = path.basename(abs);
  const ticket = await api("POST", "/assets/upload-url", {
    body: { filename, contentType, sizeBytes: stat.size },
  });

  // 凭证返回的字段原样放入表单，file 必须最后放；不向存储域名发送 API Key
  const form = new FormData();
  for (const [name, value] of Object.entries(ticket.fields || {})) form.append(name, String(value));
  form.append("file", new Blob([await fsp.readFile(abs)], { type: contentType }), filename);
  const res = await fetch(ticket.uploadUrl, {
    method: ticket.method || "POST",
    body: form,
    redirect: "manual",
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  if (res.status < 200 || res.status >= 300) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new AscentError({ status: res.status, code: "UPLOAD_FAILED", message: `对象存储上传失败 HTTP ${res.status} ${detail}`.trim() });
  }

  const ref = field === "images" && ticket.assetId ? ticket.assetId : ticket.assetUrl;
  return {
    field,
    ref,
    assetId: ticket.assetId ?? null,
    assetUrl: ticket.assetUrl,
    assetExpiresAt: ticket.assetExpiresAt,
    contentType,
    sizeBytes: stat.size,
    usage: `把 ref 放进 ascent_create_task 的 ${field} 数组，并在 assetExpiresAt 之前提交。`,
  };
}

async function createTask(args) {
  const idempotencyKey = (args.idempotencyKey || randomUUID()).trim();
  const body = compact({
    model: args.model,
    prompt: args.prompt,
    images: args.images,
    videos: args.videos,
    audios: args.audios,
    duration: args.duration,
    ratio: args.ratio,
    resolution: args.resolution,
    megapixels: args.megapixels,
  });
  try {
    const created = await api("POST", "/videos", {
      body,
      headers: { "Idempotency-Key": idempotencyKey },
      attempts: 4,
    });
    return { ...created, idempotencyKey };
  } catch (e) {
    e.idempotencyKey = idempotencyKey;
    throw e;
  }
}

async function sendProgress(extra, progress, message) {
  const token = extra && extra._meta && extra._meta.progressToken;
  if (token === undefined) return;
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress, ...(message ? { message } : {}) },
    });
  } catch {
    // 客户端不接收进度时忽略
  }
}

async function waitTask(taskId, maxWaitSeconds, pollSeconds, extra) {
  const deadline = Date.now() + maxWaitSeconds * 1000;
  for (let polls = 1; ; polls++) {
    const task = await api("GET", `/videos/${encodeURIComponent(taskId)}`);
    if (task.status === "SUCCESS" || task.status === "FAILED") return { finished: true, task };
    if (task.status !== "PROCESSING") {
      return { finished: true, task, note: "未知任务状态，保留 taskId 核查，不要重新提交。" };
    }
    if (Date.now() + pollSeconds * 1000 > deadline) {
      return {
        finished: false,
        task,
        note: "任务仍在处理中（服务端不会取消）。稍后再次调用 ascent_wait_task，不要重新提交。",
      };
    }
    await sendProgress(extra, polls, task.processingMessage || task.processingState || "PROCESSING");
    await sleep(pollSeconds * 1000);
  }
}

async function downloadContent({ taskId, outputPath, mode = "file" }) {
  const key = apiKey();
  const contentUrl = `${BASE_URL}/videos/${encodeURIComponent(taskId)}/content`;
  const first = await fetch(contentUrl, {
    headers: { Authorization: `Bearer ${key}` },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  let media = first;
  let signedUrl = null;
  if ([301, 302, 303, 307, 308].includes(first.status)) {
    signedUrl = new URL(first.headers.get("location"), contentUrl).toString();
    await first.body?.cancel().catch(() => {});
    if (mode === "url") {
      return { taskId, signedUrl, note: "短期签名下载链接；过期后再次调用本工具获取新链接。" };
    }
    // 跨域存储地址：不带 Authorization
    media = await fetch(signedUrl, { redirect: "follow", signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    if (!media.ok) {
      await media.body?.cancel().catch(() => {});
      throw new AscentError({
        status: media.status,
        code: `STORAGE_HTTP_${media.status}`,
        message: "从对象存储下载失败；签名链接可能已过期，可重新调用本工具。",
      });
    }
  } else if (!first.ok) {
    throw await toAscentError(first);
  }

  const contentType = (media.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  let target;
  if (outputPath) {
    target = path.resolve(outputPath);
  } else {
    const urlExt = path.extname(new URL(signedUrl || contentUrl).pathname).toLowerCase();
    const ext = EXT_BY_MIME[contentType] || (/^\.[a-z0-9]{2,5}$/.test(urlExt) ? urlExt : ".bin");
    target = path.join(OUTPUT_DIR, `${taskId}${ext}`);
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const partial = `${target}.part`;
  try {
    await pipeline(Readable.fromWeb(media.body), fs.createWriteStream(partial));
    await fsp.rename(partial, target);
  } catch (e) {
    await fsp.rm(partial, { force: true });
    throw e;
  }
  const { size } = await fsp.stat(target);
  return {
    taskId,
    path: target,
    bytes: size,
    contentType: contentType || null,
    ...(mode === "url" ? { note: "该产物由服务端直接返回文件，没有签名链接，已下载到本地。" } : {}),
  };
}

// ---------- MCP 封装 ----------

function errorPayload(e) {
  if (e instanceof AscentError) {
    return compact({
      httpStatus: e.status || undefined,
      code: e.code,
      message: e.message,
      requestId: e.requestId,
      details: e.details,
      retryAfterSeconds: e.retryAfter,
      idempotencyKey: e.idempotencyKey,
      hint: HINTS[e.code],
    });
  }
  return compact({
    code: "NETWORK_ERROR",
    message: String((e && e.message) || e),
    idempotencyKey: e && e.idempotencyKey,
    hint: e && e.idempotencyKey
      ? "提交结果不确定：先用 ascent_get_task_by_request 查询该 idempotencyKey；未查到再用同一个键和同样参数重试，不要换新键。"
      : undefined,
  });
}

function handler(fn) {
  return async (args, extra) => {
    try {
      const result = await fn(args || {}, extra);
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      return { content: [{ type: "text", text }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: errorPayload(e) }, null, 2) }] };
    }
  };
}

const READ = { readOnlyHint: true, openWorldHint: true };
const RESOLUTION = z.enum(["480p", "720p", "1080p", "2k", "4k"]);

const generationParams = {
  model: z.string().min(1).describe("模型标识，取自 ascent_list_models 的 model 字段（不是 label 显示名）"),
  prompt: z.string().max(20000).optional().describe("提示词，最长 20000 字符。TTS 填要朗读的原文；promptOptional/videoProcessing 模型可省略"),
  images: z.array(z.string().min(1).max(4096)).max(70).optional()
    .describe("图片 assetId 或 HTTP(S) URL，按顺序使用（首尾帧模型：第 1 张首帧、第 2 张尾帧）"),
  videos: z.array(z.string().min(1).max(4096)).max(10).optional().describe("参考视频 URL（上传得到的 assetUrl 或公网 URL）"),
  audios: z.array(z.string().min(1).max(4096)).max(10).optional().describe("参考音频 URL（上传得到的 assetUrl 或公网 URL）"),
  duration: z.number().int().positive().optional()
    .describe("时长（秒），必须是模型 durations 中的值；图片、TTS、durationAdjustable=false 的模型请省略"),
  ratio: z.string().optional().describe("画面比例，如 16:9、9:16、1:1，必须在模型 ratios 内；无画幅能力的模型省略"),
  resolution: RESOLUTION.optional().describe("清晰度，必须在模型 resolutions 的 id 内；推荐只传它而不传 megapixels"),
  megapixels: z.number().positive().optional().describe("MP 档位，一般省略；传入时必须等于模型公布的值"),
};

const INSTRUCTIONS = `Ascent 图片 / 视频 / 音频生成（异步任务）。
推荐流程：
1. ascent_list_models：选 open=true 的模型，核对 durations / ratios / resolutions / imageMin-imageMax / videoMax / audioMin-audioMax / promptOptional / durationAdjustable。
2. 本地素材先用 ascent_upload_asset 上传，得到可放进 images / videos / audios 的 ref。
3. 付费前用 ascent_quote 报价，并让用户确认金额。
4. ascent_create_task 提交（会冻结并扣除余额），返回 taskId 和 idempotencyKey。
5. ascent_wait_task 等待完成；仍在处理就再次调用，不要重新提交。
6. ascent_download 保存产物（或 mode=url 拿短期签名链接）。
幂等规则：一次新创作对应一个 idempotencyKey。提交结果不确定时，用同一 idempotencyKey + 完全相同参数重试，或用 ascent_get_task_by_request 查询；绝不能换新键重复提交。拿到 taskId 后只查询、不重提。
接口最新说明可用 ascent_get_docs 读取。`;

const server = new McpServer({ name: "ascent", version: VERSION }, { instructions: INSTRUCTIONS });

server.registerTool(
  "ascent_list_models",
  {
    title: "列出可用模型",
    description: "查询当前开放的模型及参数能力（时长、比例、清晰度、素材数量要求等）。提交任务前先调用，不要猜模型 ID 或参数。",
    inputSchema: {
      outputType: z.enum(["VIDEO", "IMAGE", "AUDIO"]).optional().describe("只看某类产物"),
      search: z.string().optional().describe("按 model 或 label 模糊筛选，如 x3、tts、dialogue"),
    },
    annotations: READ,
  },
  handler(async ({ outputType, search }) => {
    let models = await api("GET", "/models");
    if (!Array.isArray(models)) return models;
    if (outputType) models = models.filter((m) => m.outputType === outputType);
    if (search) {
      const q = search.toLowerCase();
      models = models.filter((m) => `${m.model} ${m.label ?? ""}`.toLowerCase().includes(q));
    }
    return { count: models.length, models };
  }),
);

server.registerTool(
  "ascent_quote",
  {
    title: "获取报价",
    description: "计算一次生成的预估金额（人民币）。不创建任务、不冻结余额、不锁价。提交付费任务前调用并让用户确认 amount。",
    inputSchema: {
      model: generationParams.model,
      duration: generationParams.duration,
      ratio: generationParams.ratio,
      resolution: generationParams.resolution,
      megapixels: generationParams.megapixels,
    },
    annotations: READ,
  },
  handler((args) => api("POST", "/generations/quote", { body: compact(args) })),
);

server.registerTool(
  "ascent_upload_asset",
  {
    title: "上传本地参考素材",
    description:
      "把本地图片（jpg/png/webp）、视频（mp4/webm）或音频（mp3/wav/m4a）上传到 Ascent 暂存存储，单文件最大 30 MiB。返回 field（应放入的数组：images/videos/audios）和 ref（放进该数组的值）。",
    inputSchema: {
      filePath: z.string().min(1).describe("本地文件的绝对路径"),
    },
    annotations: { openWorldHint: true },
  },
  handler(({ filePath }) => uploadAsset(filePath)),
);

server.registerTool(
  "ascent_optimize_prompt",
  {
    title: "优化提示词",
    description: "按目标模型同步优化提示词（不扣余额，有限流）。返回的 optimizedPrompt 可能是多段结构，提交时保持原样，不要删掉结构字段。",
    inputSchema: {
      prompt: z.string().min(1).max(20000),
      model: generationParams.model,
      imageCount: z.number().int().min(0).max(20).optional().describe("实际要传的图片数量"),
      videoCount: z.number().int().min(0).max(20).optional().describe("实际要传的视频数量"),
      audioCount: z.number().int().min(0).max(20).optional().describe("实际要传的音频数量"),
      duration: z.number().int().min(1).max(600).optional(),
      ratio: z.string().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  handler((args) => api("POST", "/prompts/optimize", { body: compact(args) })),
);

server.registerTool(
  "ascent_create_task",
  {
    title: "提交生成任务（付费）",
    description:
      "提交图片/视频/音频生成任务，会冻结并扣除账号余额。返回 taskId 与 idempotencyKey。没有 mode 字段：生成方式由模型能力和是否传 images/videos/audios 决定。" +
      "新创作不要传 idempotencyKey（自动生成）；只有在上次提交结果不确定、要用完全相同参数重试时才传回原来的 idempotencyKey。",
    inputSchema: {
      ...generationParams,
      idempotencyKey: z.string().min(1).max(64).optional()
        .describe("仅用于重试同一次创作；新创作请省略"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler((args) => createTask(args)),
);

server.registerTool(
  "ascent_get_task",
  {
    title: "查询任务",
    description: "查询任务状态：PROCESSING / SUCCESS / FAILED。videoUrl 只是文件名，取文件用 ascent_download。",
    inputSchema: { taskId: z.string().min(1) },
    annotations: READ,
  },
  handler(({ taskId }) => api("GET", `/videos/${encodeURIComponent(taskId)}`)),
);

server.registerTool(
  "ascent_get_task_by_request",
  {
    title: "按幂等键查任务",
    description: "提交响应丢失时，用当时的 idempotencyKey 查询是否已受理。404 表示当前未查到任务。",
    inputSchema: { idempotencyKey: z.string().min(1).max(64) },
    annotations: READ,
  },
  handler(({ idempotencyKey }) => api("GET", `/videos/by-request/${encodeURIComponent(idempotencyKey)}`)),
);

server.registerTool(
  "ascent_wait_task",
  {
    title: "等待任务完成",
    description:
      "轮询任务直到 SUCCESS / FAILED 或到达本次等待上限。finished=false 表示仍在处理，再次调用本工具即可，不要重新提交。",
    inputSchema: {
      taskId: z.string().min(1),
      maxWaitSeconds: z.number().int().min(5).max(1800).optional().describe("本次最多等待秒数，默认 240"),
      pollSeconds: z.number().int().min(2).max(60).optional().describe("轮询间隔秒数，默认 5"),
    },
    annotations: READ,
  },
  handler(({ taskId, maxWaitSeconds = 240, pollSeconds = 5 }, extra) =>
    waitTask(taskId, maxWaitSeconds, pollSeconds, extra)),
);

server.registerTool(
  "ascent_download",
  {
    title: "下载产物",
    description:
      "下载 SUCCESS 任务的视频/图片/音频。mode=file（默认）保存到本地并返回路径；mode=url 只返回短期签名下载链接。产物默认保留约 30 天，过期返回 ARTIFACT_EXPIRED。",
    inputSchema: {
      taskId: z.string().min(1),
      mode: z.enum(["file", "url"]).optional(),
      outputPath: z.string().optional()
        .describe("保存路径（含文件名）。省略时存到 ASCENT_OUTPUT_DIR（默认 ~/ascent-outputs）下，以 taskId 命名"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  handler((args) => downloadContent(args)),
);

server.registerTool(
  "ascent_generate",
  {
    title: "一步生成（付费）",
    description:
      "提交任务 → 等待 → 下载，一次完成，会扣费。参数与 ascent_create_task 相同。若在 maxWaitSeconds 内没完成，返回 taskId，之后用 ascent_wait_task 和 ascent_download 继续，不要重新提交。",
    inputSchema: {
      ...generationParams,
      idempotencyKey: z.string().min(1).max(64).optional().describe("仅用于重试同一次创作；新创作请省略"),
      maxWaitSeconds: z.number().int().min(5).max(1800).optional().describe("最多等待秒数，默认 240"),
      download: z.boolean().optional().describe("完成后是否下载到本地，默认 true"),
      outputPath: z.string().optional().describe("保存路径（含文件名），可省略"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler(async (args, extra) => {
    const { maxWaitSeconds = 240, download = true, outputPath, ...params } = args;
    const created = await createTask(params);
    let waited;
    try {
      waited = await waitTask(created.taskId, maxWaitSeconds, 5, extra);
    } catch (e) {
      return { created, error: errorPayload(e), note: "任务已提交成功，用 ascent_wait_task 继续查询，不要重新提交。" };
    }
    const result = { created, ...waited };
    if (waited.task.status === "SUCCESS" && download) {
      if (waited.task.artifactExpired) {
        result.download = { error: errorPayload(new AscentError({ code: "ARTIFACT_EXPIRED", message: "产物已过期" })) };
      } else {
        try {
          result.download = await downloadContent({ taskId: created.taskId, outputPath });
        } catch (e) {
          result.download = { error: errorPayload(e), note: "任务已成功，可稍后用 ascent_download 重新下载，不要重新提交。" };
        }
      }
    }
    return result;
  }),
);

server.registerTool(
  "ascent_list_tasks",
  {
    title: "任务列表",
    description: "分页列出当前 API Key 创建的任务（倒序）。",
    inputSchema: {
      current: z.number().int().min(1).optional().describe("页码，从 1 开始"),
      size: z.number().int().min(1).max(100).optional().describe("每页条数，默认 10"),
    },
    annotations: READ,
  },
  handler(({ current, size }) => api("GET", "/videos", { query: { current, size } })),
);

server.registerTool(
  "ascent_get_balance",
  {
    title: "查询余额",
    description: "查询 API Key 所属账号的余额（available / frozen / total，人民币元）。",
    inputSchema: {},
    annotations: READ,
  },
  handler(() => api("GET", "/account/balance")),
);

server.registerTool(
  "ascent_get_key_budget",
  {
    title: "查询 Key 月度预算",
    description: "查询当前 API Key 的月度消费预算（limit / consumed / reserved / remaining，null 表示不限）。",
    inputSchema: {},
    annotations: READ,
  },
  handler(() => api("GET", "/account/key-budget")),
);

server.registerTool(
  "ascent_get_docs",
  {
    title: "读取接口文档",
    description: "读取服务端当前版本的完整接入文档（Markdown）。遇到本工具集没覆盖的模型规则时查阅。",
    inputSchema: {},
    annotations: READ,
  },
  handler(() => api("GET", "/videos/docs", { text: true })),
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[ascent-mcp ${VERSION}] ready, base=${BASE_URL}, apiKey=${process.env.ASCENT_API_KEY ? "set" : "MISSING"}`);
