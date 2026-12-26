//! Team 主体、成员、团 key 与成员分账持久化仓储。

use crate::StoreError;
use crate::listing::{Page, Slice, count_unless_all, len_as_total};
use sqlx::PgPool;

/// 成员角色查询；`None` 表示非成员或团队主体已停用/删除。
pub async fn member_role(
    pg: &PgPool,
    team_id: i64,
    member_id: i64,
) -> Result<Option<String>, StoreError> {
    let role = sqlx::query_scalar::<_, String>(
        "SELECT tm.role \
         FROM team_members tm \
         JOIN users t ON t.id = tm.team_user_id \
         WHERE tm.team_user_id = $1 AND tm.member_user_id = $2 \
           AND t.kind = 'team' AND t.status = 1 AND t.deleted_at IS NULL",
    )
    .bind(team_id)
    .bind(member_id)
    .fetch_optional(pg)
    .await?;
    Ok(role)
}

/// 在同一事务里创建 `kind='team'` 用户并将创建人写入 `owner`。
pub async fn create_team(
    pg: &PgPool,
    unique_username: &str,
    creator_user_id: i64,
) -> Result<i64, StoreError> {
    let mut tx = pg.begin().await?;
    let team_id: i64 =
        sqlx::query_scalar("INSERT INTO users (username, kind) VALUES ($1, 'team') RETURNING id")
            .bind(unique_username)
            .fetch_one(&mut *tx)
            .await?;
    sqlx::query(
        "INSERT INTO team_members (team_user_id, member_user_id, role) VALUES ($1, $2, 'owner')",
    )
    .bind(team_id)
    .bind(creator_user_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(team_id)
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserTeamRow {
    pub team_user_id: i64,
    pub username: String,
    pub role: String,
    pub monthly_spend_limit_micro: Option<i64>,
    pub member_count: i64,
}

/// 查询当前用户所属团队列表（按 `slice` 分页，全量切片自动跳过 COUNT）。
pub async fn list_user_teams(
    pg: &PgPool,
    member_user_id: i64,
    slice: Slice,
) -> Result<Page<UserTeamRow>, StoreError> {
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, UserTeamRow>(
            r"
            SELECT tm.team_user_id, u.username, tm.role, tm.monthly_spend_limit_micro,
                   COALESCE(mc.member_count, 0)::bigint AS member_count
            FROM team_members tm
            JOIN users u ON u.id = tm.team_user_id
            LEFT JOIN (
                SELECT team_user_id, COUNT(*)::bigint AS member_count
                FROM team_members
                GROUP BY team_user_id
            ) mc ON mc.team_user_id = tm.team_user_id
            WHERE tm.member_user_id = $1 AND u.deleted_at IS NULL
            ORDER BY tm.team_user_id
            LIMIT $2 OFFSET $3
            ",
        )
        .bind(member_user_id)
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pg),
        count_unless_all(
            slice,
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*)::bigint \
                 FROM team_members tm JOIN users u ON u.id = tm.team_user_id \
                 WHERE tm.member_user_id = $1 AND u.deleted_at IS NULL",
            )
            .bind(member_user_id)
            .fetch_one(pg)
        ),
    )?;
    let total = total.unwrap_or_else(|| len_as_total(data.len()));
    Ok(Page { data, total })
}

/// 既有成员更新结果：仅允许更新已在团成员的角色与月度上限，禁止借此强行拉入非成员；
/// 同时保护 `owner` 与同级 `admin` 不被越权修改。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateMemberOutcome {
    Updated,
    ProtectedOwner,
    ProtectedAdmin,
    NotMember,
}

pub async fn update_member(
    pg: &PgPool,
    team_id: i64,
    member_user_id: i64,
    role: &str,
    monthly_spend_limit_micro: Option<i64>,
    actor_is_owner: bool,
) -> Result<UpdateMemberOutcome, StoreError> {
    let existing_role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM team_members WHERE team_user_id = $1 AND member_user_id = $2",
    )
    .bind(team_id)
    .bind(member_user_id)
    .fetch_optional(pg)
    .await?;
    let Some(existing_role) = existing_role else {
        return Ok(UpdateMemberOutcome::NotMember);
    };
    if existing_role == "owner" {
        return Ok(UpdateMemberOutcome::ProtectedOwner);
    }
    if !actor_is_owner && existing_role != "member" {
        return Ok(UpdateMemberOutcome::ProtectedAdmin);
    }

    let sql = if actor_is_owner {
        "UPDATE team_members \
         SET role = $3, monthly_spend_limit_micro = $4 \
         WHERE team_user_id = $1 AND member_user_id = $2 AND role <> 'owner'"
    } else {
        "UPDATE team_members \
         SET role = $3, monthly_spend_limit_micro = $4 \
         WHERE team_user_id = $1 AND member_user_id = $2 AND role = 'member'"
    };
    let done = sqlx::query(sql)
        .bind(team_id)
        .bind(member_user_id)
        .bind(role)
        .bind(monthly_spend_limit_micro)
        .execute(pg)
        .await?;
    if done.rows_affected() == 0 {
        return Ok(if actor_is_owner {
            UpdateMemberOutcome::ProtectedOwner
        } else {
            UpdateMemberOutcome::ProtectedAdmin
        });
    }
    Ok(UpdateMemberOutcome::Updated)
}

