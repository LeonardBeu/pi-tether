pub mod auth;
pub mod handlers;
mod identity;
pub mod mesh;
pub mod metrics;
pub mod peers;
pub mod presence;
pub mod protocol;
pub mod push;
pub mod rooms;

use std::net::SocketAddr;
use std::sync::Arc;

use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, FromRef, OriginalUri, State},
    http::{HeaderValue, Method, header},
    response::Response,
    routing::{get, post},
};
use axum::extract::ws::WebSocketUpgrade;
use tower_http::cors::CorsLayer;

/// One-time warn when WS upgrades carry an Origin but no allowlist is set.
static ORIGIN_ALLOWLIST_WARNED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// WS Origin policy: if the upgrade request carries an `Origin` header it must
/// appear in the configured allowlist (`PITETHER_CORS_ORIGINS`); when the
/// allowlist is empty, all origins are allowed (with a one-time warn).
/// Requests without an Origin (native pi extension, Dart clients, curl)
/// always pass.
fn ws_origin_allowed(origin: &str, allowlist: &[String]) -> bool {
    if allowlist.is_empty() {
        if !ORIGIN_ALLOWLIST_WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
            tracing::warn!("WS Origin allowlist unset (PITETHER_CORS_ORIGINS) — allowing all origins");
        }
        return true;
    }
    allowlist.iter().any(|o| o == origin)
}

pub use handlers::pi_forward::MeshAuthCache;
pub use mesh::MeshStore;
pub use push::sender::PushSender;
pub use push::store::{PushStore, VapidKeys};
pub use metrics::FirehoseMetrics;
pub use peers::registry::PeerRegistry;
pub use presence::PresenceManager;
pub use rooms::{RoomManager, RoomMeta, RoomMetaPatch};

/// Shared state injected into every axum handler.
///
/// The relay serves WebSocket upgrades (`GET /`), health checks (`GET /health`),
/// and mesh membership endpoints (`GET/POST /mesh/:hash`) on a single port —
/// they all read from this struct.
#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<PeerRegistry>,
    pub presence: Arc<PresenceManager>,
    pub rooms: Arc<RoomManager>,
    pub mesh: Arc<MeshStore>,
    /// Web-push subscriptions (browser endpoints per peer) + VAPID keys.
    pub push: Arc<PushStore>,
    /// Web-push transport: real encrypted send, or plain-JSON override for
    /// local tests (PITETHER_PUSH_ENDPOINT_OVERRIDE).
    pub push_sender: Arc<dyn PushSender>,
    /// Plan 25 — caches `Pi-pubkey → mesh siblings` to avoid hitting SQLite
    /// for every `pi_envelope` forward (60 s TTL).
    pub mesh_auth: Arc<MeshAuthCache>,
    /// In-process counters for emit/suppress accounting (firehose dedup).
    /// A background task drains and logs them every 10 s.
    pub metrics: Arc<FirehoseMetrics>,
    /// Built web-app dist directory (PITETHER_WEB_DIR). When set, the relay
    /// serves the app from the same origin as the broker; None = pure broker.
    pub web_dir: Option<std::path::PathBuf>,
    /// Extra origins allowed by CORS (PITETHER_CORS_ORIGINS, comma list).
    /// Empty = same-origin only; the web app served here needs none.
    pub cors_origins: Vec<String>,
}

// Allows mesh handlers to keep using `State<Arc<MeshStore>>` instead of
// reaching into the full `AppState`.
impl FromRef<AppState> for Arc<MeshStore> {
    fn from_ref(state: &AppState) -> Self {
        state.mesh.clone()
    }
}

impl FromRef<AppState> for Arc<PushStore> {
    fn from_ref(state: &AppState) -> Self {
        state.push.clone()
    }
}

impl FromRef<AppState> for Arc<dyn PushSender> {
    fn from_ref(state: &AppState) -> Self {
        state.push_sender.clone()
    }
}

