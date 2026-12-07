import { inputClass } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  /// 等宽字形（JSON / 批量粘贴等代码输入）；缺省 true 以兼容既有调用点，普通正文传 mono={false}。
  mono?: boolean
}

/// 统一文本域原语：支持等宽（JSON / 批量粘贴）与正文（公告 / 提示词）两种字形。
export function Textarea({ mono = true, className, ...props }: TextareaProps) {
  return (
    <textarea
      className={cn(
        inputClass,
        mono ? 'w-full p-3 font-mono text-base leading-5 md:text-xs' : 'min-h-24 w-full px-3 py-2 leading-6',
        className,
      )}
      {...props}
    />
  )
}
