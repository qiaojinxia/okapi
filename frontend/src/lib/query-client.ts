import { MutationCache, QueryClient } from '@tanstack/react-query'
import { toast } from '@/components/ui/toast'
import { registerAuthReset } from '@/lib/api'
import { describeError } from '@/lib/i18n'

export const queryClient = new QueryClient({
  // 写操作失败缺省弹一条错误提示。自己写了 onError 的（回滚乐观更新、换文案、就地显示）照旧只走自己的；
  // 在表单里就地显示错误、不要再弹提示的，声明 `meta: { inlineError: true }`。
  mutationCache: new MutationCache({
    onError: (error, _variables, _onMutateResult, mutation) => {
      if (mutation.options.onError || mutation.meta?.inlineError) return
      toast.error(describeError(error))
    },
  }),
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      // 切页短缓存：20s 内在侧栏来回切页直接秒出缓存，写操作由各页 invalidateQueries 即时刷新
      staleTime: 20_000,
      gcTime: 10 * 60_000,
    },
  },
})

registerAuthReset(() => {
  void queryClient.cancelQueries()
  queryClient.clear()
})

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: {
      /// 错误已在表单里就地显示，全局不再弹提示
      inlineError?: boolean
    }
  }
}
