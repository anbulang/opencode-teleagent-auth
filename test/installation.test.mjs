import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeAsar } from './helpers/asar-fixture.mjs'

import { findAppResources, readAsarFile, readInstalledVersion, registryInstallInfo } from '../lib/installation.mjs'

let dir
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teleagent-install-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

function makeAsar(files) {
  return writeAsar(path.join(dir, 'app.asar'), files)
}

describe('findAppResources', () => {
  const mac = { platform: 'darwin', home: '/Users/test', env: {} }
  // 不查真机的注册表：显式 stub 让测试跨机器、跨平台结果稳定。
  const exec = () => { throw Object.assign(new Error('no registry in tests'), { code: 'ENOENT' }) }
  const win = { platform: 'win32', home: 'C:\\Users\\test', env: {}, exec }
  const files = (...names) => (file) => names.includes(file)

  it('finds macOS system and user Applications bundles by their ASAR', () => {
    expect(findAppResources({ ...mac, exists: files('/Applications/TeleAgent.app/Contents/Resources/app.asar') }))
      .toBe('/Applications/TeleAgent.app/Contents/Resources')
    expect(findAppResources({ ...mac, exists: files('/Users/test/Applications/TeleAgent.app/Contents/Resources/app.asar') }))
      .toBe('/Users/test/Applications/TeleAgent.app/Contents/Resources')
  })

  it('finds Windows per-user installation using LOCALAPPDATA', () => {
    const resources = 'D:\\Profile\\Local\\Programs\\TeleAgent\\resources'
    expect(findAppResources({ ...win, env: { LOCALAPPDATA: 'D:\\Profile\\Local' }, exists: files(`${resources}\\app.asar`) }))
      .toBe(resources)
  })

  it('uses the Windows home directory when LOCALAPPDATA is unavailable', () => {
    const resources = 'C:\\Users\\test\\AppData\\Local\\Programs\\TeleAgent\\resources'
    expect(findAppResources({ ...win, exists: files(`${resources}\\app.asar`) })).toBe(resources)
  })

  it('finds machine-wide Windows installs in each Program Files environment location', () => {
    for (const variable of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)', 'PROGRAMFILES']) {
      const resources = 'D:\\Apps\\TeleAgent\\resources'
      expect(findAppResources({ ...win, env: { [variable]: 'D:\\Apps' }, exists: files(`${resources}\\app.asar`) }))
        .toBe(resources)
    }
  })

  it('finds conventional Program Files locations when the variables are missing', () => {
    const resources = 'C:\\Program Files (x86)\\TeleAgent\\resources'
    expect(findAppResources({ ...win, exists: files(`${resources}\\app.asar`) })).toBe(resources)
  })

  it('accepts an explicit Windows install directory, executable, resources directory, or ASAR', () => {
    const resources = 'E:\\Custom Apps\\TeleAgent\\resources'
    for (const appPath of ['E:\\Custom Apps\\TeleAgent', 'E:\\Custom Apps\\TeleAgent\\TeleAgent.exe', resources, `${resources}\\app.asar`]) {
      expect(findAppResources({ ...win, env: { TELEAGENT_APP_PATH: appPath }, exists: files(`${resources}\\app.asar`) }))
        .toBe(resources)
    }
  })

  it('prioritizes an explicit app bundle and does not silently ignore an invalid override', () => {
    const exists = files('/Applications/TeleAgent.app/Contents/Resources/app.asar', '/Volumes/Apps/TeleAgent.app/Contents/Resources/app.asar')
    expect(findAppResources({ ...mac, env: { TELEAGENT_APP_PATH: '/Volumes/Apps/TeleAgent.app' }, exists }))
      .toBe('/Volumes/Apps/TeleAgent.app/Contents/Resources')
    expect(findAppResources({ ...mac, env: { TELEAGENT_APP_PATH: '/missing/TeleAgent.app' }, exists })).toBeUndefined()
  })

  it('does not mistake an empty installation directory or a macOS install for a Windows install', () => {
    const exists = files('C:\\Users\\test\\AppData\\Local\\Programs\\TeleAgent', '/Applications/TeleAgent.app/Contents/Resources/app.asar')
    expect(findAppResources({ ...win, exists })).toBeUndefined()
    expect(findAppResources({ platform: 'linux', env: {}, exists })).toBeUndefined()
  })
})

