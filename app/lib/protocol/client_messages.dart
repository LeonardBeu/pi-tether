part of 'protocol.dart';

// --- ClientMessage (app → extension) ---
// MVP: 1 pairing = 1 Pi session — no session management messages.

sealed class ClientMessage {
  Map<String, dynamic> toJson();
}

/// Plan/30 — one image carried inline on a `user_message` (base64 + mime).
/// Mirrors `WireImage` in `pi-extension/src/protocol/types.ts` and the SDK's
/// `ImageContent`. The relay forwards it opaquely inside the existing `ct`.
class WireImage {
  final String data; // base64, no data-URI prefix
  final String mime; // e.g. image/jpeg
  const WireImage({required this.data, required this.mime});

  factory WireImage.fromJson(Map<String, dynamic> j) =>
      WireImage(data: j['data'] as String, mime: j['mime'] as String);

  Map<String, dynamic> toJson() => {'data': data, 'mime': mime};

  @override
  bool operator ==(Object other) =>
      other is WireImage && other.data == data && other.mime == mime;

  @override
  int get hashCode => Object.hash(data, mime);
}

enum UserMessageStreamingBehavior {
  steer;

  /// Mirrors the Pi wire shape. Keep permissive parsing for forward-compat.
  static UserMessageStreamingBehavior? fromWire(String? raw) {
    return switch (raw) {
      'steer' => UserMessageStreamingBehavior.steer,
      _ => null,
    };
  }

  String get wireValue {
    return switch (this) {
      UserMessageStreamingBehavior.steer => 'steer',
    };
  }
}

class UserMessage extends ClientMessage {
  final String id;
  final String text;

  /// Optional steering behavior for this message. Omitted when null for
  /// compatibility with older Pi extensions.
  final UserMessageStreamingBehavior? streamingBehavior;

  /// Plan/30 — optional attached images. The feature sends at most one, but
  /// the wire shape is a list to mirror the SDK's `(TextContent|ImageContent)[]`
  /// and stay forward-compatible. Omitted entirely when empty (retro-compat).
  final List<WireImage>? images;

  UserMessage({
    required this.id,
    required this.text,
    this.streamingBehavior,
    this.images,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'user_message',
    'id': id,
    'text': text,
    if (streamingBehavior != null)
      'streaming_behavior': streamingBehavior!.wireValue,
    if (images != null && images!.isNotEmpty)
      'images': images!.map((i) => i.toJson()).toList(),
  };
}

class QueuedMessageSet extends ClientMessage {
  final String id;
  final String text;
  QueuedMessageSet({required this.id, required this.text});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'queued_message_set',
    'id': id,
    'text': text,
  };
}

class QueuedMessageClear extends ClientMessage {
  final String id;
  final String? targetId;
  QueuedMessageClear({required this.id, this.targetId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'queued_message_clear',
    'id': id,
    if (targetId != null) 'target_id': targetId,
  };
}

class ApproveTool extends ClientMessage {
  final String id;
  final String toolCallId;
  final ApproveDecision decision;
  ApproveTool({
    required this.id,
    required this.toolCallId,
    required this.decision,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'approve_tool',
    'id': id,
    'tool_call_id': toolCallId,
    'decision': decision.name,
  };
}

class Cancel extends ClientMessage {
  final String id;
  final String targetId;
  Cancel({required this.id, required this.targetId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'cancel',
    'id': id,
    'target_id': targetId,
  };
}

class Ping extends ClientMessage {
  final String id;
  Ping({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'ping', 'id': id};
}

class PairRequest extends ClientMessage {
  final String id;
  final String token;
  final String deviceName;
  PairRequest({
    required this.id,
    required this.token,
    required this.deviceName,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'pair_request',
    'id': id,
    'token': token,
    'device_name': deviceName,
  };
}

/// Sent on reconnect / re-entry to request the current view of Pi's
/// session. With the mirror-cache strategy (plan/16) the app no longer
/// negotiates incremental since_ts; it just asks for the latest N
/// events and replaces local state with whatever Pi returns.
class SessionSync extends ClientMessage {
  final String id;
  final int? limit;

  /// Number of newest events to skip: `offset: 0` (omitted) asks for the
  /// latest page; larger values page backwards through older history.
  /// The Pi clamps `limit` to its server cap; `truncated` on the reply
  /// says whether older events remain.
  final int? offset;

  /// Plan/73 — declares this app can render thinking content; the Pi only
  /// streams `thinking_chunk` / thinking history events to declaring senders
  /// (older apps turn every unknown delta into a persisted error bubble).
  final bool thinking;

