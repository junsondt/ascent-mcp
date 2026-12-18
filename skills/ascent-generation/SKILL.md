---
name: ascent-generation
description: 用 Ascent API 生成或处理图片、视频、音频：文生视频、图生视频、首尾帧、参考视频/音频生成、文生图、图像编辑、TTS 配音与音色克隆、多人对白、人物替换/动作迁移、视频转深度等，以及查询 Ascent 任务、报价、余额和预算。用户提到 Ascent、要用 Ascent 出图/出视频/配音，或要查 Ascent 任务时使用。依赖 ascent MCP 工具（ascent_*）。
---

# Ascent 生成工作流

Ascent 的生成是**异步、付费**的：提交后返回 `taskId`，之后等待并下载。所有工具都以 `ascent_` 开头。

## 标准流程

1. **选模型**：`ascent_list_models`（可按 `outputType` 或 `search` 筛选）。只用 `open=true` 的模型，请求里用 `model` 字段，不用 `label` 显示名。不要凭名字猜能力，以返回字段为准：
   - `durations` / `durationAdjustable`：可选时长；`durationAdjustable=false` 时省略 `duration`
   - `ratios`：可选比例；为空时省略 `ratio`
   - `resolutions[].id` / `defaultResolution`：可选清晰度，推荐只传 `resolution`，不传 `megapixels`
   - `imageMin`/`imageMax`、`videoMin`/`videoMax`、`audioMin`/`audioMax`、`needImageOrVideo`：素材数量要求
   - `imageInputMode`：`FIRST_LAST_FRAME` 时 `images` 第 1 张是首帧、第 2 张是尾帧
   - `promptOptional` / `videoProcessing`：可省略提示词 / 不使用提示词
2. **准备素材**：本地文件用 `ascent_upload_asset` 上传（单文件 ≤30 MiB），把返回的 `ref` 放进返回的 `field`（`images` / `videos` / `audios`）。公网 URL 可以直接放。上传凭证有过期时间（`assetExpiresAt`），上传后尽快提交。
3. **（可选）优化提示词**：`ascent_optimize_prompt`，传入真实的 `imageCount` / `videoCount` / `audioCount`、`duration`、`ratio`。返回的多段结构原样提交，不要删字段。
4. **报价并确认**：`ascent_quote` 得到 `amount`（人民币）。**提交前把金额告诉用户并取得同意**，除非用户已明确授权本次花费。
5. **提交**：`ascent_create_task`。会冻结并扣除余额。记下返回的 `taskId` 和 `idempotencyKey`。
6. **等待**：`ascent_wait_task`。`finished=false` 表示仍在处理，再调用一次即可。
7. **下载**：`ascent_download`。默认保存到本地并返回路径；`mode=url` 返回短期签名链接（适合把链接交给其他系统）。

简单场景可以用 `ascent_generate` 一步完成提交、等待、下载（同样付费，同样需要先确认金额）。

## 幂等与重试（重要，避免重复扣费）

- 一次新创作 = 一个新的 `idempotencyKey`。新创作时**不要传** `idempotencyKey`，工具会自动生成。
- 提交报错且结果不确定（超时、网络错误、5xx、`ADMISSION_OUTCOME_UNKNOWN`）时：先用 `ascent_get_task_by_request` 查该键；查不到再用**同一个键 + 完全相同的参数**调用 `ascent_create_task`。**绝不换新键重新提交**。
- 已经拿到 `taskId` 就只查询，不再提交。
- `IDEMPOTENCY_KEY_REUSED`：说明同一个键用于了不同参数；如果确实是新创作，省略 `idempotencyKey` 重新提交。

## 常见模型的参数要点

以 `ascent_list_models` 实时返回为准，下面只是常见规则：

| 场景 | 要点 |
|---|---|
| 文生视频 | 不传素材；`duration`、`ratio`、`resolution` 取模型公布值 |
| 首尾帧（如 `ascent-x3-first-last`） | `images` 恰好 2 张：首帧、尾帧 |
| 参考生成（如 `ascent-x3-quality`、`ascent-x3-combat`） | 可混合 `images` / `videos` / `audios`，时长 5–15 秒，清晰度 480p/720p/1080p |
| 视频转深度 `ascent-x3-elements` | 只传 1 个 `videos`；不传提示词、时长、比例、清晰度 |
| 人物替换 / 动作迁移 `scail2-replacement` / `scail2-animation` | 1–4 张同一人物图（第 1 张为主）+ 恰好 1 段驱动视频；只可选 `ratio`；省略时长与清晰度 |
| TTS `ascent-tts` | `prompt` 是要朗读的原文；`audios` 恰好 1 段已获授权的参考音；省略时长、比例、清晰度 |
| 音色克隆 `ascent-voice-clone` | 1 条参考录音；`prompt` 写台词，可加表演提示如 `[轻声]我回来了。` |
| 多人对白 `ascent-dialogue-2` / `-3` | 2 / 3 条录音；每行一轮发言，行首 `<\|speaker:N\|>`，N 从 0 起对应 `audios` 下标，每个角色至少一句 |
| Qwen Image 2.1 | 无参考图为文生图，1–10 张参考图为编辑，多图提示词用 `<image1>`…`<image10>` |

参考音色、人声只用本人或已获授权的录音。

## 错误处理

| 错误码 | 怎么做 |
|---|---|
| `VALIDATION_ERROR` | 回到 `ascent_list_models` 核对参数后修改 |
| `INSUFFICIENT_BALANCE` | 告诉用户余额不足（`ascent_get_balance`），需要充值 |
| `API_KEY_SPENDING_LIMIT_EXCEEDED` | Key 月度预算不足（`ascent_get_key_budget`），需在控制台调整 |
| `CONCURRENCY_LIMITED` | 等已有任务完成后用原键重试 |
| `RATE_LIMITED` | 按 `retryAfterSeconds` 等待后用原键重试 |
| `ARTIFACT_EXPIRED` | 产物已过保留期（默认约 30 天），只能重新生成 |
| `CONTENT_BLOCKED` | 平台禁止交付该产物 |
| 任务 `FAILED` | 读 `errorCode` / `errorMsg` 告诉用户；参数问题修改后作为新创作提交 |

遇到这里没写到的模型规则，用 `ascent_get_docs` 读取服务端最新文档。
