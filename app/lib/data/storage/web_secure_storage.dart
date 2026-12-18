import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:web/web.dart' as web;

// Web builds have no Keychain/Keystore equivalent: localStorage is the
// only persistent surface a browser page gets. Not sealed-at-rest —
// acceptable for the self-hosted personal-use threat model, stated in
// README; do NOT reuse for secrets that need hardware backing.
class WebSecureStorage implements FlutterSecureStorage {
  web.Storage get _ls => web.window.localStorage;

  @override
  Future<String?> read({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async =>
      _ls[key];

  @override
  Future<void> write({
    required String key,
    required String? value,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    if (value == null) {
      _ls.removeItem(key);
    } else {
      _ls[key] = value;
    }
  }

  @override
  Future<void> delete({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async =>
      _ls.removeItem(key);

  @override
  Future<Map<String, String>> readAll({
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    final out = <String, String>{};
    for (var i = 0; i < _ls.length; i++) {
      final k = _ls.key(i);
      if (k != null) out[k] = _ls[k] ?? '';
    }
    return out;
  }

  // FlutterSecureStorage declares ~14 more platform members we never call
  // (containsKey, deleteAll, registerListener, ...); noSuchMethod keeps the
  // class concrete without stubbing them.
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}