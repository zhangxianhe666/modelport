'use strict';
/**
 * 免费模型目录。
 * protocol: 出站协议（openai = OpenAI Chat Completions 兼容；gemini = 原生 v1beta；anthropic = 原生 Messages）
 * keyUrl:   点击卡片跳转的 key 获取页
 * models[].id 为上游真实模型 ID；对外暴露为 "<providerId>/<id>"
 */

const PROVIDERS = [
  {
    id: 'gemini',
    name: 'Google Gemini',
    vendor: 'Google AI Studio',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    keyHint: 'AIza 开头，AI Studio 直接创建',
    freeNote: '免费层：Flash 每日 250 次 / 每分钟 10 次',
    tier: '免费层',
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', ctx: 1048576, tags: ['fast', 'vision', 'tools'] },
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', ctx: 1048576, tags: ['fast', 'vision', 'tools'] },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash', ctx: 1048576, tags: ['vision', 'tools'] }
    ],
    limits: { rpm: 10, rpd: 250 }
  },
  {
    id: 'groq',
    name: 'Groq',
    vendor: 'Groq Cloud',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    docsUrl: 'https://console.groq.com/docs',
    keyHint: 'gsk_ 开头',
    freeNote: '免费层：每天 1000 次请求，速度极快',
    tier: '免费层',
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', ctx: 131072, tags: ['tools'] },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B', ctx: 131072, tags: ['fast', 'tools'] },
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', ctx: 131072, tags: ['tools', 'reasoning'] },
      { id: 'qwen/qwen3-32b', label: 'Qwen3 32B', ctx: 131072, tags: ['tools'] }
    ],
    limits: { rpm: 30, rpd: 1000 }
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    vendor: 'Cerebras Inference',
    protocol: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    keyUrl: 'https://cloud.cerebras.ai/',
    docsUrl: 'https://inference-docs.cerebras.ai/',
    keyHint: 'csk- 开头',
    freeNote: '免费层：每日 100 万 token，推理超快',
    tier: '免费层',
    models: [
      { id: 'llama3.1-8b', label: 'Llama 3.1 8B', ctx: 32768, tags: ['fast'] },
      { id: 'qwen-3-32b', label: 'Qwen3 32B', ctx: 32768, tags: ['tools'] },
      { id: 'gpt-oss-120b', label: 'GPT-OSS 120B', ctx: 65536, tags: ['tools', 'reasoning'] }
    ],
    limits: { rpm: 30, rpd: 500 }
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    vendor: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    docsUrl: 'https://openrouter.ai/docs',
    keyHint: 'sk-or-v1- 开头',
    freeNote: '免费模型（:free），每日 50 次 / 充值后 1000 次；清单自动同步上游',
    tier: '免费层',
    // OpenRouter 的 :free 池换得很快，静态条目只是兜底，运行时用 discover.js 覆盖
    discoverUrl: 'https://openrouter.ai/api/v1/models',
    models: [
      { id: 'particle-ai/particle-1:free', label: 'Particle-1 (free)', ctx: 1048576, tags: ['tools', 'vision'] },
      { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (free)', ctx: 1000000, tags: ['tools', 'fast'] },
      { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (free)', ctx: 1000000, tags: ['tools', 'vision'] },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra (free)', ctx: 1000000, tags: ['tools'] },
      { id: 'scaledown/toolcall:free', label: 'ScaleDown Toolcall (free)', ctx: 1000000, tags: ['tools'] },
      { id: 'recursive/flint-v1.1:free', label: 'Flint 1.1 (free)', ctx: 262144, tags: ['tools'] },
      { id: 'liquid/lfm-3-1.7b:free', label: 'LFM3-1.7B (free)', ctx: 262144, tags: ['tools', 'fast'] },
      { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (free)', ctx: 262144, tags: ['tools', 'vision'] },
      { id: 'google/gemma-4-26b-a4b-it:free', label: 'Gemma 4 26B A4B (free)', ctx: 262144, tags: ['vision'] },
      { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label: 'Nemotron 3 Nano Omni (free)', ctx: 256000, tags: ['reasoning', 'vision'] }
    ],
    limits: { rpm: 20, rpd: 50 }
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    vendor: 'build.nvidia.com',
    protocol: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    keyUrl: 'https://build.nvidia.com/settings/api-keys',
    docsUrl: 'https://docs.api.nvidia.com/',
    keyHint: 'nvapi- 开头',
    freeNote: '免费试用：注册即送 1000 credits',
    tier: '赠送额度',
    models: [
      { id: 'meta/llama-3.3-70b-instruct', label: 'Llama 3.3 70B', ctx: 131072, tags: ['tools'] },
      { id: 'deepseek-ai/deepseek-r1', label: 'DeepSeek R1', ctx: 131072, tags: ['reasoning'] },
      { id: 'qwen/qwen2.5-coder-32b-instruct', label: 'Qwen2.5 Coder 32B', ctx: 32768, tags: ['code'] }
    ],
    limits: { rpm: 40, rpd: 1000 }
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    vendor: 'bigmodel.cn',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    keyUrl: 'https://bigmodel.cn/apikey/platform',
    docsUrl: 'https://docs.bigmodel.cn/',
    keyHint: '形如 xxxx.xxxx 的两段式',
    freeNote: 'glm-4-flash / 4.5-flash 完全免费，不限量限速',
    tier: '永久免费',
    models: [
      { id: 'glm-4.5-flash', label: 'GLM-4.5 Flash', ctx: 131072, tags: ['fast', 'tools'] },
      { id: 'glm-4-flash', label: 'GLM-4 Flash', ctx: 131072, tags: ['fast'] },
      { id: 'glm-4-air', label: 'GLM-4 Air', ctx: 131072, tags: ['tools'] }
    ],
    limits: { rpm: 30, rpd: 0 }
  },
  {
    id: 'intern',
    name: '书生 Intern',
    vendor: '上海 AI 实验室',
    protocol: 'openai',
    baseUrl: 'https://chat.intern-ai.org.cn/api/v1',
    keyUrl: 'https://internlm.intern-ai.org.cn/api/tokens',
    docsUrl: 'https://internlm.intern-ai.org.cn/doc/docs/Chat/',
    keyHint: 'eyJ0eXBl… 开头的长 token',
    freeNote: '免费：每月输入 / 输出各 9000 万 token，30 RPM',
    tier: '永久免费',
    models: [
      { id: 'intern-latest', label: 'Intern Latest（当前 →S2）', ctx: 262144, tags: ['vision', 'reasoning', 'tools'] },
      { id: 'intern-s2-preview-397b', label: 'Intern-S2 397B', ctx: 262144, tags: ['vision', 'reasoning'] },
      { id: 'intern-s2-preview-35b', label: 'Intern-S2 35B-A3B', ctx: 262144, tags: ['fast', 'vision'] },
      { id: 'internvl3.5-241b-a28b', label: 'InternVL3.5 241B', ctx: 32768, tags: ['vision'] }
    ],
    limits: { rpm: 30, rpd: 0, tpm: 300000 }
  },
  {
    id: 'opencode',
    name: 'OpenCode 免费池',
    vendor: 'opencode.ai · 内置桥',
    protocol: 'bridge',
    bridge: 'opencode',
    baseUrl: '',
    keyUrl: 'https://opencode.ai/docs/console/models/',
    docsUrl: 'https://opencode.ai/docs/server/',
    keyHint: '内置桥无需 Key',
    keyOptional: true,
    freeNote: '自动准备 OpenCode 运行时，白拿 Zen 免费模型，无需注册与 Key',
    caveat: '免费模型只对 OpenCode 自己开放，所以桥在后台起一个 opencode serve 代取，这里不需要填 Key。本机没有 OpenCode 时会问你要不要准备一份运行时（约 60–170MB，只装进 ModelPort 的数据目录）。',
    tier: '内置桥 · 免 Key',
    // 模型清单在运行时从桥里动态填充
    models: [],
    limits: {}
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek 开放平台',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/',
    keyHint: 'sk- 开头',
    freeNote: '新用户赠额（以平台活动为准），价格极低',
    tier: '赠送额度',
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', ctx: 65536, tags: ['tools'] },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', ctx: 65536, tags: ['reasoning'] }
    ],
    limits: { rpm: 60, rpd: 0 }
  },
  {
    id: 'modelscope',
    name: '魔搭 ModelScope',
    vendor: '阿里 ModelScope',
    protocol: 'openai',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    keyUrl: 'https://modelscope.cn/my/myaccesstoken',
    docsUrl: 'https://modelscope.cn/docs/model-service/API-Inference/intro',
    keyHint: 'ms- 开头',
    freeNote: '社区版免费推理，每日调用额度 2000 次',
    tier: '免费层',
    models: [
      { id: 'Qwen/Qwen3-235B-A22B-Instruct-2507', label: 'Qwen3 235B', ctx: 131072, tags: ['tools'] },
      { id: 'deepseek-ai/DeepSeek-V3.1', label: 'DeepSeek V3.1', ctx: 131072, tags: ['tools'] },
      { id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', label: 'Qwen3 Coder 480B', ctx: 131072, tags: ['code'] }
    ],
    limits: { rpm: 20, rpd: 2000 }
  },
  {
    id: 'github',
    name: 'GitHub Models',
    vendor: 'GitHub',
    protocol: 'openai',
    baseUrl: 'https://models.github.ai/inference',
    keyUrl: 'https://github.com/settings/tokens',
    docsUrl: 'https://docs.github.com/en/github-models',
    keyHint: 'GitHub PAT（无需勾选权限）',
    freeNote: 'GitHub 账号免费调用，按分钟限速',
    tier: '免费层',
    models: [
      { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini', ctx: 128000, tags: ['tools', 'vision'] },
      { id: 'meta/Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', ctx: 128000, tags: ['tools'] }
    ],
    limits: { rpm: 10, rpd: 50 }
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    vendor: 'HF Inference Router',
    protocol: 'openai',
    baseUrl: 'https://router.huggingface.co/v1',
    keyUrl: 'https://huggingface.co/settings/tokens',
    docsUrl: 'https://huggingface.co/docs/inference-providers',
    keyHint: 'hf_ 开头',
    freeNote: '免费额度每月约 $0.10 credits',
    tier: '赠送额度',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', ctx: 131072, tags: ['tools'] },
      { id: 'Qwen/Qwen3-32B', label: 'Qwen3 32B', ctx: 131072, tags: ['reasoning'] }
    ],
    limits: { rpm: 10, rpd: 100 }
  },
  {
    id: 'sambanova',
    name: 'SambaNova',
    vendor: 'SambaNova Cloud',
    protocol: 'openai',
    baseUrl: 'https://api.sambanova.ai/v1',
    keyUrl: 'https://cloud.sambanova.ai/apis',
    docsUrl: 'https://docs.sambanova.ai/',
    keyHint: '注册后在 API Keys 页领取',
    freeNote: '免费层：每天 10 美元额度，速度很快',
    tier: '免费层',
    models: [
      { id: 'Meta-Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', ctx: 131072, tags: ['tools'] },
      { id: 'DeepSeek-R1', label: 'DeepSeek R1', ctx: 32768, tags: ['reasoning'] }
    ],
    limits: { rpm: 20, rpd: 0 }
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    vendor: 'SiliconFlow',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    docsUrl: 'https://docs.siliconflow.cn/',
    keyHint: 'sk- 开头',
    freeNote: '注册赠 14 元（需实名领取）；余额为 0 时所有模型都会报 402 余额不足',
    tier: '赠送额度',
    models: [
      { id: 'Qwen/Qwen3-8B', label: 'Qwen3 8B', ctx: 32768, tags: ['fast'] },
      { id: 'Qwen/Qwen3-32B', label: 'Qwen3 32B', ctx: 32768, tags: ['tools'] },
      { id: 'Qwen/Qwen3-VL-8B-Instruct', label: 'Qwen3 VL 8B', ctx: 32768, tags: ['vision'] },
      { id: 'deepseek-ai/DeepSeek-V3', label: 'DeepSeek V3', ctx: 65536, tags: ['tools'] }
    ],
    limits: { rpm: 30, rpd: 0 }
  },
  {
    id: 'amd',
    name: 'AMD Radeon 云',
    vendor: 'developer.amd.com.cn',
    protocol: 'openai',
    baseUrl: 'https://developer.amd.com.cn/radeon/api/v1',
    keyUrl: 'https://developer.amd.com.cn/radeon/tokenfactory',
    docsUrl: 'https://amd-aim.github.io/radeon-cloud-docs/',
    keyHint: 'rc- 开头（Token Factory 页顶部 Your API key）',
    freeNote: '免费调用托管模型，但有每日 pts 上限（北京时间 00:00 重置）+ RPM / 并发限制',
    tier: '免费层',
    // /v1/models 需要鉴权，用来同步平台当前的模型清单（平台会不定期换模型）
    discoverUrl: 'https://developer.amd.com.cn/radeon/api/v1/models',
    discoverAuth: true,
    models: [
      { id: 'DeepSeek-V4-Flash', label: 'DeepSeek V4 Flash', ctx: 1048576, tags: ['fast'] },
      { id: 'DeepSeek-V4.1-Flash', label: 'DeepSeek V4.1 Flash', ctx: 1048576, tags: ['vision'] },
      { id: 'Qwen3.8-Flash-Next', label: 'Qwen3.8 Flash Next', ctx: 262144, tags: ['fast', 'reasoning'] },
      { id: 'Qwen3.8-27B', label: 'Qwen3.8 27B', ctx: 262144, tags: ['vision', 'reasoning'] },
      { id: 'Qwen4-35B-A3B', label: 'Qwen4 35B A3B', ctx: 1048576, tags: ['vision', 'reasoning'] },
      { id: 'GLM-5.3-Flash', label: 'GLM-5.3 Flash', ctx: 262144, tags: ['fast', 'reasoning'] },
      { id: 'MiMo-V2.6-Flash', label: 'MiMo V2.6 Flash', ctx: 1048576, tags: ['vision', 'reasoning'] },
      { id: 'Inkling-2-Mini', label: 'Inkling 2 Mini', ctx: 131072, tags: ['fast', 'vision'] },
      { id: 'MiniCPM5-2B', label: 'MiniCPM5 2B', ctx: 131072, tags: ['fast'] },
      { id: 'MiniCPM-V-4.7-1B', label: 'MiniCPM-V 4.7 1B', ctx: 262144, tags: ['vision'] },
      { id: 'MiniCPM-V-4.7-35B-A3B', label: 'MiniCPM-V 4.7 35B', ctx: 262144, tags: ['vision'] },
      { id: 'Gemma-4-31B-IT', label: 'Gemma 4 31B IT', ctx: 262144, tags: ['vision'] },
      { id: 'Hy4-flash', label: 'HY4 Flash', ctx: 1048320, tags: ['vision', 'reasoning'] }
    ],
    limits: { rpm: 0, rpd: 0 }
  },
  {
    id: 'dashscope',
    name: '通义千问',
    vendor: '阿里云百炼',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/',
    keyHint: 'sk- 开头',
    freeNote: '新用户各模型 100 万 token 免费额度（有效期 180 天）',
    tier: '赠送额度',
    models: [
      { id: 'qwen-turbo', label: 'Qwen Turbo', ctx: 131072, tags: ['fast'] },
      { id: 'qwen-plus', label: 'Qwen Plus', ctx: 131072, tags: ['tools'] },
      { id: 'qwen3-max', label: 'Qwen3 Max', ctx: 131072, tags: ['tools'] }
    ],
    limits: { rpm: 60, rpd: 0 }
  },
  {
    id: 'moonshot',
    name: 'Kimi / Moonshot',
    vendor: 'Moonshot AI',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
    docsUrl: 'https://platform.moonshot.cn/docs',
    keyHint: 'sk- 开头',
    freeNote: '新用户赠 15 元额度',
    tier: '赠送额度',
    models: [
      { id: 'moonshot-v1-8k', label: 'Moonshot v1 8K', ctx: 8192, tags: [] },
      { id: 'kimi-k2-0905-preview', label: 'Kimi K2', ctx: 131072, tags: ['tools'] }
    ],
    limits: { rpm: 30, rpd: 0 }
  },
  {
    id: 'mistral',
    name: 'Mistral',
    vendor: 'Mistral AI',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    keyUrl: 'https://console.mistral.ai/api-keys',
    docsUrl: 'https://docs.mistral.ai/',
    keyHint: 'Experiment 计划的 key 可直接用',
    freeNote: 'Experiment 免费层：每月 10 亿 token（限速）',
    tier: '免费层',
    models: [
      { id: 'mistral-small-latest', label: 'Mistral Small', ctx: 131072, tags: ['tools'] },
      { id: 'open-mistral-nemo', label: 'Mistral Nemo', ctx: 131072, tags: [] }
    ],
    limits: { rpm: 30, rpd: 0 }
  },
  {
    id: 'cohere',
    name: 'Cohere',
    vendor: 'Cohere',
    protocol: 'openai',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    keyUrl: 'https://dashboard.cohere.com/api-keys',
    docsUrl: 'https://docs.cohere.com/docs/compatibility-api',
    keyHint: 'Trial key 免费可用',
    freeNote: 'Trial key：每分钟 20 次，每月 1000 次',
    tier: '免费层',
    models: [
      { id: 'command-a-03-2025', label: 'Command A', ctx: 256000, tags: ['tools'] },
      { id: 'command-r7b-12-2024', label: 'Command R7B', ctx: 128000, tags: ['fast'] }
    ],
    limits: { rpm: 20, rpd: 33 }
  },
  {
    id: 'together',
    name: 'Together AI',
    vendor: 'Together',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    keyUrl: 'https://api.together.ai/settings/api-keys',
    docsUrl: 'https://docs.together.ai/',
    keyHint: '注册赠 $1 额度',
    freeNote: '赠送额度 + 部分 Free 模型',
    tier: '赠送额度',
    models: [
      { id: 'meta-llama/Llama-Vision-Free', label: 'Llama Vision Free', ctx: 131072, tags: ['vision'] },
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B Turbo', ctx: 131072, tags: ['tools'] }
    ],
    limits: { rpm: 20, rpd: 0 }
  },
  {
    id: 'hyperbolic',
    name: 'Hyperbolic',
    vendor: 'Hyperbolic Labs',
    protocol: 'openai',
    baseUrl: 'https://api.hyperbolic.xyz/v1',
    keyUrl: 'https://app.hyperbolic.xyz/settings',
    docsUrl: 'https://docs.hyperbolic.xyz/',
    keyHint: '注册赠 $1 额度',
    freeNote: '赠送额度，按量计费',
    tier: '赠送额度',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', ctx: 131072, tags: ['tools'] }
    ],
    limits: { rpm: 20, rpd: 0 }
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare Workers AI',
    vendor: 'Cloudflare',
    protocol: 'openai',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1',
    keyUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    docsUrl: 'https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/',
    keyHint: '需要额外填写 Account ID',
    freeNote: '免费层：每天 10000 神经元',
    tier: '免费层',
    needsAccountId: true,
    models: [
      { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B', ctx: 24000, tags: ['tools'] },
      { id: '@cf/qwen/qwen2.5-coder-32b-instruct', label: 'Qwen2.5 Coder 32B', ctx: 32768, tags: ['code'] }
    ],
    limits: { rpm: 20, rpd: 0 }
  },
  {
    id: 'ollama',
    name: 'Ollama 本地',
    vendor: '本机',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    keyUrl: 'https://ollama.com/download',
    docsUrl: 'https://docs.ollama.com/api/openai-compatibility',
    keyHint: '本地无需 key',
    freeNote: '完全本地，无需联网与 key',
    tier: '本机',
    keyOptional: true,
    models: [
      { id: 'llama3.2', label: 'Llama 3.2', ctx: 131072, tags: [] },
      { id: 'qwen2.5', label: 'Qwen 2.5', ctx: 32768, tags: [] }
    ],
    limits: { rpm: 0, rpd: 0 }
  },
  {
    id: 'lmstudio',
    name: 'LM Studio 本地',
    vendor: '本机',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    keyUrl: 'https://lmstudio.ai/',
    docsUrl: 'https://lmstudio.ai/docs/api/openai-api',
    keyHint: '本地无需 key',
    freeNote: '完全本地，无需联网与 key',
    tier: '本机',
    keyOptional: true,
    models: [
      { id: 'local-model', label: '已加载模型', ctx: 32768, tags: [] }
    ],
    limits: { rpm: 0, rpd: 0 }
  }
];

const byId = new Map(PROVIDERS.map((p) => [p.id, p]));

function getProvider(id) {
  return byId.get(id) || null;
}

/** 展平所有 (provider, model) 组合，供 /v1/models 与路由使用 */
function allModels() {
  const out = [];
  for (const p of PROVIDERS) {
    for (const m of p.models) {
      out.push({
        full: `${p.id}/${m.id}`,
        provider: p.id,
        model: m.id,
        label: m.label,
        ctx: m.ctx,
        tags: m.tags || []
      });
    }
  }
  return out;
}

module.exports = { PROVIDERS, getProvider, allModels };
