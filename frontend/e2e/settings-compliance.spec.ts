import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const fixtureKey = 'fixture-compliance-login-secret'

interface StoredPolicy {
  enabled: boolean
  action: 'block' | 'audit'
  words: string[]
  regex_patterns: string[]
  normalize: boolean
  exempt_admins: boolean
  exempt_groups: string[]
  max_scan_kb: number
}

async function prepare(page: Page, initial: StoredPolicy | null = null) {
  const state = {
    value: initial as StoredPolicy | null,
    posts: [] as Array<{ key: string; value: unknown }>,
    testCalls: [] as Array<{ text: string; policy: StoredPolicy | null }>,
  }

  await page.addInitScript((key) => {
    localStorage.setItem('okapi.key', key)
    localStorage.setItem('okapi.lang', 'zh-CN')
  }, fixtureKey)

  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (request.isNavigationRequest()) {
      return route.fulfill({
        path: fileURLToPath(new URL('../dist/index.html', import.meta.url)),
        contentType: 'text/html',
      })
    }
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()

    if (path === '/admin/settings/content-filter/test' && request.method() === 'POST') {
      const body = request.postDataJSON() as { text: string; policy?: StoredPolicy }
      const policy = body.policy ?? state.value
      state.testCalls.push({ text: body.text, policy: policy ?? null })
      const normalized = body.text
        .replace(/[\u200B-\u200F\uFEFF\u00AD]/g, '')
        .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
        .replace(/\u3000/g, ' ')
        .toLowerCase()
        .replace(/[ \t]+/g, ' ')
        .trim()
      const hits: Array<{ kind: 'keyword' | 'regex'; rule: string; matched: string; excerpt: string }> = []
      for (const word of policy?.words ?? []) {
        const needle = policy?.normalize === false ? word : word.toLowerCase()
        const hay = policy?.normalize === false ? body.text : normalized
        if (needle && hay.includes(needle)) {
          hits.push({ kind: 'keyword', rule: word, matched: needle, excerpt: hay })
        }
      }
      for (const pat of policy?.regex_patterns ?? []) {
        try {
          const re = new RegExp(pat, policy?.normalize === false ? '' : 'i')
          const hay = policy?.normalize === false ? body.text : normalized
          const m = re.exec(hay)
          if (m) {
            hits.push({ kind: 'regex', rule: pat, matched: m[0], excerpt: hay })
          }
        } catch {
          return route.fulfill({
            status: 400,
            json: { error: { code: 'bad_request', message: 'bad_request', type: 'okapi_error', param: 'content_filter_regex:1' } },
          })
        }
      }
      return route.fulfill({
        json: {
          enabled: policy?.enabled ?? false,
          action: policy?.action ?? 'block',
          matched: hits.length > 0,
          scanned_bytes: new TextEncoder().encode(body.text).length,
          truncated: false,
          normalized_preview: normalized,
          hits,
        },
      })
    }

    if (path === '/admin/settings' && request.method() === 'POST') {
      const body = request.postDataJSON() as { key: string; value: unknown }
      state.posts.push(body)
      if (body.key === 'content_filter') {
        state.value = body.value as StoredPolicy
      }
      return route.fulfill({ json: { ok: true, requires_publish: false } })
    }

    if (path === '/admin/settings/content_filter') {
      return route.fulfill({ json: { key: 'content_filter', value: state.value } })
    }

    if (path === '/admin/settings') {
      return route.fulfill({
        json: {
          data: [
            {
              key: 'content_filter',
              value: state.value,
              is_secret: false,
              configured: state.value !== null,
              updated_at: null,
            },
          ],
        },
      })
    }

    if (path === '/admin/groups') {
      return route.fulfill({
        json: {
          data: [
            { group_code: 'default', description: '默认分组' },
            { group_code: 'vip', description: 'VIP 豁免测试组' },
          ],
        },
      })
    }

    if (path === '/admin/audit') {
      return route.fulfill({ json: { data: [], total: 0, next_before: null } })
    }
    if (path === '/admin/audit/actions') {
      return route.fulfill({ json: { data: ['content_filter.block', 'content_filter.audit'] } })
    }

    if (path === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          key_id: 1,
          role: 100,
          permissions: ['*'],
          group: 'default',
          balance_micro: 100_000_000,
          balance_expires_at: null,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
          money_decimal_places: 2,
        },
      })
    }

    if (path.startsWith('/admin/settings/')) {
      return route.fulfill({ json: { key: path.split('/').pop(), value: null } })
    }
    return route.fulfill({ json: { data: [] } })
  })

  return state
}

