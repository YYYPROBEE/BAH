/**
 * cookie 读取的唯一实现（BAH-2026-12-02）。
 *
 * 重点不是"能读正常值"，是**畸形百分号编码不得抛**：
 * `bah_csrf=%E0%A4%A` 曾让登录/改密在提交前抛 `URIError`，表单却没有任何错误文案。
 */

import { afterEach, describe, expect, it } from 'vitest'

import { readCookie } from './cookies.js'

afterEach(() => {
  document.cookie = 'bah_csrf=; Max-Age=0; path=/'
})

describe('cookies · readCookie', () => {
  it('正常百分号编码可解码', () => {
    document.cookie = 'bah_csrf=tok%2B1; path=/'
    expect(readCookie('bah_csrf')).toBe('tok+1')
  })

  it('畸形百分号编码返回空串，不抛 URIError', () => {
    document.cookie = 'bah_csrf=%E0%A4%A; path=/'
    expect(() => readCookie('bah_csrf')).not.toThrow()
    expect(readCookie('bah_csrf')).toBe('')
  })

  it('没有该 cookie 时返回空串', () => {
    expect(readCookie('not-there')).toBe('')
  })
})
