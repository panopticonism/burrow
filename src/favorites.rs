//! Favorites: pages and folders an account pins to the top of its sidebar.
//!
//! One small file per account under `.burrow/favorites/` (`owner.json`, or
//! `<user id>.json`), holding client paths as that account sees them. Only the
//! account itself reads or writes it; share links have none. Paths aren't
//! checked against the notes: the app leaves out ones that no longer exist,
//! and moves the ones it renames itself.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::api::blocking;
use crate::auth::SessionKind;
use crate::error::{ApiError, ApiResult, J};
use crate::notes;

/// Most favorites one account keeps.
const MAX: usize = 200;
/// Longest path kept.
const MAX_PATH: usize = 1024;

fn file_for(st: &AppState, h: &HeaderMap) -> ApiResult<PathBuf> {
    if st.header_share(h).is_some() {
        return Err(ApiError::forbidden("no favorites on a shared link"));
    }
    let name = match st.session_kind(h) {
        Some(SessionKind::Owner) => "owner".to_string(),
        Some(SessionKind::User(id)) if crate::users::valid_id(&id) => id,
        Some(_) => return Err(ApiError::forbidden("no favorites on a shared link")),
        None => return Err(ApiError::unauthorized("log in")),
    };
    Ok(st.root.join(".burrow").join("favorites").join(format!("{name}.json")))
}

fn read(path: &PathBuf) -> Vec<String> {
    fs::read(path).ok().and_then(|b| serde_json::from_slice::<Vec<String>>(&b).ok()).unwrap_or_default()
}

/// `GET /api/favorites`: the caller's favorites, in order.
pub async fn get_favorites(State(st): State<Arc<AppState>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let f = file_for(&st, &headers)?;
    Ok(Json(json!(blocking(move || Ok(read(&f))).await?)))
}

#[derive(Deserialize)]
pub struct FavBody {
    paths: Vec<String>,
}

/// `PUT /api/favorites {paths}`: replace the caller's favorites.
pub async fn put_favorites(State(st): State<Arc<AppState>>, headers: HeaderMap, J(b): J<FavBody>) -> ApiResult<Json<Value>> {
    let f = file_for(&st, &headers)?;
    let mut paths: Vec<String> = Vec::new();
    for p in b.paths {
        if p.is_empty() || p.len() > MAX_PATH || p.contains('\0') || paths.contains(&p) {
            continue;
        }
        paths.push(p);
        if paths.len() == MAX {
            break;
        }
    }
    let out = paths.clone();
    blocking(move || {
        if let Some(dir) = f.parent() {
            fs::create_dir_all(dir)?;
        }
        notes::atomic_write(&f, serde_json::to_vec(&paths).unwrap_or_default().as_slice())?;
        Ok(())
    })
    .await?;
    Ok(Json(json!(out)))
}
