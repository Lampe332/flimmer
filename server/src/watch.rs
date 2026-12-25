//! Where to watch, discover with filters, calendar, CSV import.
//! The answers are typed in `web/src/lib/extra.ts`.

use std::sync::Arc;

use axum::Router;

use crate::api::AppState;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new().with_state(state)
}
