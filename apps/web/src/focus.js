/**
 * 模态焦点工具（唯一实现）。
 *
 * BAH-2026-12-02：三个模态（审批 / 帮助 / 移动历史）各自写了一份"只看首尾"的
 * Tab 循环。缺口有两处：
 * 1. 焦点被脚本或浏览器移到弹窗外时，Tab 不会被拉回来；
 * 2. 可聚焦元素选择器漏了 `summary`（折叠面板的键盘入口）。
 *
 * 这里统一成：
 * - `focusablesIn()`：真实可聚焦、排除 `hidden` 子树与 disabled；
 * - `trapTab()`：首尾循环，且 activeElement 不在列表内时强制回列表；
 * - `keepFocusInside()`：`focusin` 兜底，焦点跑到弹窗外就拉回首项。
 *
 * 不依赖布局（jsdom 没有 `offsetParent`）：只用 `hidden` 属性与 `disabled`。
 */

/** 可聚焦元素选择器（`summary` 是 `<details>` 的键盘入口，不能漏）。 */
const FOCUSABLE = 'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])'

/**
 * 弹窗内真实可聚焦的元素（文档顺序）。
 *
 * @param {HTMLElement | null} root
 * @returns {HTMLElement[]}
 */
export function focusablesIn(root) {
  if (root === null || root === undefined) return []
  return [...root.querySelectorAll(FOCUSABLE)].filter((node) => {
    if (node.disabled === true || node.hidden === true || node.closest('[hidden]') !== null) return false
    // 关闭的 <details> 只暴露 summary；内部按钮由 UA 隐藏，不能进 Tab 序列。
    const closed = node.closest('details:not([open])')
    if (closed !== null && !(node.tagName === 'SUMMARY' && closed.querySelector('summary') === node)) {
      return false
    }
    return true
  })
}

/**
 * Tab / Shift+Tab 的首尾循环。
 *
 * @param {KeyboardEvent} event
 * @param {HTMLElement | null} root
 * @returns {boolean} 是否已处理（调用方无需再 preventDefault）
 */
export function trapTab(event, root) {
  if (event.key !== 'Tab') return false
  const list = focusablesIn(root)
  if (list.length === 0) return false
  const first = list[0]
  const last = list[list.length - 1]
  const active = root?.ownerDocument?.activeElement ?? null

  // 焦点不在弹窗列表内（脚本移动 / 刚被禁用）：先强制回到列表。
  if (active === null || !list.includes(active)) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
    return true
  }
  if (event.shiftKey && active === first) {
    event.preventDefault()
    last.focus()
    return true
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
    return true
  }
  return false
}

/**
 * 焦点兜底：`focusin` 落在弹窗外就拉回首项（或弹窗本体）。
 *
 * @param {HTMLElement} root 必须有 `tabindex="-1"` 才能在无子项时承接焦点
 * @param {() => boolean} isActive 弹窗是否仍处于模态态
 * @param {Document} [doc]
 * @returns {() => void} 释放监听
 */
export function keepFocusInside(root, isActive, doc = root.ownerDocument ?? document) {
  const onFocusIn = (event) => {
    if (!isActive()) return
    if (root.contains(event.target)) return
    const list = focusablesIn(root)
    ;(list[0] ?? root).focus()
  }
  doc.addEventListener('focusin', onFocusIn, true)
  return () => doc.removeEventListener('focusin', onFocusIn, true)
}
