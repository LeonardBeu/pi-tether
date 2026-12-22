{{flutter_js}}
{{flutter_build_config}}

// Pi Tether custom bootstrap: register OUR service worker (web push)
// instead of the stock flutter_service_worker.js. Verified against the
// Flutter 3.50.1 SDK (flutter_web_sdk/flutter_js/src/service_worker_loader.js):
// a custom `serviceWorkerUrl` is honored unconditionally (deprecated
// path — the loader logs a warning and waits for activation rather than
// the version-hash dance). Scope '/' is inherited, so no /notify/
// fallback and no Service-Worker-Allowed header needed from the relay.
// `serviceWorkerVersion` below is intentionally unused by our worker.
_flutter.loader.load({
  serviceWorkerSettings: {
    serviceWorkerUrl: 'custom_service_worker.js',
    serviceWorkerVersion: {{flutter_service_worker_version}},
  },
});
