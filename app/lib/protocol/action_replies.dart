part of 'protocol.dart';

/// Graceful disconnect notice sent by the Pi right before it closes the
/// channel (e.g. `/pi-tether stop`, session replaced, shutdown). The app
/// treats this as a terminal "Pi went offline" signal, stops the retry
/// loop, and surfaces a banner. Reconnect is manual.
enum ByeReason { peerStop, sessionReplaced, shutdown, unknown }

// ---------------------------------------------------------------------------
// Plan/28 — Replies for typed app actions.
//
// `action_ok` / `action_error` use the original `ActionName` so the app
// can demultiplex by intended action (no need to remember every
// in-flight request id). `models_list` is the reply to `list_models`
// and optionally echoes the model the Pi is using right now so the
// picker highlights the right row immediately.
// ---------------------------------------------------------------------------

class ActionOk extends ServerMessage {
  final String inReplyTo;
  final ActionName action;

  /// Raw wire string for `action` kept verbatim so a future Pi adds
  /// a new action without us silently dropping the ack.
  final String rawAction;
  ActionOk({
    required this.inReplyTo,
    required this.action,
    required this.rawAction,
  });

  factory ActionOk.fromJson(Map<String, dynamic> j) {
    final raw = (j['action'] as String?) ?? '';
    final parsed = ActionName.fromWire(raw);
    return ActionOk(
      inReplyTo: j['in_reply_to'] as String,
      action: parsed ?? ActionName.sessionCompact,
      rawAction: raw,
    );
  }
}

class ActionError extends ServerMessage {
  final String inReplyTo;
  final ActionName action;
  final String rawAction;
  final String error;
  ActionError({
    required this.inReplyTo,
    required this.action,
    required this.rawAction,
    required this.error,
  });

  factory ActionError.fromJson(Map<String, dynamic> j) {
    final raw = (j['action'] as String?) ?? '';
    final parsed = ActionName.fromWire(raw);
    return ActionError(
      inReplyTo: j['in_reply_to'] as String,
      action: parsed ?? ActionName.sessionCompact,
      rawAction: raw,
      error: (j['error'] as String?) ?? '',
    );
  }
}

class ModelsList extends ServerMessage {
  final String inReplyTo;
  final List<WireModel> models;

  /// Echoes the model the Pi is using right now (if it can be
  /// resolved). `null` is honest absence — the UI should fall back to
  /// the cached `model_select` event from the rooms layer.
  final WireModel? current;
  ModelsList({required this.inReplyTo, required this.models, this.current});

  factory ModelsList.fromJson(Map<String, dynamic> j) {
    final list = (j['models'] as List<dynamic>? ?? const <dynamic>[])
        .map((e) => WireModel.fromJson(e as Map<String, dynamic>))
        .toList();
    final cur = j['current'];
    return ModelsList(
      inReplyTo: j['in_reply_to'] as String,
      models: list,
      current: cur is Map<String, dynamic> ? WireModel.fromJson(cur) : null,
    );
  }
}

/// One remote @-file completion candidate. Mirrors `FileSuggestion` in
/// `pi-extension/src/protocol/types.ts`. [path] is the text to insert
/// after `@` (directories carry a trailing `/`); [label] is the
/// basename shown bold in the picker.
class FileSuggestion {
  final String path;
  final bool isDir;
  final String label;
  const FileSuggestion({required this.path, required this.isDir, required this.label});

  factory FileSuggestion.fromJson(Map<String, dynamic> j) => FileSuggestion(
    path: j['path'] as String,
    isDir: (j['is_dir'] as bool?) ?? false,
    label: (j['label'] as String?) ?? '',
  );

  Map<String, dynamic> toJson() => {'path': path, 'is_dir': isDir, 'label': label};

  @override
  bool operator ==(Object other) =>
      other is FileSuggestion && other.path == path && other.isDir == isDir && other.label == label;

  @override
  int get hashCode => Object.hash(path, isDir, label);
}

/// Reply to `file_complete` — @-file candidates from the Pi's cwd.
class FileSuggestions extends ServerMessage {
  final String inReplyTo;
  final List<FileSuggestion> suggestions;
  FileSuggestions({required this.inReplyTo, required this.suggestions});

  factory FileSuggestions.fromJson(Map<String, dynamic> j) {
    final list = (j['suggestions'] as List<dynamic>? ?? const <dynamic>[])
        .map((e) => FileSuggestion.fromJson(e as Map<String, dynamic>))
        .toList();
    return FileSuggestions(
      inReplyTo: j['in_reply_to'] as String,
      suggestions: list,
    );
  }
}

class Bye extends ServerMessage {
  final ByeReason reason;

  /// Raw wire value (kept for logging/debugging if the enum mapping turns
  /// it into [ByeReason.unknown]).
  final String rawReason;
  Bye({required this.reason, required this.rawReason});

  factory Bye.fromJson(Map<String, dynamic> j) {
    final raw = (j['reason'] as String?) ?? '';
    return Bye(reason: _parseReason(raw), rawReason: raw);
  }

  static ByeReason _parseReason(String s) => switch (s) {
    'peer_stop' => ByeReason.peerStop,
    'session_replaced' => ByeReason.sessionReplaced,
    'shutdown' => ByeReason.shutdown,
    _ => ByeReason.unknown,
  };
}

