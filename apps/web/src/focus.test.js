/**
 * 模态焦点工具（BAH-2026-12-02）。
 *
 * 三个模态共用同一份判据：`summary` 可聚焦、hidden/disabled 排除、
 * activeElement 不在列表内时强制回列表、focusin 跑到外面拉回。
 */

import { afterEach, expect, it } from 'vitest'

import { focusablesIn, keepFocusInside, trapTab } from './focus.js'

const roots = []

function makeRoot() {
  const root = document.createElement('div')
  root.tabIndex = -1
  const first = document.createElement('button')
  first.textContent = 'first'
  const disabled = document.createElement('button')
  disabled.disabled = true
  const last = document.createElement('button')
  last.textContent = 'last'
  const details = document.createElement('details')
  const summary = document.createElement('summary')
  summary.textContent = 'more'
  const insideDetails = document.createElement('button')
  insideDetails.textContent = 'inside closed details'
  details.append(summary, insideDetails)
  const hiddenBox = document.createElement('div')
  hiddenBox.hidden = true
  const hiddenButton = document.createElement('button')
  hiddenButton.textContent = 'hidden'
  hiddenBox.append(hiddenButton)
  root.append(first, disabled, details, last, hiddenBox)
  document.body.append(root)
  roots.push(root)
  return { root, first, disabled, last, summary, insideDetails, hiddenButton }
}

afterEach(() => {
  for (const root of roots.splice(0)) root.remove()
})

it('focusablesIn：包含 summary，排除 disabled、hidden 子树与关闭 details 的内部按钮', () => {
  const { root, first, last, summary, insideDetails, hiddenButton, disabled } = makeRoot()
  const list = focusablesIn(root)
  expect(list).toContain(first)
  expect(list).toContain(last)
  expect(list).toContain(summary)
  expect(list).not.toContain(disabled)
  expect(list).not.toContain(hiddenButton)
  expect(list).not.toContain(insideDetails)
})

it('trapTab：末项 Tab 回首项；首项 Shift+Tab 回末项', () => {
  const { root, first, last } = makeRoot()
  last.focus()
  const forward = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true })
  expect(trapTab(forward, root)).toBe(true)
  expect(forward.defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(first)

  const backward = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true })
  expect(trapTab(backward, root)).toBe(true)
  expect(document.activeElement).toBe(last)
})

it('trapTab：activeElement 不在列表内时强制回列表', () => {
  const { root, first } = makeRoot()
  root.focus()
  const event = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true })
  expect(trapTab(event, root)).toBe(true)
  expect(document.activeElement).toBe(first)
})

it('keepFocusInside：外部 focusin 拉回；释放后不再拦截', () => {
  const { root, first } = makeRoot()
  const outside = document.createElement('button')
  document.body.append(outside)
  const release = keepFocusInside(root, () => true)

  outside.focus()
  outside.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  expect(document.activeElement).toBe(first)

  release()
  outside.focus()
  outside.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  expect(document.activeElement).toBe(outside)
  outside.remove()
})
