/**
 * 前端状态仓库（唯一）。
 *
 * 三条纪律（对应 `docs/web-frontend.md` §4）：
 * 1. **只吃帧**：不解析会话事件、不调接口、不算业务；
 * 2. **按稳定键替换**：同一 `callId` 的工具卡永远只有一个节点（三态更新靠它）；
 * 3. **快照即替换**：`snapshot` 帧到达就清空重建，"半新半旧"在结构上不可能出现。
 */

/** 帧的稳定键（必须与 `@bah/channels/web` 的 `frameKey` 一致）。 */
export function frameKey(frame) {
  switch (frame.kind) {
    case 'turn':
      return `turn:${frame.turn}:${frame.phase}`
    case 'message':
      return `message:${frame.seq}`
    case 'delta':
      return `delta:${frame.at}`
    case 'tool':
      return `tool:${frame.callId}`
    case 'approval':
      return `approval:${frame.ticketId}`
    case 'approval-closed':
      return `approval-closed:${frame.ticketId}`
    case 'notice':
      return `notice:${frame.seq}`
    case 'audit':
      return `audit:${frame.seq}`
    case 'dag':
      return `dag:${frame.turn}`
    case 'choice':
      // 与 @bah/channels/web 的 frameKey 一致：同一次追问只有一张卡。
      return `choice:${frame.callId}`
    case 'goal':
      // 会话级唯一目标条（跨 turn 替换）。
      return 'goal'
    case 'todo':
      return `todo:${frame.turn}:${frame.planId}`
    case 'effects':
      // 一轮一张"已发生清单"，同轮新帧替换旧帧。
      return `effects:${frame.turn}`
    case 'handoff':
      // 固定 key（与 @bah/channels/web 的 frameKey 一致）：接管会循环，按 active 分键
      // 会让重放顺序留下旧的 active:false，把"又要人工了"画成"已交回"。
      return 'handoff'
    case 'handoff-warn':
      // 固定 key：超时只该有一个红标，累积多条没有意义。
      return 'handoff-warn'
    case 'snapshot':
      return 'snapshot'
    case 'plan-card':
      // 与 @bah/channels/web 的 frameKey 一致：一个窗口一张卡，撤销/唤醒都是替换。
      // 少了这条会掉进 default 的 `unknown:<seq>`，同一窗口每次状态变化都多一张卡。
      return `plan-card:${frame.windowId}`
    default:
      return `unknown:${String(frame.seq ?? frame.at)}`
  }
}

/**
 * 视图键：`turn` 的 start/end 合并到同一个节点（否则一轮会出现两条分割线）。
 *
 * 归约层必须保留 `phase`（审计要区分），合并只发生在渲染层。
 *
 * `choice` 额外按 `seq` 分键：服务端键是 `choice:{callId}`（同一次追问一张卡），但离线
 * router 的 `callId` 是硬编码的（`call-ask`），按 callId 合并会让**第二次追问替换第一次
 * 的节点并留在历史位置**，用户滚到底部看不到新问题。同一次追问的 seq 恒定，所以按
 * `callId + seq` 分键既不丢替换语义，又让每张新卡追加到**当时**已有节点之后（后续帧照常
 * 排在它下面，不会钉在旧卡的历史位置）。
 */
export function viewKey(frame) {
  if (frame.kind === 'turn') return `turn:${frame.turn}`
  if (frame.kind === 'choice') return `choice:${frame.callId}:${frame.seq}`
  return frameKey(frame)
}

/**
 * BAH-2026-11-29-006：帧内容等价判定（**渲染层专用**）。
 *
 * 快照替换 / 重连补发会产生"新对象、同业务内容"的帧——对象身份不是业务变化。
 * 渲染层据此保留原节点：选择题的 `picked/inFlight` 存在 DOM 闭包里，
 * 同内容重建会把它抹掉、恢复可点，等于给重复提交开门。
 *
 * 归约层不得用它去重（归约的幂等键是 seq / frameKey，不是内容）。
 */
