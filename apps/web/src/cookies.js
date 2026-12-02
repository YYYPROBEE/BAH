/**
 * cookie 读取（唯一实现）。
 *
 * 三处都要读 CSRF double-submit（`transport.js` / `auth.js` / `password.js`）。
 * 之前各写一份，transport 修了畸形百分号编码的 try/catch，另外两份没修：
 * `bah_csrf=%E0%A4%A` 会让登录/改密在提交前抛 `URIError`，表单却没有任何文案。
 * 解不开就按"没有令牌"处理——服务端 403 兜底，比整页挂掉诚实。
 */

/**
 * 读一个 cookie；没有 / 解码失败 / 非浏览器环境一律返回空串。
 *
 * @param {string} name
 * @returns {string}
 */
export function readCookie(name) {
  if (typeof document === 'undefined') return ''
  for (const part of String(document.cookie ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== name) continue
    const raw = part.slice(index + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return ''
    }
  }
  return ''
}