/// 邀请目标定位：按邮箱（推荐）或按用户 ID。
#[derive(Debug, Clone, Copy)]
pub enum InviteTarget<'a> {
    Email(&'a str),
    UserId(i64),
}

#[derive(Debug, Clone)]
pub struct TeamInviteCreated {
    pub id: i64,
    pub invitee_user_id: i64,
    pub invitee_email_hint: Option<String>,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone)]
pub enum CreateInviteOutcome {
    Created(TeamInviteCreated),
    InviteeNotFound,
    SelfInvite,
    AlreadyMember,
    AlreadyPending,
}

/// 发起一条团队成员邀请（仅允许邀请活跃个人账户 `kind = 'user'`）。
pub async fn create_invite(
    pg: &PgPool,
    team_id: i64,
    inviter_user_id: i64,
    target: InviteTarget<'_>,
    role: &str,
    monthly_spend_limit_micro: Option<i64>,
    ttl_days: i32,
) -> Result<CreateInviteOutcome, StoreError> {
    let mut tx = pg.begin().await?;
    let (recipient_id, invitee_email_hint): (i64, Option<String>) = match target {
        InviteTarget::Email(email) => {
            let found: Option<i64> = sqlx::query_scalar(
                "SELECT id FROM users \
                 WHERE email = $1 AND kind = 'user' AND status = 1 AND deleted_at IS NULL",
            )
            .bind(email)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(uid) = found else {
                return Ok(CreateInviteOutcome::InviteeNotFound);
            };
            (uid, Some(email.to_owned()))
        }
        InviteTarget::UserId(uid) => {
            let found: Option<i64> = sqlx::query_scalar(
                "SELECT id FROM users \
                 WHERE id = $1 AND kind = 'user' AND status = 1 AND deleted_at IS NULL",
            )
            .bind(uid)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(uid) = found else {
                return Ok(CreateInviteOutcome::InviteeNotFound);
            };
            (uid, None)
        }
    };
    if recipient_id == inviter_user_id {
        return Ok(CreateInviteOutcome::SelfInvite);
    }
    let already_member: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM team_members WHERE team_user_id = $1 AND member_user_id = $2)",
    )
    .bind(team_id)
    .bind(recipient_id)
    .fetch_one(&mut *tx)
    .await?;
    if already_member {
        return Ok(CreateInviteOutcome::AlreadyMember);
    }

    // 清理已过期的历史 pending 邀请，避免阻塞重新发起邀请
    sqlx::query(
        "UPDATE team_invites SET status = 'revoked', responded_at = now() \
         WHERE team_user_id = $1 AND invitee_user_id = $2 \
           AND status = 'pending' AND expires_at <= now()",
    )
    .bind(team_id)
    .bind(recipient_id)
    .execute(&mut *tx)
    .await?;

    let inserted: Result<
        (i64, chrono::DateTime<chrono::Utc>, chrono::DateTime<chrono::Utc>),
        sqlx::Error,
    > = sqlx::query_as(
        "INSERT INTO team_invites \
         (team_user_id, invitee_user_id, inviter_user_id, invitee_email_hint, role, monthly_spend_limit_micro, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7)) \
         RETURNING id, expires_at, created_at",
    )
    .bind(team_id)
    .bind(recipient_id)
    .bind(inviter_user_id)
    .bind(&invitee_email_hint)
    .bind(role)
    .bind(monthly_spend_limit_micro)
    .bind(ttl_days)
    .fetch_one(&mut *tx)
    .await;

    match inserted {
        Ok((id, expires_at, created_at)) => {
            tx.commit().await?;
            Ok(CreateInviteOutcome::Created(TeamInviteCreated {
                id,
                invitee_user_id: recipient_id,
                invitee_email_hint,
                expires_at,
                created_at,
            }))
        }
        Err(sqlx::Error::Database(db)) if db.code().as_deref() == Some("23505") => {
            Ok(CreateInviteOutcome::AlreadyPending)
        }
        Err(err) => Err(err.into()),
    }
}