test('compliance settings configures words, regex, exemptions, runs live sandbox, and jumps to audit', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const state = await prepare(page, null)

  await page.goto('/admin/settings?tab=compliance')

  await expect(page.getByRole('heading', { name: '内容合规 / 敏感词过滤' })).toBeVisible()
  await expect(page.getByTestId('content-filter-status-badge')).toHaveText('已停用')

  // Enable, switch to audit mode, add words & regex, exempt admins & vip group
  await page.getByRole('switch', { name: /启用内容合规与敏感词检查/ }).click()
  await expect(page.getByTestId('content-filter-status-badge')).toHaveText('拦截模式')

  await page.getByRole('button', { name: '仅审计放行' }).click()
  await expect(page.getByTestId('content-filter-status-badge')).toHaveText('仅审计模式')

  await page.getByRole('switch', { name: /管理员豁免/ }).click()
  const groupInput = page.locator('#content-filter-exempt-groups')
  await groupInput.fill('vip')
  await groupInput.press('Enter')

  await page.locator('#content-filter-words').fill('违禁词\n违禁词\nbad phrase')
  await expect(page.getByTestId('content-filter-word-count')).toHaveText('2 / 5000')

  await page.locator('#content-filter-regex').fill('sk-[a-z0-9]{8,}')
  await expect(page.getByTestId('content-filter-regex-count')).toHaveText('1 / 64')

  // Test unsaved draft in sandbox (including obfuscated fullwidth + zero-width text)
  await page.locator('#content-filter-test-input').fill('测试 违\u200b禁词 与 ＢＡＤ　ＰＨＲＡＳＥ 和 SK-ABCD123456')
  await page.getByRole('button', { name: '试测当前配置' }).click()

  const result = page.getByTestId('content-filter-test-result')
  await expect(result).toBeVisible()
  await expect(result).toContainText('将仅审计放行')
  await expect(result).toContainText('违禁词')
  await expect(result).toContainText('bad phrase')
  await expect(result).toContainText('sk-[a-z0-9]{8,}')
  expect(state.testCalls).toHaveLength(1)

  // Save settings and verify payload
  await page.getByRole('button', { name: '保存' }).click()
  await expect.poll(() => state.posts.length).toBe(1)
  expect(state.posts[0]).toEqual({
    key: 'content_filter',
    value: {
      enabled: true,
      action: 'audit',
      words: ['违禁词', 'bad phrase'],
      regex_patterns: ['sk-[a-z0-9]{8,}'],
      normalize: true,
      exempt_admins: true,
      exempt_groups: ['vip'],
      max_scan_kb: 256,
    },
  })

  // Jump straight to filtered audit logs
  await page.getByTestId('content-filter-audit-link').click()
  await expect(page).toHaveURL(/\/admin\/audit\?action=content_filter\./)
})

test('advanced settings renders content_filter summary and navigates to compliance tab', async ({ page }) => {
  await prepare(page, {
    enabled: true,
    action: 'block',
    words: ['违禁词', 'bad'],
    regex_patterns: ['sk-[a-z0-9]{8,}'],
    normalize: true,
    exempt_admins: false,
    exempt_groups: [],
    max_scan_kb: 256,
  })
  await page.goto('/admin/settings?tab=values')
  const card = page.getByRole('article', { name: '内容合规 / 敏感词过滤' })
  await expect(card).toContainText('拦截模式')
  await expect(card).toContainText('2 个敏感词 · 1 条正则')
  await card.getByRole('button').click()
  await expect(page.getByRole('tab', { name: '内容合规', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('content-filter-status-badge')).toHaveText('拦截模式')
})
