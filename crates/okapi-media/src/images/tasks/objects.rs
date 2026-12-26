//! Durable S3 offload. PG remains readable until conditional upload is confirmed.
mod db;
use super::{AppError, AppState};
pub use okapi_engine::image_storage::{Storage, StorageConfig};
use okapi_providers::{aws_sigv4::payload_hash, image_store::StorageError};

pub(super) fn error(error: StorageError) -> AppError {
    AppError::new(
        axum::http::StatusCode::BAD_GATEWAY,
        okapi_api::codes::UPSTREAM_ERROR,
    )
    .with_param(error.0)
}

pub(super) async fn run_one(state: &AppState) -> Result<bool, AppError> {
    let active = state.media.image_storage.active_store();
    let Some(mut work) = db::claim(&state.pg, active).await? else {
        return Ok(false);
    };
    let result = async {
        let store = state.media.image_storage.find(&work.reference)?;
        if work.deleting {
            store.delete(&work.reference).await?;
            Ok(None)
        } else {
            let bytes = work
                .content
                .take()
                .ok_or(StorageError("image_object_source_missing"))?;
            if payload_hash(&bytes) != work.hash {
                return Err(StorageError("image_object_integrity"));
            }
            store
                .put(&work.reference, bytes, &work.mime)
                .await
                .map(Some)
        }
    }
    .await;
    match result {
        Ok(reference) => db::finish(&state.pg, &work, reference).await?,
        Err(error) => {
            db::retry(&state.pg, &work, error.0).await?;
            tracing::warn!(object_id=%work.id,error=error.0,"image object operation deferred");
        }
    }
    Ok(true)
}
