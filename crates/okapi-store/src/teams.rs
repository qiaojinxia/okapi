//! Team 主体、成员、团 key 与成员分账持久化仓储。

use crate::StoreError;
use crate::listing::{Page, Slice, count_unless_all, len_as_total};
use sqlx::PgPool;

/// 成员角色查询；`None` 表示非成员。
pub async fn member_role(
    pg: &PgPool,
    team_id: i64,
    member_id: i64,
) -> Result<Option<String>, StoreError> {
    let role = sqlx::query_scalar::<_, String>(
        "SELECT role FROM team_members WHERE team_user_id = $1 AND member_user_id = $2",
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

/// 成员 upsert 语义结果：保护 `owner` / 同级 `admin` 不被越权修改、区分不存在或非活跃个人账户。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpsertMemberOutcome {
    Updated,
    ProtectedOwner,
    ProtectedAdmin,
    UserNotFound,
}

pub async fn upsert_member(
    pg: &PgPool,
    team_id: i64,
    member_user_id: i64,
    role: &str,
    monthly_spend_limit_micro: Option<i64>,
    actor_is_owner: bool,
) -> Result<UpsertMemberOutcome, StoreError> {
    // 仅允许加入活跃的个人账户，禁止把团队合成账户或已停用/软删账号拉入成员列表。
    let eligible: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 AND kind = 'personal' AND status = 1 AND deleted_at IS NULL)",
    )
    .bind(member_user_id)
    .fetch_one(pg)
    .await?;
    if !eligible {
        return Ok(UpsertMemberOutcome::UserNotFound);
    }

    let sql = if actor_is_owner {
        r"
        INSERT INTO team_members (team_user_id, member_user_id, role, monthly_spend_limit_micro)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (team_user_id, member_user_id) DO UPDATE SET
            role = EXCLUDED.role,
            monthly_spend_limit_micro = EXCLUDED.monthly_spend_limit_micro
        WHERE team_members.role <> 'owner'
        "
    } else {
        // admin 仅能管理普通 member，不能修改 owner 或其他 admin（含自身）的角色与限额。
        r"
        INSERT INTO team_members (team_user_id, member_user_id, role, monthly_spend_limit_micro)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (team_user_id, member_user_id) DO UPDATE SET
            role = EXCLUDED.role,
            monthly_spend_limit_micro = EXCLUDED.monthly_spend_limit_micro
        WHERE team_members.role = 'member'
        "
    };
    let result = sqlx::query(sql)
        .bind(team_id)
        .bind(member_user_id)
        .bind(role)
        .bind(monthly_spend_limit_micro)
        .execute(pg)
        .await;
    match result {
        Ok(done) if done.rows_affected() == 0 => {
            if actor_is_owner {
                Ok(UpsertMemberOutcome::ProtectedOwner)
            } else {
                Ok(UpsertMemberOutcome::ProtectedAdmin)
            }
        }
        Ok(_) => Ok(UpsertMemberOutcome::Updated),
        Err(error)
            if error
                .as_database_error()
                .is_some_and(|db| db.code().as_deref() == Some("23503")) =>
        {
            Ok(UpsertMemberOutcome::UserNotFound)
        }
        Err(error) => Err(error.into()),
    }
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