#[derive(Debug, sqlx::FromRow)]
pub struct TeamInviteRow {
    pub id: i64,
    pub invitee_user_id: i64,
    pub invitee_email_hint: Option<String>,
    pub role: String,
    pub monthly_spend_limit_micro: Option<i64>,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// 列出团队当前有效且待确认的邀请（不返回未确认用户的 username 或非邀请方已知的邮箱，避免信息探测）。
pub async fn list_team_invites(
    pg: &PgPool,
    team_id: i64,
) -> Result<Vec<TeamInviteRow>, StoreError> {
    let rows = sqlx::query_as::<_, TeamInviteRow>(
        r"
        SELECT ti.id, ti.invitee_user_id, ti.invitee_email_hint,
               ti.role, ti.monthly_spend_limit_micro, ti.expires_at, ti.created_at
        FROM team_invites ti
        JOIN users u ON u.id = ti.invitee_user_id
        WHERE ti.team_user_id = $1 AND ti.status = 'pending'
          AND ti.expires_at > now() AND u.deleted_at IS NULL
        ORDER BY ti.created_at DESC
        LIMIT 100
        ",
    )
    .bind(team_id)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevokeInviteOutcome {
    Revoked,
    ProtectedAdmin,
    NotFound,
}

pub async fn revoke_invite(
    pg: &PgPool,
    team_id: i64,
    invite_id: i64,
    actor_is_owner: bool,
) -> Result<RevokeInviteOutcome, StoreError> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM team_invites \
         WHERE id = $1 AND team_user_id = $2 AND status = 'pending'",
    )
    .bind(invite_id)
    .bind(team_id)
    .fetch_optional(pg)
    .await?;
    let Some(role) = role else {
        return Ok(RevokeInviteOutcome::NotFound);
    };
    if !actor_is_owner && role != "member" {
        return Ok(RevokeInviteOutcome::ProtectedAdmin);
    }
    let done = sqlx::query(
        "UPDATE team_invites SET status = 'revoked', responded_at = now() \
         WHERE id = $1 AND team_user_id = $2 AND status = 'pending'",
    )
    .bind(invite_id)
    .bind(team_id)
    .execute(pg)
    .await?;
    if done.rows_affected() == 0 {
        return Ok(RevokeInviteOutcome::NotFound);
    }
    Ok(RevokeInviteOutcome::Revoked)
}

