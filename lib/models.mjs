/**
 * magpie 插件的模型清单。
 *
 * TeleAgent 内置的 5 个 NewApi 模型（来源与实测见 `docs/PROTOCOL.md` 第二节），
 * 按 OpenCode `Model` 的形状给出 magpie 需要的字段。
 *
 * `vision` 是实测结论，不是上游目录的声明：用同一张「蓝色三角形 + 文字 42」
 * 的图片逐个测，能正确读出的才算支持。
 *
 *   chat-pro       ✅ 正确识别
 *   chat-flash     ✅ 正确识别
 *   chat-lite      ❌ 返回 200 但内容与图片无关（胡编），不算支持
 *   chat-nano      ❌ HTTP 400 "telechat-29b is not a multimodal model"
 *   chat-flagship  ❌ HTTP 400 code 1210（参数不支持 image 内容块）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ACCEPTED_EFFORTS, DEFAULT_EFFORT } from './effort.mjs'
import { appPaths, currentScope } from './credential.mjs'

/**
 * 五个内置模型（顺序即选择器顺序）。
 *
 * `contextWindow` / `maxTokens` 取自桌面端自己的账号配置
 * （`~/.config/TeleAgent/users/<scope>/TeleAgent.jsonc` 的 `provider.NewApi.models`），
 * 也就是客户端真正在用的目录。注意 `chat-lite` / `chat-nano` 的输出上限是 **16384**，
 * 不是 65536——这五个数不要统一成同一个值。
 */
export const MODELS = [
  { id: 'chat-pro', name: '智能', contextWindow: 400_000, maxTokens: 65_536, rate: 'x0.6', vision: true },
  { id: 'chat-flagship', name: '旗舰', contextWindow: 400_000, maxTokens: 65_536, rate: 'x1.0', vision: false },
  { id: 'chat-flash', name: '极速', contextWindow: 400_000, maxTokens: 65_536, rate: 'x0.2', vision: true },
  { id: 'chat-lite', name: '轻量', contextWindow: 100_000, maxTokens: 16_384, rate: 'x0.5', vision: false },
  { id: 'chat-nano', name: '轻速', contextWindow: 100_000, maxTokens: 16_384, rate: 'x0.1', vision: false },
]

/** 上游接受的思考档位（唯一事实来源在 `lib/effort.mjs`，这里转出方便同文件使用） */
export const TELEAI_ACCEPTED_EFFORTS = ACCEPTED_EFFORTS
export const TELEAI_DEFAULT_EFFORT = DEFAULT_EFFORT

/** 支持图片输入的模型 id 集合 */
export const VISION_MODEL_IDS = MODELS.filter((m) => m.vision === true).map((m) => m.id)

/**
 * 某个模型 id 是否实测支持图片输入。
 *
 * 目录外的 id 一律按「不支持」处理：插件已经在 loader 里把未知 id 404 掉了，
 * 真走到内容块检查时，保守一点只会多拦一次，不会把图片发给一个不认识的模型。
 */
export function visionOf(modelId) {
  return VISION_MODEL_IDS.includes(String(modelId ?? ''))
}

/** 上游聊天网关（OpenAI 兼容；签名用的 pathname 含 `/superCowork/sapi` 前缀） */
export const TELEAI_ORIGIN = 'https://agent.teleai.com.cn'
export const TELEAI_API_PREFIX = '/superCowork/sapi'
export const TELEAI_CHAT_PATH = '/api/v1/chat/completions'
/** 模型 API 基地址（magpie 拼 `/chat/completions`，所以这里到 `/v1` 为止） */
export const TELEAI_BASE_URL = TELEAI_ORIGIN + TELEAI_API_PREFIX + '/api/v1'
/** 签名时使用的完整 pathname */
export const TELEAI_SIGNED_PATH = TELEAI_API_PREFIX + TELEAI_CHAT_PATH
export const TELEAI_ROUTE_TARGET = 'ops-gateway'

/**
 * 把模型清单转成 OpenCode `Model`（magpie 的 `config` 钩子里的 `models`）。
 *
 * - `rate` 用厂商自己的写法（`x0.6`），magpie 会解析成倍率显示在选择器里；
 * - 只有实测支持视觉的模型才声明 `modalities.input.image`，否则 agent 会发图片
 *   而模型不接受（`1210` / `is not a multimodal model`）；
 * - `reasoning: true`：上游会返回 `reasoning_content`（实测有）；
 * - 思考档位：上游**只认 low / high / max**，且**不接受关闭思考**
 *   （「该模型始终思考，不支持关闭思考；请使用 low、high 或 max。」）。
 *   插件这一层**没有**声明档位的字段可用（magpie 的 `capabilities` 只认
 *   `reasoning` 这个布尔值，档位来自它自己的 provider 配置），所以档位是在
 *   发请求前削的，见 `lib/effort.mjs`；
 * - `tool_call: true`：上游支持 tools，且 magpie 会把工具的调用统一交给 agent 执行。
 */
export function buildModels(list = MODELS) {
  return Object.fromEntries(list.map((m) => {
    const vision = m.vision ?? visionOf(m.id)
    return [m.id, {
      // 没有倍率的模型（例如 `xing4.1-preview` 限时免费）只显示名字，别拼出 "· undefined"
      name: m.rate ? `${m.name} · ${m.rate}` : m.name,
      id: m.id,
      limit: {
        context: m.contextWindow,
        input: m.inputWindow ?? m.contextWindow,
        output: m.maxTokens,
      },
      reasoning: true,
      tool_call: true,
      attachment: vision,
      modalities: { input: vision ? ['text', 'image'] : ['text'], output: ['text'] },
      interleaved: { field: 'reasoning_content' },
      ...(m.rate ? { rate: m.rate } : {}),
    }]
  }))
}

