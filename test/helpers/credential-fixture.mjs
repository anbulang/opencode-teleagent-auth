import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

/**
 * Windows 上把测试密钥交给 DPAPI 保护一次就够：每个 `beforeEach` 都起一次
 * powershell 在 CI 上会慢到撞破 bun 的 5s 钩子超时（2026-12-04 Windows job）。
 */
let protectedFixtureKey = ''

function protectFixtureKey(key) {
  if (protectedFixtureKey.length > 0) return protectedFixtureKey
  const script = "Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))"
  protectedFixtureKey = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: key.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim()
  return protectedFixtureKey
}

/** Synthetic Electron credentials; Windows uses native DPAPI so CI exercises the OS boundary. */
export function sealFixture(plain, password, dataRoot) {
  if (process.platform === 'win32') {
    const key = Buffer.alloc(32, 0x42)
    const protectedKey = protectFixtureKey(key)
    fs.mkdirSync(dataRoot, { recursive: true })
    fs.writeFileSync(path.join(dataRoot, 'Local State'), JSON.stringify({
      os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), Buffer.from(protectedKey, 'base64')]).toString('base64') },
    }))
    const nonce = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
    return Buffer.concat([Buffer.from('v10'), nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64')
  }
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  return Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()]).toString('base64')
}
