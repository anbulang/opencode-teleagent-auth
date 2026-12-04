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

/**
 * 内容块自己声明的媒体类型（第一个非空值）。
 *
 * 它和 `imageMediaTypeOf` 的区别是**不挑图片**：`application/pdf` 也要读出来，
 * 否则一个 PDF 块会被当成「没写媒体类型的图片」，按 image/png 发出去。
 */
function declaredMediaTypeOf(part) {
  const source = part.source && typeof part.source === 'object' ? part.source : {}
  const file = part.file && typeof part.file === 'object' ? part.file : {}
  const values = [
    part.media_type, part.mediaType, part.mime_type, part.mimeType,
    source.media_type, source.mediaType, source.mime_type, source.mimeType,
    file.media_type, file.mediaType, file.mime_type, file.mimeType,
  ]
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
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
 * 只认上游确实能处理的两类值：`data:image/...` 与图片的 `http(s)` URL。
 * 关键是**别把不是图片的附件当图片**：`{type:'document', source:{media_type:'application/pdf'}}`
 * 这类块如果被猜成 `image/png` 发上去，当前这轮的本地拦截会失效，历史里还会把
 * PDF 字节当成图片发（上游 400）。
 *
 * 判定顺序：
 *   - 显式声明了非图片媒体类型（PDF、音频……）→ 不是图片；
 *   - 声明的媒体类型是 image/*，或没声明媒体类型但 type 是 image / image_url /
 *     input_image → 是图片；
 *   - `data:image/...` 这类自描述 URL 永远算数；http(s) URL 只按上面的判定收。
 *
 * @returns {string} 可取到的 URL；取不到返回空串
 */
function imageUrlOf(part) {
  if (!part || typeof part !== 'object') return ''
  const type = String(part.type ?? '').toLowerCase()
  const typeIsImage = type === 'image' || type === 'image_url' || type === 'input_image'
  const declared = declaredMediaTypeOf(part)
  const mediaIsImage = /^image\//i.test(declared)
  // 声明了非图片媒体类型（PDF、音频……）就不是图片，`data:image/...` 也不改判
  if (declared.length > 0 && !mediaIsImage) return ''
  // 没声明媒体类型时，`data:image/...` 是自描述的，仍然算图片
  const imageCapable = mediaIsImage || typeIsImage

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
    if (typeof source.data === 'string' && source.data.length > 0 && imageCapable) {
      const media = mediaIsImage ? declared : 'image/png'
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
    ) || (mediaIsImage ? declared : '')
    // 没有图片媒体类型就别猜：只收本身就是 data:image/... 的值
    if (media.length > 0) {
      candidates.push(/^data:/i.test(data) ? data : `data:${media};base64,${data}`)
    } else if (/^data:image\//i.test(data)) {
      candidates.push(data)
    }
  }

  // data:image/... 自描述，永远算；http(s) 只在块自己说是图片时收
  return candidates.find((url) => /^data:image\//i.test(url)
    || (imageCapable && /^https?:\/\//i.test(url))) ?? ''
}

/** 已经是上游要的形状、且没有多余字段（多余字段上游不一定认） */
function isCanonicalImagePart(part, url) {
  if (part.type !== 'image_url') return false
  const image = part.image_url
  if (!image || typeof image !== 'object') return false
  if (image.url !== url) return false
  return Object.keys(part).length === 2 && Object.keys(image).length === 1
}

/** 图片被换成占位文字时，方括号里写的原因 */
function omittedReason(imageMode, model) {
  if (imageMode === 'textOnly') return '上游拒收图片，已自动换成文字'
  if (imageMode === 'drop') return '插件选项 images=drop'
  return `${modelLabel(model)}不支持图片输入`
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
 * @param {{model?:string, vision?:boolean, images?:'pass'|'drop'|'textOnly'}} [options]
 *   `vision` 是该模型是否声明支持图片（见 `lib/models.mjs` 的 `visionOf`）；
 *   `images`：`drop` 只丢图片（插件选项），`textOnly` 把所有非文本内容块都换成
 *   占位文字（上游拒收图片后的自动降级）
 * @returns {{
 *   body: string, changed: boolean, images: number, omitted: number,
 *   error: null | {code:string, message:string, parts?:string[]}
 * }} `error` 非空时**不要发请求**：`body` 是原样，没有改动
 */
export function normalizeContentBody(raw, { model = '', vision = false, images: imageMode = 'pass' } = {}) {
  const textOnly = imageMode === 'textOnly'
  const dropImages = textOnly || imageMode === 'drop'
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
        // 当前这轮 + 模型声明不支持图片 + 没开丢弃：交给下面报错，body 一个字节都不改
        if (!vision && isCurrentTurn && !dropImages) {
          currentImages += 1
          return part
        }
        // 历史里的图片，或选项要求丢弃图片：换成占位文字，别让整段对话被一张图卡死
        if (!vision || dropImages) {
          omitted += 1
          changedHere = true
          return { type: 'text', text: `[图片已省略：${omittedReason(imageMode, model)}]` }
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
        return { type: 'text', text: `[图片已省略：${omittedReason(imageMode, model)}]` }
      }

      // 非图片的杂块（PDF、音频……）：当前这轮报错；textOnly 或历史里降级
      if (isCurrentTurn && !textOnly) {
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
