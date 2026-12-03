/**
 * 内容块（`messages[].content`）的上游适配。
 *
 * ## 为什么需要这一层
 *
 * TeleAgent 聊天网关只接受两种内容块：`text` 和 `image_url`。带上别的类型，
 * 整轮请求会被 400 挡回，上游原话是：
 *
 *   TeleAgent: messages.content.type 参数非法，取值范围 ['text']
 *
 * 图片还是**有条件**的：只有 `chat-pro` / `chat-flash` 的上游实现真的接受图片，
 * 另外三个模型（flagship / lite / nano）只认 text——同一张图发给
 * `chat-flagship` 回 `1210`，发给 `chat-nano` 回 `is not a multimodal model`
 * （实测见 `docs/PROTOCOL.md`）。
 *
 * 而宿主不会替我们挡：OpenCode 的附件按钮不看模型能力，Claude Code 之类经
 * magpie 网关的 agent 也会照发。magpie 插件这一层只能看到 `chat.headers` 与
 * loader 的 `fetch`，所以和思考档位（`lib/effort.mjs`）一样，**在 fetch 里**、
 * 发出去之前处理——这是唯一一处与 agent、宿主版本都无关的位置。
 *
 * ## 做法
 *
 *   1. 全是 text / 没有 content 数组：**原样返回同一个字符串**，不做
 *      parse→stringify 的往返（改键顺序、数字精度会白白让上游缓存失效）；
 *   2. 图片块先归一成上游认的 `{type:'image_url', image_url:{url}}`，兼容
 *      Anthropic `image.source.base64`、Responses `input_image`、裸 `data`
 *      这几种宿主写法；http(s) 与 `data:image/...` 都保留；
 *   3. 当前这轮（最后一条 user 消息）里有发不出去的东西：**本地就报 400**，
 *      不发上游、不消耗积分，错误信息直接说该换成哪个模型；
 *   4. 历史消息里的图片 / 附件（模型不支持、或类型上游不认）：换成文字占位，
 *      让这段对话**还能继续**。否则在 chat-pro 里看过图、切到 chat-flagship
 *      之后，每一轮都会被历史里的那张图卡死；
 *   5. 插件选项 `images: "drop"` 时，当前这轮的图片也换成文字占位——
 *      上游连 chat-pro 都可能拒图（2026-11-30 实测，见 `docs/PROTOCOL.md`），
 *      这时至少能让这一轮问下去，而不是卡在 400 上。
 */

import { MODELS } from './models.mjs'

/** 上游认的内容块类型（`image_url` 也只在支持视觉的模型上可用） */
export const UPSTREAM_PART_TYPES = ['text', 'image_url']

/** 支持图片的模型名（错误信息里直接点名，用户不用去翻文档） */
const VISION_SUGGESTIONS = 'chat-pro（智能）或 chat-flash（极速）'

/** 目录里的模型名；目录外就只报 id，不编名字 */
function modelLabel(modelId) {
  const known = MODELS.find((m) => m.id === modelId)
  return known ? `${known.id}（${known.name}）` : (modelId || '当前模型')
}

/** 从 `'...'` / `{url}` / `{image_url}` 里取 URL */
function urlOf(value) {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object') {
    if (typeof value.url === 'string') return value.url.trim()
    if (typeof value.image_url === 'string') return value.image_url.trim()
  }
  return ''
}

