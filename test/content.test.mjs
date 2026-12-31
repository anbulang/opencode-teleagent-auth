/**
 * 内容块（`messages[].content`）：上游只接受 `text` 与视觉模型上的 `image_url`。
 *
 * 真实故障（2026-11-09 之后，OpenCode + 本插件）：
 *
 *   API Error: 400 TeleAgent: messages.content.type 参数非法，取值范围 ['text']
 *   (HTTP 400, 1210, request id …)
 *
 * 上游的图片是**按模型**的：只有 `chat-pro` / `chat-flash` 真的能看，
 * `chat-flagship` / `chat-lite` / `chat-nano` 只认 text。而宿主不看模型能力
 * 就发（OpenCode 附件按钮、Claude Code 经 magpie 网关），于是整轮 400。
 *
 * 所以插件在 loader 的 fetch 里、**发出去之前**做两件事：
 *   - 当前这轮有发不出去的图片/附件 → 本地 400，不发上游、不花积分；
 *   - 历史消息里的图片/附件 → 降级成占位文字，别让一段对话被旧图卡死。
 *
 * 这些测试都不碰真实账号与网络（最后一个 describe 的顶层 fetch 是替身，
 * 凭据、签名、拼头都走真实代码）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizeContentBody, UPSTREAM_PART_TYPES } from '../lib/content.mjs'
import { VISION_MODEL_IDS, visionOf } from '../lib/models.mjs'
import TeleAgentPlugin from '../index.mjs'
import { writeAsar } from './helpers/asar-fixture.mjs'
import { sealFixture } from './helpers/credential-fixture.mjs'

const PNG = 'data:image/png;base64,iVBORw0KGgo='

/** 一个 chat/completions 请求体 */
function bodyOf(messages, extra = {}) {
  return JSON.stringify({ model: 'chat-pro', messages, ...extra })
}

describe('上游认的内容块', () => {
  it('只有 text 与 image_url（上游 400 原话里的取值范围）', () => {
    expect(UPSTREAM_PART_TYPES).toEqual(['text', 'image_url'])
  })

  it('visionOf 对实测支持图片的老模型与目录声明支持图片的新模型为真', () => {
    expect(VISION_MODEL_IDS).toEqual(['chat-pro', 'chat-flash', 'qwen4-max', 'kimi-k3.1-pro-a', 'deepseek-v4.1-flash-1214-53zmyk'])
    expect(visionOf('chat-pro')).toBe(true)
    expect(visionOf('chat-flash')).toBe(true)
    expect(visionOf('qwen4-max')).toBe(true)
    expect(visionOf('kimi-k3.1-pro-a')).toBe(true)
    expect(visionOf('deepseek-v4.1-flash-1214-53zmyk')).toBe(true)
    expect(visionOf('chat-flagship')).toBe(false)
    expect(visionOf('xing4.1-preview')).toBe(false)
    expect(visionOf('chat-lite')).toBe(false)
    expect(visionOf('chat-nano')).toBe(false)
    // 目录外的 id 按不支持处理（保守：多拦一次，不把图片发给不认识的模型）
    expect(visionOf('chat-x')).toBe(false)
    expect(visionOf('')).toBe(false)
  })
})

describe('不该动的请求体一个字节都不改', () => {
  it('content 是字符串（大多数请求）', () => {
    const raw = bodyOf([{ role: 'user', content: '你好' }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.body).toBe(raw)
    expect(out.changed).toBe(false)
    expect(out.error).toBeNull()
  })

  it('content 全是 text 内容块', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'text', text: '你好' }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.body).toBe(raw)
    expect(out.changed).toBe(false)
    expect(out.images).toBe(0)
  })

  it('没有 messages / 不是 JSON / 不是对象时原样放行', () => {
    for (const raw of ['', 'not json', '[]', 'null', JSON.stringify({ model: 'chat-pro' })]) {
      const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
      expect(out.body).toBe(typeof raw === 'string' ? raw : '')
      expect(out.changed).toBe(false)
      expect(out.error).toBeNull()
    }
  })
})

