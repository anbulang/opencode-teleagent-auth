/**
 * magpie 插件的模型清单。
 *
 * 模型目录有两个来源：
 *   1. **首选**：TeleAgent 桌面端自己写下的服务端目录
 *      `~/.local/share/TeleAgent/users/<scope>/model-catalog.json`
 *      （`state.catalog.groups[].models[]`，桌面端模型选择器显示的就是它：
 *       displayName / limits / creditMultiplier / tags / capabilities）。
 *      3.4.0 起除了 3 个预置档位，还有「尝鲜」组的真实模型
 *      （xing4.1-preview / qwen4-max / kimi-k3.1-pro-a / deepseek-v4.1-flash-1214-53zmyk）。
 *      桌面端会在每次拿到新目录时刷新这个文件，所以这里按 mtime 缓存、随改随读。
 *   2. **兜底**：下面的 FALLBACK_MODELS（没有 model-catalog.json 时使用）。
 *
 * `vision`：桌面端目录把 chat-pro / chat-flash 标成不支持图片，但实测
 * 2026-12 的测试里这两个能正确读图（见 docs/PROTOCOL.md），所以老模型沿用
 * 实测结论；新模型暂时按目录的 capabilities 判断。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ACCEPTED_EFFORTS, DEFAULT_EFFORT } from './effort.mjs'

/** 实测支持图片的老模型覆盖值（不盲信目录） */
const TESTED_VISION = {
  'chat-pro': true,
  'chat-flash': true,
  'chat-flagship': false,
  'chat-lite': false,
  'chat-nano': false,
}

/**
 * 兜底清单（与 2026-12-31 的 TeleAgent 3.4.0 目录一致）。
 * 顺序即选择器顺序。
 */
const FALLBACK_MODELS = [
  { id: 'chat-pro', name: '智能', contextWindow: 400_000, maxTokens: 65_536, rate: 'x0.3', vision: true },
  { id: 'chat-flagship', name: '旗舰', contextWindow: 400_000, maxTokens: 65_536, rate: 'x1.0', vision: false },
  { id: 'chat-flash', name: '极速', contextWindow: 400_000, maxTokens: 65_536, rate: 'x0.1', vision: true },
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview', contextWindow: 1_024_000, inputWindow: 896_000, maxTokens: 128_000, rate: '', free: true, vision: false },
  { id: 'qwen4-max', name: 'Qwen4-Max', contextWindow: 1_000_000, maxTokens: 65_536, rate: 'x1.7', vision: true },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro', contextWindow: 1_000_000, maxTokens: 65_536, rate: 'x2.3', vision: true },
  { id: 'deepseek-v4.1-flash-1214-53zmyk', name: 'DeepSeek V4.1 Flash 1214', contextWindow: 1_000_000, maxTokens: 65_536, rate: 'x0.4', vision: true },
]

/** 目录给出的倍率字符串（"0.3" → "x0.3"；整数补一位小数 "x1.0"） */
function rateText(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return ''
  return 'x' + (Number.isInteger(n) ? n.toFixed(1) : String(n))
}

function dataRoot() {
  return process.env.TELEAGENT_DATA || path.join(os.homedir(), '.local', 'share', 'TeleAgent')
}

/** 当前账号目录名（current-owner.json 优先，否则扫 users 下最新的目录） */
function currentScope(data) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(data, 'current-owner.json'), 'utf8'))
    if (typeof owner?.ownerDir === 'string' && owner.ownerDir) return owner.ownerDir
  } catch { /* 继续扫描 */ }
  let best = null
  try {
    for (const entry of fs.readdirSync(path.join(data, 'users'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const st = fs.statSync(path.join(data, 'users', entry.name, 'model-catalog.json'))
        if (!best || st.mtimeMs > best.mtimeMs) best = { name: entry.name, mtimeMs: st.mtimeMs }
      } catch { /* 该账号没有目录文件 */ }
    }
  } catch { /* 没有 users 目录 */ }
  return best?.name ?? ''
}

