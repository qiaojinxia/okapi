import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const INDEX_HTML = fileURLToPath(new URL('../dist/index.html', import.meta.url))

function installAuth(page: Page) {
  return page.addInitScript(() => {
    localStorage.setItem('okapi.key', 'wallet-checkin-e2e-key')
    localStorage.setItem('okapi.lang', 'zh-CN')
  })
}

async function planEditor(page: Page, locale = 'zh-CN', permissions = ['*']) {
  await page.addInitScript(lang => {
    localStorage.setItem('okapi.key', 'plan-workspace-e2e')
    localStorage.setItem('okapi.lang', lang)
  }, locale)
  const posts: Record<string, unknown>[] = []
  const common = { status: 1, code_count: 0, active_subscribers: 0, group_code: null, sort_order: 7 }
  const plans = [
    { ...common, id: 1, plan_code: 'starter', display_name: 'Starter', kind: 0, grant_micro: 10_000_000,
      balance_valid_days: 90, price_micro: 0, period: null, window_hours: null, weekly_quota_micro: null, duration_days: null, description: null },
    { ...common, id: 2, plan_code: 'metered', display_name: 'Metered', kind: 1, grant_micro: 15_000_000,
      balance_valid_days: null, price_micro: 20_000_000, period: 4, window_hours: 5, weekly_quota_micro: 100_000_000,
      duration_days: 30, description: 'Coding plan', group_code: 'vip' },
  ]
  await page.route('**/*', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.isNavigationRequest()) return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    if (!/^\/(api|admin|auth)\//.test(path)) return route.continue()
    if (path === '/admin/plans' && req.method() === 'POST') {
      posts.push(req.postDataJSON())
      return route.fulfill({ json: { plan_id: 2 } })
    }
    expect(req.method()).toBe('GET')
    if (path === '/api/me') return route.fulfill({ json: { user_id: 1, key_id: 1, role: 10, group: 'default', permissions,
      balance_micro: 0, subscription_remaining_micro: 0, subscription_until_unix: 0 } })
    if (path === '/admin/groups') return route.fulfill({ json: { data: [{ group_code: 'vip' }, { group_code: 'pro' }] } })
    if (path === '/admin/plans') return route.fulfill({ json: { data: plans, total: plans.length } })
    if (path === '/api/notice') return route.fulfill({ json: { notice: null } })
    return route.fulfill({ json: { data: [] } })
  })
  await page.goto('/admin/plans')
  const work = page.locator('[data-slot="plan-workspace"]')
  const row = page.getByRole('row').filter({ hasText: 'metered' })
  await expect(row).toBeVisible()
  return { posts, work, row, preview: work.locator('aside') }
}

test('套餐工作区：充值快改升级不丢值，切订阅、切回列表及换对象确认', async ({ page }) => {
  const { posts, work, row, preview } = await planEditor(page)
  await page.getByRole('button', { name: 'starter', exact: true }).click()
  const quick = page.getByRole('dialog')
  await expect(quick.locator('#p-code')).toBeDisabled()
  await expect(quick.getByRole('group', { name: '类型' })).toHaveCount(0)
  await quick.locator('#p-grant').fill('12.5')
  await quick.locator('#p-days').fill('42.8')
  await quick.getByRole('button', { name: '转到完整配置' }).click()
  await expect(quick).toBeHidden()
  await expect(work.locator('#p-grant')).toHaveValue('12.5')
  await expect(preview).toContainText('US$12.50')
  await expect(preview).toContainText('有效 42 天')
  await work.getByRole('group', { name: '类型' }).getByRole('button', { name: '订阅', exact: true }).click()
  await expect(work.locator('#p-quota')).toHaveValue('12.5')
  await expect(preview).toContainText('仅兑换码获得')
  await page.getByRole('tab', { name: '套餐列表' }).click()
  await expect(page.getByRole('row').filter({ hasText: 'starter' }).getByRole('button', { name: '删除' })).toBeDisabled()
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const confirm = page.getByRole('alertdialog', { name: '有未保存的更改' })
  await confirm.getByRole('button', { name: '取消' }).click()
  await page.getByRole('tab', { name: '编辑套餐 starter' }).click()
  await expect(work.locator('#p-quota')).toHaveValue('12.5')
  await work.getByRole('button', { name: '保存', exact: true }).click()
  await expect(work).toBeHidden()
  expect(posts).toEqual([{ plan_code: 'starter', display_name: 'Starter', kind: 1, grant_micro: 12_500_000,
    price_micro: 0, period: 3, duration_days: 30, sort_order: 7 }])
})

