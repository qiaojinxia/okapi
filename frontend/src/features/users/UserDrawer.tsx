import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ScrollText } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { roleOptions } from '@/features/roles/api'
import type { Overview } from '@/features/users/types'
import { Badge } from '@/components/ui/badge'
import { BalanceSection } from '@/features/users/BalanceSection'
import { Button } from '@/components/ui/button'
import { Drawer, FieldGroup } from '@/components/ui/drawer'
import { ErrorState } from '@/components/ui/state'
import { GroupsSection } from '@/features/users/GroupsSection'
import { MultiplierSection } from '@/features/users/MultiplierSection'
import { RoleSection } from '@/features/users/RoleSection'
import { SubscriptionSection } from '@/features/users/SubscriptionSection'
import { Tabs } from '@/components/ui/tabs'
import { toast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { invalidateUser } from '@/lib/invalidate'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'
import { roleLabel } from '@/lib/roles'
import { useConfirm } from '@/components/ui/confirm'

// 用量页签带着 recharts：抽屉打开才加载，用户列表的首包不背它
const UsageSection = lazy(() => import('@/features/users/UsageSection').then((m) => ({ default: m.UsageSection })))

const USER_TABS = ['usage', 'actions', 'role', 'balance', 'subscription', 'groups'] as const
type UserTab = (typeof USER_TABS)[number]

/// 单个用户的管理抽屉：概览常驻（改任何东西前都该先看清对象），
/// 用量 / 状态动作 / 角色 / 余额 / 分组五页签——此前多段纵排，
/// 调余额要先滚过封禁按钮，误触面太大。
/// "用量"放首签且为落地签：处理用户的第一步永远是看他的行为
/// （花多少、用什么、上次动过什么账），动作签在其后。
///
/// 每段独立提交（后端也是独立端点，审计语义不同），故不设统一"保存"按钮——
/// 一个大保存会让人误以为改了余额也要点它才生效。
export function UserDrawer({ userId, onClose }: { userId: number; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [tab, setTab] = useState<UserTab>('usage')
  const { confirm, dialog } = useConfirm()

  const overview = useQuery({
    queryKey: qk.userOverview(userId),
    queryFn: () => apiFetch<Overview>(`/admin/users/${userId}/overview`),
  })
  const roles = useQuery(roleOptions())

  // 调完余额切回"用量"签，最近变动里就该看到刚那一笔
  const invalidate = () => void invalidateUser(queryClient, userId)

  const ov = overview.data
  const banned = ov?.user.status === 2

  // 统一管理动作端点：封禁/删除会连带吊销该用户令牌并刷新鉴权缓存
  const manage = useMutation({
    mutationFn: (action: 'ban' | 'unban' | 'promote' | 'demote' | 'delete') =>
      apiFetch(`/admin/users/${userId}/manage`, { method: 'POST', body: { action } }),
    onSuccess: (_data, action) => {
      toast.success(t(action === 'delete' ? 'common:deleted' : 'common:saved'))
      invalidate()
    },
    onError: (err) => toast.error(describeError(err)),
  })

  return (
    <Drawer
      open
      onClose={onClose}
      title={t('admin:usersSelected', { id: userId })}
      description={t('admin:userDrawerDesc')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common:close')}
          </Button>
        </>
      }
    >
      {dialog}

      <FieldGroup title={t('admin:userProfile')}>
        {overview.isError ? (
          <ErrorState message={describeError(overview.error)} onRetry={() => void overview.refetch()} />
        ) : (
          <div className="flex flex-wrap gap-2">
            <Badge variant="muted">
              {t('common:username')} {ov?.user.username ?? '—'}
            </Badge>
            <Badge variant="muted">
              {t('common:balance')} {formatMoney(ov?.user.balance_micro ?? 0, i18n.language)}
            </Badge>
            <Badge variant="muted">
              {t('admin:usersRole')} {roleLabel(ov?.user.role ?? 1, t)}
            </Badge>
            {(ov?.groups ?? []).map((g) => (
              <Link key={g.code} to="/admin/groups" className="inline-flex outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 rounded-full">
                <Badge variant="muted" className="hover:border-primary/40 hover:text-foreground">
                  {t('portal:group')} {g.code}
                </Badge>
              </Link>
            ))}
            <Link to="/admin/keys" search={{ user_id: userId }} className="inline-flex outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70 rounded-full">
              <Badge variant="muted" className="hover:border-primary/40 hover:text-foreground">
                {t('portal:keys')} {(ov?.keys ?? []).length}
              </Badge>
            </Link>
            <Badge variant={banned ? 'destructive' : 'success'}>
              {banned ? t('common:disabled') : t('common:enabled')}
            </Badge>
            {/* 处理单个用户时的下一步几乎总是"看他最近调了什么"——直达其明细 */}
            <Link
              to="/admin/logs"
              search={{ user_id: userId, hours: 168 }}
              className="inline-flex items-center gap-1 rounded-sm text-xs text-primary-ink underline decoration-dotted outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
            >
              <ScrollText className="h-3 w-3" />
              {t('admin:userViewLogs')}
            </Link>
          </div>
        )}
      </FieldGroup>

      <Tabs
        className="mb-4"
        items={USER_TABS.map((id) => ({
          id,
          label: t(
            (
              {
                usage: 'admin:userUsageTab',
                actions: 'admin:userActions',
                role: 'admin:usersRole',
                balance: 'common:balance',
                subscription: 'admin:userSubscriptionTab',
                // 页签用短名；userGroups 是表单字段标签（带优先级说明），
                // 当页签名会把页签栏挤成两行
                groups: 'admin:userGroupsTab',
              } as const
            )[id],
          ),
        }))}
        active={tab}
        onChange={(id) => setTab(id as UserTab)}
      />

      {tab === 'usage' && <Suspense fallback={null}><UsageSection userId={userId} /></Suspense>}
      {tab === 'actions' && (
        <FieldGroup title={t('admin:userActions')} hint={t('admin:banHint')}>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                // 解封无风险，直接执行；封禁会吊销该用户全部令牌，需确认
                if (banned) {
                  manage.mutate('unban')
                  return
                }
                confirm({
                  title: t('admin:ban'),
                  description: t('common:confirmUserAction', { action: t('admin:ban') }),
                  confirmLabel: t('admin:ban'),
                  onConfirm: () => manage.mutate('ban'),
                })
              }}
            >
              {banned ? t('admin:unban') : t('admin:ban')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                confirm({
                  title: t('admin:promote'),
                  description: t('admin:promoteConfirmDesc'),
                  confirmLabel: t('admin:promote'),
                  onConfirm: () => manage.mutate('promote'),
                })
              }
            >
              {t('admin:promote')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                confirm({
                  title: t('admin:demote'),
                  description: t('admin:demoteConfirmDesc'),
                  confirmLabel: t('admin:demote'),
                  onConfirm: () => manage.mutate('demote'),
                })
              }
            >
              {t('admin:demote')}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() =>
                confirm({
                  title: t('admin:softDelete'),
                  description: t('common:confirmUserAction', { action: t('admin:softDelete') }),
                  onConfirm: () => manage.mutate('delete'),
                })
              }
            >
              {t('admin:softDelete')}
            </Button>
          </div>
        </FieldGroup>
      )}

      {tab === 'role' && (
        <RoleSection
          userId={userId}
          roles={roles.data?.data ?? []}
          onDone={invalidate}
        />
      )}
      {tab === 'balance' && (
        <>
          <BalanceSection userId={userId} onDone={invalidate} />
          {/* 系数与余额同属"这个人的钱"，放一起：调完价立刻能在余额段看到下一笔的效果 */}
          <MultiplierSection
            userId={userId}
            current={ov?.user.price_multiplier ?? '1'}
            onDone={invalidate}
          />
        </>
      )}
      {tab === 'subscription' && <SubscriptionSection userId={userId} onDone={invalidate} />}
      {tab === 'groups' && (
        <GroupsSection
          key={userId}
          userId={userId}
          ready={ov !== undefined && !overview.isError}
          current={(ov?.groups ?? []).map((g) => g.code)}
          onDone={invalidate}
        />
      )}
    </Drawer>
  )
}