export function sameFrameContent(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/** 造仓库。 */
export function createStore() {
  /** 键 → 帧。 */
  const frames = new Map()
  /** 键 → 插入顺序（Map 本身有顺序，保留一份便于快照替换）。 */
  let order = []
  /**
   * BAH-2026-12-02：帧数组的缓存。
   *
   * `state()` 每次都 `order.map(...)` 会返回**新数组**，让消费方的
   * `state.frames !== lastRender.frames` 永远为真——坐席台因此每个 delta 都整表重画。
   * 这里只在 `put` / 快照 / reset 时失效，未变化时返回同一个只读数组。
   */
  let framesView = null
  /** 流式草稿（ephemeral）。 */
  let streamText = ''
  /** 连接状态：`connecting` / `online` / `offline`。 */
  let status = 'connecting'
  /** 渠道级故障（横幅）。 */
  let fault = null
  /** 最近一条接管帧（固定 key ⇒ 只有一条）。 */
  let handoff = null
  /** 最近一条超时告警帧。 */
  let handoffWarn = null
  /** 快照里的会话号（服务重启后会变；装配层据此提示"会话已重置"）。 */
  let sessionId = null
  /** BAH-2026-11-29-008：已应用的 delta 幂等键（turn 边界 / 快照 / reset 清空）。 */
  const seenDeltas = new Set()
  /** BAH-2026-11-29-008：归约入口的 seq 单调闸（重复 / 乱序 / 回退帧直接丢弃）。 */
  let lastSeq = 0

  const listeners = new Set()

  /** 当前状态（只读快照；调用方不得改写）。 */
  function state() {
    if (framesView === null) {
      framesView = order.map((key) => frames.get(key)).filter(Boolean)
    }
    return {
      frames: framesView,
      streamText,
      status,
      fault,
      handoff,
      handoffWarn,
      sessionId,
    }
  }

  function emit() {
    const snapshot = state()
    for (const listener of listeners) listener(snapshot)
  }

  /** 订阅；返回退订函数。 */
  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  /** 应用一帧。 */
  function apply(frame) {
    if (frame.kind === 'snapshot') {
      const incoming =
        typeof frame.sessionId === 'string' && frame.sessionId.length > 0 ? frame.sessionId : null
      const snapshotSeq = maxSeqOf(frame.frames)
      // BAH-2026-11-29-008：同一会话代次的旧快照不得把状态回退（重连乱序到达）；
      // 新代（sessionId 变化）才允许显式重置。
      if (incoming !== null && incoming === sessionId && snapshotSeq < lastSeq) return
      frames.clear()
      order = []
      framesView = null
      handoff = null
      handoffWarn = null
      seenDeltas.clear()
      lastSeq = snapshotSeq
      sessionId = incoming
      for (const item of frame.frames) put(item)
      streamText = ''
      emit()
      return
    }

    if (frame.kind === 'delta') {
      // BAH-2026-11-29-008：delta 按稳定 ID 去重（K-01）。
      // 同一片补发两次不得拼出重复正文；没有 deltaId 时保持原行为（旧服务端兼容）。
      if (typeof frame.deltaId === 'string') {
        if (seenDeltas.has(frame.deltaId)) return
        seenDeltas.add(frame.deltaId)
      }
      streamText += frame.text
      emit()
      return
    }

    // BAH-2026-11-29-008：归约入口的单调闸——只推进 maxSeq 不够，
    // 重复/乱序/回退的帧会把工具与资金状态拉回旧值（显示层账实不一致）。
    if (typeof frame.seq === 'number') {
      if (frame.seq <= lastSeq) return
      lastSeq = frame.seq
    }

    put(frame)
    // 一轮的开始 / 结束都作废草稿：
    // - `turn/end` 可能是 `failed` / `aborted` / `guard-stopped`，没有权威助手消息来收口，
    //   不在这里清就是"半句话永久残留"，下一轮 delta 还会接在它后面；
    // - `turn/start` 是新一轮的边界，上一轮的残稿不该跨轮活着。
    if (frame.kind === 'turn') {
      streamText = ''
      // BAH-008：delta 幂等键只在当轮有效（新轮可能复用流序号）
      seenDeltas.clear()
    }
    // 权威**助手**消息到达 → 丢弃草稿（避免"半句话永久残留"）。
    // 不能用任意 message 清：运行时上下文 / 纠正文本也是 message，会把正在生成的草稿抹掉。
    if (frame.kind === 'message' && frame.role === 'assistant') streamText = ''
    emit()
  }

  function put(frame) {
    framesView = null
    const key = frameKey(frame)
    if (!frames.has(key)) order.push(key)
    frames.set(key, frame)
    // 接管帧单独暴露：横幅只看"最近一次接管状态"，不随对话流滚动。
    if (frame.kind === 'handoff') handoff = frame
    if (frame.kind === 'handoff-warn') handoffWarn = frame
  }

  function setStatus(next) {
    if (status === next) return
    status = next
    emit()
  }

  function setFault(next) {
    fault = next
    emit()
  }

  function reset() {
    frames.clear()
    order = []
    framesView = null
    streamText = ''
    status = 'connecting'
    fault = null
    handoff = null
    handoffWarn = null
    sessionId = null
    seenDeltas.clear()
    lastSeq = 0
    emit()
  }

  return { apply, subscribe, state, setStatus, setFault, reset }
}

/** 帧集合里的最大 seq（没有带 seq 的帧时为 0）。 */
function maxSeqOf(frames) {
  let max = 0
  for (const frame of frames ?? []) {
    if (typeof frame?.seq === 'number' && frame.seq > max) max = frame.seq
  }
  return max
}

/** 取最近一条审批（未收尾的）。 */
export function pendingApproval(states) {
  const closed = new Set(
    states
      .filter((frame) => frame.kind === 'approval-closed')
      .map((frame) => frame.ticketId),
  )
  let latest = null
  for (const frame of states) {
    if (frame.kind === 'approval' && !closed.has(frame.ticketId)) latest = frame
  }
  return latest
}

/** 取某一票据的结论帧。 */
export function approvalDecision(states, ticketId) {
  for (let index = states.length - 1; index >= 0; index -= 1) {
    const frame = states[index]
    if (frame.kind === 'approval-closed' && frame.ticketId === ticketId) return frame
  }
  return null
}
