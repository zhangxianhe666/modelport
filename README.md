# Fremix — 免费用全球高质量大模型

> **Free + Mix**：一个本地端口，聚齐几十家免费 / 赠送额度的模型；三套协议（OpenAI / Anthropic / Gemini）同一入口；
> 额度耗尽自动换模型，调用方无感。Electron 打包，用户不需要自己装 Node。
>
> 旧名 ModelPort（`modelport/auto`、`X-ModelPort-*`、`~/.modelport`、`MODELPORT_*` 环境变量）继续兼容。

## 界面

**暗色 / 浅色双主题**，侧栏底部一键切换并记住选择（首次打开默认暗色）。视觉用「墨蓝 + 蓝青渐变 + 金色品牌点缀」：实色分层、高对比文字、清晰淡网格背景，没有大面积极光模糊与毛玻璃；Logo 为金色鹿头图标（`renderer/logo.png`，应用图标在 `build/icon.icns|ico|png`）。

左侧菜单分六个页面，选中项带**磁吸滑块**（指针靠近时滑块与菜单项都会被轻微吸过去，切换时弹簧回弹）：

| 菜单 | 内容 |
|---|---|
| 仪表盘 | 环形可用度、核心指标（可用 / 已配置 / 待配置 / 聚合模型）、供应商矩阵、状态分布、协议通道 |
| 模型卡片 | 供应商卡片网格（筛选 / 展开配置 / 检测） |
| 统一 API | 三套协议 BaseURL + 自动路由模型名 + **访问密钥**（可选） |
| 路由策略 | 自动降级、只走已验证、启动检测、冷却时间、尝试预算 |
| 试跑 | 选模型发一句话，看实际路由与尝试链 |
| 运行日志 | 网关启动、检测与路由切换记录 |

供应商卡片**固定同高**（208px，说明文字 2 行截断、底栏吸底），点开后在原行横向铺满显示详情；绿色描边 + 光点 = 实测可用，失败卡片直接用红色提示条写明原因。

![暗色 · 仪表盘](docs/preview-fremix-dark.png)

![浅色 · 仪表盘](docs/preview-fremix-light.png)

## 它解决什么问题

免费模型的坑有三个：

1. **去哪儿申请**——每家都要翻文档找 Key 页面；
2. **到底能不能用**——填了 Key 不等于能用，模型可能下线、免费额度可能取消；
3. **用到一半断掉**——免费额度有日限，Claude Code / WorkBuddy 正干着活，上游 429 了，整条链路就废了。

Fremix 把这三件事摆在同一个面板里：**卡片直达 Key 页面、绿色代表实测可用、路由器在配额耗尽时自动换下一个模型**。

## 核心能力

### 1. 免费模型货架

24 家供应商、80+ 个目录内模型（OpenCode 免费池与 AMD / OpenRouter 的模型在运行时自动发现），全部带真实的 Key 申请链接。点卡片就跳转对应页面。

**状态只有两种颜色**：

| 颜色 | 含义 |
|---|---|
| 🟢 绿点 + 绿边 | 已实际发请求验证通过，显示往返延迟 |
| ⚪ 灰点 | 未配置 Key / 未检测 / 检测失败 / 配额冷却中 |

> 绿色不是「填了 Key」，是**真的打了一次成功的推理请求**。

### 1.1 模型清单会自动对齐上游

供应商下架模型比我们改代码快得多。实测中 OpenRouter 把目录里 4 个 `:free` 模型全部下线，用户填了正确的 key 只会得到 `This model is unavailable for free`。所以：

- 启动时、点「检测全部」时、单卡检测之前，都会先拉一次上游清单（`server/discover.js`，10 分钟缓存），静态目录只做兜底
- 判定标准是「价格全为 0 且有输入输出能力」，不看名字里有没有 `free`
- 探测遇到**模型下架 / 被限流 / 参数不兼容**会自动换下一个候选（最多 4 个），不会因为一个死 slug 把整家判红

### 1.5 OpenCode 内置桥（不用装 OC Ferry）

OpenCode 的免费模型只对 OpenCode 客户端自己开放，其它客户端拿 key 直连一律 403。所以这一家不是普通供应商，而是**内置桥**：