describe('图片块归一成上游认的 image_url', () => {
  it('Anthropic 的 image.source.base64 转成 data URL', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [
        { type: 'text', text: '这张图里是什么？' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      ],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error).toBeNull()
    expect(out.changed).toBe(true)
    expect(out.images).toBe(1)
    const content = JSON.parse(out.body).messages[0].content
    // 顺序保持：文字还在前，图片在后
    expect(content[0]).toEqual({ type: 'text', text: '这张图里是什么？' })
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } })
  })

  it('Responses API 的 input_image 也认（http URL 原样保留）', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'input_image', image_url: 'https://example.test/a.png' }],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(JSON.parse(out.body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: 'https://example.test/a.png' } })
  })

  it('裸 {type:image, image:data URL} 也认', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
    const out = normalizeContentBody(raw, { model: 'chat-flash', vision: true })
    expect(JSON.parse(out.body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: PNG } })
  })

  it('AI SDK 的 file 块（image/png + 裸 base64）补成 data URL', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'file', mediaType: 'image/png', data: 'AAA' }],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error).toBeNull()
    expect(JSON.parse(out.body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } })
  })

  it('已经是规范形状时连字符串都不重新序列化（缓存友好）', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG } }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.changed).toBe(false)
    expect(out.body).toBe(raw)
    expect(out.images).toBe(1)
  })

  it('多出来的字段（detail 等）会被去掉——上游不一定认', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: PNG, detail: 'high' } }],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.changed).toBe(true)
    expect(JSON.parse(out.body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: PNG } })
  })

  it('多张图片都算数，其它字段（温度 / 工具）原样保留', () => {
    const raw = bodyOf([
      { role: 'user', content: [{ type: 'image', image: PNG }, { type: 'image', image: PNG }] },
    ], { temperature: 0.3, tools: [{ type: 'function' }] })
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    const parsed = JSON.parse(out.body)
    expect(out.images).toBe(2)
    expect(parsed.temperature).toBe(0.3)
    expect(parsed.tools).toEqual([{ type: 'function' }])
    expect(parsed.messages[0].content).toHaveLength(2)
  })
})

describe('当前这轮的图片发给不支持视觉的模型：本地拦下', () => {
  it('chat-flagship + 图片 → model_no_vision，body 一个字节都不改', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
    const out = normalizeContentBody(raw, { model: 'chat-flagship', vision: false })
    expect(out.changed).toBe(false)
    expect(out.body).toBe(raw)
    expect(out.error?.code).toBe('model_no_vision')
    // 错误信息必须说清楚：为什么、该换哪个模型、有没有花钱
    expect(out.error.message).toContain('chat-flagship')
    expect(out.error.message).toContain('chat-pro')
    expect(out.error.message).toContain('chat-flash')
    expect(out.error.message).toContain('未消耗积分')
  })

  it('多张图片时报出张数', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'image', image: PNG }, { type: 'image', image: PNG }],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-nano', vision: false })
    expect(out.error?.message).toContain('2 张图片')
  })

  it('支持视觉的模型不报错', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error).toBeNull()
  })
})

describe('历史消息里的图片：降级成占位文字（否则换模型后每轮都失败）', () => {
  const history = bodyOf([
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: PNG }] },
    { role: 'assistant', content: [{ type: 'text', text: '是一张图' }] },
    { role: 'user', content: [{ type: 'text', text: '继续聊别的' }] },
  ])

  it('当前这轮没有图片时，不走报错路径', () => {
    const out = normalizeContentBody(history, { model: 'chat-flagship', vision: false })
    expect(out.error).toBeNull()
    expect(out.changed).toBe(true)
    expect(out.omitted).toBe(1)
    const content = JSON.parse(out.body).messages[0].content
    expect(content[0]).toEqual({ type: 'text', text: '看图' })
    expect(content[1].type).toBe('text')
    expect(content[1].text).toContain('已省略')
    expect(content[1].text).toContain('chat-flagship')
  })

  it('最后一条 user 没变，只有历史被改写', () => {
    const out = normalizeContentBody(history, { model: 'chat-lite', vision: false })
    const parsed = JSON.parse(out.body)
    expect(parsed.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '继续聊别的' }],
    })
  })

  it('支持视觉的模型：历史图片照样归一，不省略', () => {
    const out = normalizeContentBody(history, { model: 'chat-pro', vision: true })
    expect(out.omitted).toBe(0)
    expect(JSON.parse(out.body).messages[0].content[1])
      .toEqual({ type: 'image_url', image_url: { url: PNG } })
  })
})

