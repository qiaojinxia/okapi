//! 图片任务对象存储（S3）异步卸载与清理的租约状态机持久化仓储。

use crate::StoreError;
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

pub struct ClaimedObject {
    pub id: Uuid,
    pub lease: Uuid,
    pub reference: Value,
    pub content: Option<Vec<u8>>,
    pub mime: String,
    pub hash: String,
    pub deleting: bool,
}

/// 优先认领已存在的待上传 / 待删除 / 已到期卸载对象租约。
pub async fn claim_existing(pool: &PgPool) -> Result<Option<ClaimedObject>, StoreError> {
    let mut tx = pool.begin().await?;
    let lease = Uuid::new_v4();
    // Existing intents are serviced even after new offloads have been disabled.
    let existing: Option<(Uuid, Value, String, bool)> = sqlx::query_as(
        "SELECT o.id,o.reference,o.content_sha256,(o.state='deleting' OR t.expires_at<=now()+CASE WHEN o.state='pending' THEN interval '3 minutes' ELSE interval '0 seconds' END) \
         FROM image_task_objects o JOIN image_tasks t ON t.id=o.task_id \
         WHERE (o.lease_until IS NULL OR o.lease_until<=now()) AND o.retry_at<=now() \
           AND (o.state IN ('pending','deleting') OR (t.expires_at<=now() AND NOT t.billing_pending)) \
         ORDER BY o.retry_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id, reference, hash, deleting)) = existing else {
        return Ok(None);
    };
    let source: Option<(Option<Vec<u8>>, String)> = if deleting {
        None
    } else {
        sqlx::query_as(
            "SELECT a.content,a.content_type FROM image_task_artifacts a \
             JOIN image_task_objects o ON o.task_id=a.task_id AND o.image_index=a.image_index \
             WHERE o.id=$1",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
    };
    sqlx::query(
        "UPDATE image_task_objects \
         SET state=CASE WHEN $3 THEN 'deleting' ELSE 'pending' END, \
             lease_id=$2,lease_until=now()+interval '3 minutes',attempts=attempts+1,updated_at=now() \
         WHERE id=$1",
    )
    .bind(id)
    .bind(lease)
    .bind(deleting)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let (content, mime) = source.unwrap_or_default();
    Ok(Some(ClaimedObject {
        id,
        lease,
        reference,
        content,
        mime,
        hash,
        deleting,
    }))
}

/// 扫描尚未卸载的已完成图片产物并写入新的 `pending` 对象租约（`build_reference` 由调用方构造对象位置 JSON）。
pub async fn claim_new_offload<F>(
    pool: &PgPool,
    build_reference: F,
) -> Result<Option<ClaimedObject>, StoreError>
where
    F: FnOnce(Uuid, Uuid) -> Result<Value, StoreError>,
{
    let mut tx = pool.begin().await?;
    // Older result handling could persist empty base64 alongside a nonempty URL.
    // Leave those PG-only until expiry; they must not poison the upload queue.
    let source: Option<(Uuid, i32, Vec<u8>, String)> = sqlx::query_as(
        "SELECT a.task_id,a.image_index,a.content,a.content_type \
         FROM image_task_artifacts a JOIN image_tasks t ON t.id=a.task_id \
         WHERE t.status='completed' AND t.expires_at>now()+interval '3 minutes' \
           AND octet_length(a.content)>0 \
           AND NOT EXISTS(SELECT 1 FROM image_task_objects o WHERE o.task_id=a.task_id AND o.image_index=a.image_index) \
         ORDER BY t.created_at,a.image_index LIMIT 1 FOR UPDATE OF a SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some((task_id, index, content, mime)) = source else {
        return Ok(None);
    };
    let id = Uuid::new_v4();
    let lease = Uuid::new_v4();
    let reference = build_reference(task_id, id)?;
    let hash = hex::encode(Sha256::digest(&content));
    let content_bytes = i64::try_from(content.len())
        .map_err(|_| StoreError::InvalidData("image_object_size"))?;
    sqlx::query(
        "INSERT INTO image_task_objects(id,task_id,image_index,reference,content_sha256,content_bytes,state,lease_id,lease_until,attempts) \
         VALUES($1,$2,$3,$4,$5,$6,'pending',$7,now()+interval '3 minutes',1)",
    )
    .bind(id)
    .bind(task_id)
    .bind(index)
    .bind(&reference)
    .bind(&hash)
    .bind(content_bytes)
    .bind(lease)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(ClaimedObject {
        id,
        lease,
        reference,
        content: Some(content),
        mime,
        hash,
        deleting: false,
    }))
}

/// 结束对象卸载或删除租约：`Some(reference)` 标记 `ready` 并释放 PG 原字节；`None` 清理过期行。
pub async fn finish(
    pool: &PgPool,
    id: Uuid,
    lease: Uuid,
    reference: Option<Value>,
) -> Result<(), StoreError> {
    let mut tx = pool.begin().await?;
    let owned: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM image_task_objects WHERE id=$1 AND lease_id=$2 AND lease_until>now() FOR UPDATE",
    )
    .bind(id)
    .bind(lease)
    .fetch_optional(&mut *tx)
    .await?;
    if owned.is_none() {
        return Ok(());
    }
    if let Some(reference) = reference {
        sqlx::query(
            "UPDATE image_task_objects \
             SET reference=$2,state='ready',lease_id=NULL,lease_until=NULL,last_error=NULL,updated_at=now() \
             WHERE id=$1",
        )
        .bind(id)
        .bind(reference)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE image_task_artifacts a SET object_id=$1,content=NULL \
             FROM image_task_objects o \
             WHERE o.id=$1 AND a.task_id=o.task_id AND a.image_index=o.image_index",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    } else {
        // Only expired ready objects point to this row. Pending uploads retain their PG source.
        sqlx::query("DELETE FROM image_task_artifacts WHERE object_id=$1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM image_task_objects WHERE id=$1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 释放租约并按 30 秒退避记录错误码。
pub async fn retry(pool: &PgPool, id: Uuid, lease: Uuid, code: &str) -> Result<(), StoreError> {
    sqlx::query(
        "UPDATE image_task_objects \
         SET lease_id=NULL,lease_until=NULL,retry_at=now()+interval '30 seconds',last_error=$3,updated_at=now() \
         WHERE id=$1 AND lease_id=$2",
    )
    .bind(id)
    .bind(lease)
    .bind(code)
    .execute(pool)
    .await?;
    Ok(())
}