/** 找到 model-catalog.json 的完整路径（找不到返回空串） */
function locateCatalogFile() {
  const data = dataRoot()
  const scope = currentScope(data)
  const candidates = []
  if (scope) candidates.push(path.join(data, 'users', scope, 'model-catalog.json'))
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c } catch { /* 试下一个 */ }
  }
  return ''
}

let cache = { key: '', models: null }

/**
 * 从桌面端 model-catalog.json 读取模型清单。读不到返回 null（调用方走兜底）。
 * 返回数组元素：{ id, name, contextWindow, inputWindow, maxTokens, rate, free, vision }
 */
export function loadCatalogModels() {
  const file = locateCatalogFile()
  if (!file) return null
  try {
    const st = fs.statSync(file)
    const key = file + '|' + st.mtimeMs + '|' + st.size
    if (cache.key === key && cache.models) return cache.models
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const groups = parsed?.state?.catalog?.groups
    if (!Array.isArray(groups)) return null
    const out = []
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue
      const groupModels = Array.isArray(group.models) ? group.models : []
      for (const m of groupModels) {
        const id = typeof m?.modelID === 'string' ? m.modelID.trim() : ''
        if (!id) continue
        const limits = m.limits ?? {}
        const contextWindow = Number(limits.context) || 0
        const maxTokens = Number(limits.output) || 0
        const inputWindow = Number(limits.input) || contextWindow
        const rate = rateText(m.creditMultiplier)
        const tags = Array.isArray(m.tags) ? m.tags : []
        const free = !rate && tags.some((t) => /免费/.test(String(t?.label ?? '')))
        const cap = m.capabilities ?? {}
        const vision = Object.prototype.hasOwnProperty.call(TESTED_VISION, id)
          ? TESTED_VISION[id]
          : (cap.attachment === true || cap.input?.image === true)
        out.push({ id, name: m.displayName || id, contextWindow, inputWindow, maxTokens, rate, free, vision })
      }
      // 组内保持 order 顺序（没有 order 的保持原顺序）
    }
    if (out.length === 0) return null
    cache = { key, models: out }
    return out
  } catch {
    return null
  }
}

/** 当前生效的模型清单（目录优先，兜底兜住） */
export function loadModels() {
  return loadCatalogModels() ?? FALLBACK_MODELS
}

/** 按 id 查找模型 */
export function findModel(modelId) {
  const id = String(modelId ?? '')
  return loadModels().find((m) => m.id === id)
}

/** 目录（或兜底）里的模型 id 列表 */
export function modelIds() {
  return loadModels().map((m) => m.id)
}

/** 上游接受的思考档位（唯一事实来源在 `lib/effort.mjs`，这里转出方便同文件使用） */
export const TELEAI_ACCEPTED_EFFORTS = ACCEPTED_EFFORTS
export const TELEAI_DEFAULT_EFFORT = DEFAULT_EFFORT

/** 支持图片输入的模型 id 集合（兜底清单） */
export const VISION_MODEL_IDS = FALLBACK_MODELS.filter((m) => m.vision === true).map((m) => m.id)

/** 某个模型 id 是否实测支持图片输入 */
export function visionOf(modelId) {
  const known = findModel(modelId)
  return known ? known.vision === true : false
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
 */
export function buildModels() {
  return Object.fromEntries(loadModels().map((m) => [m.id, {
    name: m.free ? `${m.name} · 限时免费` : `${m.name} · ${m.rate}`,
    id: m.id,
    limit: { context: m.contextWindow, input: m.inputWindow ?? m.contextWindow, output: m.maxTokens },
    reasoning: true,
    tool_call: true,
    attachment: m.vision,
    modalities: { input: m.vision ? ['text', 'image'] : ['text'], output: ['text'] },
    interleaved: { field: 'reasoning_content' },
    // 思考档位：上游只认 low / high / max（见 lib/effort.mjs），
    // magpie 用 variants 的键作为模型可选的 reasoning levels
    variants: { low: {}, high: {}, max: {} },
    ...(m.free ? { free: true } : { rate: m.rate }),
  }]))
}

/** 静态兜底清单（兼容旧引用；活动逻辑请用 loadModels/findModel） */
export const MODELS = FALLBACK_MODELS
