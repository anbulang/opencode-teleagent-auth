/**
 * magpie 插件的模型清单。
 *
 * 两个来源：
 *
 * 1. `MODELS` —— TeleAgent 官方目录里的 5 个 NewApi 档位（来源与实测见
 *    `docs/PROTOCOL.md` 第二节），按 OpenCode `Model` 的形状给出 magpie 需要的字段。
 *    写死是因为这些 id、上限、倍率都稳定，而且上游没有一个免登录接口能查全：
 *    `/v1/models` 只回 `chat` 一条，真目录在桌面端自己的包里。
 *
 * 2. 桌面端目录 —— 「尝鲜」模型（`xing4.1-preview`、`qwen4-max`、
 *    `kimi-k3.1-pro-a` 这类按账号放开的）写在
 *    `~/.local/share/TeleAgent/users/<scope>/model-catalog.json` 的
 *    `state.catalog.groups[]` 里。上游 API 同样认这些 id（实测 200），所以
 *    与其在插件里追着版本抄，不如每次用时读一遍目录：桌面端更新后重跑
 *    `magpie provider models teleagent` 就能看到，插件不用发版。
 *
 * `vision` 是实测结论，不是上游目录的声明：用同一张「蓝色三角形 + 文字 42」
 * 的图片逐个测，能正确读出的才算支持。目录里读到的模型一律按**不支持图片**
 * 处理——没有实测过，保守一点只会本地多拦一次，不会把图片发给不认识的模型。
 *
 *   chat-pro       ✅ 正确识别
 *   chat-flash     ✅ 正确识别
 *   chat-lite      ❌ 返回 200 但内容与图片无关（胡编），不算支持
 *   chat-nano      ❌ HTTP 400 "telechat-29b is not a multimodal model"
 *   chat-flagship  ❌ HTTP 400 code 1210（参数不支持 image 内容块）
 *
 * 目录读不到（没装桌面端、没登录、JSON 坏了）**一律降级成 5 个官方档位**，
 * 绝不抛错：本文件在 `config` 钩子里跑，抛一次会让整个 provider 从列表里消失。
 */
import fs from 'node:fs'
import path from 'node:path'
import { appPaths, currentScope } from './credential.mjs'
import { ACCEPTED_EFFORTS, DEFAULT_EFFORT } from './effort.mjs'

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

/** 目录里最多再补多少个模型（防手滑把几百条塞进选择器） */
const MAX_CATALOG_MODELS = 20

/** 上游模型 id 的保守形状：字母数字开头，只留 `._:-` 这几个分隔符 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

/** 上游接受的思考档位（唯一事实来源在 `lib/effort.mjs`，这里转出方便同文件使用） */
export const TELEAI_ACCEPTED_EFFORTS = ACCEPTED_EFFORTS
export const TELEAI_DEFAULT_EFFORT = DEFAULT_EFFORT

/** 支持图片输入的模型 id 集合（只含实测过的官方档位） */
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
 * 桌面端账号目录下的 `model-catalog.json` 候选路径，按优先级排列。
 *
 * 优先当前账号（`current-owner.json` 里写的那个）；读不到就扫 `users/` 下所有
 * 账号，取最近改过的那个——多个账号时它们各自对应一份目录，用最近活跃的即可。
 * 只返回真实存在的文件；一个都没有就是空数组。
 */
function catalogCandidates({ data = appPaths().data, scope } = {}) {
  let scopeDir = scope
  if (!scopeDir) {
    try {
      scopeDir = currentScope(data)
    } catch {
      scopeDir = undefined // 没有登录态时 currentScope 会抛错，目录扫描不依赖它
    }
  }
  const usersDir = path.join(data, 'users')
  const candidates = []
  if (scopeDir) candidates.push(path.join(usersDir, scopeDir, 'model-catalog.json'))
  try {
    const entries = fs.readdirSync(usersDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const file = path.join(usersDir, entry.name, 'model-catalog.json')
      if (!candidates.includes(file)) candidates.push(file)
    }
  } catch {
    // 目录不存在 / 没权限：只有 scope 那条候选，够了
  }
  const found = []
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file)
      if (stat.isFile()) found.push({ file, mtime: stat.mtimeMs })
    } catch {
      // 单个候选读不到就跳过
    }
  }
  found.sort((a, b) => b.mtime - a.mtime)
  return found.map((f) => f.file)
}

