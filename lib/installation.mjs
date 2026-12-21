import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_ASAR_BYTES = 64 * 1024 * 1024
const MIN_APP_VERSION = '2.7.1'
const MIN_APP_VERSION_PARTS = MIN_APP_VERSION.split('.').map(Number)
const APP_VERSION_PATTERN = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
/** 卸载项里产品名的匹配规则：不同版本/语言的 DisplayName 都是 TeleAgent。 */
const REG_PRODUCT_PATTERN = /teleagent/i
/** 卸载项枚举的根键；安装器默认写 HKLM，按用户安装时才有 HKCU。 */
const REG_UNINSTALL_ROOTS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]

function defaultExec(args) {
  return execFileSync('reg', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 4000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

/** 把 `reg query` 的输出按子键分块，并抽出每块里的值（`reg query <键>` 就一块）。 */
function parseRegBlocks(output) {
  const blocks = []
  let current
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) continue
    if (/^HKEY_/i.test(line)) {
      current = { key: line.trim(), values: {} }
      blocks.push(current)
      continue
    }
    if (!current) continue
    const m = /^\s{2,}(\S(?:.*?\S)?)\s{2,}REG_[A-Z_]+\s{2,}(.*)$/.exec(line)
    if (m) current.values[m[1]] = m[2].trim()
  }
  return blocks
}

let registryCache
/**
 * 从 Windows 卸载项里读出 TeleAgent 的真实安装目录与版本号。
 *
 * 安装器让用户自选盘符（本机是 `D:\Program Files\TeleAgent`），只认
 * `%LOCALAPPDATA%\Programs` 与 Program Files 的插件会误报「未安装」。
 * 只读本机注册表，不联网；读不到时返回空结果，不影响其它解析路径。
 *
 * @param {{platform?: string, exec?: Function}} [options]
 * @returns {{dirs: string[], version: string | undefined}}
 */
export function registryInstallInfo({ platform = process.platform, exec = defaultExec } = {}) {
  if (platform !== 'win32') return { dirs: [], version: undefined }
  if (exec === defaultExec && registryCache) return registryCache
  const info = { dirs: [], version: undefined }
  for (const root of REG_UNINSTALL_ROOTS) {
    let blocks
    try {
      blocks = parseRegBlocks(exec(['query', root, '/s', '/v', 'DisplayName']))
    } catch {
      continue
    }
    const hit = blocks.find((block) => REG_PRODUCT_PATTERN.test(block.values.DisplayName ?? ''))
    if (!hit) continue
    let values = hit.values
    // DisplayName 只是索引；安装位置与版本要读这个子键的全部值
    try {
      const full = parseRegBlocks(exec(['query', hit.key]))
      if (full[0]?.values) values = { ...values, ...full[0].values }
    } catch { /* 读不到细节时，用索引里已有的值 */ }
    if (typeof values.DisplayVersion === 'string' && APP_VERSION_PATTERN.test(values.DisplayVersion)) {
      info.version = values.DisplayVersion
    }
    const dirs = []
    const pushDir = (value) => {
      const cleaned = typeof value === 'string' ? value.replace(/^"|"$/g, '').trim() : ''
      if (!cleaned) return
      const ext = path.win32.extname(cleaned).toLowerCase()
      const base = ext === '.exe' || ext === '.asar' ? path.win32.dirname(cleaned) : cleaned
      if (base && !dirs.includes(base)) dirs.push(base)
    }
    pushDir(values.InstallLocation)
    // DisplayIcon 形如 `d:\Program Files\TeleAgent\TeleAgent.exe,0`
    pushDir(String(values.DisplayIcon ?? '').replace(/,\s*-?\d+$/, ''))
    // UninstallString 形如 `"d:\...\Uninstall TeleAgent.exe" /allusers`
    const uninstall = String(values.UninstallString ?? '')
    const quoted = /^"([^"]+)"/.exec(uninstall)
    pushDir(quoted ? quoted[1] : uninstall.split(/\s+\//)[0])
    info.dirs = dirs
    break
  }
  if (exec === defaultExec) registryCache = info
  return info
}

/**
 * Locate an installed Electron resources directory by its app.asar.
 * TELEAGENT_APP_PATH may point to a bundle, install directory, exe, resources,
 * or app.asar. An explicit override is authoritative, including when missing.
 * Default Windows locations are installer candidates, not a fixed contract:
 * the registry's uninstall entry is consulted after them, so a non-default
 * drive/location still resolves without any environment variable.
 */
export function findAppResources({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  exists = fs.existsSync,
  exec = defaultExec,
  appPath,
} = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const envValue = (name) => {
    const key = platform === 'win32'
      ? Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())
      : name
    return typeof env[key] === 'string' ? env[key].trim() : ''
  }
  const explicit = appPath ?? envValue('TELEAGENT_APP_PATH')
  const installs = []
  if (explicit) {
    installs.push(explicit)
  } else if (platform === 'darwin') {
    installs.push('/Applications/TeleAgent.app', paths.join(home, 'Applications', 'TeleAgent.app'))
  } else if (platform === 'win32') {
    const local = envValue('LOCALAPPDATA') || paths.join(home, 'AppData', 'Local')
    const drive = envValue('SystemDrive') || 'C:'
    installs.push(paths.join(local, 'Programs', 'TeleAgent'))
    for (const root of [
      envValue('ProgramW6432'),
      envValue('ProgramFiles') || paths.join(drive, '\\', 'Program Files'),
      envValue('ProgramFiles(x86)') || paths.join(drive, '\\', 'Program Files (x86)'),
    ]) {
      if (root) installs.push(paths.join(root, 'TeleAgent'))
    }
    // 装到别的盘符时，上面这些固定目录全都不存在；卸载项是唯一可靠来源
    try {
      for (const dir of registryInstallInfo({ platform, exec }).dirs) installs.push(dir)
    } catch { /* 注册表不可读时按固定目录继续 */ }
  }

  for (const install of new Set(installs)) {
    const extension = paths.extname(install).toLowerCase()
    const base = extension === '.exe' || extension === '.asar' ? paths.dirname(install) : install
    const candidates = platform === 'darwin'
      ? [paths.join(base, 'Contents', 'Resources'), paths.join(base, 'resources'), base]
      : [paths.join(base, 'resources'), base]
    for (const resources of candidates) {
      try {
        if (exists(paths.join(resources, 'app.asar'))) return resources
      } catch { /* Unreadable candidate; continue discovery. */ }
    }
  }
  return undefined
}

