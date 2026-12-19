import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';
import 'package:web/web.dart' as web;

import 'owner_identity.dart';
import 'owner_identity_store.dart';

// Web has no Keychain/Block Store: the identity lives in localStorage,
// base64url-encoded 64-byte `ownerPk || ownerSk` blob. NOT sealed-at-rest
// — self-hosted personal-use threat model; see README "Known limitations".
class WebOwnerIdentityStore implements OwnerIdentityStore {
  static const _key = 'pi_tether.owner_identity';

  final StreamController<OwnerIdentity> _watch =
      StreamController<OwnerIdentity>.broadcast();

  @override
  Future<OwnerIdentity?> load() async {
    final raw = web.window.localStorage[_key];
    if (raw == null || raw.isEmpty) return null;
    final Uint8List bytes;
    try {
      bytes = base64Url.decode(raw);
    } on FormatException {
      // Garbage in localStorage must fall through to fresh-identity generation,
      // not escape boot() as an unhandled exception.
      throw PlatformFailure('corrupt_blob', 'stored identity is not valid base64url');
    }
    if (bytes.length != 64) {
      throw PlatformFailure('corrupt_blob', 'stored identity is not 64 bytes');
    }
    return OwnerIdentity(
      ownerPk: Uint8List.fromList(bytes.sublist(0, 32)),
      ownerSk: Uint8List.fromList(bytes.sublist(32, 64)),
    );
  }

  @override
  Future<void> save(OwnerIdentity identity) async {
    final blob = Uint8List.fromList(
      [...identity.ownerPk, ...identity.ownerSk],
    );
    web.window.localStorage[_key] = base64Url.encode(blob);
    _watch.add(identity);
  }

  @override
  Stream<OwnerIdentity> watch() => _watch.stream;

  @override
  Future<void> delete() async {
    web.window.localStorage.removeItem(_key);
  }

  @override
  Future<bool> isSyncAvailable() async => true;

  /// Process-lifetime singleton by design; exists for tests and any future
  /// scoped lifecycle so the broadcast controller is not leaked.
  void close() => _watch.close();
}