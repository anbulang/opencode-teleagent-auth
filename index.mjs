/**
 * TeleAgent 的 magpie / OpenCode v1 供应商插件。
 *
 * 导出**只有**这一个插件函数（入口模块导出的每个函数都会被当成插件调用，
 * 所以辅助函数都放在 `lib/` 里）。
 *
 * ## 它做什么
 *
 *   1. 在 `config` 钩子里声明供应商 `teleagent` 与 5 个模型；
 *   2. `auth.methods` 提供「读取本机 TeleAgent 登录态」——不是填 API key，
 *      而是读出桌面端 `app-auth/token.json` 并解密（钥匙串 safeStorage）；
 *   3. `auth.loader` 为每个账号造一个 fetch：每个请求现签 ts/nonce，
 *      带上 JWT、设备指纹、网关 apiKey，发到 TeleAgent 自己的网关；
 *   4. `auth.usage` 报积分余额与套餐（`magpie quota` / `GET /v1/magpie/quotas`）；
 *   5. `auth.checkin` 按下每日签到（幂等，已领就短路）；
 *   6. `tool` 给 agent 一个只读的 `points`（对外是全名 `<插件短名>_points`）；
 *   7. `chat.headers` 补厂商的会话头。
 *   8. 发请求前削掉上游不认的东西：思考档位（low/high/max）与内容块——
 *      图片只有 `chat-pro` / `chat-flash` 真的支持，规则见 `lib/effort.mjs`、
 *      `lib/content.mjs`。
 *
 * ## 为什么不复用 kernel
 *
 * 桌面端自带一个 Go 内核（agent runtime），经它转发会丢掉 role 结构、
 * 多轮历史和工具调用链。插件直连上游（OpenAI 兼容），三件事都由 magpie 掌控。
 *
 * ## 安全边界（重要）
 *
 * 上游对自动化流量敏感：两个账号曾因合成探测被封。插件内置并发 2 / 每分钟 20 次 /
 * 401·403 熔断 10 分钟，并且**不做**任何启动自检式的聊天请求。
 */
import { buildModels, MODELS, TELEAI_BASE_URL, TELEAI_ORIGIN, visionOf } from './lib/models.mjs'
import {
  diagnoseCredential,
  listCredentialScopes,
  readDeviceMeta,
  REMEDIES,
  CredentialState,
} from './lib/credential.mjs'
import { createSignedFetch } from './lib/sign.mjs'
import { normalizeUpstreamBody } from './lib/effort.mjs'
import { normalizeContentBody } from './lib/content.mjs'
import { createGuard } from './lib/guard.mjs'
import { checkAppVersion } from './lib/installation.mjs'
import { resolveApiKey } from './lib/apikey.mjs'
import {
  readPortalAuth,
  fetchPoints,
  fetchDailyStatus,
  claimDaily,
  fetchUserCenter,
} from './lib/portal.mjs'

export const PROVIDER = 'teleagent'

/**
 * 账号在 magpie 里的 key。
 *
 * 存的是**账号目录名**（`v1_public_<userId>`），不是 token：token 会过期、
 * 会被桌面端重新登录替换，复制进 `plugin-auth.json` 只会变旧，还多一处泄漏面。
 * 真正的 token 由 `auth.loader` 的 fetch 在每次请求前现读现解密。
 */
function keyForScope(scope) {
  return `${scope}`
}

/** 从保存的账号 key 里取出 scope */
function scopeOf(auth) {
  const key = typeof auth?.key === 'string' ? auth.key : ''
  if (key.length === 0) return ''
  return key
}

