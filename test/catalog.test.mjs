/**
 * 桌面端模型目录（model-catalog.json）读取与合并的单元测试。
 *
 * 目录优先级：本机账号目录里 mtime 最新的非空 model-catalog.json 优先，静态
 * 5 个表兜底。测试只用注入的 dataRoot，不读真实用户目录、不联网。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MODELS, readCatalogModels, modelsSnapshot, buildModels } from '../lib/models.mjs'

let dir

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teleagent-catalog-test-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function writeCatalog(scope, catalog, mtime) {
  const users = path.join(dir, 'users', scope)
  fs.mkdirSync(users, { recursive: true })
  const file = path.join(users, 'model-catalog.json')
  fs.writeFileSync(file, typeof catalog === 'string' ? catalog : JSON.stringify(catalog))
  if (mtime) fs.utimesSync(file, mtime, mtime)
  return file
}

const CATALOG = {
  state: {
    catalog: {
      groups: [
        {
          key: 'premium',
          order: 2,
          models: [
            {
              modelID: 'xing4.1-preview',
              order: 1,
              displayName: 'Xing4.1-Preview',
              tags: [{ label: '限时免费' }],
              limits: { context: 500_000, output: 32_768 },
              capabilities: { input: { image: false } },
            },
            { modelID: 'qwen4-max', order: 0, displayName: 'Qwen4-Max', creditMultiplier: 2.1 },
          ],
        },
        {
          key: 'everyday',
          order: 1,
          models: [
            {
              modelID: 'chat-pro',
              order: 1,
              displayName: '智能',
              creditMultiplier: 0.6,
              capabilities: { input: { image: false } },
            },
            // 同一个 id 重复出现时只留第一次
            { modelID: 'chat-pro', order: 2, displayName: '重复' },
          ],
        },
      ],
    },
  },
}

describe('readCatalogModels', () => {
  it('没有目录缓存时返回空数组（由调用方回退静态表）', () => {
    expect(readCatalogModels({ dataRoot: dir })).toEqual([])
    fs.mkdirSync(path.join(dir, 'users', 'empty'), { recursive: true })
    expect(readCatalogModels({ dataRoot: dir })).toEqual([])
  })

  it('按组/模型的 order 排序，并取到 id/名称/倍率/限额/视觉声明', () => {
    writeCatalog('v1_public_1', CATALOG)
    const models = readCatalogModels({ dataRoot: dir })
    expect(models.map((m) => m.id)).toEqual(['chat-pro', 'qwen4-max', 'xing4.1-preview'])
    expect(models[0]).toMatchObject({
      name: '智能', rate: 'x0.6', contextWindow: 400_000, maxTokens: 65_536, vision: false, group: 'everyday', source: 'catalog',
    })
    expect(models[1]).toMatchObject({ rate: 'x2.1', contextWindow: 400_000, maxTokens: 65_536 })
    expect(models[2]).toMatchObject({
      name: 'Xing4.1-Preview', rate: '限时免费', contextWindow: 500_000, maxTokens: 32_768, group: 'premium',
    })
  })

  it('多个账号时取 mtime 最新的目录，且跳过空的缓存文件', () => {
    writeCatalog('old', { groups: [{ models: [{ modelID: 'old-model' }] }] }, new Date(2026, 0, 1))
    const newer = writeCatalog('new', { groups: [{ models: [{ modelID: 'new-model' }] }] }, new Date(2026, 5, 1))
    expect(readCatalogModels({ dataRoot: dir }).map((m) => m.id)).toEqual(['new-model'])
    writeCatalog('new', '', new Date(2026, 6, 1))
    expect(readCatalogModels({ dataRoot: dir }).map((m) => m.id)).toEqual(['old-model'])
    expect(fs.statSync(newer).size).toBe(0)
  })

  it('最新一份是坏 JSON 时返回空数组，不读旧文件也不崩', () => {
    writeCatalog('old', { groups: [{ models: [{ modelID: 'old-model' }] }] }, new Date(2026, 0, 1))
    writeCatalog('new', 'not json', new Date(2026, 5, 1))
    expect(readCatalogModels({ dataRoot: dir })).toEqual([])
  })

  it('兼容顶层直接是 groups 的目录形状', () => {
    writeCatalog('a', { groups: [{ models: [{ modelID: 'top-level-model' }] }] })
    expect(readCatalogModels({ dataRoot: dir }).map((m) => m.id)).toEqual(['top-level-model'])
  })
})

describe('modelsSnapshot / buildModels', () => {
  it('目录模型在最前，静态表补齐缺的 id；视觉能力以实测为准', () => {
    writeCatalog('v1_public_1', CATALOG)
    const models = modelsSnapshot({ dataRoot: dir })
    expect(models.map((m) => m.id)).toEqual([
      'chat-pro', 'qwen4-max', 'xing4.1-preview',
      'chat-flagship', 'chat-flash', 'chat-lite', 'chat-nano',
    ])
    // 目录里 chat-pro 写 image:false，但实测它支持视觉 → 必须仍是 true
    expect(models.find((m) => m.id === 'chat-pro').vision).toBe(true)
    // 新模型只信目录自己的声明
    expect(models.find((m) => m.id === 'xing4.1-preview').vision).toBe(false)
    // 静态表里已下架的模型在目录存在时仍然保留（由桌面端/上游最终裁决）
    expect(models.find((m) => m.id === 'chat-lite')).toBeTruthy()
  })

  it('buildModels 把 rate 写进展示名，并生成 OpenCode Model 形状', () => {
    writeCatalog('v1_public_1', CATALOG)
    const models = buildModels({ dataRoot: dir })
    expect(Object.keys(models).length).toBe(7)
    expect(models['xing4.1-preview']).toMatchObject({
      name: 'Xing4.1-Preview · 限时免费',
      limit: { context: 500_000, input: 500_000, output: 32_768 },
      rate: '限时免费',
      attachment: false,
      modalities: { input: ['text'], output: ['text'] },
    })
    expect(models['chat-pro'].attachment).toBe(true)
    expect(models['chat-pro'].modalities.input).toEqual(['text', 'image'])
  })

  it('没有目录时整个快照就是静态 5 个（MODELS 不被修改）', () => {
    const models = modelsSnapshot({ dataRoot: path.join(dir, 'missing') })
    expect(models.map((m) => m.id)).toEqual(MODELS.map((m) => m.id))
    expect(buildModels({ dataRoot: path.join(dir, 'missing') })['chat-pro'].name).toBe('智能 · x0.6')
  })
})