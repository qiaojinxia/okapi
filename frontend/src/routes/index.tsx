import { createFileRoute, redirect } from '@tanstack/react-router'
import { AuthEntryError, AuthEntryPage } from '@/features/auth/AuthEntryPage'
import { LoadingState } from '@/components/ui/state'
import { fetchMe } from '@/hooks/use-auth'
import { ApiError, clearKey, getKey, getLoginMode } from '@/lib/api'
import { queryClient } from '@/lib/query-client'
import { qk } from '@/lib/query-keys'

export const Route = createFileRoute('/')({
  beforeLoad: async ({ location }) => {
    // OAuth must exchange the new web session before checking an older local key.
    if (new URLSearchParams(location.searchStr).get('oauth') === 'done') return
    const key = getKey()
    const cookieAccount = key === null && getLoginMode() === 'account'
    if (!cookieAccount && !key?.trim()) {
      if (key !== null) clearKey()
      return
    }
    try {
      // 写入 qk.me 缓存，随后重定向到 /portal 时 useMe 直接复用，省去一次重复 /api/me 往返。
      await queryClient.fetchQuery({
        queryKey: qk.me,
        queryFn: () => fetchMe(key ?? undefined),
        staleTime: 15_000,
        retry: false,
      })
    } catch (error) {
      // Only an authentication rejection invalidates the saved credential.
      // Network/5xx failures must not log the user out or create redirect loops.
      if (error instanceof ApiError && error.status === 401) {
        if (cookieAccount ? getKey() === null && getLoginMode() === 'account' : getKey() === key) clearKey()
        return
      }
      throw error
    }
    if (cookieAccount ? getKey() === null && getLoginMode() === 'account' : getKey() === key) {
      throw redirect({ to: '/portal', replace: true })
    }
  },
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: () => <LoadingState className="min-h-dvh" />,
  errorComponent: AuthEntryError,
  component: AuthEntryPage,
})