export default async function TeleAgentPlugin(input = {}) {
  const log = (level, message) => {
    try { input?.client?.app?.log?.({ body: { service: 'teleagent', level, message } }) } catch { /* 忽略 */ }
  }
  const verbose = () => {
    const opts = input?.magpie?.options ?? input?.magpie?.option ?? {}
    return opts.verbose === true || opts.debug === true
  }
  const say = (message) => { if (verbose()) log('info', message) }

  /** scope → guard，按账号隔离并发与熔断 */
  const guards = new Map()

  /**
   * 会话级「上游拒收图片」记忆。
   *
   * 老会话每轮都 400、新会话正常，是因为上游按对话粘到了只认 text 的实例上
   * （见 `docs/PROTOCOL.md` 的图片小节）。记住这类会话一段时间，之后直接走
   * 纯文本，不再每轮先失败一次；新会话不受影响。
   */
  const imageFallbacks = new Map()
  const IMAGE_FALLBACK_TTL_MS = 30 * 60 * 1000
  const IMAGE_FALLBACK_LIMIT = 64

  /** 宿主给我们的会话头（`chat.headers` 写的那个），拿不到就返回空串 */
  function sessionOf(init) {
    try {
      return new Headers(init?.headers ?? {}).get('x-teleagent-session') ?? ''
    } catch {
      return ''
    }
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

  function guardFor(scope) {
    const existing = guards.get(scope)
    if (existing) return existing
    const created = createGuard({
      onIdle: () => {
        // 空闲只是不再持有定时器；guard 本身很小，留着无妨
        say(`空闲：${scope}`)
      },
    })
    guards.set(scope, created)
    return created
  }

  /**
   * 读当前账号的可用凭据。
   *
   * 每次请求都读一遍（只 stat + 钥匙串解密，约 10ms），这样「在桌面端重新
   * 登录后不用重启 magpie」成立。
   */
  function readAuth(scope) {
    const diagnosis = diagnoseCredential(undefined, scope ? { scope } : {})
    if (!diagnosis.ok) {
      const error = new Error(`TeleAgent 凭据不可用：${diagnosis.detail}${diagnosis.remedy ? `；${diagnosis.remedy}` : ''}`)
      error.code = diagnosis.state
      // 登录类失败告诉 magpie「这个账号需要重新登录」，它会打标并停止往这里发请求
      if ([
        CredentialState.EXPIRED,
        CredentialState.TOKEN_FILE_MISSING,
        CredentialState.NOT_SIGNED_IN,
        CredentialState.KEYCHAIN_MISSING,
        CredentialState.KEYCHAIN_DENIED,
        CredentialState.DECRYPT_FAILED,
        CredentialState.TOKEN_MALFORMED,
      ].includes(diagnosis.state)) {
        error.signIn = 'expired'
      }
      throw error
    }
    return diagnosis
  }

  return {
    // ------------------------------------------------------------ 供应商与模型
    config: async (cfg) => {
      cfg.provider ??= {}
      // 用 ??= ：不覆盖用户在 magpie 里对 teleagent 的配置
      cfg.provider[PROVIDER] ??= {
        name: 'TeleAgent',
        npm: '@ai-sdk/openai-compatible', // chat completions
        api: TELEAI_BASE_URL,
        models: buildModels(),
      }
      // 默认模型（magpie 会用它给新 agent 一个初始值）
      cfg.provider[PROVIDER].options ??= {}
    },

    // ---------------------------------------------------------------- 登录
    auth: {
      provider: PROVIDER,
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwMDVhY2MiLz48cGF0aCBkPSJNMjAgNDJWMjJsMjQgMjBWMjIiIHN0cm9rZT0iI2ZmZiIgc3Ryb2tlLXdpZHRoPSI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiIGZpbGw9Im5vbmUiLz48L3N2Zz4=',
      maxConcurrency: 2,

      methods: [{
        type: 'api',
        // keyless：不需要用户输入任何东西，点一下就读本机登录态。
        // 需要 key 输入框时 magpie 会拦在 CLI 的 stdin 上，所以这里必须免输入。
        keyless: true,
        label: '读取本机 TeleAgent 登录态',
        placeholder: '本机已登录的账号',
        // getter 在宿主重新读取时更新账号列表；界面可能仍持有序列化后的旧选项，
        // 因此 authorize 也必须在提交时重新解析「自动检测」。
        get prompts() {
          const options = buildScopeOptions()
          const auto = checkAppVersion()
          // 只有在**装在哪都找不到**（版本读不到）时才问安装路径；
          // 找到了但版本太低应照旧提示升级——那不是路径问题，问路径只会误导。
          if (auto.code !== 'app_version_unknown') {
            return [{
              type: 'select',
              key: 'scope',
              message: '选择要接入的 TeleAgent 账号（本机所有已登录账号）',
              options,
            }]
          }
          return [
            {
              type: 'select',
              key: 'appChoice',
              message: `自动检测不到 TeleAgent 桌面端（${auto.error}）。安装位置在哪？`,
              options: [
                { label: '手动指定安装路径（填写 TeleAgent.exe / 安装目录 / resources / app.asar）', value: 'custom' },
                { label: '仍按自动检测继续（需要设置 TELEAGENT_APP_PATH，可能失败）', value: 'auto' },
              ],
            },
            {
              type: 'text',
              key: 'appPath',
              message: 'TeleAgent 安装路径',
              placeholder: '例如 S:\\apps\\llm\\app\\teleagent',
              when: { key: 'appChoice', value: 'custom', op: 'eq' },
            },
            {
              type: 'select',
              key: 'scope',
              message: '选择要接入的 TeleAgent 账号（本机所有已登录账号）',
              // 安装路径还没选定时，账号列表只给一个占位（凭据列表与版本检查无关，
              // 但要等 appPath 选定后才在 authorize 里真正读取）。
              options: auto.error
                ? [{ label: '手动指定了路径后自动检测账号', value: '__current__' }]
                : options,
            },
          ]
        },
        /**
         * 登记一个账号。这里只保存 scope，不保存 token：
         * token 会过期、会被重新登录替换，复制进 plugin-auth.json 只会变旧。
         */
        async authorize(inputs) {
          const chosen = typeof inputs?.appPath === 'string' ? inputs.appPath.trim() : ''
          const appChoice = typeof inputs?.appChoice === 'string' ? inputs.appChoice : ''
          const appPath = appChoice === 'custom' && chosen ? chosen : undefined
          const { error } = appPath ? checkAppVersion({ appPath }) : checkAppVersion()
          if (error) return { type: 'failed', error }

          const selected = typeof inputs?.scope === 'string' ? inputs.scope : ''
          // __none__ 来自旧版的空列表占位项，不能作为真实目录读取。
          const wanted = selected === '__none__' || selected === '__current__' ? '' : selected
          const diagnosis = diagnoseCredential(undefined, wanted ? { scope: wanted } : {})
          if (!diagnosis.ok) {
            return {
              type: 'failed',
              error: `${diagnosis.detail}${diagnosis.remedy ? `（${diagnosis.remedy}）` : ''}`.slice(0, 500),
            }
          }
          return {
            type: 'success',
            key: keyForScope(diagnosis.scope),
            // accountName 用于 magpie 的账号显示（它依次看 accountId / metadata.email / email）；
            // expiresAt / scope 是我们自己的字段，随账号一起保存
            accountId: String(diagnosis.accountId ?? diagnosis.scope),
            metadata: {
              // magpie 依次用 accountId / metadata.email / email 给账号命名；
              // 但 api 方式的保存只留下 key + metadata（accountId 不落盘），
              // 所以把账号名放进 metadata.email，界面上才显示成名字而不是 `API key …2064`。
              email: typeof diagnosis.accountName === 'string' && diagnosis.accountName ? diagnosis.accountName : undefined,
              accountName: diagnosis.accountName ?? null,
              scope: diagnosis.scope,
              // 自定义安装路径随账号保存，后续请求/积分/签到不再依赖环境变量
              ...(appPath ? { appPath } : {}),
              expiresAt: diagnosis.expiresAt ?? null,
              daysLeft: diagnosis.daysLeft ?? null,
            },
          }
        },
      }],

      /** 每个账号的请求：现签 + 现读 token */
      async loader(getAuth) {
        const auth = await getAuth()
        const scope = scopeOf(auth)
        let resolved
        let resolvedVersion
        let resolvedAppPath
        return {
          baseURL: TELEAI_BASE_URL,
          // magpie 会按 @ai-sdk/openai-compatible 的规则发
          // `Authorization: Bearer <apiKey>`；我们把它删掉换成网关 apiKey，
          // 所以这里给一个明确但不是上游凭据的占位值。
          apiKey: `teleagent:${scope || 'default'}`,
          async fetch(fetchInput, init) {
            // 目录外的模型 id 直接 404，**在读凭据之前**就拦下：
            // magpie 允许 agent 传任意 model 字符串，上游对未知 id 会静默回落到
            // 默认模型（实测：请求 chat-flash，回的却是另一个厂商的模型）。
            const asked = modelOfBody(init?.body)
            if (asked && !MODELS.some((m) => m.id === asked)) {
              return new Response(JSON.stringify({
                error: { message: `TeleAgent 没有模型 ${asked}（可用：${MODELS.map((m) => m.id).join(' / ')}）`, type: 'invalid_request_error' },
              }), { status: 404, headers: { 'Content-Type': 'application/json' } })
            }

            // 这段会话之前被上游拒过图：直接走纯文本，不再每轮先失败一次
            const session = sessionOf(init)
            const textOnly = session.length > 0 && imageFallbackFor(session)

            // 内容块：上游只认 text（外加支持视觉的模型上的 image_url）。
            // 图片发给 chat-flagship / chat-lite / chat-nano 会被 400（1210）挡回，
            // PDF / 音频这类附件则哪个模型都不收；而宿主（OpenCode 的附件按钮、
            // Claude Code 经 magpie 网关）并不看模型能力就照发，所以在这里拦。
            // 规则见 lib/content.mjs：当前这轮报清楚的 400，历史里的降级成占位文字。
            const content = normalizeContentBody(init?.body, {
              model: asked,
              vision: visionOf(asked),
              images: textOnly ? 'textOnly' : imageModeOf(input),
            })
            if (content.error) {
              say(`内容块：${content.error.message}`)
              return jsonResponse(400, {
                error: { message: content.error.message, type: 'invalid_request_error' },
              })
            }
            if (content.changed) {
              say(`内容块：${content.images} 张图片归一为 image_url`
                + (content.omitted > 0 ? `，${content.omitted} 个图片/附件改为占位文字（未发上游）` : ''))
              init = { ...init, body: content.body }
            }

            // 思考档位：上游只认 low / high / max，且不接受"关闭思考"。
            // 宿主会按它自己的通用理解写 reasoning_effort（实测 Claude Code 经
            // magpie 网关会写 medium），medium 不在上游的三档里 → 整轮 400：
            //   「该模型始终思考，不支持关闭思考；请使用 low、high 或 max。」
            // 这里是所有请求的必经之路，也是插件能动的最后一处，所以在发出去
            // 之前把档位削成上游认的（规则见 lib/effort.mjs）。
            const effort = normalizeUpstreamBody(init?.body)
            if (effort.changed) {
              say(`思考档位：${effort.from || '<无>'} → ${effort.to ?? '<删除>（上游不接受关闭思考）'}`)
              init = { ...init, body: effort.body }
            }

            const installation = checkAppVersionFor(auth)
            if (installation.error) {
              throw Object.assign(new Error(installation.error), { code: installation.code })
            }

            // 凭据每次现读：在桌面端重新登录后不用重启 magpie
            const diagnosis = readAuth(scope)
            const device = readDeviceMeta()
            const appVersion = installation.version
            if (resolvedVersion !== appVersion || resolvedAppPath !== appPathOf(auth)) {
              const opts = input?.magpie?.options ?? input?.magpie?.option ?? {}
              const appPath = appPathOf(auth)
              resolved = resolveApiKey({
                explicit: typeof opts.apiKey === 'string' ? opts.apiKey : undefined,
                ...(appPath ? { appPath } : {}),
              })
              resolvedVersion = appVersion
              resolvedAppPath = appPath
              say(`loader：scope=${scope || '<default>'} apiKey=${resolved.source}`)
            }
            const signed = createSignedFetch({
              auth: {
                token: diagnosis.token,
                installId: device.installId ?? '',
                deviceId: device.deviceId ?? '',
                appVersion,
              },
              apiKey: resolved.key,
              // 熔断/并发按**账号**隔离：一个账号被封不该拖住另一个
              guard: guardFor(diagnosis.scope),
              log: verbose() ? say : undefined,
            })
            const send = async (nextInit) => {
              try {
                return await signed(fetchInput, nextInit)
              } catch (error) {
                // 熔断/网络问题：交给 magpie 的故障切换（换账号或换模型）
                if (error?.circuitOpen === true) {
                  const secs = Math.max(1, Math.ceil((error.retryAfterMs ?? 60_000) / 1000))
                  return new Response(JSON.stringify({
                    error: { message: `${error.message}（约 ${Math.ceil(secs / 60)} 分钟后自动恢复）`, type: 'upstream_unavailable' },
                  }), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': String(secs) } })
                }
                throw error
              }
            }

            let response = await send(init)

            // 上游把请求接到了只认 text 的实例上（老会话常见）：去掉所有非文本
            // 内容块重试一次，并记住这段会话。只此一次，不会循环重发。
            if (!textOnly && content.images > 0 && await isContentTypeRejection(response)) {
              // 从**已经发出去的那份 body**（思考档位等都已削过）去图重试，
              // 不能回头用原始 body：那会把 medium / 关闭思考之类原样带回去，重试还是 400
              const stripped = normalizeContentBody(init?.body, {
                model: asked,
                vision: visionOf(asked),
                images: 'textOnly',
              })
              if (stripped.changed && !stripped.error) {
                if (session.length > 0) rememberImageFallback(session)
                say(`上游拒收图片：去掉 ${content.images} 张图片/附件后重试一次`
                  + (session.length > 0 ? `（会话 ${session}）` : ''))
                const retry = await send({ ...init, body: stripped.body })
                if (Number(retry?.status ?? 0) < 400) return retry
                say(`去掉图片重试仍失败：${retry?.status ?? '无响应'}`)
                // 重试还是同一个「只认 text」的 400：报第一次的可读错误（和图片有关）
                if (!await isContentTypeRejection(retry)) {
                  // 其它错误（429 / 503 / 401…）：交给宿主，别把状态码和 Retry-After 丢掉
                  return explainFailure(retry, { images: 0 })
                }
              }
            }
            return explainFailure(response, { images: content.images })
          },
        }
      },

      /**
       * 用量只反映 portal 状态：cookie 与模型 JWT 是独立凭据。
       * 所有结果均保留模型登录状态，避免 tab 刷新因积分错误将账号标为过期，
       * 也避免一次成功的积分查询清除模型侧真正的登录失效标记。
       */
      async usage(getAuth) {
        const auth = await getAuth()
        const { error } = checkAppVersionFor(auth)
        if (error) return { signIn: 'kept', error, windows: [] }
        const scope = scopeOf(auth)
        const portal = safePortalAuth(scope)
        if (!portal) {
          return {
            plan: undefined,
            signIn: 'kept',
            error: '积分暂不可用：缺少该账号的积分 cookie，请在 TeleAgent 桌面端切到该账号并打开积分页面',
            windows: [],
          }
        }
        const [points, center] = await Promise.all([
          fetchPoints(portal).catch((e) => ({ ok: false, error: String(e?.message ?? e) })),
          fetchUserCenter(portal).catch(() => ({ ok: false })),
        ])
        if (!points.ok) {
          return { signIn: 'kept', error: points.error ?? '读取积分失败', windows: [] }
        }
        const windows = [{
          // balance：预付钱包式余额，没有 used/limit，不参与「用尽」判断
          name: '积分余额',
          balance: Number(points.balance ?? 0),
          unit: '积分',
          ...(points.expiresAt ? { runsOutAt: points.expiresAt } : {}),
        }]
        return {
          signIn: 'kept',
          plan: center.ok ? (center.planName ?? undefined) : undefined,
          // 顶层 balance 不再给：它和窗口里的 balance 是同一个数，
          // magpie 会把两者都画出来（实测重复显示两遍）
          windows,
        }
      },

      /** 每日签到（幂等；已领返回 done，不重复领取） */
      async checkin(getAuth) {
        const auth = await getAuth()
        const { error } = checkAppVersionFor(auth)
        if (error) return { outcome: 'failed', message: error }

        const scope = scopeOf(auth)
        const portal = safePortalAuth(scope)
        if (!portal) return { outcome: 'failed', message: '读不到积分凭据（cookie）：在 TeleAgent 桌面端登录一次' }
        try {
          // 先读状态：今天已经签过就报 done（不是 failed），**不碰领取接口**
          const before = await fetchDailyStatus(portal)
          if (!before.ok) return { outcome: 'failed', message: before.error ?? '读取签到状态失败' }
          if (before.claimedToday) return { outcome: 'done', message: '今天已经签过了' }
          if (before.visible === false) return { outcome: 'inactive', message: '当前没有签到活动' }

          const r = await claimDaily(portal)
          if (!r.ok) return { outcome: 'failed', message: r.error ?? '签到失败' }
          // 领取接口 2xx 但复查仍是未签：如实报 failed，让 magpie 当天稍后再试
          if (!r.claimed) return { outcome: 'failed', message: '领取接口返回成功，但复查仍显示未签到' }
          return { outcome: 'claimed', credit: Number(r.points ?? 0), message: '签到成功' }
        } catch (error) {
          return { outcome: 'failed', message: String(error?.message ?? error) }
        }
      },
    },

    // ---------------------------------------------------- 每个账号的模型清单
    //
    // 本机每个账号的模型都一样（同一个上游目录），所以从 `MODELS` 里按 id 补回
    // 厂商自己的字段。**`rate` 必须在 models 钩子里重新给一遍**：`config` 钩子里的
    // `rate` 只会用来构建 OpenCode 的 Model（那一层没有 rate 字段），magpie 是
    // 从 models 钩子的返回值上读 `rate` / `free` / `rateWas` 的。
    provider: {
      id: PROVIDER,
      async models(provider) {
        const out = {}
        for (const [id, model] of Object.entries(provider.models)) {
          const known = MODELS.find((m) => m.id === id)
          out[id] = known ? { ...model, rate: known.rate } : model
        }
        return out
      },
    },

    // -------------------------------------------------------------- 请求头
    'chat.headers': async (chatInput, output) => {
      if (chatInput?.model?.providerID !== PROVIDER) return
      const sessionId = typeof chatInput?.sessionID === 'string' ? chatInput.sessionID : ''
      if (!sessionId) return
      // 让上游看到「同一段对话」的会话头稳定（magpie 的 sessionID 在同一段对话里不变）
      const stable = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
      if (!stable) return
      output.headers['x-teleagent-session'] = stable
    },

    // ---------------------------------------------------------------- 工具
    tool: {
      // 工具名不要带 teleagent 前缀：magpie 会拼成 `<插件短名>_<工具名>` 并且用全名去重复
      points: {
        description: '查询本机登录的 TeleAgent 账号积分余额与每日签到状态。只读：不消耗积分、不触发领取、不发任何模型请求。',
        args: {
          type: 'object',
          properties: {},
          required: [],
        },
        async execute() {
          const { error } = checkAppVersion()
          if (error) return { ok: false, error }

          const scope = currentAccountScope()
          const portal = safePortalAuth(scope)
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
        },
      },
    },
  }
}

// ------------------------------------------------------------------ 辅助

/**
 * 登录时的账号选项。
 *
 * 本机可能有多个账号目录（切换过账号），但只有**当前**账号是桌面端真正在用的；
 * 其余可能没有 cookie（积分读不到）。这里把它们都列出来，并标注剩余天数。
 */
function buildScopeOptions() {
  const { error } = checkAppVersion()
  if (error) return [{ label: error, value: '__current__' }]

  const scopes = listCredentialScopes()
  if (scopes.length === 0) {
    return [{ label: '自动检测当前账号（请先在 TeleAgent 桌面端登录）', value: '__current__' }]
  }
  return scopes.map((scope) => {
    const d = diagnoseCredential(undefined, { scope })
    if (!d.ok) {
      return { label: `${scope}（不可用：${REMEDIES[d.state] ? shortRemedy(d.state) : d.detail}）`, value: scope }
    }
    const who = d.accountName ?? d.accountId ?? scope
    const days = typeof d.daysLeft === 'number' ? `，剩余 ${d.daysLeft} 天` : ''
    return { label: `${who}${days}`, value: scope }
  })
}

function shortRemedy(state) {
  const text = REMEDIES[state] ?? ''
  return text.split('：')[0].split('，')[0].slice(0, 24)
}

/** 账号里保存的自定义安装路径（登录向导写入 metadata.appPath） */
function appPathOf(auth) {
  const value = auth?.metadata?.appPath
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** 用账号保存的路径检查桌面端版本；没存过就退回默认的自动发现 */
function checkAppVersionFor(auth) {
  const appPath = appPathOf(auth)
  return appPath ? checkAppVersion({ appPath }) : checkAppVersion()
}

/** 当前账号的 scope（工具调用没有账号上下文时用） */
function currentAccountScope() {
  const d = diagnoseCredential()
  return d.ok ? d.scope : ''
}

/** 读 portal 凭据（永不抛） */
function safePortalAuth(scope) {
  try {
    return readPortalAuth(undefined, scope || undefined)
  } catch {
    return null
  }
}

/**
 * 插件选项 `images`：`drop` 时图片换成文字占位（不发上游）。
 *
 * 上游对图片的支持并不稳定（2026-11-30 那次 chat-pro 也被拒，见 README「图片与附件」），
 * 所以留一个显式的退路：至少让这一轮问下去，而不是卡在 400 上。
 */
function imageModeOf(input) {
  const options = input?.magpie?.options ?? input?.magpie?.option ?? {}
  return options.images === 'drop' ? 'drop' : 'pass'
}

/** 从请求体里取 model（拿不到就返回空串；不解析失败就抛） */
function modelOfBody(body) {
  if (typeof body !== 'string' || body.length === 0) return ''
  try {
    const parsed = JSON.parse(body)
    return typeof parsed?.model === 'string' ? parsed.model : ''
  } catch {
    return ''
  }
}

/**
 * 把上游的「看起来成功但其实说不清」的响应翻译成 magpie 能处理的形状。
 *
 * 处理三类：
 *   - `40105 您的请求疑似攻击请求`：网关 apiKey 没带上（本机桌面端版本不受支持）
 *   - `40109 current user is banned`：账号被封，用 `X-Magpie-Sign-In: kept`
 *     明确告诉 magpie「不要把这个当登录失效去刷别的账号」，同时把原话透传。
 *   - 带图片的 400（`1210` / `messages.content.type 参数非法`）：本地已经按
 *     模型能力拦过一道（见 `lib/content.mjs`），真走到这里说明上游对某个视觉
 *     模型的判定和我们记录的不一样。保留原话，补一句能动手的下一步——裸的
 *     「content.type 参数非法」既没说清原因，也没说该怎么办。
 *
 * 前两个错误**都不是**登录失效，所以都报 `kept`：
 *   - `40105` 是本机桌面端版本不受支持，凭据是好的；
 *   - `40109` 封的是**模型调用通道**，桌面端登录态仍然有效（`magpie quota`
 *     照样能读到积分），报 `expired` 会让 magpie 提示「重新登录」，
 *     而重登解决不了封禁，只是把人往错误的方向带。
 *
 * 真正的凭据过期走 `auth.loader` 抛的 `error.signIn = 'expired'`，不在这条路径上。
 */
async function explainFailure(response, { images = 0 } = {}) {
  const status = Number(response?.status ?? 0)

  if (status === 400 && images > 0) {
    let text = ''
    try {
      text = await response.clone().text()
    } catch {
      return response
    }
    if (!/1210|content\.type|内容类型|multimodal/i.test(text)) return response
    let json = null
    try { json = JSON.parse(text) } catch { /* 不是 JSON 就只用正文 */ }
    const upstream = typeof json?.error?.message === 'string'
      ? json.error.message
      : (typeof json?.message === 'string' ? json.message : text.trim().slice(0, 500))
    return jsonResponse(400, {
      error: {
        message: `上游拒绝了这次带图片的请求（${upstream}）。`
          + 'TeleAgent 的聊天网关目前只接受 text 内容块：可以压缩或换一张图再试；'
          + '也可以给插件设置 `images: "drop"`，让图片退化成文字占位，至少这一轮能继续。',
        type: 'invalid_request_error',
      },
    })
  }

  if (status !== 401 && status !== 403) return response

  let text = ''
  try {
    text = await response.clone().text()
  } catch {
    return response
  }
  const banned = /40109|is banned|封禁|被封/i.test(text)
  const suspicious = /40105|疑似攻击/i.test(text)
  if (!banned && !suspicious) return response

  // Response 的 headers 是不可变的（fetch 回来的），要加 magpie 自己的头
  // 必须重建一个 Response。正文仍然原样（这里是错误体，很小）。
  const headers = new Headers(response.headers)
  // 两个都不是登录失效：保留登录态，让 magpie 不要把账号标成「需要重新登录」。
  headers.set('x-magpie-sign-in', 'kept')
  const body = status === 204 || status === 205 ? null : text
  return new Response(body, { status, statusText: response.statusText, headers })
}

/**
 * 上游「内容块类型不被接受」的那类 400。
 *
 * 不能只看状态码，也不能只看 `1210`：`1210` 也用于思考档位之类的参数错误
 * （见 `lib/effort.mjs`），拿它当「图片被拒」会把会话错误地降级成纯文本。
 * 这里要求正文里出现内容块相关字样，才认为值得去图重试。
 * 只读 `clone()`，不消耗原始响应。
 */
const CONTENT_PART_REJECTION = /messages?\.content\.type|content[- ]?type|内容类型|multimodal|image_url|input_image|video_url/i

async function isContentTypeRejection(response) {
  if (Number(response?.status ?? 0) !== 400) return false
  let text = ''
  try {
    text = await response.clone().text()
  } catch {
    return false
  }
  return CONTENT_PART_REJECTION.test(text)
}

/** 插件自己造的错误响应（统一 shape，host 会读 `error.message`） */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export const _internal = {
  buildModels,
  MODELS,
  TELEAI_BASE_URL,
  TELEAI_ORIGIN,
  explainFailure,
  buildScopeOptions,
  modelOfBody,
  keyForScope,
  scopeOf,
  visionOf,
}
