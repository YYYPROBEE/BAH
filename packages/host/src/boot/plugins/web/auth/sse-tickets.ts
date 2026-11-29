/**
 * BAH-2026-11-29-005 / K-07：一次性短期 SSE 票据。
 *
 * 背景：`EventSource` 不能自定义 `Authorization`，旧实现把客户/坐席 Bearer 拼进
 * `GET /api/events?token=`——长期凭证由此进入代理日志、访问日志、APM 与浏览器历史。
 *
 * 现在的契约：
 * 1. 客户端先 `POST /api/events/ticket`（Bearer 走**请求头**）换一张一次性票据；
 * 2. `GET /api/events?ticket=` 只接受这种票据：**核销即毁**、30s 有效、绑定签发主体；
 * 3. URL 里出现的只是一次性短寿命值，泄漏也不等于交出会话凭证；
 *    长期 Bearer 一律不得出现在任何请求 URL 里。
 *
 * 存内存即可：票据只用于"本进程内建立一条 SSE 连接"，进程重启即全部失效（客户端重连
 * 会重新换票），不需要落盘，也不该落盘。
 */

import { randomBytes } from 'node:crypto'

import type { Principal } from '@bah/util'

/** 票据寿命：足够一次连接建立，短到"捡到也用不了"。 */
export const SSE_TICKET_TTL_MS = 30_000

/** 内存上限（防刷爆：每个条目只是一次性随机串）。 */
const MAX_TICKETS = 512

interface Entry {
  readonly principal: Principal
  readonly expiresAt: number
}

export interface SseTicket {
  readonly ticket: string
  readonly expiresAt: number
}

export interface SseTicketStore {
  /** 为某个已认证主体签发票据。 */
  issue(principal: Principal, at: number): SseTicket
  /** 核销：一次性 + 未过期才返回主体；任何失败都返回 `undefined`（不区分原因）。 */
  consume(ticket: string, at: number): Principal | undefined
  /** 当前存活票据数（观测用）。 */
  readonly size: number
}

export function createSseTicketStore(): SseTicketStore {
  const entries = new Map<string, Entry>()

  return {
    issue(principal, at) {
      // 先清过期再限容：正常流量下不会触到上限
      for (const [key, entry] of entries) {
        if (entry.expiresAt <= at) entries.delete(key)
      }
      if (entries.size >= MAX_TICKETS) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      const ticket = randomBytes(24).toString('hex')
      const expiresAt = at + SSE_TICKET_TTL_MS
      entries.set(ticket, { principal, expiresAt })
      return { ticket, expiresAt }
    },
    consume(ticket, at) {
      const entry = entries.get(ticket)
      // 一次性：不管成不成功都先删掉，重放同一串永远不再有效
      entries.delete(ticket)
      if (entry === undefined || entry.expiresAt <= at) return undefined
      return entry.principal
    },
    get size() {
      return entries.size
    },
  }
}
