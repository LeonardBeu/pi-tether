import 'owner_identity_factory_native.dart'
    if (dart.library.js_interop) 'owner_identity_factory_web.dart' as impl;

import 'owner_identity_store.dart';

/// Keychain/Block Store on native, localStorage on web.
OwnerIdentityStore createOwnerIdentityStore() => impl.createOwnerIdentityStore();