/// Builds the unified axum router: WebSocket upgrade + HTTP API.
///
/// Mount it with `axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())`
/// — the WS handler extracts `ConnectInfo<SocketAddr>` for log spans.
pub fn build_router(state: AppState) -> Router {
    let mut router = Router::new()
        .route("/", get(root_or_ws_handler))
        .route("/health", get(|| async { "OK" }))
        .route(
            "/mesh/:owner_pk_hash",
            get(mesh::handler::get_mesh).post(mesh::handler::post_mesh),
        )
        .route("/push/vapid", get(push::handler::get_vapid))
        .route("/push/subscribe", axum::routing::put(push::handler::subscribe))
        .route(
            "/push/unsubscribe",
            axum::routing::delete(push::handler::unsubscribe),
        )
        .route(
            "/push/subscriptions/:peer_id",
            get(push::handler::list_subscriptions),
        )
        .route("/push-test", post(push::handler::push_test))
        .layer(DefaultBodyLimit::max(mesh::handler::MAX_BODY_BYTES));

    // SPA fallback: serve real dist files, index.html for extension-less
    // routes, 404 for missing assets (never HTML for a missing .js).
    if state.web_dir.is_some() {
        router = router.fallback_service(
            Router::new()
                .route("/*path", get(web_fallback))
                .with_state(state.clone()),
        );
    }
    if !state.cors_origins.is_empty() {
        let mut origins: Vec<HeaderValue> = Vec::new();
        for o in &state.cors_origins {
            match o.parse::<HeaderValue>() {
                Ok(h) => origins.push(h),
                Err(e) => tracing::warn!(origin = %o, error = %e, "dropping invalid CORS origin"),
            }
        }
        router = router.layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::POST, Method::PUT, Method::DELETE])
                .allow_headers([header::ACCEPT, header::CONTENT_TYPE]),
        );
    }

    router.with_state(state)
}

/// Fallback for unmatched GET paths under a configured web dir.
async fn web_fallback(OriginalUri(uri): OriginalUri, State(state): State<AppState>) -> Response {
    let dir = match state.web_dir.as_deref() {
        Some(d) => d,
        None => return web_not_configured(),
    };
    let rel = uri.path().trim_start_matches('/');
    // Raw `..` segments must never escape the web dir: starts_with() is a
    // lexical prefix check and "/web/../../etc/passwd" passes it. Backslashes
    // and drive colons are rejected too: on Windows they are path separators
    // the `/`-split never sees.
    if rel.split('/').any(|seg| seg == "..") || rel.contains('\\') || rel.contains(':') {
        return web_not_found();
    }
    let candidate = dir.join(rel);
    if !rel.is_empty() && candidate.is_file() && candidate.starts_with(dir) {
        return match tokio::fs::read(&candidate).await {
            Ok(bytes) => {
                let mut builder = Response::builder().header(header::CONTENT_TYPE, web_mime(rel));
                // Flutter web asset paths are content-hashed → safe to cache forever.
                if rel.starts_with("assets/") {
                    builder = builder.header(
                        header::CACHE_CONTROL,
                        "public, max-age=31536000, immutable",
                    );
                }
                match builder.body(Body::from(bytes)) {
                    Ok(r) => r,
                    Err(_) => web_not_found(),
                }
            }
            Err(_) => web_not_found(),
        };
    }
    // Not a real file: extension-less paths are SPA routes → index.html.
    if std::path::Path::new(rel).extension().is_some() {
        return web_not_found();
    }
    match tokio::fs::read(dir.join("index.html")).await {
        Ok(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(Body::from(bytes))
            .expect("valid response"),
        Err(_) => web_not_found(),
    }
}

fn web_mime(path: &str) -> &'static str {
    match path.rsplit_once('.').map(|(_, ext)| ext) {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("ico") => "image/x-icon",
        Some("html") => "text/html; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("map") => "application/json",
        Some("otf") => "font/otf",
        _ => "application/octet-stream",
    }
}

fn web_not_found() -> Response {
    Response::builder()
        .status(axum::http::StatusCode::NOT_FOUND)
        .body(Body::from("not found"))
        .expect("valid response")
}

fn web_not_configured() -> Response {
    Response::builder()
        .status(axum::http::StatusCode::NOT_FOUND)
        .body(Body::from("web app not configured (set PITETHER_WEB_DIR)"))
        .expect("valid response")
}
async fn root_or_ws_handler(
    ws: Option<WebSocketUpgrade>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
) -> Response {
    if let Some(ws) = ws {
        if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
            if !ws_origin_allowed(origin, &state.cors_origins) {
                return Response::builder()
                    .status(axum::http::StatusCode::FORBIDDEN)
                    .body(Body::from("origin not allowed"))
                    .expect("valid response");
            }
        }
        return ws.on_upgrade(move |socket| handlers::peer::handle_peer(socket, addr, state));
    }
    let index = match state.web_dir.as_deref() {
        Some(dir) => tokio::fs::read(dir.join("index.html")).await.ok(),
        None => None,
    };
    match index {
        Some(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(Body::from(bytes))
            .expect("valid response"),
        None => Response::builder()
            .status(axum::http::StatusCode::NOT_FOUND)
            .body(Body::from("web app not configured (set PITETHER_WEB_DIR)"))
            .expect("valid response"),
    }
}
