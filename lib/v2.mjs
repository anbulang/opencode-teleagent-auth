/**
 * OpenCode V2 适配层（与 index.mjs 的 v1 插件函数共用 lib/ 下的全部核心实现）。
 *
 * V2 与 v1 的差别只在「宿主接口」：
 *   - v1：default(input) 返回 config / auth / provider / chat.headers / tool 钩子；
 *   - v2：default.setup(ctx) 通过 ctx.provider.transform、ctx.session.hook、
 *         ctx.tool.transform、ctx.command.transform 注册同样的能力。
 *
 * 关键设计：V2 的 `http.request` 钩子能读到并替换 `event.request`（含已组装好的
 * JSON body），且允许设置 `event.response` 短路真实网络请求，所以两步 HMAC 签名、
 * 内容块/思考档位归一化、本地错误拦截、并发/限速/熔断都能在这里完成，不需要
 * 第三方运行时依赖，也不改动上游请求以外的任何行为。
 */
import { MODELS, visionOf, TELEAI_BASE_URL, TELEAI_ORIGIN } from './models.mjs'
import { buildAuthHeaders, isUpstreamHost, signedPathFrom, computeSignature } from './sign.mjs'
import { normalizeContentBody } from './content.mjs'
import { normalizeUpstreamBody } from './effort.mjs'
import { createGuard, GuardBlockedError } from './guard.mjs'
import { checkAppVersion, findAppResources } from './installation.mjs'
import { diagnoseCredential, listCredentialScopes, readDeviceMeta, REMEDIES, CredentialState } from './credential.mjs'
import { resolveApiKey } from './apikey.mjs'
import { readPortalAuth, fetchPoints, fetchDailyStatus, claimDaily, fetchUserCenter } from './portal.mjs'

const PROVIDER = 'teleagent'
const CONTENT_PART_REJECTION = /messages?\.content\.type|content[- ]?type|内容类型|multimodal|image_url|input_image|video_url/i
const IMAGE_FALLBACK_TTL_MS = 30 * 60 * 1000
const IMAGE_FALLBACK_LIMIT = 64
/**
 * 兜底释放并发槽：正常由 http.response（或请求取消 signal.abort）释放。
 * 取值要保守：并发 2 是账号存活参数，首字节慢的长思考不该提前放第 3 个请求出去；
 * 只有网络异常导致响应钩子始终不回来时才靠它兜底。
 */
const RELEASE_TIMEOUT_MS = 10 * 60 * 1000