/** 取第一个 image/* 的媒体类型（用来给裸 base64 拼 data URL） */
function imageMediaTypeOf(...values) {
  for (const value of values) {
    if (typeof value === 'string' && /^image\//i.test(value)) return value
  }
  return ''
}

/** 这个内容块的 type 看起来是不是图片（决定错误信息里怎么称呼它） */
function isImagePart(part) {
  return /^image/i.test(String(part?.type ?? ''))
}

/**
 * 从一个非 text 内容块里取出图片 URL。
 *
 * 只认上游确实能处理的两类值：`data:image/...` 与 `http(s)` URL；
 * 其它字符串（比如被误塞进来的纯文本）不当图片，交给「不支持」分支。
 *
 * @returns {string} 可取到的 URL；取不到返回空串
 */
function imageUrlOf(part) {
  if (!part || typeof part !== 'object') return ''
  const candidates = []
  const add = (value) => {
    const url = urlOf(value)
    if (url.length > 0) candidates.push(url)
  }

  // OpenAI chat/completions：{type:'image_url', image_url:{url}}
  // Responses API：{type:'input_image', image_url:'...'}
  add(part.image_url)
  add(part.input_image)
  // 常见简写：{type:'image', image:'data:...'} / {type:'image', url:'...'}
  add(part.image)
  add(part.url)

  // Anthropic：{type:'image', source:{type:'base64', media_type, data}}
  const source = part.source
  if (source && typeof source === 'object') {
    add(source.url)
    add(source.image_url)
    if (typeof source.data === 'string' && source.data.length > 0) {
      const media = imageMediaTypeOf(source.media_type, source.mediaType) || 'image/png'
      candidates.push(`data:${media};base64,${source.data}`)
    }
  }

  // 文件块：{type:'file', mediaType:'image/png', data:'...'}（AI SDK 的 file part）
  const file = part.file && typeof part.file === 'object' ? part.file : part
  const data = typeof file.data === 'string' ? file.data : (typeof file.file_data === 'string' ? file.file_data : '')
  if (data.length > 0) {
    const media = imageMediaTypeOf(
      file.media_type, file.mediaType, file.mime_type, file.mimeType,
      part.media_type, part.mediaType, part.mime_type, part.mimeType,
    )
    // 媒体类型缺失时只信 type 叫 image 的块，不把任意 base64 猜成图片
    if (media.length > 0 || isImagePart(part)) {
      const url = /^data:/i.test(data) ? data : `data:${media || 'image/png'};base64,${data}`
      candidates.push(url)
    }
  }

  return candidates.find((url) => /^data:image\//i.test(url) || /^https?:\/\//i.test(url)) ?? ''
}

/** 已经是上游要的形状、且没有多余字段（多余字段上游不一定认） */
function isCanonicalImagePart(part, url) {
  if (part.type !== 'image_url') return false
  const image = part.image_url
  if (!image || typeof image !== 'object') return false
  if (image.url !== url) return false
  return Object.keys(part).length === 2 && Object.keys(image).length === 1
}

/** 当前这轮的报错：模型不支持图片 */
function noVisionMessage(model, count) {
  return `${modelLabel(model)}不支持图片输入：TeleAgent 上游对这个模型只接受 text 内容块，`
    + `带 ${count} 张图片会被 400 拒绝。请改用 ${VISION_SUGGESTIONS} 重发这条消息。`
    + '本次请求没有发出，未消耗积分。'
}

/** 当前这轮的报错：上游不认的内容类型（PDF、音频……） */
function unsupportedMessage(types) {
  return `TeleAgent 上游只接受文本与图片内容块，这条消息里的 ${types.join('、')} 发不出去。`
    + '请移除这些附件后重发。本次请求没有发出，未消耗积分。'
}

/** 当前这轮的报错：图片块形状认不出来 */
function unreadableMessage(types) {
  return `无法识别图片内容块（type=${types.join('、')}）：`
    + '上游只认 image_url（data:image/...;base64,... 或图片 URL）。'
    + '请重新附加图片后重发。本次请求没有发出，未消耗积分。'
}

/**
 * 归一化并检查一个请求体的内容块。
 *
 * @param {string} raw 原始请求体（JSON 文本）
 * @param {{model?:string, vision?:boolean, images?:'pass'|'drop'}} [options]
 *   `vision` 是该模型是否声明支持图片（见 `lib/models.mjs` 的 `visionOf`）；
 *   `images` 是插件选项：`drop` 时当前这轮的图片也换成占位文字（不发图）
 * @returns {{
 *   body: string, changed: boolean, images: number, omitted: number,
 *   error: null | {code:string, message:string, parts?:string[]}
 * }} `error` 非空时**不要发请求**：`body` 是原样，没有改动
 */
export function normalizeContentBody(raw, { model = '', vision = false, images: imageMode = 'pass' } = {}) {
  const dropImages = imageMode === 'drop'
  const text = typeof raw === 'string' ? raw : ''
  const untouched = { body: text, changed: false, images: 0, omitted: 0, error: null }
  if (text.length === 0) return untouched

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    // 不是 JSON 就别猜：原样放行，让上游自己说
    return untouched
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return untouched
  const messages = Array.isArray(parsed.messages) ? parsed.messages : null
  if (!messages || messages.length === 0) return untouched

  // 「当前这轮」= 最后一条 user 消息。更早的图片/附件属于历史，可以降级。
  let lastUser = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') lastUser = i
  }

  let images = 0
  let omitted = 0
  let touched = false
  let currentImages = 0
  const currentUnsupported = new Set()
  const currentUnreadable = new Set()

  const rewritten = messages.map((message, index) => {
    if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message
    const isCurrentTurn = index === lastUser
    let changedHere = false

    const content = message.content.map((part) => {
      if (part === null || typeof part !== 'object' || part.type === 'text') return part

      const url = imageUrlOf(part)
      if (url.length > 0) {
        images += 1
        // 当前这轮 + 模型声明不支持图片 + 没开 drop：交给下面报错，body 一个字节都不改
        if (!vision && isCurrentTurn && !dropImages) {
          currentImages += 1
          return part
        }
        // 历史里的图片，或选项要求丢弃图片：换成占位文字，别让整段对话被一张图卡死
        if (!vision || dropImages) {
          omitted += 1
          changedHere = true
          const why = dropImages ? '插件选项 images=drop' : `${modelLabel(model)}不支持图片输入`
          return { type: 'text', text: `[图片已省略：${why}]` }
        }
        // 声明支持图片：归一成上游认的 image_url
        if (isCanonicalImagePart(part, url)) return part
        changedHere = true
        return { type: 'image_url', image_url: { url } }
      }

      // 图片块但认不出 URL：当前这轮报错（历史/丢弃模式下换成占位文字）
      if (isImagePart(part)) {
        if (isCurrentTurn && !dropImages) {
          currentUnreadable.add(String(part.type ?? 'unknown'))
          return part
        }
        omitted += 1
        changedHere = true
        const why = dropImages ? '插件选项 images=drop' : `${modelLabel(model)}不支持图片输入`
        return { type: 'text', text: `[图片已省略：${why}]` }
      }

      // 非图片的杂块（PDF、音频……）：当前这轮报错，历史里降级
      if (isCurrentTurn) {
        currentUnsupported.add(String(part.type ?? 'unknown'))
        return part
      }
      omitted += 1
      changedHere = true
      return { type: 'text', text: '[附件已省略：TeleAgent 上游只接受文本与图片]' }
    })

    if (!changedHere) return message
    touched = true
    return { ...message, content }
  })

  if (currentImages > 0 && !vision) {
    return { ...untouched, images, omitted, error: { code: 'model_no_vision', message: noVisionMessage(model, currentImages) } }
  }
  if (currentUnsupported.size > 0) {
    const parts = [...currentUnsupported]
    return { ...untouched, images, omitted, error: { code: 'unsupported_content', parts, message: unsupportedMessage(parts) } }
  }
  if (currentUnreadable.size > 0) {
    const parts = [...currentUnreadable]
    return { ...untouched, images, omitted, error: { code: 'unreadable_content', parts, message: unreadableMessage(parts) } }
  }
  if (!touched) return { ...untouched, images, omitted }

  parsed.messages = rewritten
  return { body: JSON.stringify(parsed), changed: true, images, omitted, error: null }
}
