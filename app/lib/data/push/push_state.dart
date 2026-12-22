/// Subscription state of web push, surfaced to the UI and the JS hook.
enum PushState {
  /// This platform/build can't do web push (native build, or the
  /// browser lacks the Service Worker / Push Manager APIs).
  unsupported,

  /// The user hasn't been asked yet (or `denied` after asking).
  denied,

  /// Enabled flag off / no subscription — default resting state.
  disabled,

  /// PushManager.subscribe succeeded and the relay accepted
  /// `PUT /push/subscribe`.
  subscribed,
}
