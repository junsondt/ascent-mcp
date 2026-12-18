# ascent-mcp

把 Ascent 图片 / 视频 / 音频生成 API 封装成智能体可直接调用的插件，三种接入形态：

| 形态 | 适用 | 文件 |
|---|---|---|
| **MCP 服务端**（stdio） | Claude Code、Claude Desktop、Cursor、Codex CLI、Cline、Windsurf、Trae、Cherry Studio 等支持 MCP 的客户端 | `dist/ascent-mcp.mjs`（已打包，免安装依赖） |
| **Claude Code 插件** | Claude Code：MCP 工具 + 使用规范 Skill 一起装 | `.claude-plugin/`、`.mcp.json`、`skills/` |
| **OpenAPI 描述** | 扣子 Coze、Dify、FastGPT、GPTs Actions 等用 OpenAPI 导入工具的平台 | `openapi/ascent-openapi.yaml` |

只需要 Node.js 18.17 或更高版本，以及一个 Ascent API Key（`sk-...`）。

## 工具一览（MCP）

| 工具 | 作用 | 计费 |
|---|---|---|
| `ascent_list_models` | 列出开放模型及参数能力，可按产物类型或关键字筛选 | 免费 |
| `ascent_quote` | 预估金额 | 免费 |
| `ascent_upload_asset` | 上传本地图片 / 视频 / 音频，返回可直接放进请求的引用 | 免费 |
| `ascent_optimize_prompt` | 按模型优化提示词 | 免费 |
| `ascent_create_task` | 提交生成任务，自动生成幂等键，遇到可重试错误用同一键重试 | **付费** |
| `ascent_wait_task` | 轮询到完成（支持进度通知），超时返回 `finished=false` | 免费 |
| `ascent_download` | 下载产物到本地，或 `mode=url` 返回短期签名链接 | 免费 |
| `ascent_generate` | 提交 + 等待 + 下载一步完成 | **付费** |
| `ascent_get_task` / `ascent_get_task_by_request` / `ascent_list_tasks` | 查询任务 | 免费 |
| `ascent_get_balance` / `ascent_get_key_budget` | 余额 / Key 月度预算 | 免费 |
| `ascent_get_docs` | 读取服务端最新接入文档 | 免费 |

服务端在握手时会把推荐流程和幂等规则作为 `instructions` 发给客户端；`skills/ascent-generation/SKILL.md` 是更完整的使用规范，不支持 Skill 的智能体也可以把它的内容贴进系统提示词。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `ASCENT_API_KEY` | 是 | `sk-...`。只从环境变量读取，不要写进仓库 |
| `ASCENT_OUTPUT_DIR` | 否 | 下载目录，默认 `~/ascent-outputs` |
| `ASCENT_BASE_URL` | 否 | 默认 `https://api-generate.creator.ascent-ai.cn/api/v1` |
| `ASCENT_TIMEOUT_MS` | 否 | 单次 API 请求超时，默认 90000 |

## 接入方式

下面的 `<路径>` 指克隆后 `dist/ascent-mcp.mjs` 的绝对路径。仓库若为私有，`npx github:` 方式需要本机 git 已登录 GitHub。

### 先克隆（推荐，最稳定）

```bash
git clone https://github.com/junsondt/ascent-mcp.git
# 启动命令：node <路径>/ascent-mcp/dist/ascent-mcp.mjs
```

### Claude Code：作为插件安装（含 Skill）

先在系统环境变量里设置 `ASCENT_API_KEY`，然后在 Claude Code 中：

```
/plugin marketplace add junsondt/ascent-mcp
/plugin install ascent-mcp@ascent-mcp
```

### Claude Code：只加 MCP 服务

```bash
claude mcp add ascent --scope user -e ASCENT_API_KEY=sk-xxx -- node <路径>/dist/ascent-mcp.mjs
```

### 通用 JSON 配置（Claude Desktop、Cursor、Cline、Windsurf、Trae、Cherry Studio 等）

```json
{
  "mcpServers": {
    "ascent": {
      "command": "node",
      "args": ["<路径>/dist/ascent-mcp.mjs"],
      "env": { "ASCENT_API_KEY": "sk-xxx" }
    }
  }
}
```

不想克隆也可以用 npx 直接从 GitHub 运行（Windows 上部分客户端要写成 `"command": "cmd", "args": ["/c", "npx", "-y", "github:junsondt/ascent-mcp"]`）：

```json
{
  "mcpServers": {
    "ascent": {
      "command": "npx",
      "args": ["-y", "github:junsondt/ascent-mcp"],
      "env": { "ASCENT_API_KEY": "sk-xxx" }
    }
  }
}
```

配置文件位置：Claude Desktop 为 `claude_desktop_config.json`；Cursor 为 `~/.cursor/mcp.json` 或项目内 `.cursor/mcp.json`。

### Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.ascent]
command = "node"
args = ["<路径>/dist/ascent-mcp.mjs"]
env = { ASCENT_API_KEY = "sk-xxx" }
```

### 扣子 Coze / Dify / FastGPT 等（OpenAPI 导入）

1. 新建自定义插件 / 自定义工具，选择「从 OpenAPI 导入」，粘贴 `openapi/ascent-openapi.yaml` 的内容（或导入 raw 文件链接，仓库需公开）。
2. 鉴权选择 Bearer / API Key（Header `Authorization`，值 `Bearer sk-xxx`）。
3. 这些平台在云端调用接口，参考素材请用公网可访问的 URL；本地文件上传只有 MCP 版本支持。

## 使用示例（对智能体说）

- 「用 Ascent 生成一段 6 秒 16:9 的雨夜跑车视频，先告诉我价格。」
- 「把 D:\素材\first.png 和 last.png 作为首尾帧，用 Ascent 生成过渡视频。」
- 「用这段授权录音 voice.wav 做 TTS，朗读：欢迎使用 Ascent。」
- 「查一下我的 Ascent 余额和本月 Key 预算。」

## 安全说明

- API Key 只通过环境变量传入；不要提交到 Git。`.gitignore` 已排除 `.env`。
- 上传素材和下载产物时，签名存储地址不会收到 API Key。
- 提交任务会扣费。智能体应先调用 `ascent_quote` 并让你确认金额（Skill 和服务端说明里都写了这条规则）。
- 提交结果不确定时，工具始终用同一个幂等键重试，避免重复扣费。

## 开发

```bash
npm install
npm run build   # 重新打包 src/index.js → dist/ascent-mcp.mjs（改完源码后要提交 dist）
npm test        # 本地模拟 Ascent 服务做端到端测试，不访问真实 API
```