test('套餐工作区：售价快改只显示价格，售价为零保留全部订阅规则', async ({ page }) => {
  const { posts, row } = await planEditor(page)
  await row.getByTitle('快速调价').click()
  const quick = page.getByRole('dialog')
  await expect(quick.locator('input, select, textarea')).toHaveCount(1)
  const price = quick.locator('#p-price')
  await expect(price).toHaveValue('20')
  await price.fill('-1')
  await expect(quick.getByRole('button', { name: '保存' })).toBeDisabled()
  await price.fill('0.0000001')
  await expect(quick.getByRole('button', { name: '保存' })).toBeDisabled()
  await price.fill('0')
  await expect(quick).toContainText('仅兑换码获得')
  await quick.getByRole('button', { name: '保存' }).click()
  await expect(quick).toBeHidden()
  expect(posts).toEqual([{ plan_code: 'metered', display_name: 'Metered', kind: 1, grant_micro: 15_000_000,
    group_code: 'vip', price_micro: 0, period: 4, window_hours: 5, weekly_quota_micro: 100_000_000,
    duration_days: 30, sort_order: 7, description: 'Coding plan' }])
})

test('套餐工作区：售价快改无损转完整，英文窄屏预览与周期互斥', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  const { posts, work, row, preview } = await planEditor(page, 'en')
  await row.getByTitle('Quick pricing').click()
  const quick = page.getByRole('dialog')
  await quick.locator('#p-price').fill('9.99')
  await quick.getByRole('button', { name: 'Open full configuration' }).click()
  await expect(work.locator('#p-price')).toHaveValue('9.99')
  await expect(preview).toContainText('Customer preview')
  await expect(preview).toContainText('$15.00 / 5h')
  await expect(preview).toContainText('$100.00 weekly cap')
  await expect(preview).toContainText('$9.99')
  await work.locator('#p-window-hours').fill('169')
  await expect(work.getByRole('button', { name: 'Save' })).toBeDisabled()
  await work.locator('#p-window-hours').fill('8')
  await work.locator('#p-weekly-cap').fill('40')
  await work.locator('#p-group').selectOption('pro')
  await work.locator('#p-duration').fill('60')
  await expect(preview).toContainText('$15.00 / 8h')
  await expect(preview).toContainText('$40.00 weekly cap')
  await expect(preview).toContainText('Includes group pro')
  await expect(preview).toContainText('Valid 60 days')
  expect(await work.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await work.getByRole('group', { name: 'Period', exact: true }).getByRole('button', { name: 'Weekly' }).click()
  await expect(work.locator('#p-window-hours, #p-weekly-cap')).toHaveCount(0)
  await expect(preview).not.toContainText('weekly cap')
  await expect(preview).toContainText('$15.00 / week')
  await work.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(work).toBeHidden()
  expect(posts).toEqual([{ plan_code: 'metered', display_name: 'Metered', kind: 1, grant_micro: 15_000_000,
    group_code: 'pro', price_micro: 9_990_000, period: 2, duration_days: 60, sort_order: 7, description: 'Coding plan' }])
})

test('套餐工作区：订阅代码和铅笔直达完整编辑，离开页面可取消', async ({ page }) => {
  const { row, work, posts } = await planEditor(page)
  await row.getByRole('button', { name: 'metered', exact: true }).click()
  await expect(work.locator('#p-code')).toBeDisabled()
  await work.getByRole('button', { name: '取消' }).click()
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await work.locator('#p-name').fill('Draft')
  await page.getByRole('button', { name: '返回列表' }).click()
  await row.getByRole('link', { name: 'vip' }).click()
  await page.getByRole('alertdialog', { name: '有未保存的更改' }).getByRole('button', { name: '取消' }).click()
  await row.getByRole('button', { name: 'metered', exact: true }).click()
  await expect(work.locator('#p-name')).toHaveValue('Draft')
  await work.getByRole('button', { name: '取消' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '放弃修改' }).click()
  await expect(work).toBeHidden()
  expect(posts).toEqual([])
})