- 后台自动找 opencode 运行时，顺序是：`MODELPORT_OPENCODE_BIN` → 数据目录 → `~/.opencode/bin` → **OC Ferry 的 runtime 目录** → `PATH`
- 都没有时，卡片上会出现「准备运行时」，点了才下载（平台二进制，约 60–170MB），只解包到 Fremix 的数据目录，不碰你已有的安装
- 起来之后按 **价格全为 0** 筛免费模型（名字里带 `free` 不算数，`deprecated` 直接排除），模型清单实时同步进目录，可用 `opencode/<模型 ID>` 或 `fremix/auto`
- 端口不写死：启动前先探 `127.0.0.1:41980`（OC Ferry）和 `127.0.0.1:4096`（已在跑的 opencode），有就复用并读它的 `api-key`；没有再自己挑一个空闲端口
- 不需要填 Key，也不需要注册

**工具调用（B 方案 · 信封协议）**：免费池里的模型 `tool_call` 全是 `false`，而且桥走的是 opencode 自己的 agent 会话，客户端的 `tools` 定义传不进 provider。所以桥改用一层文本协议：把工具名 / 描述 / JSON Schema 编进系统提示，要求模型按固定格式输出调用，再把信封解析回 OpenAI 的 `tool_calls`（Anthropic 出 `tool_use`，流式也有对应增量）。

- 历史的工具轮次不会丢：`TOOL_CALL <id> <name> <args>` 和 `TOOL_RESULT <id>: ...` 会一起写进转录，所以「调用 → 回填结果 → 继续回答」的多轮循环能接上
- 解析尽量宽容：标准标签、`<tool_call>`、代码围栏、裸 JSON、尾逗号 / 缺括号的破损 JSON 都能认；回答里恰好出现的 JSON 例子不会被误判成调用
- **安全边界**：桥只当模型通道用，不当 agent 用。自己拉起 opencode 时会通过 `PATCH /config` 把它自带的本地工具全部关掉（权限也设 deny），免费模型没法在你机器上跑 bash 或改文件；复用你已在跑的 opencode 时改不了配置，只能在请求里关掉 `bash / edit / write / apply_patch`
- 复用 OC Ferry 时它本身就是 OpenAI 兼容口，走原生 `tools`，不套信封

代价：这是**提示词级**的工具调用，稳定性取决于模型对格式的遵循程度；参数偶有不合 schema 的情况，调用方要按普通工具调用那样做好校验。

两个实测结论（1.19.6，macOS arm64）：

- 只统计 `connected` 里的 provider，否则 `/provider` 会吐出 300+ 个「没连上但 cost 为 0」的空壳模型
- 免费池里偶有**能连上但回空**的模型（如 `beam-free`），所以探测最多试 4 个，拿到非空正文才算通过，并把能用的那个排到候选最前；空正文在桥里会被当成失败上报，路由器才会换下一个，而不是把一片空白交给客户端
- 每次调用会带上 OpenCode 自己的 agent 系统提示，实测首轮约 6.6k–7k input tokens；免费额度够用，但不要拿它数着 token 办大事
- 关工具的开关只能**服务起来后**用 `PATCH /config` 下发：塞进 `OPENCODE_CONFIG_CONTENT` 会让会话接口卡死，逐请求传「全 false 的 tools」也会卡

### 2. 三套协议，一个端口

| 协议 | Base URL | 典型客户端 |
|---|---|---|
| OpenAI 兼容 | `http://127.0.0.1:4310/v1` | WorkBuddy、Cursor、Cline、任意 OpenAI SDK |
| Anthropic 原生 | `http://127.0.0.1:4310` | Claude Code、Anthropic SDK（走 `/v1/messages`） |
| Gemini 原生 | `http://127.0.0.1:4310` | Gemini CLI / SDK（走 `/v1beta/models/…:generateContent`） |

模型名统一填 `fremix/auto`（旧名 `modelport/auto` 等价）。想指定也行：`groq/llama-3.3-70b-versatile`、`gemini/gemini-2.5-flash`。

**访问密钥（可选，在「统一 API」页）**：默认不校验，本机任何程序都能直接调用网关。点「生成 Key」会得到 `fmx-` 前缀的密钥（加密落盘，列表只显示掩码，可随时复制 / 停用 / 删除）；打开「要求请求携带 Key」后，请求必须带以下任一形式才会放行：

| 协议 | 携带方式 |
|---|---|
| OpenAI | `Authorization: Bearer fmx-…` |
| Anthropic | `x-api-key: fmx-…` |
| Gemini | `x-goog-api-key: fmx-…` 或 `?key=fmx-…` |

### 3. 配额耗尽自动切换

```
调用方 ──► fremix/auto
              ├─ 候选 1  groq        → 429 quota exceeded  ✗ 进入冷却
              ├─ 候选 2  cerebras    → 200 OK             ✓ 返回
              └─ 候选 3  zhipu       （未用到）
```

