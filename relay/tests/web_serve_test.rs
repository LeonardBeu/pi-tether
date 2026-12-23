// Self-hosted web app served from the broker's origin: root entry, SPA
// fallback, asset 404s, CORS opt-in, and health untouched by web config.
mod common;

use common::start_relay_with_web;

async fn get(port: u16, path: &str) -> reqwest::Response {
    reqwest::get(format!("http://127.0.0.1:{port}{path}"))
        .await
        .unwrap()
}

#[tokio::test]
async fn root_serves_index_when_web_configured() {
    let (port, _web) = start_relay_with_web(&["index.html"], &[]).await;
    let resp = get(port, "/").await;
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.text().await.unwrap(), "index.html-bytes");
}

#[tokio::test]
async fn spa_deep_link_falls_back_to_index() {
    let (port, _web) = start_relay_with_web(&["index.html"], &[]).await;
    assert_eq!(get(port, "/chat/abc").await.status().as_u16(), 200);
}

#[tokio::test]
async fn existing_asset_served_with_its_bytes() {
    let (port, _web) = start_relay_with_web(&["index.html", "flutter_bootstrap.js"], &[]).await;
    let resp = get(port, "/flutter_bootstrap.js").await;
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.text().await.unwrap(), "flutter_bootstrap.js-bytes");
}

#[tokio::test]
async fn missing_asset_is_404_not_index() {
    let (port, _web) = start_relay_with_web(&["index.html"], &[]).await;
    assert_eq!(get(port, "/flutter_bootstrap.js").await.status().as_u16(), 404);
}

#[tokio::test]
async fn root_without_web_dir_is_404() {
    let (port, _web) = start_relay_with_web(&[], &[]).await;
    assert_eq!(get(port, "/").await.status().as_u16(), 404);
}

#[tokio::test]
async fn cors_echoes_configured_origin() {
    let (port, _web) = start_relay_with_web(&["index.html"], &["http://localhost:5000"]).await;
    let resp = get(port, "/health").await;
    // no Origin header → no CORS header (same-origin default stays quiet)
    assert!(resp.headers().get("access-control-allow-origin").is_none());
    let resp = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/health"))
        .header("origin", "http://localhost:5000")
        .send()
        .await
        .unwrap();
    assert_eq!(
        resp.headers().get("access-control-allow-origin").unwrap(),
        "http://localhost:5000"
    );
}

#[tokio::test]
async fn health_survives_web_config() {
    let (port, _web) = start_relay_with_web(&["index.html"], &[]).await;
    assert_eq!(get(port, "/health").await.status().as_u16(), 200);
}

async fn ws_upgrade(port: u16, origin: Option<&str>) -> Result<(), String> {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let mut req = format!("ws://127.0.0.1:{port}/").into_client_request().unwrap();
    if let Some(o) = origin {
        req.headers_mut().insert("origin", o.parse().unwrap());
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(req)
        .await
        .map_err(|e| e.to_string())?;
    // A successful upgrade means the handshake completed; close cleanly.
    ws.close(None).await.map_err(|e| e.to_string())?;
    Ok(())
}

#[tokio::test]
async fn ws_upgrade_allows_configured_origin() {
    let (port, _web) = start_relay_with_web(&["index.html"], &["http://localhost:5000"]).await;
    ws_upgrade(port, Some("http://localhost:5000")).await.unwrap();
}

#[tokio::test]
async fn ws_upgrade_rejects_unlisted_origin() {
    let (port, _web) = start_relay_with_web(&["index.html"], &["http://localhost:5000"]).await;
    let err = ws_upgrade(port, Some("http://evil.example")).await.unwrap_err();
    assert!(err.contains("403"), "expected 403, got: {err}");
}

#[tokio::test]
async fn ws_upgrade_passes_without_origin() {
    // Native clients (pi extension, Dart, curl) send no Origin → always pass,
    // even when an allowlist is configured.
    let (port, _web) = start_relay_with_web(&["index.html"], &["http://localhost:5000"]).await;
    ws_upgrade(port, None).await.unwrap();
}

#[tokio::test]
async fn traversal_above_web_dir_is_404() {
    let (port, _web) = start_relay_with_web(&["index.html"], &[]).await;
    // A file OUTSIDE the web dir, one level up; reqwest/URL normalizes ".."
    // away, so speak raw HTTP to reach the unnormalized path.
    let secret = std::env::temp_dir().join(format!("pitether-traversal-{}.txt", std::process::id()));
    std::fs::write(&secret, b"secret-bytes").unwrap();
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!(
        "GET /../{} HTTP/1.1\r\nHost: t\r\nConnection: close\r\n\r\n",
        secret.file_name().unwrap().to_string_lossy()
    );
    tokio::io::AsyncWriteExt::write_all(&mut stream, req.as_bytes()).await.unwrap();
    let mut resp = Vec::new();
    tokio::io::AsyncReadExt::read_to_end(&mut stream, &mut resp).await.unwrap();
    let body = String::from_utf8_lossy(&resp);
    let _ = std::fs::remove_file(&secret);
    assert!(body.starts_with("HTTP/1.1 404"), "{body}");
    assert!(!body.contains("secret-bytes"));
}