test('套餐工作区：仅 pricing.write 可删除，不能新建、编辑或快速调价', async ({ page }) => {
  const { row, posts } = await planEditor(page, 'zh-CN', ['pricing.read', 'pricing.write'])
  await expect(page.getByRole('button', { name: '新建套餐' })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: '新建套餐' })).toHaveCount(0)
  await expect(row.getByRole('button', { name: '编辑' })).toHaveCount(0)
  await expect(row.getByRole('button', { name: 'metered' })).toHaveCount(0)
  await expect(row.getByTitle('快速调价')).toHaveCount(0)
  await row.getByRole('button', { name: '删除' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  expect(posts).toEqual([])
})

test('管理端：新建每 5 小时 + 每周上限套餐，并在列表中展示双窗规则', async ({ page }) => {
  await installAuth(page)
  const posts: Record<string, unknown>[] = []
  const plans: Record<string, unknown>[] = []

  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()

    if (url.pathname === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          key_id: 1,
          role: 2,
          group: 'default',
          permissions: ['*'],
          balance_micro: 100_000_000,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
        },
      })
    }
    if (url.pathname === '/admin/plans' && req.method() === 'GET') {
      return route.fulfill({ json: { data: plans, total: plans.length } })
    }
    if (url.pathname === '/admin/plans' && req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>
      posts.push(body)
      plans.push({
        id: 101,
        ...body,
        group_code: body.group_code ?? null,
        balance_valid_days: body.balance_valid_days ?? null,
        window_hours: body.window_hours ?? null,
        weekly_quota_micro: body.weekly_quota_micro ?? null,
        description: body.description ?? null,
        status: 1,
        code_count: 0,
        active_subscribers: 0,
      })
      return route.fulfill({ json: { plan_id: 101 } })
    }
    if (url.pathname === '/admin/groups') {
      return route.fulfill({ json: { data: [{ group_code: 'default' }, { group_code: 'pro' }] } })
    }
    if (url.pathname === '/api/notice') {
      return route.fulfill({ json: { notice: null } })
    }
    return route.fulfill({ json: { data: [] } })
  })

  await page.goto('/admin/plans')
  await page.getByRole('button', { name: '新建套餐' }).first().click()
  const dialog = page.locator('[data-slot="plan-workspace"]')
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(dialog.locator('#p-grant')).toHaveValue('10')

  await dialog.getByRole('group', { name: '类型', exact: true }).getByRole('button', { name: '订阅', exact: true }).click()
  await dialog.locator('#p-code').fill('coding-5h')
  await dialog.locator('#p-name').fill('Coding Pro 5H')
  await dialog.locator('#p-quota').fill('15')
  await dialog.getByRole('group', { name: '周期', exact: true }).getByRole('button', { name: '按小时', exact: true }).click()
  await dialog.getByRole('button', { name: '5 小时', exact: true }).click()
  await dialog.locator('#p-weekly-cap').fill('100')
  await dialog.locator('#p-duration').fill('30')
  await dialog.locator('#p-price').fill('20')

  await expect(dialog.getByText(/每 5 小时重置 US\$15\.00，每周上限 US\$100\.00，有效 30 天/)).toBeVisible()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeHidden()

  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({
    plan_code: 'coding-5h',
    display_name: 'Coding Pro 5H',
    kind: 1,
    grant_micro: 15_000_000,
    price_micro: 20_000_000,
    period: 4,
    window_hours: 5,
    weekly_quota_micro: 100_000_000,
    duration_days: 30,
  })

  const row = page.getByRole('row').filter({ hasText: 'coding-5h' })
  await expect(row).toContainText('US$15.00')
  await expect(row).toContainText('每 5 小时')
  await expect(row).toContainText('周限 US$100.00')
})

