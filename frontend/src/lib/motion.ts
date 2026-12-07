import type { Transition } from 'motion/react'

/// 全站物理动效令牌（遵循 better-motion：无回弹 bounce=0，尺寸越大时长越长，退场快于入场）。
export const EASE_OUT = [0.2, 0, 0, 1] as const

/// 默认小幅交互弹簧（图标切换、开关、堆栈补位）。
export const SPRING_SNAPPY: Transition = { type: 'spring', duration: 0.3, bounce: 0 }

/// 共享滑动指示器弹簧（Segmented / Tabs / 侧栏激活条）。
export const SPRING_INDICATOR: Transition = { type: 'spring', duration: 0.38, bounce: 0 }

/// 抽屉大表面弹簧（有物理分量，中断时自然折返）。
export const SPRING_DRAWER: Transition = { type: 'spring', duration: 0.42, bounce: 0 }

/// 居中模态对话框弹簧。
export const SPRING_MODAL: Transition = { type: 'spring', duration: 0.32, bounce: 0 }

export const OVERLAY_ENTER: Transition = { duration: 0.2, ease: EASE_OUT }
export const OVERLAY_EXIT: Transition = { duration: 0.15, ease: EASE_OUT }

export const DRAWER_EXIT: Transition = { duration: 0.2, ease: EASE_OUT }
export const MODAL_EXIT: Transition = { duration: 0.15, ease: EASE_OUT }

export const POPOVER_ENTER: Transition = { duration: 0.22, ease: EASE_OUT }
export const POPOVER_EXIT: Transition = { duration: 0.14, ease: EASE_OUT }

export const TOOLTIP_ENTER: Transition = { duration: 0.15, ease: EASE_OUT }
export const TOOLTIP_EXIT: Transition = { duration: 0.11, ease: EASE_OUT }

/// 减弱动效偏好下退化为轻量透明度过渡（既无位移眩晕，也不生硬闪现）。
export const REDUCED_FADE: Transition = { duration: 0.08, ease: 'linear' }
