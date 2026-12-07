import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const fixtureKey = 'fixture-display-login-secret'

async function prepare(page: Page, initial: number | null = null) {
  const state = {
    value: initial as number | null,
    posts: [] as Array<{ key: string; value: unknown }>,
  }
  await page.addInitScript((key) => {
    localStorage.setItem('okapi.key', key)
    localStorage.setItem('okapi.lang', 'zh-CN')
  }, fixtureKey)
  await page.route('**/*', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.isNavigationRequest()) {
      return route.fulfill({
        path: fileURLToPath(new URL('../dist/index.html', import.meta.url)),
        contentType: 'text/html',
      })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()

    if (path === '/admin/settings' && request.method() === 'POST') {
      const body = request.postDataJSON() as { key: string; value: unknown }
      state.posts.push(body)
      if (body.key === 'money_decimal_places') {
        state.value = typeof body.value === 'number' ? body.value : null
      }
      return route.fulfill({ json: { ok: true, requires_publish: false } })
    }

    if (path === '/admin/settings/money_decimal_places') {
      return route.fulfill({ json: { key: 'money_decimal_places', value: state.value } })
    }
    if (path === '/admin/settings') {
      return route.fulfill({
        json: {
          data: [
            {
              key: 'money_decimal_places',
              value: state.value ?? 2,
              is_secret: false,
              configured: state.value !== null,
              updated_at: null,
            },
          ],
        },
      })
    }
    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          key_id: 1,
          role: 100,
          permissions: ['*'],
          group: 'default',
          balance_micro: 650_117_900,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
          money_decimal_places: state.value ?? 2,
        },
      })
    }
    if (path === '/admin/logs') {
      return route.fulfill({
        json: {
          data: [
            {
              id: 1,
              request_id: 'req-decimals-1',
              user_id: 1,
              username: 'alice',
              model: 'claude-sonnet-4-6',
              channel_id: 1,
              channel_name: 'co',
              status: 20,
              usage: {
                prompt_tokens: 100,
                completion_tokens: 50,
                cached_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                input_unit: 'tokens',
              },
              amount_micro: 316_447,
              original_amount_micro: 316_447,
              discount_micro: 0,
              upstream_cost_micro: 200_000,
              latency_ms: 800,
              ttft_ms: 200,
              is_stream: true,
              client_type: 'claude_code',
              ts: '2026-12-07 03:00:00',
              created_at: '2026-12-07T03:00:00Z',
            },
          ],
          total: 1,
          next_before: null,
        },
      })
    }
    if (path === '/admin/logs/stat') {
      return route.fulfill({
        json: {
          requests: 1,
          errors: 0,
          error_rate_bp: 0,
          prompt_tokens: 100,
          completion_tokens: 50,
          cached_tokens: 0,
          cache_hit_bp: 0,
          amount_micro: 316_447,
          users: 1,
          rpm: 1,
          tpm: 150,
        },
      })
    }
    if (path.startsWith('/admin/settings/')) {
      return route.fulfill({ json: { value: null } })
    }
    return route.fulfill({ json: { data: [] } })
  })
  return state
}

test('显示设置：默认 2 位小数，切换 4 位 / 6 位 / 0 位即时生效于顶栏与日志消费', async ({ page }) => {
  const state = await prepare(page)
  await page.goto('/admin/settings?tab=display')

  await expect(page.getByRole('tab', { name: '显示', exact: true })).toHaveAttribute('aria-selected', 'true')
  const select = page.getByRole('combobox', { name: '显示精度', exact: true })
  await expect(select).toHaveValue('2')

  const preview = page.getByTestId('money-decimals-preview')
  await expect(preview).toContainText('US$650.12')
  await expect(preview).toContainText('US$0.32')
  await expect(preview).toContainText('US$10.00')

  // 顶栏余额默认展示 2 位小数
  await expect(page.locator('header').first()).toContainText('US$650.12')

  const save = page.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeDisabled()

  // 改为 4 位小数：预览实时变化，保存后顶栏余额立刻切到 4 位
  await select.selectOption('4')
  await expect(preview).toContainText('US$650.1179')
  await expect(preview).toContainText('US$0.3164')
  await expect(preview).toContainText('US$10.00')
  await save.click()
  await expect.poll(() => state.posts).toEqual([{ key: 'money_decimal_places', value: 4 }])
  await expect(page.locator('header').first()).toContainText('US$650.1179')
  await expect(save).toBeDisabled()

  // 改为 6 位小数后切到日志页，消费列展示完整 6 位小数
  await select.selectOption('6')
  await expect(preview).toContainText('US$0.316447')
  await save.click()
  await expect.poll(() => state.posts.length).toBe(2)

  await page.goto('/admin/logs')
  await expect(page.locator('tbody')).toContainText('US$0.316447')

  // 回到显示设置，点「恢复默认（2 位小数）」并保存，日志页立即恢复 2 位小数
  await page.goto('/admin/settings?tab=display')
  await page.getByRole('button', { name: '恢复默认（2 位小数）' }).click()
  await expect(select).toHaveValue('2')
  await save.click()
  await expect.poll(() => state.posts.at(-1)).toEqual({ key: 'money_decimal_places', value: 2 })
  await expect(page.locator('header').first()).toContainText('US$650.12')

  await page.goto('/admin/logs')
  await expect(page.locator('tbody')).toContainText('US$0.32')
  await expect(page.locator('tbody')).not.toContainText('US$0.316447')
})

test('高级设置展示金额小数位数摘要并可直达显示页签', async ({ page }) => {
  await prepare(page, 4)
  await page.goto('/admin/settings?tab=values')
  const card = page.getByRole('article', { name: '金额小数位数' })
  await expect(card).toContainText('4 位小数')
  await card.getByRole('button').click()
  await expect(page.getByRole('tab', { name: '显示', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('combobox', { name: '显示精度', exact: true })).toHaveValue('4')
})
