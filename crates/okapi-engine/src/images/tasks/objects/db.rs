use okapi_providers::image_store::{ObjectRef, S3Store};
use okapi_store::{StoreError, image_task_objects as store};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) struct Work {
    pub id: Uuid,
    pub lease: Uuid,
    pub reference: ObjectRef,
    pub content: Option<Vec<u8>>,
    pub mime: String,
    pub hash: String,
    pub deleting: bool,
}

impl Work {
    fn from_claimed(claimed: store::ClaimedObject) -> Result<Self, StoreError> {
        let reference = serde_json::from_value(claimed.reference)
            .map_err(|_| StoreError::InvalidData("image_object_reference"))?;
        Ok(Self {
            id: claimed.id,
            lease: claimed.lease,
            reference,
            content: claimed.content,
            mime: claimed.mime,
            hash: claimed.hash,
            deleting: claimed.deleting,
        })
    }
}

pub(super) async fn claim(
    pool: &PgPool,
    active: Option<&S3Store>,
) -> Result<Option<Work>, StoreError> {
    if let Some(claimed) = store::claim_existing(pool).await? {
        return Ok(Some(Work::from_claimed(claimed)?));
    }
    let Some(s3) = active else {
        return Ok(None);
    };
    let claimed = store::claim_new_offload(pool, |task_id, object_id| {
        let reference = s3.object(format!("okapi-images/{}/{object_id}.bin", task_id.simple()));
        serde_json::to_value(&reference)
            .map_err(|_| StoreError::InvalidData("image_object_reference"))
    })
    .await?;
    claimed.map(Work::from_claimed).transpose()
}

pub(super) async fn finish(
    pool: &PgPool,
    work: &Work,
    reference: Option<ObjectRef>,
) -> Result<(), StoreError> {
    let encoded = reference
        .map(serde_json::to_value)
        .transpose()
        .map_err(|_| StoreError::InvalidData("image_object_reference"))?;
    store::finish(pool, work.id, work.lease, encoded).await
}

pub(super) async fn retry(pool: &PgPool, work: &Work, code: &str) -> Result<(), StoreError> {
    store::retry(pool, work.id, work.lease, code).await
}