- 识别 **429 / 402 / 403(quota) / 5xx / 模型下线 / 鉴权失败**，逐条降级
- 命中限流后按 `Retry-After` 或规则冷却，避免反复撞墙
- 响应头告诉你真实路由：`X-Fremix-Provider` / `X-Fremix-Model` / `X-Fremix-Attempts`（旧头 `X-ModelPort-*` 同时保留）
- 即使你显式指定了某个模型，它挂了也会接到全局链上继续跑（可在面板关掉）

### 4. 零依赖运行

Electron 自带 Node 运行时，打包后双击即用，不需要 `npm install`、不需要装 Python。

## 快速开始

### 开发运行

```bash
cd modelport
npm install
npm start          # Electron 面板（自带托盘）
# 或只跑网关，浏览器打开 http://127.0.0.1:4310/
npm run server
```

### 使用流程

1. 打开面板 → 点任意卡片 → 跳到该平台申请 Key
2. 点卡片右下角 `⋯` → 粘贴 Key → **保存** → **检测这个**
3. 卡片变绿 → 左侧「统一 API」复制 OpenAI BaseURL（需要鉴权就去同一页生成访问 Key）
4. WorkBuddy / Claude Code 里填这个 BaseURL + 模型名 `fremix/auto`

### 接进 WorkBuddy

`~/.workbuddy/models.json` 里加一条（网关默认不校验，`apiKey` 填任意非空值；若在面板开启了「要求请求携带 Key」，这里就填生成的 `fmx-…`）：

```json
{
  "id": "fremix-auto",
  "name": "Fremix Auto",
  "baseUrl": "http://127.0.0.1:4310/v1",
  "apiKey": "local",
  "model": "fremix/auto"
}
```

### 直接 curl

```bash
curl http://127.0.0.1:4310/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"fremix/auto","messages":[{"role":"user","content":"你好"}]}'

# Anthropic 格式
curl http://127.0.0.1:4310/v1/messages \
  -H "Content-Type: application/json" \
  -d '{"model":"fremix/auto","max_tokens":128,"messages":[{"role":"user","content":"你好"}]}'

# Gemini 格式
curl "http://127.0.0.1:4310/v1beta/models/fremix/auto:generateContent" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"你好"}]}]}'
```

## 供应商清单（部分）

| 供应商 | 类型 | 协议 | 说明 |
|---|---|---|---|
| Google Gemini | 免费层 | Gemini | Flash 每日 250 次 |
| Groq | 免费层 | OpenAI | 每天 1000 次，极快 |
| Cerebras | 免费层 | OpenAI | 每日 100 万 token |
| OpenRouter | 免费层 | OpenAI | `:free` 模型，每日 50 次；清单每次检测自动同步上游 |
| 智谱 GLM | 永久免费 | OpenAI | `glm-4.5-flash` 不限量 |
| 书生 Intern | 永久免费 | OpenAI | 每月输入/输出各 9000 万 token，30 RPM |
| OpenCode 免费池 | 内置桥 · 免 Key | Bridge | 后台起 opencode serve 代取，首用才准备运行时 |
| NVIDIA NIM | 赠送额度 | OpenAI | 注册送 1000 credits |
| 魔搭 ModelScope | 免费层 | OpenAI | 每日 2000 次 |
| GitHub Models | 免费层 | OpenAI | GitHub 账号直用 |
| SambaNova / Together / Hyperbolic | 赠送额度 | OpenAI | 注册送额 |
| 硅基流动 / 通义 / Kimi / DeepSeek | 赠送额度 | OpenAI | 国内平台赠额 |
| AMD Radeon 云 Token Factory | 免费层 | OpenAI | `rc-` 开头，每日 pts 上限，北京时间 0 点重置 |
| Mistral / Cohere / HF | 免费层 | OpenAI | 限速免费 |
| Cloudflare Workers AI | 免费层 | OpenAI | 需填 Account ID |
| Ollama / LM Studio | 本机 | OpenAI | 完全离线，无需 Key |

完整清单在 `server/catalog.js`，加新供应商只需要追加一个对象（id / baseUrl / keyUrl / protocol / models）。

## 架构

```
electron/main.cjs      Electron 主进程：起服务、窗口、托盘、剪贴板快捷项
server/server.js       HTTP 层：三套协议路由 + 管理 API + 静态面板
server/router.js       候选排序 + 逐条降级 + 冷却
server/adapters.js     出站：OpenAI / Gemini / Anthropic 三种上游
server/translate.js    协议互转（内部统一用 OpenAI 结构做 canonical）
server/catalog.js      供应商目录
server/runtime.js      可用性状态、检测、日志
server/store.js        配置读写（原子写 + 备份）
server/secure.js       AES-256-GCM 密钥加密
renderer/              控制面板（无框架，原生 DOM）
```