describe('images=drop：图片退化成文字占位（上游拒图时的退路）', () => {
  it('连声明支持图片的模型也不发图，但这一轮照常发出去', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: PNG }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true, images: 'drop' })
    expect(out.error).toBeNull()
    expect(out.changed).toBe(true)
    expect(out.omitted).toBe(1)
    const content = JSON.parse(out.body).messages[0].content
    expect(content[0]).toEqual({ type: 'text', text: '看图' })
    expect(content[1].type).toBe('text')
    expect(content[1].text).toContain('images=drop')
  })

  it('不支持的模型 + drop：也不报错', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
    const out = normalizeContentBody(raw, { model: 'chat-flagship', vision: false, images: 'drop' })
    expect(out.error).toBeNull()
    expect(out.omitted).toBe(1)
  })

  it('认不出 URL 的图片块 + drop：也不报错', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image' }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true, images: 'drop' })
    expect(out.error).toBeNull()
    expect(out.omitted).toBe(1)
  })

  it('textOnly：连 PDF 之类附件也换成占位（上游拒图后的自动降级）', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [
        { type: 'image', image: PNG },
        { type: 'file', mediaType: 'application/pdf', data: 'AAA' },
      ],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true, images: 'textOnly' })
    expect(out.error).toBeNull()
    expect(out.omitted).toBe(2)
    const content = JSON.parse(out.body).messages[0].content
    expect(content[0].text).toContain('已自动换成文字')
    expect(content[1].text).toContain('附件已省略')
  })

  it('其它取值按 pass 处理（不会悄悄丢图）', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true, images: 'yes' })
    expect(out.omitted).toBe(0)
    expect(JSON.parse(out.body).messages[0].content[0].type).toBe('image_url')
  })
})

describe('上游不认的内容类型', () => {
  it('当前这轮的 PDF 附件 → unsupported_content（本地拦下）', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [
        { type: 'text', text: '看看这个 PDF' },
        { type: 'file', mediaType: 'application/pdf', data: 'AAA' },
      ],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error?.code).toBe('unsupported_content')
    expect(out.error.message).toContain('file')
    expect(out.body).toBe(raw)
    expect(out.changed).toBe(false)
  })

  it('历史里的 PDF 附件降级成占位，不阻断这一轮', () => {
    const raw = bodyOf([
      { role: 'user', content: [{ type: 'file', mediaType: 'application/pdf', data: 'AAA' }] },
      { role: 'assistant', content: '看过了' },
      { role: 'user', content: '继续' },
    ])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error).toBeNull()
    expect(out.omitted).toBe(1)
    expect(JSON.parse(out.body).messages[0].content[0].text).toContain('已省略')
  })

  it('Anthropic 的 PDF 块（type=document + application/pdf）按附件拦下，不当图片', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error?.code).toBe('unsupported_content')
    expect(out.error.parts).toEqual(['document'])
    expect(out.images).toBe(0)
    expect(out.body).toBe(raw)
  })

  it('历史里的 Anthropic PDF 块降级成占位文字（不会当图片发出去）', () => {
    const raw = bodyOf([
      { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }] },
      { role: 'assistant', content: '看过了' },
      { role: 'user', content: '继续' },
    ])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error).toBeNull()
    expect(out.omitted).toBe(1)
    const content = JSON.parse(out.body).messages[0].content
    expect(content[0].type).toBe('text')
    expect(JSON.stringify(content)).not.toContain('image_url')
  })

  it('声明 image/* 的 document 块仍然当图片（媒体类型说了算）', () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'document', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }],
    }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(JSON.parse(out.body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } })
  })

  it('file_data 本身是 data:image/… 时，没有 media 字段也认', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'file', file_data: 'data:image/png;base64,AAA' }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(JSON.parse(out.body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } })
  })

  it('认不出来的图片块 → unreadable_content（而不是含糊的 400）', () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image' }] }])
    const out = normalizeContentBody(raw, { model: 'chat-pro', vision: true })
    expect(out.error?.code).toBe('unreadable_content')
    expect(out.error.message).toContain('image_url')
  })
})

