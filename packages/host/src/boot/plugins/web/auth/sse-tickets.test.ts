/**
 * BAH-2026-11-29-005 / K-07：一次性 SSE 票据。
 *
 * 钉三条：一次性（重放即 401）、短寿命（过期即失效）、绑定主体（票据不放大权限）。
 */

import { describe, expect, it } from 'vitest'

import { normalizePrincipal, parseTenantId } from '@bah/util'

import { createSseTicketStore, SSE_TICKET_TTL_MS } from './sse-tickets.ts'

const principal = normalizePrincipal({
  tenantId: parseTenantId('t-demo'),
  userId: 'svc:web',
  roles: ['customer'],
  source: 'demo-config',
})

describe('BAH-005 · 一次性 SSE 票据', () => {
  it('签发后可核销一次；同一串重放不再有效', () => {
    const store = createSseTicketStore()
    const { ticket, expiresAt } = store.issue(principal, 1_000)
    expect(expiresAt).toBe(1_000 + SSE_TICKET_TTL_MS)

    expect(store.consume(ticket, 1_500)).toEqual(principal)
    expect(store.consume(ticket, 1_500)).toBeUndefined()
    expect(store.size).toBe(0)
  })

  it('过期票据一律失效（哪怕从未用过）', () => {
    const store = createSseTicketStore()
    const { ticket } = store.issue(principal, 1_000)
    expect(store.consume(ticket, 1_000 + SSE_TICKET_TTL_MS)).toBeUndefined()
    expect(store.consume(ticket, 1_000 + SSE_TICKET_TTL_MS + 1)).toBeUndefined()
  })

  it('未知票据 / 空串不得换出主体', () => {
    const store = createSseTicketStore()
    expect(store.consume('no-such-ticket', 1_000)).toBeUndefined()
    expect(store.consume('', 1_000)).toBeUndefined()
  })

  it('签发票据前清过期条目（不因长期运行堆积）', () => {
    const store = createSseTicketStore()
    const first = store.issue(principal, 1_000)
    // 30s TTL：第二次签发时上一张已过期，签发路径应先清掉它
    const second = store.issue(principal, 1_000 + SSE_TICKET_TTL_MS + 1)
    expect(store.size).toBe(1)
    expect(store.consume(first.ticket, 1_000 + SSE_TICKET_TTL_MS + 2)).toBeUndefined()
    expect(store.consume(second.ticket, 1_000 + SSE_TICKET_TTL_MS + 2)).toEqual(principal)
  })

  it('容量上限：超过 512 张时淘汰最旧的一张', () => {
    const store = createSseTicketStore()
    const tickets = []
    for (let index = 0; index < 513; index += 1) tickets.push(store.issue(principal, 1_000).ticket)
    expect(store.size).toBe(512)
    // 最旧的一张已被挤掉；最新的仍可核销
    expect(store.consume(tickets[0] as string, 1_100)).toBeUndefined()
    expect(store.consume(tickets[512] as string, 1_100)).toEqual(principal)
  })

  it('核销返回的是签发时绑定的主体（不是调用方自称的身份）', () => {
    const store = createSseTicketStore()
    const operator = normalizePrincipal({
      tenantId: parseTenantId('t-demo'),
      userId: 'svc:operator',
      roles: ['agent'],
      source: 'demo-config',
    })
    const { ticket } = store.issue(operator, 1_000)
    expect(store.consume(ticket, 1_100)?.userId).toBe('svc:operator')
    expect(store.consume(ticket, 1_100)).toBeUndefined()
  })
})
