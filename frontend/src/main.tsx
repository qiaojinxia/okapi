import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, RouterProvider, createRouter } from '@tanstack/react-router'
import { LazyMotion, MotionConfig } from 'motion/react'
import type { FeatureBundle, LazyFeatureBundle } from 'motion/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { useTranslation } from 'react-i18next'
import { buttonVariants } from '@/components/ui/button'
import { EmptyState, ErrorState } from '@/components/ui/state'
import { toast } from '@/components/ui/toast'
import { registerAuthReset } from '@/lib/api'
import { describeError, initI18n } from '@/lib/i18n'
import { SPRING_SNAPPY } from '@/lib/motion'
import { routeTree } from './routeTree.gen'
import './index.css'

const queryClient = new QueryClient({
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

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: {
      /// 错误已在表单里就地显示，全局不再弹提示
      inlineError?: boolean
    }
  }
}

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

function mount(features: FeatureBundle | LazyFeatureBundle): void {
  const rootEl = document.getElementById('root')
  if (!rootEl) return
  createRoot(rootEl).render(
    <StrictMode>
      <LazyMotion features={features} strict>
        <MotionConfig reducedMotion="user" transition={SPRING_SNAPPY}>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </MotionConfig>
      </LazyMotion>
    </StrictMode>,
  )
}

/// 首屏地址各层路由的代码块现在就开始下载：路由要等语言包到了、React 挂上、beforeLoad 跑完才去拉，
/// 每一步都是一次往返。这里只发请求不等结果，下载失败交给路由自己的加载重试。
function warmInitialRoute(): void {
  try {
    for (const route of router.getMatchedRoutes(router.latestLocation.pathname)[0]) {
      void router.loadRouteChunk(route)?.catch(() => undefined)
    }
  } catch {
    // 预热只是提速，匹配失败照常走路由自己的加载
  }
}

// 语言包是单独的块：下载完再挂 React，第一帧就是译好的文案。下载失败也照样挂（文案退成原始键），
// 页面至少能用、能刷新重试，失败原因留在控制台。
// 动画特性包（含布局动画）也不进入口：和语言包并行下载，挂载前一起到位，首帧动画行为不变。
const loadMotionFeatures = () => import('@/lib/motion-features').then((mod) => mod.default)
const motionFeatures = loadMotionFeatures()
warmInitialRoute()
void Promise.allSettled([
  initI18n({ admin: router.latestLocation.pathname.startsWith('/admin') }),
  motionFeatures,
]).then(([, features]) => {
  // 特性包没拉下来也照样挂：交给 LazyMotion 自己再取一次，取到之前组件静态渲染、没有动画
  mount(features.status === 'fulfilled' ? features.value : loadMotionFeatures)
})