// ---------------------------------------------------------------- 客户端目录
//
// 3.x 起桌面端会自己更新模型目录（新增 `xing4.1-preview` / `qwen4-max` /
// `kimi-k3.1-pro-a`，下架 `chat-lite` / `chat-nano`）。插件若继续硬编码，
// 每加一个模型就要发一次版，而且 magpie 里会看到和客户端不一致的列表。
//
// 所以运行时优先读**桌面端自己的两份文件**，读不到才回退到上面的内置表：
//
//   <data>/users/<scope>/model-catalog.json          选择器目录：分组、显示名、
//                                                    顺序、倍率、isDefault
//   <config>/users/<scope>/TeleAgent.jsonc           provider.NewApi.models：limits
//
// 两份都是本地明文文件，只读，不发网络请求。

/** 桌面端内部使用、不该出现在 magpie 选择器里的模型 */
const INTERNAL_MODEL_IDS = new Set(['tele-safety-answer'])

/**
 * 去掉 JSONC 的行注释、块注释和尾逗号（字符串内的 `//` 不动）。
 * 不追求完整解析器，只覆盖桌面端配置文件的实际写法。
 */
export function stripJsonComments(text) {
  let out = ''
  let inString = false
  let inLine = false
  let inBlock = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      continue
    }
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 1 }
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\') { out += next ?? ''; i += 1 } else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === '/' && next === '/') { inLine = true; i += 1; continue }
    if (ch === '/' && next === '*') { inBlock = true; i += 1; continue }
    out += ch
  }
  // 尾逗号：`,` 后面只剩空白和 `}` / `]`
  return out.replace(/,(\s*[}\]])/g, '$1')
}

function readJsonFile(file, { jsonc = false } = {}) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(jsonc ? stripJsonComments(text) : text)
  } catch {
    return undefined
  }
}

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 读桌面端的模型目录，转成和 `MODELS` 同形状的数组。
 *
 * 返回 `[]` 表示"读不到/没有可用模型"，调用方自行回退。
 *
 * @param {{ home?: string, data?: string, config?: string, scope?: string }} [options]
 * @returns {{ id: string, name: string, contextWindow?: number, inputWindow?: number,
 *             maxTokens?: number, rate?: string, vision?: boolean }[]}
 */
export function readClientModelTable({ home = os.homedir(), data, config, scope } = {}) {
  const paths = appPaths(home)
  const dataRoot = data ?? paths.data
  const configRoot = config ?? paths.config

  let current = scope
  if (!current) {
    try { current = currentScope(dataRoot) } catch { current = undefined }
  }
  if (!current) return []

  const catalog = readJsonFile(path.join(dataRoot, 'users', current, 'model-catalog.json'))
  const cfg = readJsonFile(path.join(configRoot, 'users', current, 'TeleAgent.jsonc'), { jsonc: true })
  const declared = cfg?.provider?.NewApi?.models ?? cfg?.provider?.newapi?.models ?? {}
  const hasDeclared = declared && typeof declared === 'object' && Object.keys(declared).length > 0

  const limitsOf = (id) => {
    const limit = declared?.[id]?.limit ?? {}
    return {
      contextWindow: positive(limit.context),
      inputWindow: positive(limit.input),
      maxTokens: positive(limit.output),
    }
  }

  // 1) 选择器目录最权威：顺序、显示名、倍率都来自它
  const groups = catalog?.state?.catalog?.groups
  if (Array.isArray(groups) && groups.length > 0) {
    const out = []
    const seen = new Set()
    for (const g of groups) {
      for (const m of g?.models ?? []) {
        const id = typeof m?.modelID === 'string' ? m.modelID : ''
        if (!id || seen.has(id) || INTERNAL_MODEL_IDS.has(id)) continue
        if (hasDeclared && !declared[id]) continue // 客户端配置里没有 → 调不了
        seen.add(id)
        const rate = typeof m?.creditMultiplier === 'string' || typeof m?.creditMultiplier === 'number'
          ? `x${m.creditMultiplier}`
          : undefined
        const pick = (a, b) => a ?? b
        out.push({
          id,
          name: typeof m?.displayName === 'string' && m.displayName ? m.displayName : (declared?.[id]?.name ?? id),
          contextWindow: pick(limitsOf(id).contextWindow, positive(m?.limits?.context)),
          inputWindow: pick(limitsOf(id).inputWindow, positive(m?.limits?.input)),
          maxTokens: pick(limitsOf(id).maxTokens, positive(m?.limits?.output)),
          ...(rate ? { rate } : {}),
          vision: visionOf(id),
        })
      }
    }
    if (out.length > 0) return out
  }

  // 2) 没有目录（老版本/刚装）：退回账号配置里的声明
  if (hasDeclared) {
    return Object.keys(declared)
      .filter((id) => !INTERNAL_MODEL_IDS.has(id))
      .map((id) => {
        const l = limitsOf(id)
        return {
          id,
          name: typeof declared[id]?.name === 'string' && declared[id].name ? declared[id].name : id,
          contextWindow: l.contextWindow,
          inputWindow: l.inputWindow,
          maxTokens: l.maxTokens,
          vision: visionOf(id),
        }
      })
  }

  return []
}

/**
 * 实际使用的模型表：客户端目录优先，读不到用内置表。
 * @returns {{ models: object[], source: 'client' | 'builtin' }}
 */
export function loadModelTable(options = {}) {
  const models = readClientModelTable(options)
  if (models.length > 0) return { models, source: 'client' }
  return { models: MODELS, source: 'builtin' }
}
