/// Boot-time cleanup for a browser that no longer has the subscription we
/// stored an endpoint for (site data cleared): the relay row is dead too, so
/// deregister it before clearing the local flag (R4). Best-effort — a failed
/// relay call never blocks the local cleanup, and this never throws
/// (`restoreIfEnabled`'s contract). VM-safe: no js_interop, so the wiring is
/// unit-testable outside a browser.
Future<void> cleanupGoneSubscription({
  required String endpoint,
  required Future<bool> Function(String endpoint) deleteSubscribe,
  required Future<void> Function() clearEndpoint,
}) async {
  try {
    await deleteSubscribe(endpoint);
  } catch (_) {
    // Best-effort: clear the local flag even if the relay call fails.
  }
  await clearEndpoint();
}