#[derive(Debug, sqlx::FromRow)]
pub struct MyTeamInviteRow {
    pub id: i64,
    pub team_user_id: i64,
    pub team_username: String,
    pub inviter_username: String,
    pub role: String,
    pub monthly_spend_limit_micro: Option<i64>,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// 列出当前用户收到的待确认团队邀请。
pub async fn list_user_invites(
    pg: &PgPool,
    invitee_user_id: i64,
) -> Result<Vec<MyTeamInviteRow>, StoreError> {
    let rows = sqlx::query_as::<_, MyTeamInviteRow>(
        r"
        SELECT ti.id, ti.team_user_id, t.username AS team_username,
               inv.username AS inviter_username, ti.role,
               ti.monthly_spend_limit_micro, ti.expires_at, ti.created_at
        FROM team_invites ti
        JOIN users t ON t.id = ti.team_user_id
        JOIN users inv ON inv.id = ti.inviter_user_id
        WHERE ti.invitee_user_id = $1 AND ti.status = 'pending'
          AND ti.expires_at > now() AND t.kind = 'team' AND t.status = 1 AND t.deleted_at IS NULL
        ORDER BY ti.created_at DESC
        LIMIT 100
        ",
    )
    .bind(invitee_user_id)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcceptInviteOutcome {
    Accepted { team_id: i64, role: String },
    NotFound,
    Expired,
}

/// 被邀请人接受邀请：原子标记 accepted 并写入 `team_members`。
pub async fn accept_invite(
    pg: &PgPool,
    invite_id: i64,
    invitee_user_id: i64,
) -> Result<AcceptInviteOutcome, StoreError> {
    type InviteLockRow = (i64, String, Option<i64>, String, bool);
    let mut tx = pg.begin().await?;
    let row: Option<InviteLockRow> = sqlx::query_as(
        "SELECT team_user_id, role, monthly_spend_limit_micro, status, (expires_at > now()) \
         FROM team_invites WHERE id = $1 AND invitee_user_id = $2 FOR UPDATE",
    )
    .bind(invite_id)
    .bind(invitee_user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((team_id, role, monthly_limit, status, not_expired)) = row else {
        return Ok(AcceptInviteOutcome::NotFound);
    };
    if status != "pending" || !not_expired {
        return Ok(AcceptInviteOutcome::Expired);
    }
    let team_active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 AND kind = 'team' AND status = 1 AND deleted_at IS NULL)",
    )
    .bind(team_id)
    .fetch_one(&mut *tx)
    .await?;
    if !team_active {
        return Ok(AcceptInviteOutcome::NotFound);
    }
    sqlx::query("UPDATE team_invites SET status = 'accepted', responded_at = now() WHERE id = $1")
        .bind(invite_id)
        .execute(&mut *tx)
        .await?;
    let inserted = sqlx::query(
        "INSERT INTO team_members (team_user_id, member_user_id, role, monthly_spend_limit_micro) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (team_user_id, member_user_id) DO NOTHING",
    )
    .bind(team_id)
    .bind(invitee_user_id)
    .bind(&role)
    .bind(monthly_limit)
    .execute(&mut *tx)
    .await?;
    let effective_role = if inserted.rows_affected() == 0 {
        sqlx::query_scalar::<_, String>(
            "SELECT role FROM team_members WHERE team_user_id = $1 AND member_user_id = $2",
        )
        .bind(team_id)
        .bind(invitee_user_id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(role)
    } else {
        role
    };
    tx.commit().await?;
    Ok(AcceptInviteOutcome::Accepted {
        team_id,
        role: effective_role,
    })
}

/// 被邀请人拒绝邀请；返回对应的 `team_id` 供写审计日志。
pub async fn decline_invite(
    pg: &PgPool,
    invite_id: i64,
    invitee_user_id: i64,
) -> Result<Option<i64>, StoreError> {
    let team_id: Option<i64> = sqlx::query_scalar(
        "UPDATE team_invites SET status = 'declined', responded_at = now() \
         WHERE id = $1 AND invitee_user_id = $2 AND status = 'pending' AND expires_at > now() \
         RETURNING team_user_id",
    )
    .bind(invite_id)
    .bind(invitee_user_id)
    .fetch_optional(pg)
    .await?;
    Ok(team_id)
}

pub struct NewTeamKey<'a> {
    pub team_id: i64,
    pub member_user_id: i64,
    pub key_hash: &'a str,
    pub key_prefix: &'a str,
    pub name: &'a str,
}

pub async fn create_team_key(pg: &PgPool, input: &NewTeamKey<'_>) -> Result<i64, StoreError> {
    let key_id: i64 = sqlx::query_scalar(
        "INSERT INTO api_keys (user_id, key_hash, key_prefix, name, member_user_id) \
         VALUES ($1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(input.team_id)
    .bind(input.key_hash)
    .bind(input.key_prefix)
    .bind(input.name)
    .bind(input.member_user_id)
    .fetch_one(pg)
    .await?;
    Ok(key_id)
}

#[derive(Debug, sqlx::FromRow)]
pub struct TeamMemberUsageRow {
    pub member_user_id: i64,
    pub username: String,
    pub role: String,
    pub monthly_spend_limit_micro: Option<i64>,
    pub used_micro: i64,
}

pub async fn list_team_member_usage(
    pg: &PgPool,
    team_id: i64,
) -> Result<Vec<TeamMemberUsageRow>, StoreError> {
    let rows = sqlx::query_as::<_, TeamMemberUsageRow>(
        r"
        SELECT tm.member_user_id, u.username, tm.role, tm.monthly_spend_limit_micro,
               COALESCE(SUM(k.used_micro), 0)::bigint AS used_micro
        FROM team_members tm
        JOIN users u ON u.id = tm.member_user_id
        LEFT JOIN api_keys k
               ON k.user_id = tm.team_user_id AND k.member_user_id = tm.member_user_id
              AND k.deleted_at IS NULL
        WHERE tm.team_user_id = $1
        GROUP BY tm.member_user_id, u.username, tm.role, tm.monthly_spend_limit_micro
        ORDER BY tm.member_user_id
        ",
    )
    .bind(team_id)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}