/** 把目录里的倍率数字转成厂商写法：2.1 → `x2.1`；没有/非法 → undefined（＝免费） */
function rateOf(multiplier) {
  const value = Number(multiplier)
  if (!Number.isFinite(value) || value <= 0) return undefined
  return `x${String(Number(value.toFixed(2)))}`
}

/** 目录里的展示名；坏字符（换行、制表符）会破坏选择器，直接清掉 */
function nameOf(model, group) {
  const raw = typeof model?.displayName === 'string' ? model.displayName : ''
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (name.length > 0) return name
  return typeof group?.title === 'string' && group.title.trim().length > 0 ? group.title.trim() : '尝鲜'
}

/**
 * 读桌面端目录里的模型（不含 `MODELS` 里已有的 id）。
 *
 * 形状：`{ state: { catalog: { groups: [{ key, title, models: [{ modelID,
 * displayName, limits: { context, output }, creditMultiplier }] }] } } }`。
 * 上限缺失、id 形状不对、JSON 解析失败 → 跳过这一条或整体返回空数组，永不抛错。
 */
export function readCatalogModels({ data, scope } = {}) {
  for (const file of catalogCandidates({ data, scope })) {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue // 坏文件换下一个候选
    }
    const groups = parsed?.state?.catalog?.groups
    if (!Array.isArray(groups)) continue
    const seen = new Set(MODELS.map((m) => m.id))
    const models = []
    for (const group of groups) {
      if (models.length >= MAX_CATALOG_MODELS) break
      if (!Array.isArray(group?.models)) continue
      for (const model of group.models) {
        if (models.length >= MAX_CATALOG_MODELS) break
        const id = String(model?.modelID ?? '').trim()
        if (!MODEL_ID_PATTERN.test(id) || seen.has(id)) continue
        const contextWindow = Number(model?.limits?.context)
        const maxTokens = Number(model?.limits?.output)
        if (!Number.isFinite(contextWindow) || contextWindow < 1_024) continue
        if (!Number.isFinite(maxTokens) || maxTokens < 256) continue
        seen.add(id)
        models.push({
          id,
          name: nameOf(model, group),
          contextWindow: Math.trunc(contextWindow),
          maxTokens: Math.trunc(maxTokens),
          rate: rateOf(model?.creditMultiplier),
          // 没实测过，不声明图片能力
          vision: false,
        })
      }
    }
    if (models.length > 0) return models
  }
  return []
}

/** 完整目录：5 个官方档位 + 桌面端目录里的尝鲜模型（官方 id 永远在前） */
export function allModels(options = {}) {
  return [...MODELS, ...readCatalogModels(options)]
}

/**
 * 把模型清单转成 OpenCode `Model`（magpie 的 `config` 钩子里的 `models`）。
 *
 * - `rate` 用厂商自己的写法（`x0.6`），magpie 会解析成倍率显示在选择器里；
 *   免费模型（目录里没有倍率）**不给这个字段**，也不要给 `0`——magpie 会把它
 *   当成 0 倍率算钱；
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
export function buildModels(models = allModels()) {
  return Object.fromEntries(models.map((m) => [m.id, {
    name: m.rate ? `${m.name} · ${m.rate}` : m.name,
    id: m.id,
    limit: { context: m.contextWindow, input: m.contextWindow, output: m.maxTokens },
    reasoning: true,
    tool_call: true,
    attachment: m.vision === true,
    modalities: { input: m.vision === true ? ['text', 'image'] : ['text'], output: ['text'] },
    interleaved: { field: 'reasoning_content' },
    ...(m.rate ? { rate: m.rate } : {}),
  }]))
}