import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

// dev 代理指向 console 角色（OKAPI_CONSOLE_BIND 缺省 127.0.0.1:8081）
const CONSOLE = 'http://127.0.0.1:8081'

export default defineConfig({
  plugins: [
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rolldownOptions: {
      output: {
        // 收敛碎片化的三方与共用 UI 分块（原本 160+ 个微小 chunk），
        // 保持图表（Recharts）与动画特性包（motion-features）独立按需异步加载。
        // 关闭 includeDependenciesRecursively，防止 recharts 把 clsx 等通用小库吸走导致首屏误预加载。
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|scheduler|use-sync-external-store)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-tanstack',
              test: /node_modules[\\/]@tanstack[\\/]/,
              priority: 25,
            },
            {
              // 仅捕获图表库本身及其专属依赖，绝不吸纳 react / clsx / use-sync-external-store 等公共库，
              // 确保非图表页面和登录页完全零预加载 Recharts（~390 KB）。
              name: 'vendor-recharts',
              test: /node_modules[\\/](recharts|d3-|victory-vendor|react-smooth|internmap|delaunator|robust-predicates|es-toolkit|immer|redux|@reduxjs|reselect|eventemitter3|tiny-invariant|decimal\.js-light|react-is)/,
              priority: 20,
            },
            {
              name: 'vendor-i18n',
              test: /node_modules[\\/](i18next|react-i18next)[\\/]/,
              priority: 15,
            },
            {
              name: 'vendor-icons',
              test: /node_modules[\\/]lucide-react[\\/]/,
              priority: 10,
            },
            {
              name: 'ui-shared',
              test: /src[\\/]components[\\/](?!ui[\\/]time-chart-plot)/,
              minShareCount: 2,
              priority: 5,
            },
            {
              name: 'shared-lib',
              test: /src[\\/](?:lib|hooks)[\\/](?!motion-features)/,
              minShareCount: 2,
              priority: 4,
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': CONSOLE,
      '/admin': CONSOLE,
      '/auth': CONSOLE,
      '/pay': CONSOLE,
      '/mcp': CONSOLE,
      '/healthz': CONSOLE,
    },
  },
})
