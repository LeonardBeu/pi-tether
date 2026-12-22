// Web-only helpers that don't need a browser to unit-test: the
// b64url → Uint8List conversion for the VAPID public key.
import 'dart:convert';
import 'dart:typed_data';

/// Decode a b64url-encoded VAPID public key (P-256 uncompressed
/// point, url-safe alphabet, optionally padded) into raw bytes for
/// `PushSubscriptionOptionsInit.applicationServerKey`.
Uint8List urlBase64ToUint8Array(String base64String) {
  var normalized =
      base64String.replaceAll('-', '+').replaceAll('_', '/');
  final pad = (4 - normalized.length % 4) % 4;
  normalized = normalized.padRight(normalized.length + pad, '=');
  return base64Decode(normalized);
}
