import { useEffect, useRef } from 'react'

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([type=hidden]):not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

/// 当前活跃的模态层栈（后进先出）；只有栈顶拦截 Tab。
const stack: React.RefObject<HTMLElement | null>[] = []
let originalOverflow = ''
export function isTopModal(panel: React.RefObject<HTMLElement | null>) {
  return stack[stack.length - 1] === panel
}

function focusable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert], [hidden]') && el.getClientRects().length > 0,
  )
}

// 弹出框挂在 body 下，通过当前模态层的触发按钮确认归属。
function focusedPopover(root: HTMLElement) {
  const popup = document.activeElement?.closest<HTMLElement>('[data-slot="popover"][role="dialog"]')
  if (!popup?.id) return
  const trigger = root.querySelector<HTMLElement>(`[aria-expanded="true"][aria-controls="${CSS.escape(popup.id)}"]`)
  if (trigger) return { popup, trigger }
}

export function isBehindModal(node: HTMLElement | null) {
  const root = stack.at(-1)?.current
  return !!root && !root.contains(node) && !focusedPopover(root)?.popup.contains(node)
}

/// 模态层（抽屉 / 确认框）的焦点收口。
///
/// 为什么需要：这两个组件此前只做了"打开时把焦点送进去"，但焦点进去之后并不被关住——
/// 一路 Tab 会走到抽屉背后的表格与侧栏上去，屏幕阅读器读的是被 `aria-modal` 声明为
/// 不存在的内容，键盘用户则完全看不出焦点跑哪去了。关闭后焦点又落回 `<body>`，
/// 刚才点"编辑"的那一行位置就此丢失，要重新 Tab 几十次才回得去。
///
/// 三件事：进场把焦点送进 `initial`（缺省第一个可聚焦元素）、Tab / Shift+Tab 在层内循环、
/// 退场把焦点还给打开它的那个元素。
///
/// 层叠：确认框常常开在抽屉之上，此时抽屉的 `open` 仍是 true。只让**栈顶**那一层拦 Tab，
/// 否则两层各拦各的，焦点会被下层抽屉拽回去，确认框里根本走不动。
export function useModalFocus(
  open: boolean,
  panel: React.RefObject<HTMLElement | null>,
  /// 进场首选焦点：抽屉给第一个输入框，确认框给"确认"按钮。缺省取第一个可聚焦元素。
  initial?: (root: HTMLElement) => HTMLElement | null | undefined,
  onDismiss?: () => void,
) {
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss
  useEffect(() => {
    if (!open) return undefined
    // 记住开启者：可能是列表里的某个按钮，关闭后要还回去
    const opener = document.activeElement as HTMLElement | null
    // 锁在根元素 `html` 的 overflowY 而非 `body.overflow`：
    // 因为 html 设了 `overflow-x: clip`，若给 body 设 `overflow: hidden`，body 会变成 scrollTop=0 的
    // 独立滚动容器，导致页面已滚动时侧栏 / 顶栏 / 厂商栏的 `position: sticky` 全部瞬间脱锚上跳。
    if (stack.length === 0) {
      originalOverflow = document.documentElement.style.overflowY
      document.documentElement.style.overflowY = 'hidden'
    }
    stack.push(panel)

    if (panel.current?.getAttribute('role') === 'alertdialog') initial?.(panel.current)?.focus({ preventScroll: true })
    const timer = window.setTimeout(() => {
      const root = panel.current
      if (!root || !isTopModal(panel)) return
      // 这 30ms 里焦点已经落进层内某个控件（手快的人点进了别的字段、自动填充、`autoFocus`）：
      // 别再把它拽回第一个输入框，否则紧接着敲的字会进错字段
      const active = document.activeElement
      if (active !== null && active !== root && (root.contains(active) || focusedPopover(root))) return
      const first = initial?.(root) ?? focusable(root)[0]
      first?.focus({ preventScroll: true })
    }, 30)

    const onKey = (e: KeyboardEvent) => {
      if (!isTopModal(panel) || e.isComposing || e.defaultPrevented) return
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopImmediatePropagation(); dismiss.current?.(); return
      }
      if (e.key !== 'Tab') return
      const root = panel.current
      if (!root) return
      const items = focusable(root)
      if (items.length === 0) { e.preventDefault(); return }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement as HTMLElement | null
      const nested = focusedPopover(root)
      if (nested) {
        const fields = focusable(nested.popup)
        if (active !== fields.at(e.shiftKey ? 0 : -1) && !(e.shiftKey && active === nested.popup)) return
        e.preventDefault()
        const next = e.shiftKey ? nested.trigger : items[items.indexOf(nested.trigger) + 1] ?? first
        next.focus({ preventScroll: true })
        return
      }
      // 焦点已在层外（浏览器地址栏回来、或上一轮被别处抢走）→ 拉回边界
      if (active === null || !root.contains(active)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus({ preventScroll: true })
        return
      }
      if (e.shiftKey && active === first) {
        e.preventDefault()
        last.focus({ preventScroll: true })
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus({ preventScroll: true })
      }
    }
    document.addEventListener('keydown', onKey)

    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('keydown', onKey)
      const at = stack.lastIndexOf(panel)
      if (at >= 0) stack.splice(at, 1)
      // 放弃修改会同时卸载确认框与抽屉；等两层都出栈再决定归焦目标。
      if (stack.length === 0) document.documentElement.style.overflowY = originalOverflow
      queueMicrotask(() => {
        if (opener?.isConnected && !opener.closest('[inert]') && (!stack.length || stack.at(-1)?.current?.contains(opener))) {
          opener.focus({ preventScroll: true })
        }
      })
    }
  }, [open, panel, initial])
}
