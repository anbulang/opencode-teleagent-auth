/**
 * 上游网关 apiKey：运行时从 TeleAgent 桌面端读，而不是硬编码。
 *
 * ## 为什么需要它
 *
 * TeleAgent 桌面端请求自己的网关时会带 `Authorization: Bearer <apiKey>`，
 * 这个 key 是**桌面端内置常量**（`预置模型` 供应商的 `options.apiKey`）。
 * 实测去掉它，上游直接回 `40105 您的请求疑似攻击请求` —— 也就是说它不是
 * 真正的鉴权（真正的鉴权是 JWT + 签名），而是「请求来自官方客户端」的特征之一。
 *
 * ## 为什么不在仓库里写死
 *
 * 它是**桌面端内置常量**，不能写进仓库（开源仓库不提交真实值），
 * 又不能要求用户自己去申请一个。所以运行时四级解析——
 * 用户机器上一定能从已安装的桌面端里读出它：
 *
 *   1. 先看用户配置 / 环境变量（`TELEAGENT_API_KEY`）；
 *   2. 再看本机 TeleAgent 的 `TeleAgent.jsonc`（用户自己改过供应商配置时会写进去）；
 *   3. 最后从 `app.asar` 的 main runtime 里读常量（纯本地读取，不联网）。
 *
 * 三步都失败就返回空串：请求照样发，上游会用 `40105` 说明问题，
 * 我们把它翻译成「本机 TeleAgent 版本不受支持，请更新插件」。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { appPaths, currentScope } from './credential.mjs'
import { findAppResources, readAsarFile } from './installation.mjs'

/** 桌面端「预置模型」供应商的 id */
const NEW_API_PROVIDER = 'NewApi'
/** 网关 key 的字面量形状（桌面端里还有别的 sk- 常量，靠锚点区分） */
const SK_LITERAL = /sk-[A-Za-z0-9_-]{16,64}/g
/** 这些字符串离 key 越近，越可能是「预置模型」供应商那一段配置 */
const KEY_ANCHORS = ['new-api', 'newApi', 'NewApi', 'apiKey']
/** 锚点搜索半径：更远的 sk- 常量属于别的后端，不当候选 */
const KEY_ANCHOR_RADIUS = 512
/** 候选上限：够覆盖桌面端里所有同款常量，又不会把整段代码都算进来 */
const MAX_KEY_CANDIDATES = 5

/**
 * 从一个 runtime 文本里按「离锚点最近优先」挑出 sk- 候选。
 *
 * 桌面端 3.x 把入口编译成 V8 字节码（`dist-electron/main.jsc`），字符串常量
 * 在字节码里仍是明文；2.x 是未编译的 `main-runtime-*.js`。两种都要认，
 * 而且不能依赖固定偏移：版本一变偏移就变，只能按邻近关系排序。
 */
function candidatesFromText(text) {
  const anchors = []
  for (const anchor of KEY_ANCHORS) {
    for (let at = text.indexOf(anchor); at >= 0; at = text.indexOf(anchor, at + 1)) anchors.push(at)
  }
  const found = []
  for (const match of text.matchAll(SK_LITERAL)) {
    let nearest = Infinity
    for (const anchor of anchors) {
      const distance = Math.abs(anchor - match.index)
      if (distance < nearest) nearest = distance
    }
    if (nearest <= KEY_ANCHOR_RADIUS) found.push({ key: match[0], distance: nearest })
  }
  found.sort((a, b) => a.distance - b.distance)
  const keys = []
  for (const { key } of found) {
    if (!keys.includes(key)) keys.push(key)
    if (keys.length >= MAX_KEY_CANDIDATES) break
  }
  return keys
}

/**
 * 从 `app.asar` 里读网关 apiKey。
 *
 * 这里只读取一个已安装文件的字节，不做解包、不写盘。main runtime 的代码里
 * 有 `apiKey: "sk-…"` 字面量；不同版本文件名会变，所以按 `main-runtime-…js`
 * 前缀匹配。
 *
 * 参数可以是安装发现选项；保留原来的 macOS bundle 路径字符串参数。
 * @returns {string[]} 按可信度排序的候选；读不到时返回空数组
 */