export async function setupV2(ctx) {
  const options = ctx.options ?? {}
  const say = (message) => {
    if (options.verbose === true || options.debug === true) console.log(`[teleagent] ${message}`)
  }
  const imageMode = options.images === 'drop' ? 'drop' : 'pass'
  const explicitApiKey = typeof options.apiKey === 'string' ? options.apiKey : undefined

  const guards = new Map()
  const imageFallbacks = new Map()
  /**
   * 在途请求：request（签名后的那个实例，宿主会原样交给 http.response）-> entry。
   * entry = { sessionID, release, meta }，meta 里有 guard、图片数、重试需要的信息。
   */
  const pending = new WeakMap()
  /** x-teleagent-session -> entry[]，http.response 的 request 实例若被宿主重建，按会话兜底找回 */
  const pendingBySession = new Map()
  /** 所有尚未释放的占用，卸载时统一释放 */
  const inflight = new Set()

  function guardFor(scope) {
    let guard = guards.get(scope)
    if (!guard) {
      guard = createGuard({ onIdle: () => say(`空闲：${scope}`) })
      guards.set(scope, guard)
    }
    return guard
  }

  function stableSession(sessionID) {
    return String(sessionID ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
  }

  function imageFallbackFor(session) {
    const until = imageFallbacks.get(session)
    if (until === undefined) return false
    if (until <= Date.now()) {
      imageFallbacks.delete(session)
      return false
    }
    return true
  }

  function rememberImageFallback(session) {
    if (imageFallbacks.size >= IMAGE_FALLBACK_LIMIT) {
      const oldest = imageFallbacks.keys().next().value
      if (oldest !== undefined) imageFallbacks.delete(oldest)
    }
    imageFallbacks.set(session, Date.now() + IMAGE_FALLBACK_TTL_MS)
  }

  function jsonResponse(status, body, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
    })
  }

  function modelOfBody(body) {
    if (typeof body !== 'string' || body.length === 0) return ''
    try {
      const parsed = JSON.parse(body)
      return typeof parsed?.model === 'string' ? parsed.model : ''
    } catch {
      return ''
    }
  }

  async function explain(response, images = 0) {
    const status = Number(response?.status ?? 0)
    if (status === 400 && images > 0) {
      let text = ''
      try { text = await response.clone().text() } catch { return response }
      if (!/1210|content\.type|内容类型|multimodal/i.test(text)) return response
      let upstream = text.trim().slice(0, 500)
      try {
        const json = JSON.parse(text)
        upstream = json?.error?.message ?? json?.message ?? upstream
      } catch { /* 纯文本 */ }
      return jsonResponse(400, {
        error: {
          message: `上游拒绝了这次带图片的请求（${upstream}）。`
            + '可以压缩或换一张图再试；也可以给插件设置 `images: "drop"`，让图片退化成文字占位。',
          type: 'invalid_request_error',
        },
      })
    }
    if (status !== 401 && status !== 403) return response
    let text = ''
    try { text = await response.clone().text() } catch { return response }
    if (!/40105|疑似攻击|40109|is banned|封禁|被封/i.test(text)) return response
    const headers = new Headers(response.headers)
    headers.set('x-teleagent-sign-in', 'kept')
    const body = status === 204 || status === 205 ? null : text
    return new Response(body, { status, statusText: response.statusText, headers })
  }

  async function isContentRejection(response) {
    if (Number(response?.status ?? 0) !== 400) return false
    try {
      return CONTENT_PART_REJECTION.test(await response.clone().text())
    } catch {
      return false
    }
  }

  /**
   * 用新正文重建 Request（保留 URL / 方法 / 原请求头 / 取消信号）。
   * 不直接 `new Request(request, { body })`：宿主可能已经读过或克隆过原请求的 body，
   * 从已用过的 Request 继承会失败；content-length 也随正文变化交回运行时重算。
   */
  function modelOfBody(body) {
    if (typeof body !== 'string' || body.length === 0) return ''
    try {
      const parsed = JSON.parse(body)
      return typeof parsed?.model === 'string' ? parsed.model : ''
    } catch {
      return ''
    }
  }

  function withBody(request, body) {
    const headers = new Headers(request.headers)
    headers.delete('content-length')
    return new Request(request.url, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
    })
  }

  function applySignedHeaders(request, { body, pathname, sid, diagnosis, device, appVersion, apiKey }) {
    const headers = new Headers(request.headers)
    headers.delete('content-length')
    const signed = buildAuthHeaders(
      { token: diagnosis.token, installId: device.installId ?? '', deviceId: device.deviceId ?? '', appVersion },
      // sid 为空时必须传 undefined，buildAuthHeaders 才会自己生成合法会话 id
      { body, method: request.method, pathname, apiKey, sessionId: sid || undefined },
    )
    // 清掉宿主/驱动加的鉴权与会话头，再由签名头接管
    for (const key of headers.keys()) {
      if (/^(authorization|x-token|x-session-id|x-message-id|x-teleai-root-session-id|x-superagent-|x-app-version|x-route-target|user-agent)$/i.test(key)) {
        headers.delete(key)
      }
    }
    if (!apiKey) headers.delete('authorization')
    for (const [key, value] of Object.entries({ ...signed, 'x-teleagent-session': sid })) {
      if (value === '' || value === undefined) continue
      try { headers.set(key, value) } catch { /* 少数受保护头由运行时决定 */ }
    }
    return new Request(request.url, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : body,
      signal: request.signal,
    })
  }

  /**
   * 占用一个并发槽并在 pending 里登记，**不等响应**就返回 entry。
   *
   * 不能在这里等响应（之前用 guard.withSlot 等 held 会死锁：http.request 钩子不返回，
   * 宿主就不会发请求，http.response 也永远不会触发）。释放发生在 http.response，
   * 另加定时器兜底（网络异常时响应钩子不会触发）。
   */
  async function acquireSlot(guard, request, sessionID, signal) {
    const releaseGuard = await guard.acquire()
    const entry = {
      sessionID,
      requestId: request.headers.get('x-request-id') ?? '',
      meta: null,
      release: null,
      timer: null,
    }
    let slotReleased = false
    let released = false
    const dropFromSession = () => {
      const list = pendingBySession.get(sessionID)
      if (!list) return
      const i = list.indexOf(entry)
      if (i >= 0) list.splice(i, 1)
      if (list.length === 0) pendingBySession.delete(sessionID)
    }
    // 归还并发槽（幂等）：正常由 http.response / abort 调用，超时只是兜底
    const freeSlot = () => {
      if (slotReleased) return
      slotReleased = true
      if (entry.timer) clearTimeout(entry.timer)
      signal?.removeEventListener?.('abort', onAbort)
      releaseGuard()
    }
    const onAbort = () => {
      freeSlot()
      inflight.delete(entry)
      if (pending.get(request) === entry) pending.delete(request)
      dropFromSession()
    }
    // 完整释放：响应钩子（或卸载清理）调用
    entry.release = () => {
      if (released) return
      released = true
      freeSlot()
      inflight.delete(entry)
      if (pending.get(request) === entry) pending.delete(request)
      dropFromSession()
    }
    entry.timer = setTimeout(() => {
      // 响应钩子迟迟不来（如网络错误）：归还并发槽，但保留 pending 里的 entry，
      // 迟到的响应仍能拿到 meta 做错误翻译与 observe
      freeSlot()
      inflight.delete(entry)
      dropFromSession()
    }, RELEASE_TIMEOUT_MS)
    entry.timer.unref?.()
    pending.set(request, entry)
    if (sessionID) {
      const list = pendingBySession.get(sessionID) ?? []
      list.push(entry)
      pendingBySession.set(sessionID, list)
    }
    inflight.add(entry)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      const error = new Error('请求已取消')
      error.name = 'AbortError'
      throw error
    }
    return entry
  }

  // ------------------------------------------------------------------ 供应商与模型
  await ctx.provider.transform((editor) => {
    if (editor.get(PROVIDER)) return
    editor.add({
      info: {
        id: PROVIDER,
        name: 'TeleAgent',
        activation: 'enabled',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: TELEAI_BASE_URL, apiKey: 'teleagent:local' },
      },
      models: MODELS.map((m) => ({
        id: m.id,
        modelID: m.id,
        providerID: PROVIDER,
        name: `${m.name} · ${m.rate}`,
        capabilities: {
          tools: true,
          input: m.vision ? ['text', 'image'] : ['text'],
          output: ['text'],
        },
        variants: [],
        time: { released: 0 },
        cost: [],
        status: 'active',
        enabled: true,
        limit: { context: m.contextWindow, output: m.maxTokens },
      })),
    })
  })

  // ------------------------------------------------------------------ 请求签名与拦截
  await ctx.session.hook('http.request', async (event) => {
    if (event.model?.providerID !== PROVIDER) return
    let request = event.request
    const url = request.url
    if (!isUpstreamHost(url)) {
      event.response = jsonResponse(400, {
        error: { message: `拒绝向非上游域名发送签名请求（仅允许 ${new URL(TELEAI_ORIGIN).host}）`, type: 'invalid_request_error' },
      })
      return
    }

    const model = String(event.model?.id ?? '')
    if (model && !MODELS.some((m) => m.id === model)) {
      event.response = jsonResponse(404, {
        error: { message: `TeleAgent 没有模型 ${model}（可用：${MODELS.map((m) => m.id).join(' / ')}）`, type: 'invalid_request_error' },
      })
      return
    }

    const sid = stableSession(event.sessionID)
    const textOnly = sid.length > 0 && imageFallbackFor(sid)
    let body
    try { body = await request.clone().text() } catch {
      event.response = jsonResponse(400, { error: { message: '无法读取请求正文', type: 'invalid_request_error' } })
      return
    }
    // body.model 也必须在目录里：上游对未知 id 会静默回落到默认模型（与 v1 的 index.mjs 一致）
    const asked = modelOfBody(body)
    if (asked && !MODELS.some((m) => m.id === asked)) {
      event.response = jsonResponse(404, {
        error: { message: `TeleAgent 没有模型 ${asked}（可用：${MODELS.map((m) => m.id).join(' / ')}）`, type: 'invalid_request_error' },
      })
      return
    }

    const content = normalizeContentBody(body, {
      model, vision: visionOf(model), images: textOnly ? 'textOnly' : imageMode,
    })
    if (content.error) {
      say(`内容块：${content.error.message}`)
      event.response = jsonResponse(400, {
        error: { message: content.error.message, type: 'invalid_request_error' },
      })
      return
    }
    if (content.changed) {
      say(`内容块：${content.images} 张图片归一为 image_url，${content.omitted} 个图片/附件改为占位文字`)
      request = withBody(request, content.body)
      body = content.body
    }

    const effort = normalizeUpstreamBody(body)
    if (effort.changed) {
      say(`思考档位：${effort.from || '<无>'} → ${effort.to ?? '<删除>'}`)
      request = withBody(request, effort.body)
      body = effort.body
    }

    const installation = requireVersion()
    if (installation.error) {
      event.response = jsonResponse(400, {
        error: { message: installation.error, type: 'upstream_unavailable' },
      })
      return
    }

    const diagnosis = diagnoseCredential()
    if (!diagnosis.ok) {
      const remedy = diagnosis.state === CredentialState.NOT_SIGNED_IN ? REMEDIES[diagnosis.state] : ''
      event.response = jsonResponse(401, {
        error: {
          message: `TeleAgent 凭据不可用：${diagnosis.detail}${remedy ? `；${remedy}` : ''}`,
          type: 'authentication_error',
        },
      })
      return
    }

    const device = readDeviceMeta()
    const appVersion = installation.version
    let apiKey = ''
    try { apiKey = resolveApiKey({ explicit: explicitApiKey })?.key ?? '' } catch { apiKey = '' }

    const guard = guardFor(diagnosis.scope)
    request = applySignedHeaders(request, {
      body, pathname: signedPathFrom(url), sid,
      diagnosis, device, appVersion, apiKey,
    })

    // 占一个并发槽就返回（消费方是 http.response），不能在钩子里等响应回来
    const signal = request.signal
    let entry
    try {
      entry = await acquireSlot(guard, request, sid, signal)
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) {
        event.response = jsonResponse(499, {
          error: { message: '请求已取消', type: 'client_closed_request' },
        })
        return
      }
      if (error instanceof GuardBlockedError || error?.circuitOpen === true) {
        const secs = Math.max(1, Math.ceil((error.retryAfterMs ?? 60_000) / 1000))
        event.response = jsonResponse(503, {
          error: { message: `${error.message}（约 ${Math.ceil(secs / 60)} 分钟后自动恢复）`, type: 'upstream_unavailable' },
        }, { 'Retry-After': String(secs) })
        return
      }
      throw error
    }
    // 保留本次请求是否带图与 guard，供 http.response 复用
    entry.meta = { guard, images: content.images, session: sid, textOnly, body, diagnosis, device, appVersion, apiKey }

    say(`fetch：scope=${diagnosis.scope} path=${signedPathFrom(url)}`)
    event.request = request
  }, { providerID: PROVIDER })

  // ------------------------------------------------------------------ 响应处理与重试
  await ctx.session.hook('http.response', async (event) => {
    if (event.model?.providerID !== PROVIDER) return
    const request = event.request
    // 优先按 request 实例取；宿主若把 request 重建过，就按 x-teleagent-session + x-request-id 找在途请求
    let entry = request ? pending.get(request) : undefined
    if (!entry) {
      const sid = request?.headers?.get?.('x-teleagent-session') || stableSession(event.sessionID)
      const list = sid ? pendingBySession.get(sid) : undefined
      if (list?.length) {
        const requestId = request?.headers?.get?.('x-request-id') || ''
        entry = (requestId && list.find((e) => e.requestId === requestId)) || list[0]
      }
    }
    const meta = entry?.meta
    try {
      let response = event.response
      if (meta && !meta.textOnly && meta.images > 0 && await isContentRejection(response)) {
        // 上游把这段会话粘到了只认 text 的实例：去掉非文本内容块重试一次（只此一次）
        const stripped = normalizeContentBody(meta.body, { vision: false, images: 'textOnly' })
        if (stripped.changed && !stripped.error && !meta.guard?.isOpen?.()) {
          if (meta.session) rememberImageFallback(meta.session)
          say(`上游拒收图片：去掉 ${meta.images} 张图片/附件后重试一次`)
          // 重试也是一次真实的上游调用：计入每分钟限速，熔断打开时不发（与 v1 走 signed() 时一致）
          try { await meta.guard?.throttle?.() } catch { /* 限速等待失败不影响主流程 */ }
          const retryReq = applySignedHeaders(
            new Request(request.url, {
              method: request.method,
              headers: new Headers(),
              signal: request.signal,
            }),
            {
              body: stripped.body,
              pathname: signedPathFrom(request.url),
              sid: meta.session,
              diagnosis: meta.diagnosis,
              device: meta.device,
              appVersion: meta.appVersion,
              apiKey: meta.apiKey,
            },
          )
          try {
            const retry = await fetch(retryReq)
            if (Number(retry.status) < 400) {
              response = retry
            } else if (!await isContentRejection(retry)) {
              response = retry
            }
          } catch {
            // 重试网络失败就保留第一次响应
          }
        }
      }
      event.response = await explain(response, meta?.images ?? 0)
      meta?.guard?.observe?.(Number(event.response?.status ?? 0))
    } finally {
      entry?.release?.()
    }
  }, { providerID: PROVIDER })

  // ------------------------------------------------------------------ 只读工具 points
  const versionError = () => {
    const resources = findAppResources()
    return `无法读取 TeleAgent 桌面端版本（安装目录：${resources ?? '未找到'}），`
      + '请确认已安装 2.7.1 或更高版本；自定义安装位置请设置 TELEAGENT_APP_PATH'
  }
  const requireVersion = () => {
    const installation = checkAppVersion()
    return installation.error ? { error: versionError() } : installation
  }

  const pointsResult = async () => {
    const installation = requireVersion()
    if (installation.error) return { ok: false, error: installation.error }
    const diagnosis = diagnoseCredential()
    const scope = diagnosis.ok ? diagnosis.scope : ''
    let portal
    try { portal = readPortalAuth(undefined, scope || undefined) } catch { portal = null }
    if (!portal) return { ok: false, error: '读不到积分凭据（cookie）：在 TeleAgent 桌面端登录一次' }
    const [points, daily, center] = await Promise.all([
      fetchPoints(portal).catch((e) => ({ ok: false, error: String(e?.message ?? e) })),
      fetchDailyStatus(portal).catch((e) => ({ ok: false, error: String(e?.message ?? e) })),
      fetchUserCenter(portal).catch(() => ({ ok: false })),
    ])
    if (!points.ok) return { ok: false, error: points.error ?? '读取积分失败' }
    return {
      ok: true,
      balance: points.balance ?? null,
      expiresAt: points.expiresAt ?? null,
      planName: center.ok ? (center.planName ?? null) : null,
      claimedToday: daily.ok ? daily.claimedToday : null,
      claimable: daily.ok ? daily.claimable : null,
      totalClaimDays: daily.ok ? daily.totalDays : null,
      totalClaimedPoints: daily.ok ? daily.totalPoints : null,
    }
  }

  await ctx.tool.transform((editor) => {
    editor.add({
      name: 'teleagent_points',
      description: '查询本机登录的 TeleAgent 账号积分余额与每日签到状态。只读：不消耗积分、不触发领取、不发任何模型请求。',
      input: { type: 'object', properties: {}, required: [], additionalProperties: false },
      execute: async () => ({ content: JSON.stringify(await pointsResult()) }),
    })
  })

  // ------------------------------------------------------------------ 命令（登录检查 / 积分 / 签到）
  const report = async (sessionID, text) => {
    try {
      await ctx.session.synthetic({ sessionID, text })
    } catch (error) {
      say(`命令输出失败：${String(error?.message ?? error)}`)
    }
  }

  await ctx.command.transform((editor) => {
    editor.add({
      name: 'teleagent-login',
      description: '检查本机 TeleAgent 登录态（V2 每次请求现读凭据，无需保存账号）',
      execute: async ({ sessionID }) => {
        const installation = requireVersion()
        if (installation.error) return report(sessionID, `TeleAgent 不可用：${installation.error}`)
        const scopes = listCredentialScopes()
        const lines = scopes.map((scope) => {
          const d = diagnoseCredential(undefined, { scope })
          return d.ok
            ? `- ${d.accountName ?? d.accountId ?? scope}（${scope}${typeof d.daysLeft === 'number' ? `，剩余 ${d.daysLeft} 天` : ''}）`
            : `- ${scope}（不可用：${d.detail}）`
        })
        await report(sessionID, scopes.length === 0
          ? 'TeleAgent：未在本机找到已登录账号，请先在 TeleAgent 桌面端登录。'
          : `TeleAgent 本机账号（凭据按需现读，无需登录步骤）：\n${lines.join('\n')}`)
      },
    })
    editor.add({
      name: 'teleagent-points',
      description: '查看 TeleAgent 积分余额与签到状态（只读）',
      execute: async ({ sessionID }) => report(sessionID, JSON.stringify(await pointsResult(), null, 2)),
    })
    editor.add({
      name: 'teleagent-checkin',
      description: '领取 TeleAgent 每日签到积分（幂等）',
      execute: async ({ sessionID }) => {
        const installation = requireVersion()
        if (installation.error) return report(sessionID, `TeleAgent 不可用：${installation.error}`)
        const diagnosis = diagnoseCredential()
        let portal
        try { portal = readPortalAuth(undefined, diagnosis.ok ? diagnosis.scope : undefined) } catch { portal = null }
        if (!portal) return report(sessionID, '读不到积分凭据（cookie）：在 TeleAgent 桌面端登录一次')
        try {
          const before = await fetchDailyStatus(portal)
          if (!before.ok) return report(sessionID, `读取签到状态失败：${before.error ?? ''}`)
          if (before.claimedToday) return report(sessionID, '今天已经签过了')
          if (before.visible === false) return report(sessionID, '当前没有签到活动')
          const claimed = await claimDaily(portal)
          const after = claimed.ok ? await fetchDailyStatus(portal) : null
          await report(sessionID, claimed.ok && after?.ok && after.claimedToday
            ? `签到成功，获得 ${claimed.points ?? 0} 积分`
            : `签到失败：${claimed.error ?? '领取后复查仍显示未签到'}`)
        } catch (error) {
          await report(sessionID, `签到失败：${String(error?.message ?? error)}`)
        }
      },
    })
  })

  return () => {
    // 卸载时释放还在占用的并发槽；进行中的请求由宿主自己处理
    for (const entry of [...inflight]) entry.release()
    inflight.clear()
    for (const guard of guards.values()) guard.dispose()
    guards.clear()
    imageFallbacks.clear()
  }
}