describe('readAsarFile', () => {
  it('reads a packed file after header padding instead of including padding in its content', () => {
    const asar = makeAsar({ 'package.json': '{"version":"2.7.1"}' })
    const raw = fs.readFileSync(asar)
    expect(raw.readUInt32LE(4) + 8).toBeGreaterThan(raw.readUInt32LE(12) + 16)
    expect(readAsarFile(asar, 'package.json')?.toString()).toBe('{"version":"2.7.1"}')
  })

  it('selects the matching runtime from nested entries', () => {
    const asar = makeAsar({ 'package.json': '{}', 'dist-electron/main-runtime-abc.js': 'runtime source' })
    expect(readAsarFile(asar, (name) => /^dist-electron\/main-runtime-.+\.js$/.test(name))?.toString())
      .toBe('runtime source')
  })

  it('rejects truncated file bodies and invalid entry offsets', () => {
    let asar = makeAsar({ 'package.json': '{"version":"2.7.1"}' })
    fs.truncateSync(asar, fs.statSync(asar).size - 1)
    expect(readAsarFile(asar, 'package.json')).toBeUndefined()

    asar = makeAsar({ 'package.json': '{}' })
    const invalid = fs.readFileSync(asar)
    const offset = invalid.indexOf(Buffer.from('"offset":"0"'))
    invalid[offset + '"offset":"'.length] = 45 // Negative offset is never an ASAR file position.
    fs.writeFileSync(asar, invalid)
    expect(readAsarFile(asar, 'package.json')).toBeUndefined()
  })

  it('bounds reads and handles malformed or missing archives without throwing', () => {
    const asar = makeAsar({ 'package.json': '12345' })
    expect(readAsarFile(asar, 'package.json', { maxBytes: 4 })).toBeUndefined()
    expect(readAsarFile(asar, 'missing.json')).toBeUndefined()
    fs.writeFileSync(asar, Buffer.from('bad archive'))
    expect(readAsarFile(asar, 'package.json')).toBeUndefined()
    expect(readAsarFile(path.join(dir, 'missing.asar'), 'package.json')).toBeUndefined()
  })
})

describe('readInstalledVersion', () => {
  it('reads the installed package version directly from ASAR', () => {
    makeAsar({ 'package.json': '{"name":"TeleAgent","version":"3.2.1-beta.2"}' })
    expect(readInstalledVersion({ resources: dir })).toBe('3.2.1-beta.2')
  })

  it('returns undefined for missing, malformed, or invalid package metadata', () => {
    for (const metadata of ['not JSON', '{}', '{"version":42}', '{"version":"2.7.1\\nHeader: bad"}', '{"version":"2.7.1\\n"}']) {
      makeAsar({ 'package.json': metadata })
      expect(readInstalledVersion({ resources: dir })).toBeUndefined()
    }
    expect(readInstalledVersion({
      platform: 'win32', env: {}, exists: () => false, exec: () => { throw new Error('no registry') },
    })).toBeUndefined()
  })
})

describe('Windows 注册表安装记录', () => {
  const root = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  const key = `${root}\\TeleAgent`

  it('reads install location and version from the uninstall entry', () => {
    const calls = []
    const exec = (args) => {
      calls.push(args)
      if (args.includes('DisplayName')) {
        return [
          `${root}\\OtherApp`,
          '    DisplayName    REG_SZ    OtherApp',
          '',
          key,
          '    DisplayName    REG_SZ    TeleAgent',
          '',
        ].join('\r\n')
      }
      if (args[1] === key) {
        return [
          key,
          '    DisplayVersion    REG_SZ    3.2.0',
          '    InstallLocation    REG_SZ    F:\\Apps\\TeleAgent',
          '',
        ].join('\r\n')
      }
      return ''
    }
    expect(registryInstallInfo({ platform: 'win32', exec })).toEqual({
      dirs: ['F:\\Apps\\TeleAgent'],
      version: '3.2.0',
    })
    expect(calls.some((args) => args.includes('DisplayName'))).toBe(true)
  })

  it('derives the directory from DisplayIcon and UninstallString when InstallLocation is missing', () => {
    const exec = (args) => args.includes('DisplayName')
      ? `HKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    DisplayName    REG_SZ    TeleAgent\r\n`
      : [
        'HKEY_LOCAL_MACHINE\\SOFTWARE\\X',
        '    DisplayIcon    REG_SZ    E:\\Apps\\TeleAgent\\TeleAgent.exe,0',
        '    UninstallString    REG_SZ    "E:\\Apps\\TeleAgent\\Uninstall TeleAgent.exe" /allusers',
        '',
      ].join('\r\n')
    expect(registryInstallInfo({ platform: 'win32', exec }).dirs).toEqual(['E:\\Apps\\TeleAgent'])
  })

  it('uses the registry as a fallback for discovering a non-default Windows install', () => {
    const exec = (args) => args.includes('DisplayName')
      ? 'HKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    DisplayName    REG_SZ    TeleAgent\r\n'
      : 'HKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    DisplayVersion    REG_SZ    3.2.0\r\n    InstallLocation    REG_SZ    F:\\Apps\\TeleAgent\r\n'
    const resources = 'F:\\Apps\\TeleAgent\\resources'
    expect(findAppResources({
      platform: 'win32',
      home: 'C:\\Users\\test',
      env: {},
      exec,
      exists: (file) => file === `${resources}\\app.asar`,
    })).toBe(resources)
    expect(readInstalledVersion({ platform: 'win32', env: {}, exists: () => false, exec })).toBe('3.2.0')
  })

  it('does not fall back to the registry when an explicit install path is wrong', () => {
    const exec = (args) => args.includes('DisplayName')
      ? 'HKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    DisplayName    REG_SZ    TeleAgent\r\n'
      : 'HKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    DisplayVersion    REG_SZ    3.2.0\r\n'
    makeAsar({ 'package.json': 'not JSON' })
    expect(readInstalledVersion({
      platform: 'win32', env: {}, resources: dir, exists: () => false, exec,
    })).toBeUndefined()
    expect(readInstalledVersion({
      platform: 'win32', env: { TELEAGENT_APP_PATH: 'Z:\\missing' }, exists: () => false, exec,
    })).toBeUndefined()
  })
})
