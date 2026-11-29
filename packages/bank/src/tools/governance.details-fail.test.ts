/**
 * BAH-2026-11-29-034：明细构造异常必须 fail-closed（不签票、不询问）。
 *
 * `detailsForCall` 的现行契约是"不抛错"；这里用模块桩模拟"未来改动真的抛了"，
 * 把降级行为钉成机械判据：票据不得签发，调用以 `approval-details-unavailable` 失败。
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('./approval-details.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./approval-details.ts')>()
  return {
    ...actual,
    detailsForCall: async () => {
      throw new Error('details-boom')
    },
  }
})

import { createPipelineHarness } from './testing.ts'

/** 与 governance 用例同参的那一笔（黄级，正常路径会签票并询问）。 */
const TRANSFER_800 = {
  amount: 800,
  payee: { name: '王建国', phone: '13900002222' },
  remark: '房租',
}

describe('BAH-034 · 明细不可用 ⇒ fail-closed', () => {
  it('明细构造抛错：调用失败、码为 approval-details-unavailable，且不签票不询问', async () => {
    const h = createPipelineHarness({ approval: 'allowed-once' })
    try {
      const execution = await h.run('transfer_create', TRANSFER_800)
      expect(execution.result.isError).toBe(true)
      expect(execution.result.code).toBe('approval-details-unavailable')
      const types = h.events().map((event) => event.type)
      expect(types).not.toContain('approval/asked')
      expect(types).not.toContain('ticket/issued')
    } finally {
      await h.dispose()
    }
  })
})
