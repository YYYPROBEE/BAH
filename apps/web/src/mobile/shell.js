/**
 * 移动壳装配根。
 *
 * 与桌面 `main.js` 是**平行组装**：共享 `transport.js` / `store.js` / `dom.js` 与
 * `views/` 里的纯渲染件，但"帧 → 交互面"的映射是移动端自己的（00 D1 双壳）。
 * **禁止 import main.js**——那是桌面的装配根，含桌面控制器与标签页逻辑，
 * 引它进来就等于把响应式单壳从后门放回来了。
 *
 * 三条本模块独有的职责：
 * 1. **能力位读取的唯一落点**（`loadCapabilities`）：其他模块只收注入，不各自去问 `/api/session`；
 * 2. **SSE 重连调度**：`connectEvents` 只负责一条连接的生命周期，指数退避与"回前台立即重连"
 *    在这里。刻意**不改共享层**——`transport.js` 正被并行「可观测性」线重写，
 *    改它就得替别人 `git add`（00 §10 明令禁止）；这里只 import 它的工厂，不是第二份实现。
 * 3. **delta 重放过滤**：`DeltaFrame` 没有 `seq`（只有 `kind/at/text/deltaId`），store 对它是
 *    `streamText += text` 的**累加**语义而非键控替换 ⇒ 重连补发的 delta 会把文本重复一遍。
 *    当前服务端下发 `deltaId`，幂等判定在 store（按 ID 去重）；只有旧宿主（无 `deltaId`）
 *    才退回按 `at` 单调过滤（见 `onFrame`）。
 */

import { clear, el, icon } from '../dom.js'
import { createStore, sameFrameContent, viewKey } from '../store.js'
import { bootstrapPasswordGate, readAuthMode } from '../auth.js'
import { applyFontScale, createFeedbackStore, createPrefs, feedbackKeyOf, isLargeFont, PREF_KEYS } from '../prefs.js'
import { scrollToBottom } from '../scroll.js'
import { createSpeaker } from '../speech.js'
import { createDialog } from '../views/dialog.js'
import {
  answerFooterModel,
  renderAnswerFooter,
  renderAssistPanel,
  renderQuickActions,
  renderSafetyBanner,
} from '../views/assist.js'
import { createSessionControls } from './session-controls.js'
import { connectEvents, createHttpApi } from '../transport.js'
import { renderDraft, renderEmptyState, renderFrame } from '../views/conversation.js'
import { renderRiskQuestionnaire } from '../views/risk-form.js'
import { renderTool } from '../views/tool-card.js'
import { createApprovalSheet } from './approval-sheet.js'
import { createAuditGroup } from './audit-group.js'
import { createChoiceCard } from './choice-card.js'
import { createComposer } from './composer.js'
import { createEffectsList } from './effects-list.js'
import { createLayout } from './layout.js'
import { createHistorySheet } from './history-sheet.js'
import { createPlanSteps } from './plan-steps.js'

/**
 * 移动端显式复用的渲染件（`conversation.js` 的 switch 之外，或需要移动端专属包装）。
 *
 * 为什么用表而不是三元表达式：新增帧时这里会提醒你确认"移动端到底用哪个渲染件"，
 * 而不是默默掉进 `renderFrame` 的默认分支（那会渲染成"未知帧"）。
 */
const SHARED_RENDERERS = new Map([
  // 风险问卷卡与桌面壳共用同一张卡：两端口径必须逐字一致，
  // 否则"用户在手机上答的题"与"审批卡回显的题"可能对不上。
  ['risk-questionnaire', renderRiskQuestionnaire],
])

/** 按帧取渲染件（未登记的一律走 `renderFrame`，并把反馈依赖原样传下去）。 */
function rendererOf(frame, deps) {
  const shared = SHARED_RENDERERS.get(frame.kind)
  return shared ?? ((item) => renderFrame(item, deps))
}

/**
 * 快捷短语默认文案（D10 第 5 条：chips 是演示主入口）。
 *
 * 四颗一对一对应 03 单的四类意图，对外说明现场一键复现；文案里**不含**真实账号与户名。
 * 视图层零硬编码：composer 只认注入进来的这份配置（TC-MOB-19）。
 */
export const DEFAULT_QUICK_PHRASES = Object.freeze({
  items: Object.freeze([
    Object.freeze({ text: '上次那笔转账再来一次', intent: '模糊复现' }),
    Object.freeze({ text: '转 500 给他', intent: '省略槽位' }),
    Object.freeze({ text: '我下个月 8 号我爱人生日', intent: '隐含意图' }),
    Object.freeze({ text: '查一下那个理财', intent: '歧义消解' }),
  ]),
})

/** 重连缺省值表（可调，不散落字面量）。 */
export const RECONNECT_DEFAULTS = Object.freeze({  baseMs: 1000,
  maxMs: 30_000,
  /** ±20% 抖动：多个标签页同时断线时不要齐刷刷同一毫秒打回来。 */
  jitter: 0.2,
  /** 连续这么多次重连都没收到新帧 ⇒ 退避封顶 + 明确告诉用户"连接不稳定"。 */
  emptyLimit: 3,
})

/**
 * 429 缺省封锁秒数。
 *
 * BAH-047：`transport.js` 的 `request()` **已透出** `retryAfterSeconds`（429 的 `retry-after`），
 * 移动壳优先用它；本缺省值只在服务端没给可信秒数时兜底。
 */
export const RATE_LIMIT_FALLBACK_SECONDS = 60

/**
 * 指数退避 + 抖动（纯函数，可确定性测试）。
 *
 * @param {number} attempt 第几次重连（0 起）
 * @param {{ baseMs?: number, maxMs?: number, jitter?: number }} [config]
 * @param {() => number} [random] 缺省 `Math.random`；测试注入固定值
 */
export function backoffDelayMs(attempt, config = RECONNECT_DEFAULTS, random = Math.random) {
  const baseMs = config.baseMs ?? RECONNECT_DEFAULTS.baseMs
  const maxMs = config.maxMs ?? RECONNECT_DEFAULTS.maxMs
  const jitter = config.jitter ?? RECONNECT_DEFAULTS.jitter
  const step = Math.max(0, Math.floor(Number(attempt) || 0))
  // 2^step 在 step 很大时会溢出成 Infinity：先用 min 夹住再乘抖动，别指望 Math.min 兜住 NaN
  const capped = Math.min(maxMs, baseMs * 2 ** Math.min(step, 20))
  const spread = capped * jitter * (random() * 2 - 1)
  return Math.max(0, Math.round(capped + spread))
}

/**
 * 把 `transport.js` 的结构化结果翻成前端错误对象 `{ ok, code, message, retryAfterSeconds? }`（§3.0）。
 *
 * WHY 要有这一层：composer 与 approval-sheet 都不该认 HTTP 状态码——认状态码就是在前端
 * 复刻一份服务端的错误分类，两边迟早漂。码名用 kebab-case（`turn-conflict-handoff` /
 * `turn-rate-limited`），与 00 §4 的错误码规矩同源。
 */
