import 'package:app/data/storage/secure_storage_factory.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Persistence for the web push opt-in: presence of the endpoint key
/// means "user enabled push", which drives boot-time re-subscribe.
///
/// Uses the app's existing secure-storage mechanism
/// (FlutterSecureStorage — localStorage shim on web).
class PushPrefsStore {
  final FlutterSecureStorage _store;

  PushPrefsStore([FlutterSecureStorage? store])
      : _store = store ?? createSecureStorage();

  static const _kEndpointKey = 'prefs.push_endpoint';

  /// The endpoint the user last subscribed with, or null when push is
  /// off / never enabled.
  Future<String?> readEndpoint() => _store.read(key: _kEndpointKey);

  Future<void> setEndpoint(String endpoint) =>
      _store.write(key: _kEndpointKey, value: endpoint);

  Future<void> clearEndpoint() => _store.delete(key: _kEndpointKey);
}