test('管理端：在系统设置中开启并保存每日签到奖励策略', async ({ page }) => {
  await installAuth(page)
  const savedSettings: Record<string, unknown>[] = []
  let checkinPolicy: Record<string, unknown> = {
    enabled: false,
    min_reward_micro: 100_000,
    max_reward_micro: 500_000,
    streak_bonus_micro: 50_000,
    max_streak_days: 7,
  }

  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()

    if (url.pathname === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 1,
          key_id: 1,
          role: 2,
          group: 'default',
          permissions: ['*'],
          balance_micro: 100_000_000,
          subscription_remaining_micro: 0,
          subscription_until_unix: 0,
        },
      })
    }
    if (url.pathname === '/admin/settings/registration_policy') {
      return route.fulfill({ json: { value: null } })
    }
    if (url.pathname === '/admin/settings/checkin_policy') {
      return route.fulfill({ json: { value: checkinPolicy } })
    }
    if (url.pathname === '/admin/settings' && req.method() === 'POST') {
      const body = req.postDataJSON() as { key: string; value: Record<string, unknown> }
      savedSettings.push(body)
      if (body.key === 'checkin_policy') checkinPolicy = body.value
      return route.fulfill({ json: { ok: true } })
    }
    if (url.pathname === '/api/notice') {
      return route.fulfill({ json: { notice: null } })
    }
    return route.fulfill({ json: { data: [] } })
  })

  await page.goto('/admin/settings')
  await expect(page.getByText('每日签到奖励')).toBeVisible()

  await page.getByRole('switch', { name: /启用每日签到/ }).click()
  await page.locator('#checkin-min').fill('0.2')
  await page.locator('#checkin-max').fill('0.8')
  await page.locator('#checkin-bonus').fill('0.1')
  await page.locator('#checkin-days').fill('7')

  await expect(page.getByText(/第 1 天预计：US\$0\.20 – US\$0\.80/)).toBeVisible()
  await expect(page.getByText(/连签满 7 天：US\$0\.80 – US\$1\.40/)).toBeVisible()

  const card = page.getByRole('region', { name: '每日签到奖励', exact: true })
  await card.getByRole('button', { name: '保存签到设置', exact: true }).click()

  await expect.poll(() => savedSettings.length).toBe(1)
  expect(savedSettings[0]).toEqual({
    key: 'checkin_policy',
    value: {
      enabled: true,
      min_reward_micro: 200_000,
      max_reward_micro: 800_000,
      streak_bonus_micro: 100_000,
      max_streak_days: 7,
    },
  })
})

