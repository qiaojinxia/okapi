use sqlx::PgPool;

/// 只让这个用户的成功账单写不进 PG，且报的是临时故障（57P03）：网关重试几次后把账留在
/// 重试日志里。违反 CHECK 约束属于永久错误，会直接进隔离区，测不到重试日志这条路。
pub async fn reject_success(pg: &PgPool, user_id: i64) -> String {
    let name = format!("settlement_fault_{}", uuid::Uuid::new_v4().simple());
    for statement in [
        format!(
            "CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS \
             $$ BEGIN RAISE EXCEPTION 'injected outage' USING ERRCODE='57P03'; END $$"
        ),
        format!(
            "CREATE TRIGGER {name} BEFORE INSERT ON billing_records FOR EACH ROW \
             WHEN (NEW.user_id={user_id} AND NEW.status=20) EXECUTE FUNCTION {name}()"
        ),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(pg)
            .await
            .unwrap();
    }
    name
}

pub async fn restore(pg: &PgPool, name: &str) {
    for statement in [
        format!("DROP TRIGGER {name} ON billing_records"),
        format!("DROP FUNCTION {name}()"),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(pg)
            .await
            .unwrap();
    }
}
