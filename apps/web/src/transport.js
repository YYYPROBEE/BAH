/**
 * 传输层：一条 SSE 下行 + 四条 POST 上行（`docs/web-frontend.md` §7）。
 *
 * 设计上刻意"薄"：解析、重连、错误横幅之外什么都不做。
 * 好处是 `main.js` 里没有 `fetch` 调用——测试可以整体替换 `transport`，
 * 不需要起真实服务（T-WEB-008 的"独立运行"就是这样验的）。
 */

import { readAuthMode } from './auth.js'

/**
 * 从页面读取服务端注入的访问 token。
 *
 * 服务端每个进程生成/读取一个 token 并写进 index.html 的 meta；
 * 跨源页面读不到这个响应体，所以它同时充当最小 CSRF 边界。
 *
 * @returns {string} 没有 meta 时返回空串（测试装置与桌面壳可注入自己的 api）
 */
function readWebToken() {
  if (typeof document === 'undefined') return ''
  const meta = document.querySelector('meta[name="bah-web-token"]')
  return meta?.getAttribute('content') ?? ''
}

/**
 * 读 `retry-after` 响应头（秒数或 HTTP 日期）。
 *
 * 无效 / 负数一律返回 `undefined`：宁可让界面说"稍后再试"，也不编一个倒计时。
 *
 * @param {Response} response
 * @returns {number | undefined}
 */
function retryAfterOf(response) {
  const header = response.headers?.get?.('retry-after')
  if (header === null || header === undefined || header.trim() === '') return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds)
  const at = Date.parse(header)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

/** 从 cookie 读 CSRF 令牌（W09 double-submit）；读不到返回空串。 */
function readCookie(name) {
  if (typeof document === 'undefined') return ''
  for (const part of String(document.cookie ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== name) continue
    const raw = part.slice(index + 1).trim()
    // BAH-041：畸形百分号编码（`%E0%A4%A`）会让 decodeURIComponent 同步抛错，
    // 整个页面在读取阶段就挂掉——解不开就按"没有令牌"处理（服务端 403 兜底）。
    try {
      return decodeURIComponent(raw)
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * HTTP 客户端。
 *
 * @param {{ base?: string, token?: string }} [options]
 */
export function createHttpApi(options = {}) {
  const base = options.base ?? ''
  const token = options.token ?? readWebToken()
  const csrfToken = options.csrfToken ?? readCookie('bah_csrf')

  /** 发一个 JSON 请求；非 2xx 不抛，返回结构化结果（界面按 `code` 决定文案）。 */
  async function request(method, path, body) {
    const init = { method, headers: {} }
    if (token !== '') init.headers.authorization = `Bearer ${token}`
    if (method !== 'GET' && csrfToken !== '') init.headers['x-bah-csrf'] = csrfToken
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let response
    try {
      response = await fetch(`${base}${path}`, init)
    } catch (error) {
      return { ok: false, status: 0, code: 'network-error', reason: String(error) }
    }

    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }

    if (!response.ok) {
      const code = data?.error?.code ?? `http-${response.status}`
      const reason = data?.error?.reason ?? `请求失败（${response.status}）`
      // 会话失效（401）不是"某一次操作失败"：交给登录门统一收敛（password 模式才有监听者；
      // static 模式下没人听，等于什么都不发生——保持改动前行为）。
      if (response.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('bah:unauthorized'))
      }
      // 429 的 `retry-after` 是服务端权威等待时长：透出来，界面就不必白等 60 秒。
      // 只做纯增量字段，不影响既有的 `{ ok, status, code, reason }` 并行线语义。
      const retryAfterSeconds = retryAfterOf(response)
      return {
        ok: false,
        status: response.status,
        code,
        reason,
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      }
    }
    return { ok: true, status: response.status, data }
  }

  return {
    session: () => request('GET', '/api/session'),
    health: () => request('GET', '/api/health'),
    // 历史会话（只读，2026-11-02）：列表与单会话回放。两条都是 GET，
    // 不过 CSRF 闸；凭证与其余 API 同一份（`readWebToken`），不另开一套。
    sessions: (limit) => {
      const search = new URLSearchParams()
      if (limit !== undefined) search.set('limit', String(limit))
      const query = search.toString()
      return request('GET', `/api/sessions${query === '' ? '' : `?${query}`}`)
    },
    sessionTranscript: (sessionId) =>
      request('GET', `/api/sessions/${encodeURIComponent(String(sessionId))}`),
    turn: (text) => request('POST', '/api/turn', { text }),
    // 答后追问建议（模型生成；本地 provider / 超时返回空数组，前端回退规则）
    suggest: (input) => request('POST', '/api/suggest', input),
    interrupt: (reason) => request('POST', '/api/interrupt', { reason }),
    decide: (ticketId, decision, reason, confirmText) =>
      request('POST', `/api/approval/${encodeURIComponent(ticketId)}`, {
        decision,
        ...(reason === undefined ? {} : { reason }),
        // 打字确认（删除/撤销类操作）：服务端校验，缺省不带就过不了
        ...(confirmText === undefined ? {} : { confirmText }),
      }),
    verify: (ticketId) => request('POST', `/api/verify/${encodeURIComponent(ticketId)}`),
    // 观测面板（03）：GET 只读，不参与 CSRF；`?format=chrome` 留给 CLI/curl，UI 不用。
    metrics: () => request('GET', '/api/metrics'),
    trace: (query = {}) => {
      const search = new URLSearchParams({ limit: String(query.limit ?? 2000) })
      if (query.format !== undefined) search.set('format', String(query.format))
      return request('GET', `/api/trace?${search.toString()}`)
    },
  }
}

/**
 * 会话控制端点（04 单）：人工接管 / 交回 / "回到上一步"分叉。
 *
 * 为什么放在 transport.js 而不是移动壳里自造 fetch：token 与 CSRF 的读取面只许有一处
 * （门禁 `verify-mobile-shell` 的 I5/I10）——两份实现迟早会在安全头上漂。
 *
 * @param {{ base?: string, token?: string, csrfToken?: string }} [options]
 */
export function createSessionControlClient(options = {}) {
  const base = options.base ?? ''
  const token = options.token ?? readWebToken()
  const csrfToken = options.csrfToken ?? readCookie('bah_csrf')

  async function send(method, path, body) {
    const headers = { authorization: `Bearer ${token}` }
    if (method !== 'GET') headers['x-bah-csrf'] = csrfToken
    const init = { method, headers }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let response
    try {
      response = await fetch(`${base}${path}`, init)
    } catch (error) {
      return { ok: false, status: 0, code: 'network-error', reason: String(error) }
    }

    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }
    if (!response.ok) {
      const code = data?.error?.code ?? `http-${response.status}`
      const reason = data?.error?.reason ?? `请求失败（${response.status}）`
      // 与 `createHttpApi` 同一条纪律：401 是**会话失效**，不是"这一次转人工失败"。
      // 桌面壳的「转人工」也走这里；不派发事件的话，password 模式下只会弹一个 toast，
      // 用户永远回不到登录卡片（其余 API 都派发，只有这条漏掉）。
      if (response.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('bah:unauthorized'))
      }
      return { ok: false, status: response.status, code, reason }
    }
    return { ok: true, status: response.status, data }
  }

  return {
    handoffStatus: () => send('GET', '/api/handoff'),
    handoff: (reason) => send('POST', '/api/handoff', reason === undefined ? {} : { reason }),
    // 不提供 resume：交回是坐席凭证的端点，移动壳（不配 BAH_OPERATOR_TOKEN）调它只会 404。
    // 坐席工作台用的是 apps/web/src/seat/api.js 里的那份（同一路径，但走坐席凭证）。
    fork: (turn) => send('POST', '/api/session/fork', { turn }),
  }
}