/**
 * 真实接线：图片从 loader 的 fetch 进来，必须在**凭据/签名之前**就被拦住
 * （本地 400 不花积分），或者在发出去之前被归一。
 *
 * 这里把环境完全隔离：临时 HOME 里造一份 v10 加密的假凭据，PATH 前面放一个
 * 假的 `security` 给解密口令，只有最外层 fetch 是替身。
 */
describe('loader fetch 的接线', () => {
  let home = ''
  let stubbed = ''
  const prev = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    TELEAGENT_DATA: process.env.TELEAGENT_DATA,
    TELEAGENT_CONFIG: process.env.TELEAGENT_CONFIG,
    TELEAGENT_APP_PATH: process.env.TELEAGENT_APP_PATH,
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'te-magpie-content-'))
    const dataDir = path.join(home, '.local', 'share', 'TeleAgent')
    const scope = 'v1_public_1'
    const dir = path.join(dataDir, 'users', scope, 'app-auth')
    fs.mkdirSync(dir, { recursive: true })

    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const token = `${enc({ alg: 'HS256' })}.${enc({
      accountName: '示例账号',
      accountId: '1',
      exp: Math.floor(Date.now() / 1000) + 86400,
    })}.sig`
    fs.writeFileSync(path.join(dir, 'token.json'), JSON.stringify({
      version: 1,
      encryptedToken: sealFixture(`tenant:${token}`, 'pw-1', dataDir),
      encrypted: true,
      scheme: 'safe_storage',
    }))
    const appAuth = path.join(dataDir, 'app-auth')
    fs.mkdirSync(appAuth, { recursive: true })
    fs.writeFileSync(path.join(appAuth, 'device-meta.json'), JSON.stringify({ deviceId: 'd-1', installId: 'i-1' }))
    writeAsar(path.join(home, 'app.asar'), { 'package.json': '{"version":"2.7.1"}' })

    stubbed = fs.mkdtempSync(path.join(os.tmpdir(), 'te-fakebin-'))
    const fake = path.join(stubbed, 'security')
    fs.writeFileSync(fake, '#!/bin/sh\necho "pw-1"\n')
    fs.chmodSync(fake, 0o755)

    process.env.HOME = home
    process.env.TELEAGENT_DATA = dataDir
    process.env.TELEAGENT_CONFIG = path.join(home, '.config', 'TeleAgent')
    process.env.TELEAGENT_APP_PATH = home
    process.env.PATH = `${stubbed}${path.delimiter}${prev.PATH ?? ''}`
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
    try { fs.rmSync(stubbed, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  /** 同一个插件实例（同一份会话记忆）连发多次请求的测试通道 */
  async function makeSessionFetcher(responder, options = {}) {
    const h = await TeleAgentPlugin({ magpie: { options }, client: { app: { log() {} } } })
    const opts = await h.auth.loader(async () => ({ key: 'v1_public_1' }))
    const sent = []
    const real = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), body: init?.body })
      return responder(sent.length, init)
    }
    return {
      sent,
      call: (bodyText, headers = {}) => opts.fetch(
        'https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions',
        { method: 'POST', body: bodyText, headers },
      ),
      restore: () => { globalThis.fetch = real },
    }
  }

  async function attempt(bodyText, options = {}) {
    const h = await TeleAgentPlugin({ magpie: { options }, client: { app: { log() {} } } })
    const opts = await h.auth.loader(async () => ({ key: 'v1_public_1' }))
    const sent = []
    const real = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), body: init?.body })
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    try {
      const res = await opts.fetch('https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions', {
        method: 'POST',
        body: bodyText,
      })
      return { sent, res, error: null }
    } catch (error) {
      return { sent, res: null, error }
    } finally {
      globalThis.fetch = real
    }
  }

  it('chat-flagship + 图片：本地 400，一个请求都不发', async () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
      .replace('"chat-pro"', '"chat-flagship"')
    const { sent, res, error } = await attempt(raw)
    if (error) throw new Error(`请求没能发出去，测试前提被破坏：${error.message}`)
    expect(sent).toHaveLength(0)
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error.message).toContain('chat-flagship')
    expect(json.error.message).toContain('chat-pro')
  })

  it('chat-pro + Anthropic 图片块：发出去的是 image_url', async () => {
    const raw = bodyOf([{
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }],
    }])
    const { sent, error } = await attempt(raw)
    if (error) throw new Error(`请求没能发出去，测试前提被破坏：${error.message}`)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0].body).messages[0].content[0])
      .toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } })
  })

  it('插件选项 images=drop：图被换成占位文字发出去', async () => {
    const raw = bodyOf([{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: PNG }] }])
    const { sent, error } = await attempt(raw, { images: 'drop' })
    if (error) throw new Error(`请求没能发出去，测试前提被破坏：${error.message}`)
    expect(sent).toHaveLength(1)
    const content = JSON.parse(sent[0].body).messages[0].content
    expect(content.some((p) => p.type === 'image_url')).toBe(false)
    expect(content[1].type).toBe('text')
    expect(content[1].text).toContain('images=drop')
  })

  it('老会话被上游拒图：去掉图片重试一次，并记住这段会话', async () => {
    const stub = await makeSessionFetcher((n) => (n === 1
      ? new Response(JSON.stringify({
        error: { message: "messages.content.type 参数非法，取值范围 ['text']", code: 1210 },
      }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      : new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })))
    try {
      const raw = bodyOf([{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: PNG }] }])

      // 第一次：图发出去被拒 → 去图重试
      const res = await stub.call(raw, { 'x-teleagent-session': 'ses_old' })
      expect(res.status).toBe(200)
      expect(stub.sent).toHaveLength(2)
      expect(stub.sent[1].body).not.toContain('image_url')
      const second = JSON.parse(stub.sent[1].body)
      expect(second.messages[0].content[1].text).toContain('已自动换成文字')

      // 同一会话：直接走纯文本，只发一次
      await stub.call(raw, { 'x-teleagent-session': 'ses_old' })
      expect(stub.sent).toHaveLength(3)
      expect(stub.sent[2].body).not.toContain('image_url')

      // 新会话：图片照常发
      await stub.call(raw, { 'x-teleagent-session': 'ses_new' })
      expect(stub.sent).toHaveLength(4)
      expect(stub.sent[3].body).toContain('image_url')
    } finally {
      stub.restore()
    }
  })

  it('去图重试保留已削过的思考档位（不会把 medium 带回上游）', async () => {
    const stub = await makeSessionFetcher((n) => (n === 1
      ? new Response(JSON.stringify({
        error: { message: "messages.content.type 参数非法，取值范围 ['text']", code: 1210 },
      }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      : new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })))
    try {
      const raw = JSON.stringify({
        model: 'chat-pro',
        reasoning_effort: 'medium',
        messages: [{ role: 'user', content: [{ type: 'image', image: PNG }] }],
      })
      const res = await stub.call(raw, { 'x-teleagent-session': 'ses_effort' })
      expect(res.status).toBe(200)
      expect(stub.sent).toHaveLength(2)
      // 第一次：medium → high；第二次（去图）也必须还是 high
      expect(JSON.parse(stub.sent[0].body).reasoning_effort).toBe('high')
      expect(JSON.parse(stub.sent[1].body).reasoning_effort).toBe('high')
      expect(stub.sent[1].body).not.toContain('image_url')
    } finally {
      stub.restore()
    }
  })

  it('去图重试也失败时，报第一次的可读错误（不循环）', async () => {
    const stub = await makeSessionFetcher(() => new Response(JSON.stringify({
      error: { message: "messages.content.type 参数非法，取值范围 ['text']" },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
    try {
      const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
      const res = await stub.call(raw, { 'x-teleagent-session': 'ses_retry_fails' })
      expect(stub.sent).toHaveLength(2)
      expect(res.status).toBe(400)
      const json = await res.json()
      expect(json.error.message).toContain('上游拒绝了这次带图片的请求')
    } finally {
      stub.restore()
    }
  })

  it('去图重试遇到限流：把 429 原样交给宿主（不吞成图片 400）', async () => {
    const stub = await makeSessionFetcher((n) => (n === 1
      ? new Response(JSON.stringify({
        error: { message: "messages.content.type 参数非法，取值范围 ['text']" },
      }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '7' },
      })))
    try {
      const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
      const res = await stub.call(raw, { 'x-teleagent-session': 'ses_429' })
      expect(stub.sent).toHaveLength(2)
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toBe('7')
    } finally {
      stub.restore()
    }
  })

  it('1210 但不是内容块错误（如思考档位）：不重试、也不记住会话', async () => {
    const stub = await makeSessionFetcher(() => new Response(JSON.stringify({
      error: { message: '该模型始终思考，不支持关闭思考；请使用 low、high 或 max。', code: 1210 },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
    try {
      const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
      const first = await stub.call(raw, { 'x-teleagent-session': 'ses_reasoning' })
      expect(first.status).toBe(400)
      expect(stub.sent).toHaveLength(1)

      // 同一会话再发：没有记住「拒图」，图片照常发（仍然只是一次请求 + 原错误）
      await stub.call(raw, { 'x-teleagent-session': 'ses_reasoning' })
      expect(stub.sent).toHaveLength(2)
      expect(stub.sent[1].body).toContain('image_url')
    } finally {
      stub.restore()
    }
  })

  it('没有图片的 400 不重试', async () => {
    const stub = await makeSessionFetcher(() => new Response('{"error":{"message":"bad"}}', {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }))
    try {
      const res = await stub.call(bodyOf([{ role: 'user', content: '你好' }]), { 'x-teleagent-session': 'ses_text' })
      expect(stub.sent).toHaveLength(1)
      expect(res.status).toBe(400)
    } finally {
      stub.restore()
    }
  })

  it('纯文本请求的字节不变（不做无谓的 parse→stringify）', async () => {
    const raw = bodyOf([{ role: 'user', content: '你好' }])
    const { sent, error } = await attempt(raw)
    if (error) throw new Error(`请求没能发出去，测试前提被破坏：${error.message}`)
    expect(sent[0].body).toBe(raw)
  })

  it('上游仍然拒绝时，400 里带上「换模型」的下一步', async () => {
    const h = await TeleAgentPlugin({ magpie: { options: {} }, client: { app: { log() {} } } })
    const opts = await h.auth.loader(async () => ({ key: 'v1_public_1' }))
    const real = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { message: 'messages.content.type 参数非法，取值范围 [\'text\']', code: 1210 },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })
    try {
      const res = await opts.fetch('https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions', {
        method: 'POST',
        body: bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }]),
      })
      expect(res.status).toBe(400)
      const json = await res.json()
      // 原话保留，同时给出可执行的下一步（上游拒绝图片时的退路）
      expect(json.error.message).toContain('content.type')
      expect(json.error.message).toContain('images: "drop"')
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('本地拦截发生在读凭据之前（没登录也能给出正确的错误）', () => {
  const prev = {
    TELEAGENT_DATA: process.env.TELEAGENT_DATA,
    TELEAGENT_CONFIG: process.env.TELEAGENT_CONFIG,
    TELEAGENT_APP_PATH: process.env.TELEAGENT_APP_PATH,
  }

  beforeEach(() => {
    // 指向不存在的目录：如果先读凭据，这里会抛「凭据不可用」而不是 400
    process.env.TELEAGENT_DATA = '/tmp/te-content-does-not-exist'
    process.env.TELEAGENT_CONFIG = '/tmp/te-content-does-not-exist-config'
    process.env.TELEAGENT_APP_PATH = '/tmp/te-content-does-not-exist-app'
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('图片请求先撞上内容块检查（400），不撞凭据检查', async () => {
    const h = await TeleAgentPlugin({ magpie: { options: {} }, client: { app: { log() {} } } })
    const opts = await h.auth.loader(async () => ({ key: 'v1_public_1' }))
    const raw = bodyOf([{ role: 'user', content: [{ type: 'image', image: PNG }] }])
      .replace('"chat-pro"', '"chat-flagship"')
    const res = await opts.fetch('https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions', {
      method: 'POST',
      body: raw,
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toContain('chat-flagship')
  })
})