  /// Declares the owner allows model-initiated `agent_notify` frames.
  /// Omitted when false (the Pi treats absence as disabled, latest-sync-wins).
  final bool agentNotify;
  SessionSync({
    required this.id,
    this.limit,
    this.offset,
    this.thinking = false,
    this.agentNotify = true,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'session_sync',
    'id': id,
    if (limit != null) 'limit': limit,
    if (offset != null && offset != 0) 'offset': offset,
    if (thinking) 'thinking': true,
    if (agentNotify) 'agent_notify': true,
  };
}

// ---------------------------------------------------------------------------
// Plan/28 — Typed app actions
// ---------------------------------------------------------------------------

/// Plan/28 — Curated catalogue of actions the app can dispatch on the
/// Pi-side session. Each value matches an `action_ok`/`action_error`
/// reply emitted by the pi-extension handlers in
/// `pi-extension/src/actions/handlers.ts`.
enum ActionName {
  sessionNew('session_new'),
  sessionCompact('session_compact'),
  modelSet('model_set'),
  thinkingSet('thinking_set');

  final String wire;
  const ActionName(this.wire);

  static ActionName? fromWire(String s) {
    for (final a in values) {
      if (a.wire == s) return a;
    }
    return null;
  }
}

/// Plan/28 — Mirror of the SDK's `ThinkingLevel`. Six fixed values; the
/// wire format is the lower-case string. `xhigh` is honored only by
/// select models — the app surfaces every level and the SDK falls back
/// when the active model doesn't support the requested one.
enum ThinkingLevel {
  off('off'),
  minimal('minimal'),
  low('low'),
  medium('medium'),
  high('high'),
  xhigh('xhigh');

  final String wire;
  const ThinkingLevel(this.wire);

  static ThinkingLevel? fromWire(String s) {
    for (final l in values) {
      if (l.wire == s) return l;
    }
    return null;
  }
}

/// Plan/28 — Wire shape for one entry in the model picker. Subset of
/// the SDK's `Model` interface; matches the `WireModel` declared in
/// `pi-extension/src/protocol/types.ts`.
class WireModel {
  /// Stable id inside the provider's catalog (e.g. `claude-opus-4-7`).
  final String id;

  /// Display name shown in the picker (e.g. `Claude Opus 4.7`).
  final String name;

  /// Provider slug (e.g. `anthropic`, `openai`).
  final String provider;

  /// Whether this model exposes the thinking surface. Drives the
  /// thinking segmented control's enabled state on the picker side.
  final bool reasoning;

  /// Context window in tokens — surfaced as picker subtitle.
  final int contextWindow;

  /// Plan/30 — whether the model accepts image input (multimodal). Derived
  /// pi-side from `model.input.includes("image")`. Drives the attach
  /// button's enabled state (#9): a text-only model greys it out.
  final bool vision;

  const WireModel({
    required this.id,
    required this.name,
    required this.provider,
    required this.reasoning,
    required this.contextWindow,
    this.vision = false,
  });

  factory WireModel.fromJson(Map<String, dynamic> j) => WireModel(
    id: j['id'] as String,
    name: j['name'] as String,
    provider: j['provider'] as String,
    reasoning: (j['reasoning'] as bool?) ?? false,
    contextWindow: (j['context_window'] as num?)?.toInt() ?? 0,
    vision: (j['vision'] as bool?) ?? false,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'provider': provider,
    'reasoning': reasoning,
    'context_window': contextWindow,
    'vision': vision,
  };

  @override
  bool operator ==(Object other) =>
      other is WireModel &&
      other.id == id &&
      other.provider == provider &&
      other.name == name &&
      other.reasoning == reasoning &&
      other.contextWindow == contextWindow &&
      other.vision == vision;

  @override
  int get hashCode =>
      Object.hash(id, provider, name, reasoning, contextWindow, vision);
}

class SessionCompact extends ClientMessage {
  final String id;
  SessionCompact({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'session_compact', 'id': id};
}

class SessionNew extends ClientMessage {
  final String id;
  SessionNew({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'session_new', 'id': id};
}

class ModelSet extends ClientMessage {
  final String id;
  final String provider;
  final String modelId;
  ModelSet({required this.id, required this.provider, required this.modelId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'model_set',
    'id': id,
    'provider': provider,
    'model_id': modelId,
  };
}

class ThinkingSet extends ClientMessage {
  final String id;
  final ThinkingLevel level;
  ThinkingSet({required this.id, required this.level});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'thinking_set',
    'id': id,
    'level': level.wire,
  };
}

class ListModels extends ClientMessage {
  final String id;
  ListModels({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'list_models', 'id': id};
}

/// Remote @-file completion request. [query] is the raw text typed after
/// `@` (no `@`, no quotes). The Pi replies with a `file_suggestions`
/// message correlated by [id].
class FileComplete extends ClientMessage {
  final String id;
  final String query;
  FileComplete({required this.id, required this.query});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'file_complete',
    'id': id,
    'query': query,
  };
}