/**
 * 连 SSE（`docs/web-frontend.md` §8）。
 *
 * 续订点必须跟着**已归约的最大 seq** 走：`EventSource` 自带重连，但重连 URL 不会更新，
 * 于是每次断线都会回到 `since=0`。这里改为手动重连——关掉旧连接、按 1s 退避重开，
 * URL 里的 `since` 用本端推进后的 `maxSeq`（服务端仍发全量快照，快照帧带 `maxSeq`）。
 *
 * `base` 与 `createHttpApi` 对齐：桌面壳 / 跨源静态站下 REST 与 SSE 必须指向同一个源。
 *
 * `EventSource` 不能自定义请求头：BAH-005 起改为**一次性 SSE 票据**
 * （`POST /api/events/ticket` 用 Bearer 请求头换票，`?ticket=` 只带 30s 一次性值），
 * 长期凭证不再出现在任何请求 URL 里。
 *
 * @param {{
 *   base?: string,
 *   since?: number,
 *   token?: string,
 *   retryDelayMs?: number,
 *   maxRetries?: number,
 *   onFrame: (frame: unknown) => void,
 *   onHeartbeat?: () => void,
 *   onFault?: (fault: { code: string, reason: string }) => void,
 *   onStatus?: (status: 'online'|'offline') => void,
 * }} options
 */
