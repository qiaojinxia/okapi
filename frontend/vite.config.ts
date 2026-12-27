import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Plugin } from 'vite'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { constants as zlibConstants, brotliCompressSync, gzipSync } from 'node:zlib'

// dev 代理指向 console 角色（OKAPI_CONSOLE_BIND 缺省 127.0.0.1:8081）
const CONSOLE = 'http://127.0.0.1:8081'

const COMPRESSIBLE_EXT = /\.(?:js|css|html|svg|json)$/
const COMPRESS_MIN_BYTES = 512

/**
 * 构建产物落盘后生成 `.br` / `.gz` 预压缩伴生文件（零三方依赖，仅用 Node 内置 `zlib`），
 * 供 `okapi-console` 的嵌入式静态托管与 `ServeDir::precompressed_br/gzip` 零 CPU 直出。
 *
 * 必须在 `writeBundle` 阶段（所有 `generateBundle` 后置插件如 `vite:build-import-analysis`
 * 完成 `__VITE_PRELOAD__` 替换、`vite:build-html` 写出 `index.html` 之后）压缩磁盘最终文件，
 * 避免把尚未替换占位符的中间 chunk 压进 `.br`/`.gz`。
 */
function precompressAssets(): Plugin {
  let resolvedOutDir = ''
  return {
    name: 'okapi-precompress-assets',
    apply: 'build',
    configResolved(config) {
      resolvedOutDir = resolve(config.root, config.build.outDir)
    },
    writeBundle: {
      order: 'post',
      handler(options) {
        const outDir = options.dir ? resolve(options.dir) : resolvedOutDir
        if (!outDir) return
        const walk = (dir: string) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const fullPath = join(dir, entry.name)
            if (entry.isDirectory()) {
              walk(fullPath)
              continue
            }
            if (!entry.isFile() || !COMPRESSIBLE_EXT.test(entry.name)) continue
            const raw = readFileSync(fullPath)
            if (raw.byteLength < COMPRESS_MIN_BYTES) continue
            const br = brotliCompressSync(raw, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
              },
            })
            if (br.byteLength < raw.byteLength) {
              writeFileSync(`${fullPath}.br`, br)
            }
            const gz = gzipSync(raw, { level: 9 })
            if (gz.byteLength < raw.byteLength) {
              writeFileSync(`${fullPath}.gz`, gz)
            }
          }
        }
        walk(outDir)
      },
    },
  }
}

export default defineConfig({
  plugins: [
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    precompressAssets(),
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
              minShareCount: 3,
              priority: 10,
            },
            {
              // 拆分 ui-shared（原 154 KB 单块）为三层：登录页/公开价目页只拉极小 ui-core，不拖入导航外壳与大表组件
              name: 'ui-core',
              test: /src[\\/]components[\\/]ui[\\/](?:button|badge|card|input|state|alert|skeleton|toast|tooltip|checkbox|copy-button|switch)\./,
              minShareCount: 2,
              priority: 7,
            },
            {
              name: 'ui-shell',
              test: /src[\\/]components[\\/](?:layout|sidebar-nav|brand|powered-by|notice-center|appearance-controls)\./,
              minShareCount: 2,
              priority: 6,
            },
            {
              name: 'ui-data',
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