**流式策略**：OpenAI 兼容上游走**真流式直通**（首字节前失败仍可降级）；Gemini / Anthropic 上游先缓冲再由网关合成对应协议的 SSE。这样既保住了降级可靠性，也保住了主流场景的首字延迟。

## 安全与边界

- 服务只监听 `127.0.0.1`，不对局域网开放
- 供应商 Key 用 AES-256-GCM 加密存盘，主密钥在数据目录（`master.key`，权限 0600）；Electron 下再套一层系统 `safeStorage`
- `config.json` 里看不到明文 Key（已由测试覆盖）
- 面板管理接口需要每次启动生成的随机令牌，页面自带；网关 `/v1` 端点默认**不做鉴权**，可在「统一 API」页生成访问密钥并打开「要求请求携带 Key」强制校验
- 密钥只在网关进程内存里出现，日志与 API 只回显掩码

**提醒**：免费额度由各平台单方面决定，可能随时变更；把免费额度转给第三方客户端使用是否合规，取决于各平台条款，请自行判断。本项目定位是个人学习与本地工具，不建议做生产依赖。

## 测试

```bash
npm run smoke
```

冒烟测试不联网（本地 mock 上游），覆盖：OpenAI 入站、配额耗尽降级、显式模型降级、Anthropic 入站与 usage 映射、Gemini 入站、真流式 SSE、Anthropic 流式事件、检测状态区分、密钥加密落盘、`fremix/*` 与旧别名、访问密钥生成 / 三种携带方式鉴权 / 停用 / 删除。另有路由（54 项）、信封工具调用（24 项）、OpenCode 桥（15 项）、模型发现四套单测，`npm run smoke` 一次跑完。

## 下载安装

三端安装包随 tag 自动构建，直接到 [Releases](https://github.com/zhangxianhe666/modelport/releases) 下载（以 Release 页实际文件名为准）：

| 平台 | 文件 |
|---|---|
| macOS（Apple 芯片） | `Fremix-2.0.0-mac-arm64.dmg`（或同名 `.zip`） |
| macOS（Intel） | `Fremix-2.0.0-mac-x64.dmg`（或同名 `.zip`） |
| Windows x64 | `Fremix-2.0.0-win-x64.exe`（NSIS 安装包，可选安装目录） |
| Linux x64 | `Fremix-2.0.0-linux-*.AppImage` / `Fremix-2.0.0-linux-*.deb` |

产物自带 Electron 运行时，用户机器无需 Node / Python。macOS 未做公证与签名，首次打开需右键「打开」（或 `xattr -dr com.apple.quarantine /Applications/Fremix.app`）。

> v0.1.0 的旧安装包仍以 `ModelPort-` 命名并保留在旧 Release 中；自 v2.0.0 起品牌统一为 Fremix，使用鹿头图标，产物名为 `Fremix-<版本>-<平台>-<架构>.<扩展名>`。

## 打包

```bash
npm install
npm run pack:mac      # release/ 下产出 dmg + zip
npm run pack:win      # release/ 下产出 NSIS 安装包
npm run pack:linux    # release/ 下产出 AppImage + deb
```

推一个 `v*` tag 即触发 `.github/workflows/build.yml`：macOS（arm64 + x64）、Windows（x64）、Linux（x64）三端矩阵构建，产物自动挂到对应 Release。本地单平台调试时可直接跑上面的脚本。

> DMG 打包会调用 `hdiutil` 挂载临时卷，若在受限沙箱终端里执行会失败（zip 与 .app 仍会正常产出）；
> 需要 dmg 时在普通终端里执行 `npx electron-builder --mac dmg`。

## 数据目录

| 平台 | 路径 |
|---|---|
| macOS | `~/Library/Application Support/Fremix` |
| Windows | `%APPDATA%\Fremix` |
| 独立运行 | `~/.fremix`（旧 `~/.modelport` 存在且 `~/.fremix` 不存在时继续沿用；可用 `FREMIX_DATA_DIR` / `MODELPORT_DATA_DIR` 覆盖） |

内含 `config.json`（含加密后的供应商 Key 与访问密钥）、`master.key`、`status.json`（上次检测结果）。Electron 首次启动会从旧的 `ModelPort` 目录自动复制一份核心配置（不含大体积运行时），老用户不用重新填 Key。

## License

MIT
