//! 死信列表：`billing_dlq.error` 可空，一行空值不能让整页解码失败。
use sqlx::PgPool;

#[sqlx::test(migrations = "./migrations")]
async fn dead_letters_without_an_error_text_still_list(pool: PgPool) {
    sqlx::query(
        "INSERT INTO billing_dlq (source, payload, error) VALUES \
         ('relay', '{\"request_id\":\"r-1\",\"model\":\"m\"}', NULL), \
         ('chsink', '{}', 'boom')",
    )
    .execute(&pool)
    .await
    .unwrap();

    let rows = okapi_store::dlq::list(&pool, false, 50, None)
        .await
        .unwrap();
    assert_eq!(rows.len(), 2);
    let errors: Vec<Option<&str>> = rows.iter().map(|r| r.error.as_deref()).collect();
    assert_eq!(errors, vec![Some("boom"), None]);
    assert_eq!(rows[1].request_id.as_deref(), Some("r-1"));
}