export function readApiKeysFromAsar(bundleOrOptions = {}) {
  const resources = typeof bundleOrOptions === 'string'
    ? path.join(bundleOrOptions, 'Contents', 'Resources')
    : bundleOrOptions.resources ?? findAppResources(bundleOrOptions)
  if (!resources) return []
  const asar = path.join(resources, 'app.asar')
  const keys = []
  const collect = (selector, encoding) => {
    const buf = readAsarFile(asar, selector)
    if (!buf) return
    for (const key of candidatesFromText(buf.toString(encoding))) {
      if (!keys.includes(key)) keys.push(key)
    }
  }
  // 3.x：入口字节码；字符串以 latin1 扫，避免多字节被当成非 ASCII 丢掉
  collect((name) => /^dist-electron\/main\.jsc$/.test(name), 'latin1')
  // 2.x / 兜底：未编译的入口与 runtime 分片
  collect((name) => /^dist-electron\/(?:main|main-runtime-[^/]+)\.js$/.test(name), 'utf8')
  return keys.slice(0, MAX_KEY_CANDIDATES)
}

/** 兼容旧接口：只返回最可信的一个候选 */
export function readApiKeyFromAsar(bundleOrOptions = {}) {
  return readApiKeysFromAsar(bundleOrOptions)[0] ?? ''
}

/** 从账号自己的 `TeleAgent.jsonc` 读（用户改过配置时会写在里面） */
export function readApiKeyFromConfig(home = os.homedir()) {
  let scope = ''
  try { scope = currentScope(appPaths(home).data) } catch { return '' }
  const file = path.join(appPaths(home).config, 'users', scope, 'TeleAgent.jsonc')
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const key = parsed?.provider?.[NEW_API_PROVIDER]?.options?.apiKey
    return typeof key === 'string' ? key : ''
  } catch {
    return ''
  }
}

/**
 * 依次尝试：显式配置 → 环境变量 → 账号配置 → asar 常量。
 *
 * @param {{explicit?: string, home?: string, env?: object, platform?: string, appPath?: string, resources?: string, exists?: Function}} [options]
 * @returns {{key: string, source: string}} source 用于诊断输出（不含 key 本身）
 */
export function resolveApiKey({ explicit, home = os.homedir(), env = process.env, ...installation } = {}) {
  const { keys, source } = resolveApiKeys({ explicit, home, env, ...installation })
  return { key: keys[0] ?? '', source }
}

/**
 * 与 `resolveApiKey` 同源，但返回**全部**候选（按可信度排序）。
 *
 * 桌面端里不止一个 sk- 常量：本机实测两个都能通过网关（换版本后可能只剩下
 * 一个可用、或者其中一个被轮换掉），所以保留候选列表，由调用方在收到
 * `40105` 时换下一个再试。显式配置/环境变量/账号配置永远只有一项。
 *
 * @param {{explicit?: string, home?: string, env?: object, platform?: string, appPath?: string, resources?: string, exists?: Function}} [options]
 * @returns {{keys: string[], source: string}} source 用于诊断输出（不含 key 本身）
 */
export function resolveApiKeys({ explicit, home = os.homedir(), env = process.env, ...installation } = {}) {
  if (typeof explicit === 'string' && explicit.trim()) return { keys: [explicit.trim()], source: '配置' }

  const fromEnv = env.TELEAGENT_API_KEY
  if (typeof fromEnv === 'string' && fromEnv.trim()) return { keys: [fromEnv.trim()], source: '环境变量' }

  const fromConfig = readApiKeyFromConfig(home)
  if (fromConfig) return { keys: [fromConfig], source: '桌面端配置' }

  const fromAsar = readApiKeysFromAsar({ ...installation, home, env })
  if (fromAsar.length > 0) return { keys: fromAsar, source: '桌面端安装包' }

  return { keys: [], source: '未找到' }
}