async function prepareWallet(page: Page) {
  await installAuth(page)
  let walletBalance = 25_000_000
  let checkedIn = false
  let activeSub: Record<string, unknown> | null = null
  const checkouts: Record<string, unknown>[] = []
  const ledger: Record<string, unknown>[] = []

  const plans = [
    {
      plan_code: 'coding-5h',
      display_name: 'Coding Pro 5H',
      quota_micro: 15_000_000,
      price_micro: 20_000_000,
      purchasable: true,
      period: 4,
      window_hours: 5,
      weekly_quota_micro: 100_000_000,
      duration_days: 30,
      group_code: 'pro',
      description: '每 5 小时重置，附带 7 天周限额。',
      sort_order: 10,
    },
    {
      plan_code: 'ultra-5h',
      display_name: 'Coding Ultra 5H',
      quota_micro: 40_000_000,
      price_micro: 80_000_000,
      purchasable: true,
      period: 4,
      window_hours: 5,
      weekly_quota_micro: 250_000_000,
      duration_days: 30,
      group_code: 'pro',
      description: null,
      sort_order: 20,
    },
  ]

  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.isNavigationRequest()) {
      return route.fulfill({ path: INDEX_HTML, contentType: 'text/html' })
    }
    if (!/^\/(api|admin|auth)\//.test(url.pathname)) return route.continue()

    if (url.pathname === '/api/me') {
      return route.fulfill({
        json: {
          user_id: 2,
          key_id: 1,
          role: 1,
          group: 'default',
          permissions: [],
          balance_micro: walletBalance,
          subscription_remaining_micro: activeSub ? 15_000_000 : 0,
          subscription_until_unix: activeSub ? 1_800_000_000 : 0,
        },
      })
    }
    if (url.pathname === '/api/me/checkin' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          enabled: true,
          today: '2026-12-07',
          timezone: 'Asia/Shanghai',
          checked_in_today: checkedIn,
          today_reward_micro: checkedIn ? 450_000 : null,
          streak_days: checkedIn ? 3 : 2,
          total_days: checkedIn ? 10 : 9,
          total_reward_micro: checkedIn ? 3_450_000 : 3_000_000,
          min_reward_micro: 200_000,
          max_reward_micro: 500_000,
          streak_bonus_micro: 50_000,
          max_streak_days: 7,
          recent: (checkedIn ? [7, 6, 5] : [6, 5]).map(day => ({
            checkin_date: `2026-12-0${day}`, reward_micro: day === 7 ? 450_000 : 300_000,
            streak_days: day - 4, created_at: `2026-12-0${day}T08:00:00Z`,
          })),
        },
      })
    }
    if (url.pathname === '/api/me/checkin' && req.method() === 'POST') {
      checkedIn = true
      walletBalance += 450_000
      ledger.unshift({
        event_id: 9001,
        event_type: 'checkin',
        delta_micro: 450_000,
        balance_after_micro: walletBalance,
        pool: 0,
        source: 'checkin',
        tags: ['checkin'],
        request_id: null,
        created_at: '2026-12-07T08:00:00Z',
      })
      return route.fulfill({
        json: {
          checkin_date: '2026-12-07',
          reward_micro: 450_000,
          base_reward_micro: 350_000,
          bonus_reward_micro: 100_000,
          streak_days: 3,
          balance_after_micro: walletBalance,
          pending: false,
          created_at: '2026-12-07T08:00:00Z',
        },
      })
    }
    if (url.pathname === '/api/plans') {
      return route.fulfill({ json: { data: plans } })
    }
    if (url.pathname === '/api/me/subscription') {
      return route.fulfill({ json: { subscription: activeSub, history: activeSub ? [activeSub] : [] } })
    }
    if (url.pathname === '/api/me/subscriptions/checkout' && req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>
      checkouts.push(body)
      walletBalance -= 20_000_000
      activeSub = {
        id: 55,
        plan_code: 'coding-5h',
        display_name: 'Coding Pro 5H',
        period: 4,
        window_hours: 5,
        status: 1,
        quota_micro: 15_000_000,
        remaining_micro: 15_000_000,
        weekly_quota_micro: 100_000_000,
        weekly_remaining_micro: 100_000_000,
        group_code: 'pro',
        granted_group: true,
        starts_at: '2026-12-07T08:05:00Z',
        expires_at: '2027-01-06T08:05:00Z',
        window_start: '2026-12-07T08:05:00Z',
        window_end: '2026-12-07T13:05:00Z',
        week_window_start: '2026-12-07T08:05:00Z',
        week_window_end: '2026-12-14T08:05:00Z',
        pool_until_unix: 1_800_000_000,
        source: 'wallet:wsub_1',
      }
      ledger.unshift({
        event_id: 9002,
        event_type: 'sub_purchase',
        delta_micro: -20_000_000,
        balance_after_micro: walletBalance,
        pool: 0,
        source: 'wallet',
        tags: ['sub_purchase'],
        request_id: null,
        created_at: '2026-12-07T08:05:00Z',
      })
      return route.fulfill({
        json: {
          order_no: 'wsub_1',
          gateway: 'wallet',
          paid: true,
          outcome: 'activated',
          plan_code: 'coding-5h',
          price_micro: 20_000_000,
          balance_after_micro: walletBalance,
          pending: false,
          subscription: activeSub,
        },
      })
    }
    if (url.pathname === '/api/me/ledger') {
      return route.fulfill({ json: { data: ledger, next_before: null } })
    }
    if (url.pathname === '/api/me/stats/breakdown') {
      return route.fulfill({
        json: {
          days: 7,
          data: [],
          total: { tokens: 0, requests: 0, amount_micro: 0, discount_micro: 0, errors: 0 },
          window: { start_date: '2026-12-01', end_date: '2026-12-07', today: '2026-12-07', timezone: 'Asia/Shanghai' },
          live: null,
        },
      })
    }
    if (url.pathname === '/api/keys') {
      return route.fulfill({ json: { data: [{ id: 1, name: 'default', status: 1, used_quota_micro: 1 }] } })
    }
    if (url.pathname === '/api/notice') {
      return route.fulfill({ json: { notice: null } })
    }
    return route.fulfill({ json: { data: [] } })
  })

  return { checkouts }
}