export function connectEvents(options) {
  const base = options.base ?? ''
  const token = options.token ?? readWebToken()
  const retryDelayMs = options.retryDelayMs ?? 1000
  const maxRetries = options.maxRetries ?? 10

  /** 已收到帧里的最大 seq（续订点）。 */
  let maxSeq = options.since ?? 0
  let attempts = 0
  let source = null
  let timer = null
  let closed = false
  let probing = false

  /** 推进一步续订点（`snapshot` 带 `maxSeq`，其余帧带 `seq`）。 */
  const remember = (frame) => {
    const seq = typeof frame?.maxSeq === 'number' ? frame.maxSeq : frame?.seq
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > maxSeq) maxSeq = seq
  }

  const handleFrame = (event) => {
    try {
      const frame = JSON.parse(event.data)
      remember(frame)
      options.onFrame(frame)
    } catch {
      // 一帧坏掉不能打断整个流：丢掉这一帧，连接继续
    }
  }

  const handleFault = (event) => {
    try {
      options.onFault?.(JSON.parse(event.data))
    } catch {
      options.onFault?.({ code: 'fault-unparsable', reason: String(event.data) })
    }
  }

  const handleOpen = () => {
    attempts = 0
    options.onStatus?.('online')
  }

  /**
   * 服务端心跳（`event: heartbeat`）。
   *
   * 它存在的原因很具体：SSE 的注释行（`: ping`）不会派发给 EventSource，
   * 浏览器在"TCP 已被黑洞、但连接尚未报错"时也永远不触发 `error`。
   * 把心跳做成命名事件，宿主才能用"多久没收到"判死连接。
   */
  const handleHeartbeat = () => {
    options.onHeartbeat?.()
  }

  const handleError = () => {
    options.onStatus?.('offline')
    // password 模式下会话失效时 SSE 连接会收到 401；`EventSource` 拿不到状态码，
    // 默认行为是每几秒自动重连（重连风暴）。用一次 `/api/auth/me` 探测：失效就显式
    // 交回登录门（不再重连）；其余情况照常退避重连——这就是 TA-31 的"丢弃当前 SSE 连接"。
    if (
      !probing &&
      typeof fetch === 'function' &&
      typeof window !== 'undefined' &&
      readAuthMode() === 'password'
    ) {
      probing = true
      detach()
      void fetch('/api/auth/me', { credentials: 'same-origin' })
        .then((response) => {
          if (response.status === 401) {
            closed = true
            window.dispatchEvent(new CustomEvent('bah:unauthorized'))
          }
        })
        .catch(() => undefined)
        .finally(() => {
          probing = false
          if (!closed) scheduleReconnect()
        })
      return
    }
    scheduleReconnect()
  }

  /** 关掉当前连接并摘掉全部监听（不复用：旧连接的事件不能再进来）。 */
  function detach() {
    if (source === null) return
    source.removeEventListener('frame', handleFrame)
    source.removeEventListener('heartbeat', handleHeartbeat)
    source.removeEventListener('fault', handleFault)
    source.removeEventListener('open', handleOpen)
    source.removeEventListener('error', handleError)
    source.close()
    source = null
  }

  /** 退避重连：1s 一次，最多 `maxRetries` 次（放弃后状态停在"已断开"）。 */
  function scheduleReconnect() {
    if (closed || timer !== null) return
    if (attempts >= maxRetries) return
    attempts += 1
    detach()
    timer = setTimeout(() => {
      timer = null
      open()
    }, retryDelayMs)
  }

  function open() {
    if (closed) return
    // BAH-2026-11-29-005 / K-07：长期 Bearer **绝不进 URL**。
    // static 模式先用请求头里的 Bearer 换一次性 SSE 票据，再用 `?ticket=` 建连；
    // password 模式（无 token）走同源会话 cookie，无需票据。
    if (token === '') {
      openWithQuery('')
      return
    }
    void issueSseTicket()
      .then((ticket) => {
        if (closed) return
        openWithQuery(`&ticket=${encodeURIComponent(ticket)}`)
      })
      .catch(() => {
        // 换票失败按连接失败处理：走同一套退避重连，不静默卡死
        scheduleReconnect()
      })
  }

  /** 换一张一次性 SSE 票据（30s 有效、核销即毁）。 */
  async function issueSseTicket() {
    const response = await fetch(`${base}/api/events/ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw new Error(`sse-ticket-failed:${String(response.status)}`)
    const data = await response.json()
    if (typeof data?.ticket !== 'string' || data.ticket === '') throw new Error('sse-ticket-empty')
    return data.ticket
  }

  function openWithQuery(query) {
    if (closed) return
    const next = new EventSource(`${base}/api/events?since=${String(maxSeq)}${query}`)
    source = next
    next.addEventListener('frame', handleFrame)
    next.addEventListener('heartbeat', handleHeartbeat)
    next.addEventListener('fault', handleFault)
    next.addEventListener('open', handleOpen)
    next.addEventListener('error', handleError)
  }

  open()

  return {
    close() {
      closed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      detach()
    },
  }
}
