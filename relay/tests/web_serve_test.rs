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
    let port = start_relay_with_web(&["index.html"], &[]).await;
    let resp = get(port, "/").await;
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.text().await.unwrap(), "index.html-bytes");
}

#[tokio::test]
async fn spa_deep_link_falls_back_to_index() {
    let port = start_relay_with_web(&["index.html"], &[]).await;
    assert_eq!(get(port, "/chat/abc").await.status().as_u16(), 200);
}

#[tokio::test]
async fn existing_asset_served_with_its_bytes() {
    let port = start_relay_with_web(&["index.html", "flutter_bootstrap.js"], &[]).await;
    let resp = get(port, "/flutter_bootstrap.js").await;
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.text().await.unwrap(), "flutter_bootstrap.js-bytes");
}

#[tokio::test]
async fn missing_asset_is_404_not_index() {
    let port = start_relay_with_web(&["index.html"], &[]).await;
    assert_eq!(get(port, "/flutter_bootstrap.js").await.status().as_u16(), 404);
}

#[tokio::test]
async fn root_without_web_dir_is_404() {
    let port = start_relay_with_web(&[], &[]).await;
    assert_eq!(get(port, "/").await.status().as_u16(), 404);
}

#[tokio::test]
async fn cors_echoes_configured_origin() {
    let port = start_relay_with_web(&["index.html"], &["http://localhost:5000"]).await;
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
    let port = start_relay_with_web(&["index.html"], &[]).await;
    assert_eq!(get(port, "/health").await.status().as_u16(), 200);
}