test('门户：每日签到领取余额、钱包余额购买 5 小时+周限套餐并展示双窗进度与流水', async ({ page }) => {
  const { checkouts } = await prepareWallet(page)
  // 1) 门户总览：签到领取奖励并刷新余额
  await page.goto('/portal')
  const entry = page.locator('[data-slot="portal-checkin"]')
  const trigger = entry.getByRole('button', { name: '每日签到', exact: true })
  const card = page.getByRole('dialog', { name: '每日签到', exact: true })
  await expect(card).toHaveCount(0)
  await trigger.click()
  await expect(card).toHaveAttribute('aria-modal', 'true')
  await expect(card).toContainText('已连签 2 天')
  await expect(card.getByRole('status')).toContainText('US$0.30 – US$0.60')
  await expect(card.getByRole('status')).toContainText('含今日连签加成 US$0.10')
  await card.getByRole('button', { name: '立即签到' }).click()
  await expect(card.getByRole('status')).toContainText('奖励已到账')
  await expect(card.getByRole('status')).toContainText('+US$0.45')
  await expect(card.getByRole('status')).toContainText('基础奖励 US$0.35 · 连签加成 US$0.10')
  await expect(card).toContainText('已连签 3 天')
  await expect(card.getByRole('button', { name: '立即签到' })).toHaveCount(0)
  await card.getByRole('button', { name: '完成' }).click()
  await expect(entry.getByRole('button', { name: '今日已签 +US$0.45' })).toBeFocused()

  // 2) 门户套餐页：默认钱包余额支付；余额不足的档位禁点，足够档位弹窗确认后立即激活双窗进度
  await page.goto('/portal/plans')
  await expect(page.getByText('钱包余额 US$25.45')).toBeVisible()
  await expect(page.getByText('US$15.00 / 每 5 小时')).toBeVisible()
  await expect(page.getByText('每周上限 US$100.00')).toBeVisible()
  await expect(page.getByText(/钱包余额不足/)).toBeVisible()

  const buyButtons = page.getByRole('button', { name: '订阅', exact: true })
  await expect(buyButtons.nth(0)).toBeEnabled()
  await expect(buyButtons.nth(1)).toBeDisabled()

  await buyButtons.nth(0).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('使用钱包余额订阅「Coding Pro 5H」')
  await expect(confirm).toContainText('US$20.00')
  await expect(confirm).toContainText('US$5.45')
  await confirm.getByRole('button', { name: '订阅', exact: true }).click()

  await expect.poll(() => checkouts.length).toBe(1)
  expect(checkouts[0]).toEqual({ plan_code: 'coding-5h', gateway: 'wallet' })
  await expect(page.getByText('当前 5 小时窗口剩余')).toBeVisible()
  await expect(page.getByText('7 天周限额剩余')).toBeVisible()
  await expect(page.getByRole('progressbar')).toHaveCount(2)

  // 3) 门户账户流水：展示签到奖励与余额买套餐两条记录
  await page.goto('/portal/ledger')
  await expect(page.getByText('余额购买订阅')).toBeVisible()
  await expect(page.getByText('-US$20.00')).toBeVisible()
  await expect(page.getByText('每日签到奖励')).toBeVisible()
  await expect(page.getByText('+US$0.45')).toBeVisible()
})