export function uiErrorOf(result) {
  if (result?.ok === true) {
    // 202 的 `accepted` 必须透传：接管期消息只落账不驱动模型，composer 要靠它说真话（P1-2）
    const accepted = result?.data?.accepted
    return typeof accepted === 'string'
      ? { ok: true, code: 'ok', message: '', accepted }
      : { ok: true, code: 'ok', message: '' }
  }
  const status = Number(result?.status ?? 0)
  const raw = String(result?.code ?? (status === 0 ? 'network-error' : `http-${String(status)}`))
  // 网络层异常不能直出 `TypeError: Failed to fetch`：银行界面里把 JS 异常名甩给用户，
  // 既不解决问题，也会让人误以为是自己点错了。
  const message =
    status === 0 ? '网络不通，请检查信号后重试。' : String(result?.reason ?? raw)
  if (status === 429 || raw === 'turn-rate-limited') {
    const retryAfter = Number(result?.retryAfterSeconds ?? RATE_LIMIT_FALLBACK_SECONDS)
    return { ok: false, code: 'turn-rate-limited', message, retryAfterSeconds: retryAfter }
  }
  if (status === 409 || raw === 'handoff-active') {
    return { ok: false, code: 'turn-conflict-handoff', message }
  }
  return { ok: false, code: raw, message }
}

/**
 * 帧分发（00 D7：帧是投影层契约，可以自由扩展）。
 *
 * 前端 JS 没有 `assertNever` 的编译期（`verify-assert-never` 只扫 .ts），而 D7 又允许
 * 后端先行加帧 ⇒ `default` 必须是**运行时兜底**（渲染一张可见的"未知帧"卡）而不是穷尽断言。
 * 这是 00 §4「switch 以 assertNever 收尾」在前端 JS 的等价物：显式 default + 兜底可，
 * 静默丢帧才是这里最坏的失败模式（B 类探针点名过它）。
 *
 * @param {Record<string, any>} frame
 * @param {{ feed: any, planSteps: any, approvalSheet: any, choiceCard: any, effectsList: any, store: any }} ctx
 */
export function dispatchFrame(frame, ctx) {
  switch (frame.kind) {
    case 'turn':
    case 'notice':
      return ctx.feed.append(frame)
    case 'message': {
      const node = ctx.feed.append(frame)
      if (node !== undefined && frame.role === 'assistant' && Array.isArray(frame.toolCalls)) {
        ctx.feed.moveToolsAfter?.(node, frame.toolCalls.map((call) => call.callId))
      }
      return node
    }
    case 'delta':
      // 显式 no-op：delta 是 ephemeral 帧，由 store 累加成 `streamText`，呈现走 `feed.setDraft()`。
      // 落到 default 会被渲染成"未知帧"，把正常的流式增量误报成异常。
      return undefined
    case 'tool':
      // 有对应步骤就挂在步骤里（复用桌面 renderTool），没有就进会话流——
      // 绿级只读工具常常不产生 DAG，只走 planSteps 会让它彻底不可。
      return ctx.planSteps.hasNode(frame.callId)
        ? ctx.planSteps.attachTool(frame)
        : ctx.feed.append(frame)
    case 'dag':
      return ctx.planSteps.render(frame)
    case 'approval':
      return ctx.approvalSheet.offer(frame)
    case 'approval-closed':
      return ctx.approvalSheet.closeByServer(frame)
    case 'audit':
      // 审计帧统一收进「过程记录」模块（feed-audit 槽位），不在会话流里逐条铺开。
      return undefined
    case 'snapshot':
      return ctx.store.apply(frame)
    case 'choice':
      return ctx.choiceCard.show(frame)
    case 'goal':
      return ctx.planSteps.setGoal(frame)
    case 'todo':
      return ctx.planSteps.setTodos(frame)
    case 'effects':
      return ctx.effectsList.append(frame)
    case 'handoff':
      // 接管状态帧（`HandoffFrame`）：**不进会话流**（落进 default 会渲染成"未知帧：handoff"）。
      // 横幅由 `onFrame` 的实时帧与启动的 `GET /api/handoff` 负责，快照重放不逐帧改横幅。
      return undefined
    case 'handoff-warn':
      // 等待超时提醒（`HandoffWarnFrame`）：同样不进会话流；实时到达时由 `onFrame` 提示。
      return undefined
    case 'plan-card':
      // G7：计划卡进会话流（与桌面同源，四块信息按移动端重排）
      return ctx.feed.append(frame)
    default:
      return ctx.feed.appendUnknown(frame)
  }
}

/** 会话流：按视图键替换（复用 store 的 `viewKey`），一轮 pass 结束后剪掉没被触到的节点。 */
function createFeed(container, deps = {}) {
  const rendered = new Map()
  let touched = new Set()

  function upsert(frame, factory) {
    const key = viewKey(frame)
    touched.add(key)
    const entry = rendered.get(key)
    if (entry === undefined) {
      const node = factory(frame)
      rendered.set(key, { node, frame })
      container.append(node)
      return node
    }
    if (entry.frame !== frame) {
      const node = factory(frame)
      entry.node.replaceWith(node)
      rendered.set(key, { node, frame })
      return node
    }
    return entry.node
  }

  return {
    begin() {
      touched = new Set()
    },
    append(frame) {
      // audit 帧不在 conversation.js 的 switch 里（它会渲染成"未知帧"），走 audit.js 的渲染件；
      // 其余帧按 `SHARED_RENDERERS` 取（风险问卷卡与桌面壳共用同一张卡）。
      return upsert(frame, rendererOf(frame, deps))
    },
    /** 把工具卡挪到发起它的助手消息之后（如果工具卡在会话流而不是步骤里）。 */
    moveToolsAfter(anchor, callIds) {
      let cursor = anchor
      for (const callId of callIds ?? []) {
        const tool = [...container.querySelectorAll('[data-call-id]')].find(
          (node) => node.dataset.callId === String(callId) && node.parentElement === container,
        )
        if (tool === undefined) continue
        container.insertBefore(tool, cursor.nextSibling)
        cursor = tool
      }
    },
    appendUnknown(frame) {
      return upsert(frame, (item) =>
        el('div', {
          class: 'frame-unknown',
          dataset: { role: 'unknown-frame', kind: String(item.kind) },
          text: `未知帧：${String(item.kind)}`,
        }),
      )
    },
    end() {
      for (const [key, entry] of rendered) {
        if (touched.has(key)) continue
        entry.node.remove()
        rendered.delete(key)
      }
      touched = new Set()
    },
    /** 流式草稿（`delta` 累积；权威消息到达即被 store 清空）。 */
    setDraft(text) {
      const existing = container.querySelector('[data-draft="true"]')
      if (text.length === 0) {
        existing?.remove()
        return null
      }
      if (existing === null) {
        const node = renderDraft(text)
        container.append(node)
        return node
      }
      const body = existing.querySelector('.bubble__text')
      if (body !== null) body.textContent = text
      return existing
    },
    setEmpty(visible) {
      const existing = container.querySelector('.conversation__empty')
      if (!visible) {
        existing?.remove()
        return
      }
      if (existing === null) container.append(renderEmptyState())
    },
    /** 已渲染的会话条目数（**不含**空态卡自己：拿容器子节点数判空会把自己数进去）。 */
    get size() {
      return rendered.size
    },
    node: container,
    dispose() {
      rendered.clear()
      clear(container)
    },
  }
}

