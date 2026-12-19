import { defineConfig } from '@playwright/test'

// 独立交互回归：使用构建产物与接口桩，无需数据库，也不修改演示账号或站点配置。
export default defineConfig({
  testDir: './e2e',
  testMatch: ['audit-regressions.spec.ts', 'audit-upgrade.spec.ts', 'profile-signins.spec.ts', 'profile.spec.ts', 'auth-routing.spec.ts', 'model-config.spec.ts', 'model-catalog.spec.ts', 'interactions.spec.ts', 'charts.spec.ts', 'catalog.spec.ts', 'request-examples.spec.ts', 'redemptions.spec.ts', 'subscriptions.spec.ts', 'wallet-sub-and-checkin.spec.ts', 'guide.spec.ts', 'write-forms.spec.ts', 'playground.spec.ts', 'missing-surfaces.spec.ts', 'oauth-maintenance.spec.ts', 'channel-controls.spec.ts', 'channel-list.spec.ts', 'channel-fetch-models.spec.ts', 'channel-dry-run.spec.ts', 'channel-verify.spec.ts', 'conversation-archive.spec.ts', 'list-writes.spec.ts', 'autocomplete.spec.ts', 'dashboard.spec.ts', 'account-mask.spec.ts', 'date-popover.spec.ts', 'hover-note.spec.ts', 'logs.spec.ts', 'tables.spec.ts', 'toolbars.spec.ts', 'user-search.spec.ts', 'user-groups.spec.ts', 'entity-search.spec.ts', 'usage-semantics.spec.ts', 'key-usage.spec.ts', 'key-copy.spec.ts', 'key-limits.spec.ts', 'security-layout.spec.ts', 'pricing-base.spec.ts', 'mcp-settings.spec.ts', 'egress.spec.ts', 'monitor.spec.ts', 'current-key.spec.ts', 'attribution.spec.ts', 'api-client.spec.ts', 'storage-failures.spec.ts', 'analytics-metrics.spec.ts', 'analytics-search.spec.ts', 'settings-timezone.spec.ts', 'settings-display.spec.ts', 'settings-compliance.spec.ts', 'phase1-ui-ux.spec.ts', 'phase2-ui-ux.spec.ts', 'display-precision.spec.ts'],
  timeout: 20_000,
  use: {
    baseURL: 'http://127.0.0.1:4175',
    viewport: { width: 1280, height: 800 },
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'pnpm exec vite preview --host 127.0.0.1 --port 4175 --strictPort',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: false,
    timeout: 20_000,
  },
})