/** Read one packed ASAR entry without extracting or executing the archive. */
export function readAsarFile(asar, selectFile, { maxBytes = MAX_ASAR_BYTES } = {}) {
  let fd
  try {
    fd = fs.openSync(asar, 'r')
    const archiveSize = fs.fstatSync(fd).size
    const read = (length, position) => {
      if (!Number.isSafeInteger(length) || length < 0 || position + length > archiveSize) return undefined
      const buffer = Buffer.alloc(length)
      let total = 0
      while (total < length) {
        const count = fs.readSync(fd, buffer, total, length - total, position + total)
        if (count === 0) return undefined
        total += count
      }
      return buffer
    }
    const pickle = read(16, 0)
    if (!pickle || pickle.readUInt32LE(0) !== 4) return undefined
    const headerSize = pickle.readUInt32LE(4)
    const jsonLength = pickle.readUInt32LE(12)
    if (jsonLength === 0 || jsonLength > MAX_ASAR_BYTES
      || headerSize < jsonLength + 8 || headerSize > jsonLength + 11
      || pickle.readUInt32LE(8) !== headerSize - 4) return undefined
    const raw = read(jsonLength, 16)
    if (!raw) return undefined
    const header = JSON.parse(raw.toString('utf8'))
    const matches = typeof selectFile === 'string' ? (name) => name === selectFile : selectFile
    const find = (node, prefix = '', depth = 0) => {
      if (depth > 32) return undefined
      for (const [name, meta] of Object.entries(node?.files ?? {})) {
        const full = prefix ? `${prefix}/${name}` : name
        if (meta?.files) {
          const found = find(meta, full, depth + 1)
          if (found) return found
        } else if (matches(full)) {
          return meta
        }
      }
      return undefined
    }
    const entry = find(header)
    if (!entry || entry.unpacked || entry.link) return undefined
    const size = entry.size
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0
      || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) return undefined
    if (typeof entry.offset !== 'string' || !/^\d+$/.test(entry.offset)) return undefined
    const offset = Number(entry.offset)
    const base = 8 + headerSize // The JSON pickle can have 0–3 bytes of padding.
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > archiveSize - base - size) return undefined
    return read(size, base + offset)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* Ignore close failures. */ } }
  }
}

/** Read version metadata on both platforms without invoking macOS defaults. */
export function readInstalledVersion(options = {}) {
  // 显式指定了安装位置（resources / appPath / TELEAGENT_APP_PATH）时，该位置
  // 就是唯一的权威来源：读不到版本也不能退回本机注册表去读另一个安装的版本，
  // 否则用户选了错误的路径也会被静默当成「版本可用」。
  const env = options.env ?? process.env
  const envKey = options.platform === 'win32'
    ? Object.keys(env).find((key) => key.toLowerCase() === 'teleagent_app_path')
    : 'TELEAGENT_APP_PATH'
  const explicit = Boolean(options.resources || options.appPath
    || (envKey && typeof env[envKey] === 'string' && env[envKey].trim() !== ''))
  const resources = options.resources ?? findAppResources(options)
  if (resources) {
    const raw = readAsarFile(path.join(resources, 'app.asar'), 'package.json', { maxBytes: 1024 * 1024 })
    if (raw) {
      try {
        const version = JSON.parse(raw.toString('utf8'))?.version
        if (typeof version === 'string' && APP_VERSION_PATTERN.test(version)) return version
      } catch { /* fall through to the registry */ }
    }
  }
  if (explicit) return undefined
  // 入口是字节码的版本（Electron 45+，main.jsc）里可能没有可读的 package.json，
  // 卸载项里的 DisplayVersion 就是同一份安装信息的另一种记法
  try {
    return registryInstallInfo({ platform: options.platform, exec: options.exec }).version
  } catch {
    return undefined
  }
}

export function checkAppVersion() {
  const version = readInstalledVersion()
  if (!version) {
    return {
      code: 'app_version_unknown',
      error: `无法读取 TeleAgent 桌面端版本（已尝试默认安装目录与注册表安装记录）：请确认已安装 ${MIN_APP_VERSION} 或更高版本；自定义安装位置可设置 TELEAGENT_APP_PATH 指向安装目录`,
    }
  }

  const [release, prerelease] = version.split('+', 1)[0].split('-', 2)
  const parts = release.split('.').map(Number)
  const difference = MIN_APP_VERSION_PARTS.findIndex((part, i) => parts[i] !== part)
  const tooOld = difference === -1
    ? prerelease !== undefined
    : parts[difference] < MIN_APP_VERSION_PARTS[difference]
  if (tooOld) {
    return {
      code: 'app_version_unsupported',
      error: `当前 TeleAgent 桌面端版本为 ${version}，请升级到 ${MIN_APP_VERSION} 或更高版本`,
    }
  }
  return { version }
}
