/**
 * V1 + V2 双兼容入口的离线单测：不碰真实凭据、不发任何网络请求。
 */
import { describe, it, expect } from 'bun:test'
import plugin, { PROVIDER } from '../index.mjs'
import { MODELS } from '../lib/models.mjs'

function mockCtx(options = {}) {
  const registrations = { provider: [], session: [], tool: [], command: [] }
  const added = { providers: [], models: [], tools: [], commands: [] }
  return {
    registrations,
    added,
    options,
    provider: {
      transform: async (cb) => { registrations.provider.push(cb) },
    },
    session: {
      hook: async (name, cb) => { registrations.session.push({ name, cb }) },
      synthetic: async () => {},
    },
    tool: {
      transform: async (cb) => { registrations.tool.push(cb) },
    },
    command: {
      transform: async (cb) => { registrations.command.push(cb) },
    },
  }
}

describe('双兼容入口', () => {
  it('默认导出是带 id、setup、server 的对象（V2 校验要求普通对象）', () => {
    expect(typeof plugin).toBe('object')
    expect(plugin.id).toBe(PROVIDER)
    expect(typeof plugin.setup).toBe('function')
    expect(typeof plugin.server).toBe('function')
  })

  it('server() 仍返回 v1 hooks', async () => {
    const hooks = await plugin.server({ magpie: { options: {} } })
    expect(typeof hooks.config).toBe('function')
    expect(hooks.auth.provider).toBe(PROVIDER)
    expect(typeof hooks.auth.loader).toBe('function')
    expect(typeof hooks.tool.points.execute).toBe('function')
  })
})

describe('setup(ctx) 注册', () => {
  it('注册 teleagent 供应商与 5 个模型', async () => {
    const ctx = mockCtx()
    const cleanup = await plugin.setup(ctx)
    expect(ctx.registrations.provider.length).toBe(1)

    const editor = {
      get: () => undefined,
      add: (record) => ctx.added.providers.push(record),
    }
    ctx.registrations.provider[0](editor)
    expect(ctx.added.providers.length).toBe(1)
    const [record] = ctx.added.providers
    expect(record.info.id).toBe(PROVIDER)
    expect(record.info.activation).toBe('enabled')
    expect(record.info.package).toBe('@opencode/ai/providers/openai-compatible')
    expect(record.models.map((m) => m.id)).toEqual(MODELS.map((m) => m.id))
    expect(record.models.find((m) => m.id === 'chat-pro').limit.output).toBe(65536)
    expect(record.models.find((m) => m.id === 'chat-nano').limit.output).toBe(16384)
    expect(record.models.find((m) => m.id === 'chat-pro').capabilities.input).toContain('image')
    expect(record.models.find((m) => m.id === 'chat-flagship').capabilities.input).toEqual(['text'])

    // transform 会被重放：重复注册应幂等
    editor.get = () => record
    ctx.registrations.provider[0](editor)
    expect(ctx.added.providers.length).toBe(1)
    cleanup?.()
  })

  it('注册 http.request / http.response、points 工具与三个命令', async () => {
    const ctx = mockCtx()
    const cleanup = await plugin.setup(ctx)
    expect(ctx.registrations.session.map((r) => r.name)).toEqual(['http.request', 'http.response'])
    expect(ctx.registrations.tool.length).toBe(1)
    expect(ctx.registrations.command.length).toBe(1)

    ctx.registrations.tool[0]({
      add: (tool) => ctx.added.tools.push(tool),
    })
    expect(ctx.added.tools.map((t) => t.name)).toEqual(['teleagent_points'])
    expect(ctx.added.tools[0].input.properties).toEqual({})

    ctx.registrations.command[0]({
      add: (cmd) => ctx.added.commands.push(cmd),
    })
    expect(ctx.added.commands.map((c) => c.name)).toEqual([
      'teleagent-login', 'teleagent-points', 'teleagent-checkin',
    ])
    cleanup?.()
  })

  it('非上游域名在本地短路，不发网络请求', async () => {
    const ctx = mockCtx()
    const cleanup = await plugin.setup(ctx)
    const { cb } = ctx.registrations.session.find((r) => r.name === 'http.request')
    const event = {
      sessionID: 'ses_test',
      model: { providerID: PROVIDER, id: 'chat-pro' },
      request: new Request('https://evil.example/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'chat-pro', messages: [{ role: 'user', content: 'hi' }] }),
      }),
    }
    await cb(event)
    expect(event.response?.status).toBe(400)
    expect(await event.response.json()).toMatchObject({
      error: { type: 'invalid_request_error' },
    })
    cleanup?.()
  })

  it('body.model 不在目录时同样在本地 404 短路（上游对未知 id 会静默回落）', async () => {
    const ctx = mockCtx()
    const cleanup = await plugin.setup(ctx)
    const { cb } = ctx.registrations.session.find((r) => r.name === 'http.request')
    const event = {
      sessionID: 'ses_test',
      model: { providerID: PROVIDER, id: 'chat-pro' },
      request: new Request('https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'chat-unknown', messages: [] }),
      }),
    }
    await cb(event)
    expect(event.response?.status).toBe(404)
    cleanup?.()
  })

  it('目录外模型在本地 404 短路', async () => {
    const ctx = mockCtx()
    const cleanup = await plugin.setup(ctx)
    const { cb } = ctx.registrations.session.find((r) => r.name === 'http.request')
    const event = {
      sessionID: 'ses_test',
      model: { providerID: PROVIDER, id: 'chat-unknown' },
      request: new Request('https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'chat-unknown', messages: [] }),
      }),
    }
    await cb(event)
    expect(event.response?.status).toBe(404)
    cleanup?.()
  })
})
