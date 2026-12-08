import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, RouterProvider, createRouter } from '@tanstack/react-router'
import { domMax, LazyMotion, MotionConfig } from 'motion/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { useTranslation } from 'react-i18next'
import { buttonVariants } from '@/components/ui/button'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { registerAuthReset } from '@/lib/api'
import { describeError, initI18n } from '@/lib/i18n'
import { SPRING_SNAPPY } from '@/lib/motion'
import { routeTree } from './routeTree.gen'
import './index.css'

const queryClient = new QueryClient({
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

registerAuthReset(() => { void queryClient.cancelQueries(); queryClient.clear() })

function RouteErrorFallback({ error, reset }: { error: unknown; reset: () => void }) {
  return (
    <div className="mx-auto flex min-h-[50dvh] max-w-lg items-center justify-center p-6">
      <ErrorState
        message={describeError(error)}
        onRetry={() => {
          reset()
          void router.invalidate()
        }}
        className="w-full"
      />
    </div>
  )
}

function RouteNotFoundFallback() {
  const { t } = useTranslation()
  return (
    <div className="mx-auto flex min-h-[60dvh] max-w-lg items-center justify-center p-6">
      <EmptyState
        title={t('common:notFoundTitle')}
        hint={t('common:notFoundDesc')}
        action={
          <Link to="/" className={buttonVariants({ variant: 'default' })}>
            {t('common:backHome')}
          </Link>
        }
        className="w-full"
      />
    </div>
  )
}

// 悬停/聚焦导航项时零延迟预加载对应路由 JS chunk，开启滚动位置恢复，点击瞬间平滑出页
const router = createRouter({
  routeTree,
  scrollRestoration: true,
  defaultPreload: 'intent',
  defaultPreloadDelay: 0,
  defaultPreloadStaleTime: 60_000,
  defaultErrorComponent: RouteErrorFallback,
  defaultNotFoundComponent: RouteNotFoundFallback,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
  interface StaticDataRouteOption {
    /// 页面要撑满视口、表格内部滚动（大表 + 常驻分页器）。由叶子路由自己声明，
    /// 布局层用 `useMatches` 读，不再硬编码一份路径清单。
    fitViewport?: boolean | 'desktop'
  }
}

function mount(): void {
  const rootEl = document.getElementById('root')
  if (!rootEl) return
  createRoot(rootEl).render(
    <StrictMode>
      <LazyMotion features={domMax} strict>
        <MotionConfig reducedMotion="user" transition={SPRING_SNAPPY}>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </MotionConfig>
      </LazyMotion>
    </StrictMode>,
  )
}

// 语言包是单独的块：下载完再挂 React，第一帧就是译好的文案。下载失败也照样挂（文案退成原始键），
// 页面至少能用、能刷新重试，失败原因留在控制台。
void initI18n().finally(mount)
