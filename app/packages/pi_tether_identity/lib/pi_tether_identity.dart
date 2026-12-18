/// Owner-key synchronized identity for Pi Tether via platform-native
/// key sync (iCloud Keychain on iOS, Block Store on Android).
///
/// See `package:pi_tether_identity/pi_tether_identity.dart` for the
/// public surface; see README for platform requirements and known
/// limitations.
library;

export 'src/in_memory_store.dart' show InMemoryOwnerIdentityStore;
export 'src/method_channel_store.dart' show MethodChannelOwnerIdentityStore;
export 'src/owner_identity_factory.dart' show createOwnerIdentityStore;
export 'src/owner_identity.dart' show OwnerIdentity;
export 'src/owner_identity_store.dart'
    show
        IdentityStoreError,
        OwnerIdentityStore,
        PlatformFailure,
        SyncUnavailable;
