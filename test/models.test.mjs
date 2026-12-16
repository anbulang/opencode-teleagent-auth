/**
 * 桌面端 `model-catalog.json` → 模型清单的单测。
 *
 * 全部离线：在临时数据目录里造 `users/<scope>/model-catalog.json`，
 * 不依赖本机真的装了桌面端——CI 上一条都没有，本机能读到也没关系（测试显式传 `data`）。
 */
import { afterAll, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { allModels, buildModels, MODELS, readCatalogModels } from '../lib/models.mjs'

const roots = []

/** 造一个 `<data>/users/<scope>/model-catalog.json` 的数据目录 */
function makeData(catalog, { scope = 'v1_public_1', raw } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'teleagent-catalog-'))
  roots.push(data)
  const userDir = path.join(data, 'users', scope)
  fs.mkdirSync(userDir, { recursive: true })
  const text = typeof raw === 'string' ? raw : JSON.stringify(catalog ?? {})
  fs.writeFileSync(path.join(userDir, 'model-catalog.json'), text)
  return { data, scope }
}

function catalogOf(models, group = { key: 'frontier', title: '尝鲜' }) {
  return { state: { catalog: { groups: [{ ...group, models }] } } }
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

describe('readCatalogModels', () => {
  it('读出台面目录里的模型：上限、倍率、展示名', () => {
    const { data } = makeData(catalogOf([
      { modelID: 'qwen4-max', displayName: 'Qwen4-Max', limits: { context: 200_000, output: 65_536 }, creditMultiplier: 2.1 },
      { modelID: 'kimi-k3.1-pro-a', displayName: 'Kimi K3.1 Pro', limits: { context: 200_000, output: 65_536 }, creditMultiplier: 4.3 },
      { modelID: 'xing4.1-preview', displayName: '天翼星辰 4.1', limits: { context: 1_024_000, output: 131_072 } },
    ]))
    const models = readCatalogModels({ data })
    expect(models.map((m) => m.id)).toEqual(['qwen4-max', 'kimi-k3.1-pro-a', 'xing4.1-preview'])
    expect(models[0]).toMatchObject({ name: 'Qwen4-Max', contextWindow: 200_000, maxTokens: 65_536, rate: 'x2.1', vision: false })
    expect(models[1].rate).toBe('x4.3')
    // 没倍率 = 免费：不给 rate，别让 magpie 当成 0 倍率算钱
    expect(models[2].rate).toBeUndefined()
    expect(models[2].contextWindow).toBe(1_024_000)
  })

  it('跳过官方档位、坏 id、缺上限的条目', () => {
    const { data } = makeData(catalogOf([
      { modelID: 'chat-pro', displayName: 'duplicate', limits: { context: 400_000, output: 65_536 }, creditMultiplier: 9 },
      { modelID: '../../evil', displayName: 'bad', limits: { context: 400_000, output: 65_536 } },
      { modelID: 'no-limits', displayName: 'bad', limits: {} },
      { modelID: 'tiny-context', displayName: 'bad', limits: { context: 16, output: 65_536 } },
      { modelID: 'qwen4-max', displayName: 'Qwen4-Max', limits: { context: 200_000, output: 65_536 }, creditMultiplier: 2.1 },
    ]))
    expect(readCatalogModels({ data }).map((m) => m.id)).toEqual(['qwen4-max'])
  })

  it('展示名里有控制字符时清掉，空名回落到分组名', () => {
    const { data } = makeData(catalogOf([
      { modelID: 'weird-name', displayName: 'Qwen4\nMax\t', limits: { context: 200_000, output: 65_536 } },
      { modelID: 'blank-name', displayName: '   ', limits: { context: 200_000, output: 65_536 } },
    ]))
    const models = readCatalogModels({ data })
    expect(models[0].name).toBe('Qwen4 Max')
    expect(models[1].name).toBe('尝鲜')
  })

  it('JSON 坏了 / 目录不存在 → 空数组，不抛错', () => {
    const { data } = makeData(null, { raw: '{"state":' })
    expect(readCatalogModels({ data })).toEqual([])
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'teleagent-catalog-'))
    roots.push(empty)
    expect(readCatalogModels({ data: empty })).toEqual([])
  })

  it('目录里没有 groups 时静默降级', () => {
    const { data } = makeData({ state: { catalog: {} } })
    expect(readCatalogModels({ data })).toEqual([])
  })
})

describe('allModels / buildModels 与目录的配合', () => {
  it('官方 5 个在前，尝鲜模型追加在后', () => {
    const { data } = makeData(catalogOf([
      { modelID: 'qwen4-max', displayName: 'Qwen4-Max', limits: { context: 200_000, output: 65_536 }, creditMultiplier: 2.1 },
    ]))
    const models = allModels({ data })
    expect(models).toHaveLength(MODELS.length + 1)
    expect(models.slice(0, MODELS.length).map((m) => m.id)).toEqual(MODELS.map((m) => m.id))
    expect(models.at(-1).id).toBe('qwen4-max')
  })

  it('尝鲜模型：名字带倍率后缀、不声明图片、免费的不给 rate 字段', () => {
    const models = buildModels([
      { id: 'qwen4-max', name: 'Qwen4-Max', contextWindow: 200_000, maxTokens: 65_536, rate: 'x2.1', vision: false },
      { id: 'xing4.1-preview', name: '天翼星辰 4.1', contextWindow: 1_024_000, maxTokens: 131_072, vision: false },
    ])
    expect(models['qwen4-max'].name).toBe('Qwen4-Max · x2.1')
    expect(models['qwen4-max'].rate).toBe('x2.1')
    expect(models['qwen4-max'].attachment).toBe(false)
    expect(models['qwen4-max'].modalities.input).toEqual(['text'])
    expect(models['xing4.1-preview'].name).toBe('天翼星辰 4.1')
    expect('rate' in models['xing4.1-preview']).toBe(false)
    expect(models['xing4.1-preview'].limit.context).toBe(1_024_000)
  })
})