test('签到卡片：窄屏跨月可看七天记录，展开规则和退出都不提交', async ({ page }) => {
  await prepareWallet(page)
  await page.setViewportSize({ width: 320, height: 480 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    localStorage.setItem('okapi.lang', 'en')
    localStorage.setItem('okapi.theme', 'dark')
  })
  const methods: string[] = []
  await page.route('**/api/me/checkin', route => {
    methods.push(route.request().method())
    return route.fulfill({ json: {
      enabled: true, today: '2026-01-02', timezone: 'Asia/Shanghai', checked_in_today: false, today_reward_micro: null,
      streak_days: 14, total_days: 20, total_reward_micro: 8_500_000, min_reward_micro: 200_000, max_reward_micro: 200_000,
      streak_bonus_micro: 50_000, max_streak_days: 7,
      recent: Array.from({ length: 14 }, (_, i) => ({
        checkin_date: new Date(Date.UTC(2026, 0, 1 - i)).toISOString().slice(0, 10),
        reward_micro: 500_000, streak_days: 14 - i, created_at: '2026-01-01T08:00:00Z',
      })),
    } })
  })
  await page.goto('/portal')
  const entry = page.getByRole('button', { name: 'Daily check-in', exact: true })
  await entry.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Daily check-in' })
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('status')).toContainText('$0.50')
  const stamps = dialog.getByRole('group', { name: 'Last 7 days' }).locator('time')
  await expect(stamps).toHaveCount(7)
  await expect(stamps.first()).toHaveAttribute('datetime', '2025-12-27')
  await expect(stamps.last()).toHaveAttribute('aria-current', 'date')
  await dialog.locator('summary').press('Enter')
  await expect(dialog.getByText(/Base reward:/)).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('listitem')).toHaveCount(14)
  await dialog.getByRole('listitem').last().scrollIntoViewIfNeeded()
  await expect(dialog.getByRole('button', { name: 'Check in', exact: true })).toBeInViewport({ ratio: 1 })
  expect(await dialog.getByRole('region').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
  expect(methods).toEqual(['GET'])
})

test('签到卡片：请求中关闭再打开不重复提交，回执只在当前卡片展示', async ({ page }) => {
  await prepareWallet(page)
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  let posts = 0
  await page.route('**/api/me/checkin', async route => {
    if (route.request().method() === 'POST') {
      posts++
      await wait
    }
    return route.fallback()
  })
  await page.goto('/portal')
  const entry = page.getByRole('button', { name: '每日签到', exact: true })
  const dialog = page.getByRole('dialog', { name: '每日签到', exact: true })
  await entry.click()
  const action = dialog.getByRole('button', { name: '立即签到' })
  await action.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  try {
    await expect.poll(() => posts).toBe(1)
    await expect(dialog.locator('[aria-busy="true"]')).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(entry).toBeFocused()
    await expect(page.getByRole('button', { name: '一键领取' })).toBeDisabled()
    await entry.click()
    await expect(dialog.locator('[aria-busy="true"]')).toBeDisabled()
  } finally { release() }
  await expect(dialog.getByRole('status')).toContainText('奖励已到账')
  await expect(dialog.locator('time[aria-current="date"]')).toContainText('已签到')
  await expect(page.getByText(/已签到，到账/)).toHaveCount(0)
  expect(posts).toBe(1)
})

test('签到：延迟到达的公告等记录弹窗关闭，不抢焦点', async ({ page }) => {
  await prepareWallet(page)
  let release!: () => void
  const ready = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/notices', async (route) => {
    await ready
    await route.fulfill({ json: { data: [{ id: 'v2', title: '维护窗口', body: '今晚升级', level: 'warning', popup: true, updated_at: '2026-12-07T03:00:00Z' }] } })
  })
  await page.goto('/portal')
  const details = page.getByRole('button', { name: '每日签到', exact: true })
  await details.click()
  const dialog = page.getByRole('dialog', { name: '每日签到', exact: true })
  await expect(dialog.getByRole('button', { name: '关闭' })).toBeFocused()
  release()
  await expect(page.getByRole('button', { name: '公告，1 条未读' })).toBeAttached()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: '关闭' })).toBeFocused()
  await page.keyboard.press('Escape')
  const popup = page.getByRole('dialog', { name: '维护窗口' })
  await expect(popup.getByRole('button', { name: '我知道了' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(details).toBeFocused()
})

test('签到：站点跨日后按新状态恢复入口，不自动提交', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-07T15:59:40Z') })
  await prepareWallet(page)
  let count = 0
  await page.route('**/api/me/checkin', (route) => {
    expect(route.request().method()).toBe('GET')
    count++
    const signed = count === 1
    return route.fulfill({ json: {
      enabled: true, today: signed ? '2026-12-07' : '2026-12-08', timezone: 'Asia/Shanghai', checked_in_today: signed, today_reward_micro: signed ? 1 : null,
      streak_days: 12, total_days: 15, total_reward_micro: 6_000_000, min_reward_micro: 1, max_reward_micro: 1,
      streak_bonus_micro: 0, max_streak_days: 30, recent: [],
    } })
  })
  await page.goto('/portal')
  const banner = page.locator('[data-slot="portal-checkin"]')
  await expect(banner).toContainText('今日已签 +US$0.000001')
  await page.clock.fastForward(65_000)
  await expect(banner.getByRole('button', { name: '一键领取' })).toBeEnabled()
  expect(count).toBe(2)
})