/**
 * 造移动壳。
 *
 * @param {object} deps
 * @param {HTMLElement} deps.root m.html 的 `#app.m-shell`
 * @param {Window} [deps.win] 测试注入（matchMedia / visualViewport 桩）
 * @param {Document} [deps.doc]
 * @param {Record<string, any>} [deps.capabilities] 能力位夹具（**仅测试传**；生产走 loadCapabilities）
 * @param {ReturnType<typeof createHttpApi>} [deps.api] 测试注入
 * @param {typeof connectEvents} [deps.connect] 测试注入假 connectEvents
 * @param {{ items: ReadonlyArray<{text: string, intent?: string}> }} [deps.phrases] chips 配置
 * @param {{ storage?: Storage }} [deps.imeDeps]
 * @param {{ clock?: () => number, random?: () => number, reconnect?: object, reducedMotion?: boolean }} [deps.tuning]
 * @returns {{ start(): Promise<void>, stop(): void, dispatchFrame(frame: any): any,
 *             get lastSeq(): number, store: any, regions: any, sheet: any, composer: any,
 *             planSteps: any, choiceCard: any, effectsList: any, layout: any }}
 */
export function createMobileShell(deps) {
  const win = deps.win ?? globalThis.window
  const doc = deps.doc ?? win?.document ?? globalThis.document
  const api = deps.api ?? createHttpApi()
  const connect = deps.connect ?? connectEvents
  const random = deps.tuning?.random ?? Math.random
  const reconnectConfig = { ...RECONNECT_DEFAULTS, ...(deps.tuning?.reconnect ?? {}) }
  const store = createStore()
  const prefs = createPrefs(deps.storage)
  const feedbackStore = createFeedbackStore(prefs)
  const speaker = createSpeaker(win)

  const layout = createLayout(deps.root, { win })
  const { feed: feedRegion, dock, overlayHost, headerActions } = layout.regions

  /**
   * 历史对话（2026-11-02）。
   *
   * 与"新对话"不同，它不需要宿主能力：只读 `GET /api/sessions`，web / mobile / desktop
   * 三份壳的 HTTP 面完全一样，所以无条件渲染入口。
   *
   * 渲染件走 `rendererOf`（移动端自己的帧→交互面映射），deps 传空：历史里
   * 选择题与风险问卷都不给作答入口，`renderReadonlyFrames` 会把它们降级成记录行。
   */
  const historySheet = createHistorySheet(overlayHost, {
    loadList: () => api.sessions(20),
    loadSession: (sessionId) => api.sessionTranscript(sessionId),
    renderFrame: (frame) => rendererOf(frame, {})(frame),
  })
  const historyButton = el(
    'button',
    {
      class: 'm-header__tool',
      type: 'button',
      'aria-label': '历史对话',
      title: '历史对话（只读）',
      dataset: { role: 'm-history' },
    },
    [icon('clock', 16)],
  )
  historyButton.addEventListener('click', () => void historySheet.open())
  headerActions.append(historyButton)

  // 半途关闭后的"仍有一笔待确认"提醒条挂在 composer **上方**：
  // 挂在下方会被软键盘与安全区挤到屏幕外，等于没有回收口。
  const reminderHost = el('div', { dataset: { role: 'reminder-host' } })
  dock.append(reminderHost)

  // 安全提醒与常用业务在会话流顶部：空会话时直接可，开始对话后业务宫格收起
  // （空态才有位置），安全提醒保留到用户自己收起。
  const safetyHost = el('div', { dataset: { role: 'safety' } })
  const quickHost = el('div', { class: 'm-quick', dataset: { role: 'quick-entry' } })

  // 读屏：新回答 / 新卡片进流时播报一次（`polite` 不打断用户当前朗读）。
  const conversationHost = el('div', {
    dataset: { role: 'feed-conversation' },
    'aria-live': 'polite',
    'aria-atomic': 'false',
    // BAH-2026-12-02：只播报新增节点；草稿的 textContent 每 delta 改写，
    // 若把 `text` 也算作相关变化，读屏会逐段重复朗读（与桌面同一条判据）。
    'aria-relevant': 'additions',
  })
  const resultHost = el('div', { dataset: { role: 'feed-result' } })
  const echoHost = el('div', { dataset: { role: 'feed-echo' } })
  const planHost = el('div', { dataset: { role: 'feed-plan' } })
  const choiceHost = el('div', { dataset: { role: 'feed-choice' } })
  const effectsHost = el('div', { dataset: { role: 'feed-effects' } })
  const auditHost = el('div', { dataset: { role: 'feed-audit' } })
  const footerHost = el('div', { dataset: { role: 'feed-footer' } })
  feedRegion.append(
    safetyHost,
    quickHost,
    conversationHost,
    resultHost,
    echoHost,
    planHost,
    choiceHost,
    effectsHost,
    auditHost,
    footerHost,
  )

  const feedbackDeps = {
    value: (frame) => feedbackStore.get(feedbackKeyOf(store.state().sessionId, frame.seq)),
    rate: (frame, value) => feedbackStore.rate(feedbackKeyOf(store.state().sessionId, frame.seq), value),
  }
  const toolFramesByCall = new Map()
  const feed = createFeed(conversationHost, {
    toolFrameFor: (callId) => toolFramesByCall.get(callId),
  })
  const planSteps = createPlanSteps(planHost, { renderTool })
  const effectsList = createEffectsList(effectsHost)
  const auditGroup = createAuditGroup(auditHost)
  /** 待决的确认框 resolver：用户用 Esc / 遮罩 / 关闭钮离开时按"取消"结算。 */
  let confirmResolver = null
  const services = createDialog(overlayHost, {
    onClose: () => {
      const resolve = confirmResolver
      confirmResolver = null
      resolve?.(false)
    },
  })

  /**
   * 二次确认（不可逆动作的前置门）。
   *
   * 复用 `services` 这张弹窗而不是 `window.confirm`：后者在移动 WebView 里会被拦截或
   * 变成系统原生框，样式与焦点管理都不可控；这里保持与"服务与帮助"同一套焦点陷阱。
   */
  function askConfirm(message, confirmLabel) {
    return new Promise((resolve) => {
      confirmResolver = resolve
      const cancel = el('button', {
        class: 'ds-btn ds-btn--secondary ds-btn--md',
        type: 'button',
        text: '取消',
      })
      const confirm = el('button', {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'button',
        text: confirmLabel,
      })
      const settle = (value) => {
        if (confirmResolver === resolve) confirmResolver = null
        resolve(value)
        services.close()
      }
      cancel.addEventListener('click', () => settle(false))
      confirm.addEventListener('click', () => settle(true))
      services.show({
        title: '请求人工接管？',
        body: el('div', { class: 'm-confirm' }, [
          el('p', { class: 'm-confirm__text', text: message }),
          el('div', { class: 'm-confirm__actions' }, [cancel, confirm]),
        ]),
      })
    })
  }

  if (prefs.get(PREF_KEYS.safetyDismissed) !== '1') {
    safetyHost.append(
      renderSafetyBanner({
        onDismiss: () => {
          prefs.set(PREF_KEYS.safetyDismissed, '1')
          safetyHost.hidden = true
          safetyHost.replaceChildren()
        },
      }),
    )
  } else {
    safetyHost.hidden = true
  }

  quickHost.append(
    renderQuickActions({
      onPick: (text) => {
        if (refuseSend()) return Promise.resolve({ ok: false, code: 'client-busy' })
        echoUserMessage(text)
        return submitTurn(text)
      },
    }),
  )

  let capabilities = deps.capabilities
  let sheet = null
  let controls = null
  let composer = null
  let choiceCard = null
  let unstableNotice = null
  /** BAH-030：上一次渲染的 dag 帧（内容等价则跳过整表重画）。 */
  let lastDagFrame = null

  /** 本地回显（D6 点选 / chips）：等服务端把 user/message 回流后由 sync 撤掉。
   *  BAH-2026-11-29-017：带**创建时的 seq**——历史里同文本的消息不能撤掉新的一条 pending。 */
  /**
   * 本地回显：id → `{ id, text, node, atSeq, consumed }`。
   * BAH-2026-12-02：键从"文本"改为"本地 id"——同文本连发两次不能再合并成一条。
   */
  const echoes = new Map()
  let nextEchoId = 0

  /**
   * 滚动策略与桌面同源：发送后把最新一条用户消息钉在视口顶部，回答从它下面长出来；
   * 之后 delta / 工具帧 / 收口块都不再跟随，避免用户往上翻读时被持续拽回底部。
   */
  let scrollInitialized = false
  let lastUserSeq = 0
  let lastChoiceSeq = 0

  function isUserSpeechFrame(frame) {
    return (
      frame.kind === 'message' &&
      frame.role === 'user' &&
      (frame.source === undefined || frame.source === 'user' || frame.source === 'handoff-waiting')
    )
  }

  function latestUserSeqOf(frames) {
    let latest = 0
    for (const frame of frames) {
      if (isUserSpeechFrame(frame) && typeof frame.seq === 'number') latest = Math.max(latest, frame.seq)
    }
    return latest
  }

  function scrollFeedToTopOf(node) {
    if (node === null || node === undefined) return
    const container = feedRegion.getBoundingClientRect()
    const target = feedRegion.scrollTop + node.getBoundingClientRect().top - container.top - 8
    const previous = feedRegion.style.scrollBehavior
    feedRegion.style.scrollBehavior = 'auto'
    feedRegion.scrollTop = Math.max(0, target)
    feedRegion.style.scrollBehavior = previous
  }

  function prepareUserSendScroll() {
    scrollInitialized = true
    lastUserSeq = latestUserSeqOf(store.state().frames)
  }

  function syncFeedScroll(state) {
    const latestUser = latestUserSeqOf(state.frames)

    if (!scrollInitialized) {
      if (feed.size === 0 && state.streamText.length === 0 && echoes.size === 0) return
      scrollInitialized = true
      lastUserSeq = latestUser
      scrollToBottom(feedRegion)
      return
    }

    if (latestUser > lastUserSeq) {
      lastUserSeq = latestUser
      const node = conversationHost.querySelector(`.message--user[data-seq="${String(latestUser)}"]`)
      if (node !== null) scrollFeedToTopOf(node)
      else scrollToBottom(feedRegion)
    }
  }

  /** 对话末尾的收口块（唯一反馈行 + 两条追问）。 */
  let answerFooter = null
  let answerFooterKey = null
  let lastAnswerModel = null
  const modelSuggestions = new Map()
  const suggestionAttempted = new Set()
  const suggestionPending = new Set()

  function suggestionKeyOf(model) {
    return `${String(store.state().sessionId)}:${String(model.frame.seq)}`
  }

  function requestModelSuggestions(model, key) {
    if (suggestionAttempted.has(key) || suggestionPending.has(key)) return
    if (typeof api.suggest !== 'function') {
      suggestionAttempted.add(key)
      return
    }
    suggestionAttempted.add(key)
    suggestionPending.add(key)
    void api
      .suggest(model.context ?? { user: '', assistant: '' })
      .then((result) => {
        const items =
          result.ok && Array.isArray(result.data?.suggestions)
            ? result.data.suggestions
                .map((item) => String(item ?? '').trim())
                .filter((item) => item !== '')
                .slice(0, 2)
            : []
        // 空结果不写入 Map：让 syncAnswerFooter 继续用规则回退，而不是把按钮清空。
        if (items.length > 0) {
          modelSuggestions.set(key, items)
          if (lastAnswerModel !== null && lastAnswerModel.key === key) {
            syncAnswerFooter(lastAnswerModel.model)
          }
        }
      })
      .catch(() => {
        // 模型不可用：保留规则回退，不把“没有建议”渲染成空标签。
      })
      .finally(() => {
        suggestionPending.delete(key)
      })
  }

  function syncAnswerFooter(model) {
    if (model === null) {
      answerFooter?.remove()
      answerFooter = null
      answerFooterKey = null
      lastAnswerModel = null
      return
    }

    // 会话号也进键：服务重启后 seq 可能重复，不能把上一个会话的反馈状态带进新会话。
    const requestKey = suggestionKeyOf(model)
    lastAnswerModel = { key: requestKey, model }
    const suggestions = modelSuggestions.get(requestKey) ?? model.suggestions
    const key = `${requestKey}:${suggestions.join('|')}`
    const build = () =>
      renderAnswerFooter({
        value: feedbackDeps.value(model.frame),
        onRate: (value) => feedbackDeps.rate(model.frame, value),
        suggestions,
        onPick: (text) => {
          if (refuseSend()) return Promise.resolve({ ok: false, code: 'client-busy' })
          echoUserMessage(text)
          return submitTurn(text)
        },
      })

    if (answerFooter === null) {
      answerFooterKey = key
      answerFooter = build()
    } else if (key !== answerFooterKey) {
      const next = build()
      answerFooter.replaceWith(next)
      answerFooter = next
      answerFooterKey = key
    }
    if (footerHost.lastElementChild !== answerFooter) footerHost.append(answerFooter)
    if (!suggestionAttempted.has(requestKey)) requestModelSuggestions(model, requestKey)
  }

  let lastSeq = 0
  let lastDeltaAt = 0
  /**
   * BAH-2026-12-02：发送闸上提到壳。
   * 旧实现只有 composer 自己检查 `inFlight / running / blockedUntil`，常用业务、
   * 答后追问、服务面板和选择题都能绕过，于是一轮未收口时还能再发一条。
   */
  let turnRunning = false
  let sendInFlight = false
  let sendBlockedUntil = 0
  let attempts = 0
  let emptyReconnects = 0
  let framesSinceConnect = 0
  let online = false
  let stopped = true
  let connection = null
  /** 上一次看到的会话号（宿主重启会换）：用于更新顶栏并提示"会话已重置"。 */
  let lastSessionId = null
  let reconnectTimer = null
  let unsubscribe = null
  /** 最后一次收到服务端心跳（SSE `event: heartbeat`）的时刻。 */
  let lastHeartbeatAt = 0
  let watchdogTimer = null
  let authProbePending = false
  /** 启动期的 401 可能早于 composer 建好：先记下，建好后补一条可点的重新加载提示。 */
  let authExpired = false
  /** 服务端心跳间隔（`channel:mobile.heartbeatMs` 的默认值）；1.5 倍未收到即判离线。 */
  const heartbeatMs = deps.tuning?.heartbeatMs ?? 15_000
  const idleLimitMs = Math.round(heartbeatMs * 1.5)

  /** 上一次应用到界面的接管状态（初值由启动的 `GET /api/handoff` 给出）：只在"接管 → 交回"的跃迁上说一次话。 */
  let handoffActive = false
  let handoffApplied = false

  /** 等待超时提醒：只给一条可见文案，不重画横幅（横幅描述状态，提醒描述已等多久）。 */
  function applyHandoffWarn(frame) {
    const waitedMs = Number(frame?.waitedMs ?? 0)
    const minutes = Math.max(1, Math.round(waitedMs / 60_000))
    composer?.showError(`人工接管已等待 ${String(minutes)} 分钟，坐席尚未处理。`, true)
  }

  /** `handoff` 帧的落点：横幅跟着服务端事实走，不往会话流里放"未知帧"。 */
  function applyHandoffFrame(frame) {
    const active = frame?.active === true
    controls?.setActive(active)
    if (handoffApplied && handoffActive && !active) {
      composer?.showError(
        frame?.operator === undefined
          ? '坐席已交回会话，智能体恢复响应。'
          : `坐席 ${String(frame.operator)} 已交回会话，智能体恢复响应。`,
        true,
      )
    }
    handoffActive = active
    handoffApplied = true
  }

  const ctx = {
    feed,
    planSteps,
    effectsList,
    store,
    get approvalSheet() {
      return sheet
    },
    get choiceCard() {
      return choiceCard
    },
  }

  function showUnstable(visible) {
    if (!visible) {
      unstableNotice?.remove()
      unstableNotice = null
      return
    }
    if (unstableNotice !== null) return
    unstableNotice = el('div', {
      class: 'ds-alert ds-alert--warning notice',
      dataset: { role: 'unstable' },
    }, [
      el('span', { class: 'ds-alert__icon' }, [el('span', { class: 'icon icon--warning', 'aria-hidden': 'true' })]),
      el('div', { class: 'notice__body' }, [
        el('div', { class: 'ds-alert__title', text: '连接不稳定，正在重试' }),
        el('p', { class: 'ds-alert__desc', text: '重连后按续订点补发，已渲染的内容不会重复。' }),
      ]),
    ])
    feedRegion.append(unstableNotice)
  }

  /**
   * 401：页面里的 web token 已失效（典型场景是演示中途重启了宿主进程）。
   *
   * 移动壳没有重新登录卡片（static token 模式），唯一的自愈动作是刷新页面；
   * 所以这里给一条**可点的**"重新加载"，而不是让用户对着"连接不稳定"发呆。
   */
  function onUnauthorized() {
    if (stopped) return
    authExpired = true
    online = false
    store.setStatus('offline')
    composer?.showReloadPrompt('登录凭证已失效，请重新加载页面后进入。')
  }

  /** 全量同步（幂等；每帧都可能触发一次）。 */
  function sync(state) {
    // BAH-2026-12-02：宿主重启会换 sessionId。顶栏必须跟着换，并在"换过"时明说，
    // 否则用户会以为还在原会话里（桌面壳已有同款提示）。
    if (state.sessionId !== null && state.sessionId !== lastSessionId) {
      if (lastSessionId !== null) {
        // 旧会话的 pending 回显不属于新会话：不清掉会永久停在"发送中"。
        for (const entry of echoes.values()) entry.node.remove()
        echoes.clear()
        composer?.showError('会话已重置（服务重启），此前的对话不再显示。', true)
      }
      lastSessionId = state.sessionId
      layout.setSession(state.sessionId)
    }
    feed.begin()
    // BAH-2026-11-29-007：快照缺席 = 显式清场（在分发前算好"这次快照里有什么"）。
    // 工具映射每次从帧集合重建：只增不清会把上一轮的工具结果泄漏进这一轮。
    toolFramesByCall.clear()
    const approvalTickets = new Set()
    const choiceKeys = new Set()
    let hasPlanProjection = false
    let hasEffects = false
    for (const frame of state.frames) {
      if (frame.kind === 'approval') approvalTickets.add(frame.ticketId)
      else if (frame.kind === 'choice') choiceKeys.add(`${frame.callId}:${frame.seq}`)
      else if (frame.kind === 'dag' || frame.kind === 'goal' || frame.kind === 'todo') hasPlanProjection = true
      else if (frame.kind === 'effects') hasEffects = true
    }
    // 先收齐工具帧再分发：助手消息里的「工具调用」展开要能读到刚返回的结果。
    for (const frame of state.frames) {
      if (frame.kind === 'tool' && typeof frame.callId === 'string') toolFramesByCall.set(frame.callId, frame)
    }
    for (const frame of state.frames) {
      // BAH-2026-11-29-030：delta 高频同步时 dag 帧内容没变——跳过整表重画，
      // 否则流式期间步骤展开钮的焦点会被持续踢走（内容等价 ≠ 业务变化）。
      if (frame.kind === 'dag') {
        if (sameFrameContent(lastDagFrame, frame)) continue
        lastDagFrame = frame
      }
      dispatchFrame(frame, ctx)
    }
    feed.end()
    // BAH-007 清场：快照里缺席的票据 / 选择题 / 计划投影 / 副作用清单一律撤下。
    // 清场不提交任何 decision；旧票残留 = 新会话里"还能批准上一轮的转账"。
    const openTicket = sheet?.ticketId ?? null
    if (openTicket !== null && !approvalTickets.has(openTicket)) sheet.clearPending()
    const choiceFrame = choiceCard?.frame ?? null
    if (choiceFrame !== null && !choiceKeys.has(`${choiceFrame.callId}:${choiceFrame.seq}`)) {
      choiceCard.clear()
    }
    if (!hasPlanProjection) {
      planSteps.reset()
      lastDagFrame = null
    }
    if (!hasEffects) effectsList.reset()
    auditGroup.update(state.frames.filter((frame) => frame.kind === 'audit'))
    feed.setDraft(state.streamText)
    // 空态看**会话流里已渲染的条目数**，不看帧数（tool 帧有 DAG 时挂在步骤里、不进会话流），
    // 也不能数容器子节点：空态卡自己就在容器里，第二次 sync 会因为"它有孩子了"把卡删掉（P1-3）。
    const empty = feed.size === 0 && state.streamText.length === 0 && echoes.size === 0
    feed.setEmpty(empty)
    // 常用业务只在"还没有任何对话"时占屏幕；一开始对话就收起，不抢主视图。
    quickHost.hidden = !empty

    // 回显去重：服务端把用户消息回流成 message 帧之后，本地那条 pending 回显就该消失。
    // BAH-017：按 **seq 之后** 的同文本帧匹配——历史里说过同一句话不能把新 pending 撤掉。
    // BAH-2026-12-02：一条回流帧只撤一条回显（同文本连发两次时，两条各撤各的）。
    const userFrames = []
    for (const frame of state.frames) {
      if (frame.kind !== 'message' || frame.role !== 'user') continue
      const text = (frame.blocks ?? []).map((block) => block.text ?? '').join('')
      const seq = typeof frame.seq === 'number' ? frame.seq : Number.POSITIVE_INFINITY
      userFrames.push({ text, seq })
    }
    userFrames.sort((left, right) => left.seq - right.seq)
    for (const frame of userFrames) {
      for (const [id, entry] of echoes) {
        if (entry.text !== frame.text || frame.seq <= entry.atSeq) continue
        entry.node.remove()
        echoes.delete(id)
        break
      }
    }

    const running = state.frames.some(
      (frame) => frame.kind === 'turn' && frame.phase === 'start' && !hasEnd(state.frames, frame.turn),
    )
    turnRunning = running
    // 对话完成才在末尾出反馈与追问；运行中 / 流式草稿 / 接管中都不出。
    syncAnswerFooter(
      answerFooterModel(state.frames, {
        running,
        streamText: state.streamText,
        handoffActive,
      }),
    )

    layout.setStatus(state.status)
    composer?.setRunning(running)
    if (state.fault !== null) composer?.showError(String(state.fault.reason ?? state.fault.code))
    syncFeedScroll(state)
    // 选项卡只在**新卡**出现时滚进视口一次；后续 delta 不重复抢滚动。
    let latestChoice = 0
    for (const frame of state.frames) {
      if (frame.kind === 'choice' && typeof frame.seq === 'number') latestChoice = Math.max(latestChoice, frame.seq)
    }
    if (choiceCard?.open === true && latestChoice > lastChoiceSeq) {
      lastChoiceSeq = latestChoice
      choiceCard.node.scrollIntoView?.({ block: 'nearest' })
    }
    maybeSpeak(state)
  }

  /** 已播报到的助手消息序号（快照 = 历史基线，不朗读历史）。 */
  let spokenSeq = 0

  function latestAssistantSeq(frames) {
    let latest = 0
    for (const frame of frames ?? []) {
      if (frame.kind === 'message' && frame.role === 'assistant' && typeof frame.seq === 'number') {
        latest = Math.max(latest, frame.seq)
      }
    }
    return latest
  }

  /**
   * 新的助手消息 → 朗读（仅在用户开启播报且浏览器支持时）。
   *
   * 基线无论开关都推进：关着的时候不攒一堆旧回答，打开后从"下一句"开始读。
   */
  function maybeSpeak(state) {
    let latest = null
    for (const frame of state.frames) {
      if (frame.kind === 'message' && frame.role === 'assistant') latest = frame
    }
    if (latest === null) return
    if (typeof latest.seq !== 'number' || latest.seq <= spokenSeq) return
    spokenSeq = latest.seq
    if (!speaker.enabled) return
    const text = (latest.blocks ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    speaker.speak(text)
  }

  function hasEnd(frames, turn) {
    return frames.some((frame) => frame.kind === 'turn' && frame.turn === turn && frame.phase === 'end')
  }

  function onFrame(frame) {
    if (frame.kind === 'delta') {
      // BAH-2026-11-29-008 / K-01：delta 有稳定 ID 后，幂等判定在 store（按 deltaId），
      // 这里**不再按 at 单调过滤**——同刻不同文本会被整段丢掉（移动端丢字根因）。
      // 老帧（无 deltaId）保留 TC-MOB-25 的原过滤，兼容未升级的服务端。
      if (typeof frame.deltaId !== 'string') {
        const at = Number(frame.at ?? 0)
        if (at <= lastDeltaAt) return
        lastDeltaAt = at
      }
    }
    const seq = typeof frame.maxSeq === 'number' ? frame.maxSeq : frame.seq
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > lastSeq) lastSeq = seq
    framesSinceConnect += 1
    // 快照是历史：先把播报基线推到快照里的最后一条助手消息，再应用。
    // 顺序反了（先 apply）会触发 sync → 朗读整段历史。
    if (frame.kind === 'snapshot') spokenSeq = latestAssistantSeq(frame.frames)
    store.apply(frame)
    // 只认**实时**到达的 handoff 帧：历史里的 handoff/requested 不能把重启后的横幅点亮
    // （接管状态是进程内的，启动真相来自 GET /api/handoff）。快照里的 handoff 帧不经过这里。
    if (frame.kind === 'handoff') applyHandoffFrame(frame)
    if (frame.kind === 'handoff-warn') applyHandoffWarn(frame)
  }

  /** SSE 心跳：只推进空闲计时，不凭一次心跳改写"已断开（重试中）"。 */
  function onHeartbeat() {
    lastHeartbeatAt = Date.now()
  }

  function onStatus(status) {
    if (status === 'online') {
      online = true
      lastHeartbeatAt = Date.now()
      attempts = 0
      emptyReconnects = 0
      framesSinceConnect = 0
      showUnstable(false)
      store.setStatus('online')
      store.setFault(null)
      // 断线期间可能发生了转人工/交回：重连后重新拉一次权威摘要，
      // 否则横幅会一直停在断线前的状态（快照里的 handoff 帧按设计不点亮横幅）。
      void controls?.refresh()
      return
    }
    online = false
    store.setStatus('offline')
    // 一次都没收到新帧就断了 ⇒ 记一次"空重连"；连续到阈值就封顶退避并明说
    if (framesSinceConnect === 0) emptyReconnects += 1
    else emptyReconnects = 0
    framesSinceConnect = 0
    if (emptyReconnects >= reconnectConfig.emptyLimit) {
      // 2^5 × 1s = 32s > maxMs(30s) ⇒ 从这一次起退避恒等于封顶值
      attempts = Math.max(attempts, 5)
      showUnstable(true)
      // 退避期间探一次会话：进程重启换了 token 时，这里会收到 401 →
      // `bah:unauthorized` ⇒ 把"无限重试"换成"重新加载页面"的明确出路。
      if (!authProbePending && typeof api.session === 'function') {
        authProbePending = true
        void api.session().catch(() => undefined).finally(() => {
          authProbePending = false
        })
      }
    }
    scheduleReconnect()
  }

  function openConnection() {
    connection?.close()
    attempts += 1
    // `maxRetries: 0` 把重连调度权收归 shell（退避策略在这里，不在共享层）。
    // 该字段是并行线新增的可选参数；HEAD 版本会忽略它，此时 shell 的
    // close-then-open 依然只留一条连接，不会出现双连（已在 §9 偏差登记里核过两种版本）。
    connection = connect({
      since: lastSeq,
      maxRetries: 0,
      onFrame,
      onHeartbeat,
      onFault: (fault) => store.setFault(fault),
      onStatus,
    })
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return
    const delay = backoffDelayMs(attempts, reconnectConfig, random)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (stopped || online) return
      openConnection()
    }, delay)
  }

  function onVisibilityChange() {
    if (doc.hidden) {
      // 组合态不得跨后台存活：切走时浏览器不一定派发 compositionend，
      // 卡住的组合态会让回到前台后的每一次回车都被当成"选词"，发送永久锁死。
      composer?.ime.resetComposing()
      return
    }
    if (online) return
    // 回前台立即重连（跳过退避）；差异靠 snapshot + 键控帧的替换语义吸收
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    attempts = 0
    openConnection()
  }

  /** 统一发送判据：在飞 / 本轮未收口 / 429 倒计时，任一成立就拒绝新的发送。 */
  function sendGateReason() {
    if (sendInFlight) return '上一条消息仍在发送中，请稍候。'
    if (turnRunning) return '本轮尚未结束，请等待回答完成。'
    if (Date.now() < sendBlockedUntil) return '操作太频繁，请稍后再试。'
    return null
  }

  /** 入口在落本地回显**之前**调用：被拒绝时不留下一条假的"发送中"气泡。 */
  function refuseSend() {
    const reason = sendGateReason()
    if (reason === null) return false
    composer?.showError(reason, true)
    return true
  }

  async function submitTurn(text, echoId) {
    const blocked = sendGateReason()
    if (blocked !== null) return { ok: false, code: 'client-busy', message: blocked }
    // 闸通过后才认领回显：被拒绝的发送不该把"发送中"那条标成已消费。
    const targetEcho = echoId ?? takeEchoFor(text)
    sendInFlight = true
    try {
      // 发送即回到最新位置；回答开始后只滚到正文顶部一次，不再跟随增长。
      prepareUserSendScroll()
      const result = uiErrorOf(await api.turn(text))
      if (result.ok === true) restoreEcho(targetEcho)
      else markEchoFailed(targetEcho)
      // 429 的封锁必须对其他入口同样生效：composer 的倒计时是视图态，
      // 这里保存时间窗，quick action / follow-up / choice 共用同一判据。
      if (result.code === 'turn-rate-limited') {
        const seconds = Number(result.retryAfterSeconds ?? 0)
        if (seconds > 0) {
          sendBlockedUntil = Date.now() + seconds * 1000
          composer?.setSendBlocked(seconds)
        }
      }
      return result
    } finally {
      sendInFlight = false
    }
  }

  /**
   * 回显失败态：本地气泡留在原地并给"重试发送"。
   *
   * 不把失败气泡删掉：用户刚说完一句话它凭空消失，比看见"发送失败"更让人慌。
   * 服务端最终仍以 `user/message` 帧为准，成功回流时 sync 会把回显撤掉。
   */
  function markEchoFailed(id) {
    const entry = echoes.get(id)
    if (entry === undefined) return
    const node = entry.node
    node.dataset.failed = 'true'
    node.classList.add('message--failed')
    const meta = node.querySelector('.message__seq')
    if (meta !== null) meta.textContent = '发送失败'
    let retry = node.querySelector('[data-role="echo-retry"]')
    if (retry === null) {
      retry = el('button', {
        class: 'message__retry',
        type: 'button',
        dataset: { role: 'echo-retry' },
        text: '重试发送',
      })
      retry.addEventListener('click', () => retryEcho(id))
      node.append(retry)
    }
    retry.hidden = false
  }

  function restoreEcho(id) {
    const entry = echoes.get(id)
    if (entry === undefined || entry.node.dataset.failed !== 'true') return
    entry.node.dataset.failed = 'false'
    entry.node.classList.remove('message--failed')
    const meta = entry.node.querySelector('.message__seq')
    if (meta !== null) meta.textContent = '发送中'
    const retry = entry.node.querySelector('[data-role="echo-retry"]')
    if (retry !== null) retry.hidden = true
  }

  function retryEcho(id) {
    const entry = echoes.get(id)
    if (entry === undefined) return
    // 与其他入口同一把闸：倒计时/在飞/本轮未收口时，不要把"发送中"又点亮一次。
    if (refuseSend()) return
    entry.node.dataset.failed = 'false'
    entry.node.classList.remove('message--failed')
    const meta = entry.node.querySelector('.message__seq')
    if (meta !== null) meta.textContent = '发送中'
    const retry = entry.node.querySelector('[data-role="echo-retry"]')
    if (retry !== null) retry.hidden = true
    // 显式带 id：同文本可能有多条 pending，不能靠"再找一次"猜是哪条。
    void submitTurn(entry.text, id)
  }

  /**
   * 取该文本**最新一条未被提交消费**的回显。
   *
   * BAH-2026-12-02：回显从"按文本去重"改成"按本地 id"。
   * 同文本连发两次时，第二句不再复用第一句的节点；`consumed` 保证
   * 每一次 `submitTurn` 认领一条，不会两条请求都改同一个气泡。
   */
  function takeEchoFor(text) {
    const entries = [...echoes.entries()]
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [id, entry] = entries[index]
      if (entry.text !== text || entry.consumed === true) continue
      entry.consumed = true
      return id
    }
    return undefined
  }

  function echoUserMessage(text) {
    const id = `echo-${String(++nextEchoId)}`
    const node = el('article', {
      class: 'message message--user',
      dataset: { role: 'echo', pending: 'true' },
    }, [
      el('div', { class: 'message__meta' }, [el('span', { text: '你' }), el('span', { class: 'message__seq', text: '发送中' })]),
      el('div', { class: 'bubble__body' }, [el('p', { class: 'bubble__text', text })]),
    ])
    // 记录创建时的续订点：回流帧必须**晚于**它才算"这条已落账"
    echoes.set(id, { id, text, node, atSeq: lastSeq, consumed: false })
    echoHost.append(node)
    prepareUserSendScroll()
    return node
  }

  /**
   * 读会话面（全 mobile 目录**唯一**的服务端能力位读取点，§1.2 红线）。
   *
   * 01 单已交付 `GET /api/session` ⇒ 响应形状实测为 `{ sessionId, lastSeq, capabilities }`
   * （`packages/host/src/boot/plugins/web/handlers/session.ts:43`），方案文档里的
   * `TODO(01)` 待核项因此**已回填并删除**（不再是待办）。
   *
   * @returns {Promise<{ capabilities?: Record<string, any>, sessionId?: string }>}
   */
  async function loadSession(client) {
    const result = await client.session()
    if (result.ok !== true || typeof result.data !== 'object' || result.data === null) return {}
    const data = result.data
    return {
      ...(typeof data.capabilities === 'object' && data.capabilities !== null
        ? { capabilities: data.capabilities }
        : {}),
      ...(typeof data.sessionId === 'string' && data.sessionId.length > 0
        ? { sessionId: data.sessionId }
        : {}),
    }
  }

  /**
   * 打开“服务与帮助”抽屉：常用业务 + 大字/播报 + 服务范围与免责声明。
   *
   * 抽屉内点业务入口 = 发一条普通用户消息；发送在关闭抽屉之后进行，避免
   * 用户看着一张已经发出的卡片还以为要再点一次。
   */
  function openServices() {
    services.show({
      title: '服务与帮助',
      body: renderAssistPanel({
        onPick: async (text) => {
          services.close()
          if (refuseSend()) return
          echoUserMessage(text)
          await submitTurn(text)
        },
        fontLarge: isLargeFont(prefs),
        speechEnabled: speaker.enabled,
        speechSupported: speaker.supported,
        collapsibleScope: true,
        onToggleFont: () => {
          const next = !isLargeFont(prefs)
          prefs.set(PREF_KEYS.fontScale, next ? 'large' : 'normal')
          applyFontScale(doc, next ? 'large' : 'normal')
          return next
        },
        onToggleSpeech: () => {
          const next = !speaker.enabled
          speaker.setEnabled(next)
          prefs.set(PREF_KEYS.speech, next ? '1' : '0')
          return next
        },
      }),
    })
  }

  async function start() {
    stopped = false
    applyFontScale(doc, isLargeFont(prefs) ? 'large' : 'normal')
    speaker.setEnabled(prefs.get(PREF_KEYS.speech) === '1')
    // 先挂 401 监听再读会话：页面加载时 token 已失效（典型是刚重启宿主）也应被接住。
    win?.addEventListener?.('bah:unauthorized', onUnauthorized)
    const session = capabilities === undefined ? await loadSession(api) : { capabilities }
    capabilities = session.capabilities
    const confirmed = capabilities !== undefined
    if (typeof session.sessionId === 'string') layout.setSession(session.sessionId)

    sheet = createApprovalSheet(
      overlayHost,
      {
        decide: async (ticketId, decision, reason, confirmText) =>
          uiErrorOf(await api.decide(ticketId, decision, reason, confirmText)),
        verify: async (ticketId) => uiErrorOf(await api.verify(ticketId)),
        onError: (error) => composer?.showError(error.message),
      },
      {
        win,
        capabilities: confirmed ? capabilities : {},
        reminderHost,
        resultHost,
        reducedMotion: deps.tuning?.reducedMotion,
        ...(deps.tuning?.clock === undefined ? {} : { clock: deps.tuning.clock }),
        ...(deps.gestureDeps === undefined ? {} : { gestureDeps: deps.gestureDeps }),
      },
    )

    choiceCard = createChoiceCard(choiceHost, {
      submit: submitTurn,
      echo: echoUserMessage,
      focusComposer: () => composer?.focusInput(),
    })

    // 04 单：接管入口/横幅 + 回到上一步。端点客户端默认来自 transport.js；
    // 测试可注入 `deps.controlClient`（不为此在壳里再造第二份 transport）。
    controls = createSessionControls(dock, {
      ...(deps.controlClient === undefined ? {} : { client: deps.controlClient }),
      // 转人工是不可逆单向门（移动壳没有交回入口）：先确认，再 POST。
      confirm: (message) => askConfirm(message, '确认转人工'),
      latestTurn: () => {
        let turn
        for (const frame of store.state().frames) {
          if (frame.kind === 'turn' && frame.phase === 'end') turn = frame.turn
        }
        return turn
      },
      onNotice: (text) => composer?.showError(text),
    })
    // 启动真相来自 GET /api/handoff（接管状态是进程内的，历史帧回放不代表现在仍接管）：
    // 先拿服务端事实，再让实时 handoff 帧负责后续跃迁。
    const handoffStatus = await controls.refresh()
    if (handoffStatus.ok === true) {
      handoffActive = handoffStatus.data?.active === true
      handoffApplied = true
    }

    composer = createComposer(dock, {
      submit: submitTurn,
      // 输入框 / chips 与其余四条发送入口共用同一条本地回显（D6）。
      echo: echoUserMessage,
      onReload: () => win?.location?.reload?.(),
      interrupt: async (reason) => uiErrorOf(await api.interrupt(reason)),
      onOpenServices: openServices,
      // chips 只在渠道声明"语音走系统输入法"时渲染（D10 第 5 条）
      ...(confirmed && capabilities.voiceInput === 'ime'
        ? { phrases: deps.phrases ?? DEFAULT_QUICK_PHRASES }
        : {}),
      imeDeps: deps.imeDeps,
    })

    // 三条能力位相关的可见反馈都必须在 composer 建好之后说：早一行就是静默 no-op
    if (!confirmed) {
      // 读不到就**少给** affordance，不猜渠道声明：手势与 chips 全关，抽屉照常工作
      composer.showError('无法读取渠道能力位，已降级为基础呈现。', true)
    } else if (
      capabilities.layout !== 'narrow' ||
      capabilities.approvalSurface !== 'bottom-sheet' ||
      capabilities.dagView !== 'steps'
    ) {
      // fail-loud：profile 把桌面渠道指到了 m.html，这类配置错误必须当场说出来
      composer.showError('渠道声明的呈现面与移动壳不一致（layout / approvalSurface / dagView）。', true)
    }

    // 启动期的 401 优先级最高：上面那条"能力位读不到"只是它的后果，
    // 真正要用户做的动作是刷新页面拿新 token。
    if (authExpired) {
      composer.showReloadPrompt('登录凭证已失效，请重新加载页面后进入。')
    }

    unsubscribe = store.subscribe(sync)
    doc.addEventListener('visibilitychange', onVisibilityChange)
    openConnection()
    sync(store.state())

    // 空闲看门狗：SSE 的 `error` 只在 TCP 被掰断时才触发；断网/黑洞连接下
    // 浏览器会一直报"已连接"。服务端每 heartbeatMs 发一条 `event: heartbeat`，
    // 1.5 个周期收不到就主动翻成离线并重连（不凭一次心跳覆盖这个判断）。
    watchdogTimer = setInterval(() => {
      if (stopped || !online) return
      if (Date.now() - lastHeartbeatAt <= idleLimitMs) return
      onStatus('offline')
      // 顺带探一次会话：旧页面的 token 在服务重启后已失效，401 会触发下面的
      // `onUnauthorized`，把"永远重试"换成"重新加载页面"。
      if (!authProbePending && typeof api.session === 'function') {
        authProbePending = true
        void api.session().catch(() => undefined).finally(() => {
          authProbePending = false
        })
      }
    }, Math.min(heartbeatMs, 5_000))
  }

  function stop() {
    stopped = true
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    win?.removeEventListener?.('bah:unauthorized', onUnauthorized)
    connection?.close()
    connection = null
    unsubscribe?.()
    unsubscribe = null
    composer?.dispose()
    controls?.dispose()
    choiceCard?.dispose()
    effectsList.dispose()
    auditGroup.dispose()
    planSteps.dispose()
    sheet?.dispose()
    services.dispose()
    speaker.dispose()
    feed.dispose()
    layout.dispose()
  }

  return {
    start,
    stop,
    dispatchFrame: (frame) => dispatchFrame(frame, ctx),
    sync: () => sync(store.state()),
    get lastSeq() {
      return lastSeq
    },
    get capabilities() {
      return capabilities
    },
    get online() {
      return online
    },
    store,
    layout,
    feed,
    planSteps,
    effectsList,
    echoes,
    get sheet() {
      return sheet
    },
    get composer() {
      return composer
    },
    get controls() {
      return controls
    },
    get choiceCard() {
      return choiceCard
    },
    get services() {
      return services
    },
    get speaker() {
      return speaker
    },
  }
}

/** 自动挂载（浏览器里 `#app` 存在时；测试导入不会触发——jsdom 无该节点）。 */
const rootElement = typeof document === 'undefined' ? null : document.querySelector('#app')
if (rootElement instanceof HTMLElement) {
  if (readAuthMode() === 'password') {
    // 与桌面入口同一条登录门（TA-31）：m.html 也会被注入 auth meta；
    // 不走这里的话，password 部署下的移动端只会看到 401 与降级提示，永远进不了登录卡片。
    void bootstrapPasswordGate({
      root: rootElement,
      mount: () => {
        void createMobileShell({ root: rootElement }).start()
      },
    })
  } else {
    void createMobileShell({ root: rootElement }).start()
  }
}