for (const conflict of [false, true]) {
  test(`签到：${conflict ? '已在其他页面签到' : '余额待同步'}，慢回查期间不重复领取`, async ({ page }) => {
    await prepareWallet(page)
    const endpoint = '**/api/me/checkin'
    const first = page.waitForResponse(endpoint)
    await page.goto('/portal')
    const initial = await (await first).json()
    const banner = page.locator('[data-slot="portal-checkin"]')
    const button = banner.getByRole('button', { name: '一键领取' })
    await expect(banner.getByRole('button', { name: '每日签到' })).toHaveAccessibleDescription(/今日可领 US\$0.30 – US\$0.60/)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const requests: import('@playwright/test').Route[] = []
    await page.route(endpoint, (route) => { requests.push(route) })
    const methods = () => requests.map((route) => route.request().method())
    const record = { checkin_date: initial.today, reward_micro: 450_000, streak_days: 3, created_at: '2026-12-07T08:00:00Z' }
    await button.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); el.click() })
    await expect.poll(methods).toEqual(['POST'])
    await expect(button).toBeDisabled()
    await requests[0].fulfill(conflict
      ? { status: 409, json: { error: { code: 'already_checked_in' } } }
      : { json: { ...record, base_reward_micro: 350_000, bonus_reward_micro: 100_000, balance_after_micro: null, pending: true } })
    await expect.poll(methods).toEqual(['POST', 'GET'])
    await expect(button).toHaveCount(0)
    if (!conflict) {
      await expect(banner).toContainText('已签到，余额同步中')
      await expect(page.getByText(/已签到，到账/)).toHaveCount(0)
    }
    await requests[1].fulfill({ json: { ...initial, checked_in_today: true, today_reward_micro: 450_000,
      streak_days: 3, total_days: 10, total_reward_micro: 3_450_000, recent: [record] } })
    await expect(banner).toContainText('已连签 3 天')
    if (conflict) await expect(banner).toContainText('今日已签 +US$0.45')
    const details = banner.getByRole('button', { name: conflict ? '今日已签 +US$0.45' : '已签到，余额同步中' })
    const tone = await details.evaluate((node) => getComputedStyle(node).color)
    if (!conflict) {
      const pendingToast = page.locator('[aria-live="polite"] [role="status"]').filter({ hasText: '余额同步中' })
      await expect(pendingToast.locator('svg').first()).toHaveCSS('color', tone)
    }
    await details.click()
    const dialog = page.getByRole('dialog', { name: '每日签到' })
    const reward = dialog.getByRole('status')
    await expect(reward).toContainText(conflict ? '今日已签到' : '已签到，余额同步中')
    await expect(reward.locator('p').first()).toHaveCSS('color', tone)
    await expect(reward).not.toContainText('奖励已到账')
    await expect(dialog.getByRole('button', { name: '立即签到' })).toHaveCount(0)
    await expect(dialog).toContainText('Asia/Shanghai')
    await dialog.getByText('规则与记录', { exact: true }).click()
    await expect(dialog.getByRole('listitem')).toContainText([initial.today])
    await expect(dialog.getByRole('listitem')).toContainText('US$0.45')
    await page.keyboard.press('Escape')
    await expect(details).toBeFocused()
    expect(methods()).toEqual(['POST', 'GET'])
  })
}
