part of 'protocol.dart';

// --- ServerMessage (extension → app) ---
// 1 pairing = 1 session: no session_id on any message.
// Sealed: all subtypes in this file — switch exhaustiveness enforced by compiler.

sealed class ServerMessage {
  const ServerMessage();

  factory ServerMessage.fromJson(Map<String, dynamic> json) {
    final type = json['type'] as String?;
    return switch (type) {
      'agent_chunk' => AgentChunk.fromJson(json),
      // Plan/73 — reasoning deltas (only sent to apps that declared
      // session_sync.thinking).
      'thinking_chunk' => ThinkingChunk.fromJson(json),
      'agent_done' => AgentDone.fromJson(json),
      // Model-initiated notification (notify_owner tool). Only sent to
      // apps that declared session_sync.agent_notify.
      'agent_notify' => AgentNotify.fromJson(json),
      'tool_request' => ToolRequest.fromJson(json),
      'tool_result' => ToolResult.fromJson(json),
      'error' => ErrorMessage.fromJson(json),
      'cancelled' => Cancelled.fromJson(json),
      'pong' => Pong.fromJson(json),
      'pair_ok' => PairOk.fromJson(json),
      'pair_error' => PairError.fromJson(json),
      // Plan/24-fix-app-source-of-truth + follow-up: Pi rebroadcasts
      // every accepted user_message via this stream. Some Pi-extension
      // versions emit `type: "user_input"` (mirror of a terminal-side
      // input), others reuse the original `user_message` type when
      // echoing back. Treat both as the same payload — `UserInput`
      // here is the "user-text-arrived" event regardless of origin.
      'user_input' || 'user_message' => UserInput.fromJson(json),
      'queued_message_state' => QueuedMessageState.fromJson(json),
      'steer_consumed' => SteerConsumed.fromJson(json),
      'agent_message' => AgentMessage.fromJson(json),
      // Plan/32 — Pi-extension emits this when a context compaction finishes.
      'compaction' => Compaction.fromJson(json),
      'session_history' => SessionHistory.fromJson(json),
      'bye' => Bye.fromJson(json),
      'action_ok' => ActionOk.fromJson(json),
      'action_error' => ActionError.fromJson(json),
      'models_list' => ModelsList.fromJson(json),
      'file_suggestions' => FileSuggestions.fromJson(json),
      // Plan/57 — interactive extension prompt (ask_user via pi-ask). Mirrors
      // the SDK's extension_ui_request RPC contract; optional `ask` envelope
      // carries pi-ask's full question so the app renders multi/preview/notes.
      'extension_ui_request' => ExtensionUiRequest.fromJson(json),
      // forward-compat: unknown types are not fatal — callers catch and log
      _ => throw UnsupportedTypeException(type ?? ''),
    };
  }
}

class AgentChunk extends ServerMessage {
  final String inReplyTo;
  final String delta;
  AgentChunk({required this.inReplyTo, required this.delta});

  factory AgentChunk.fromJson(Map<String, dynamic> j) => AgentChunk(
    inReplyTo: j['in_reply_to'] as String,
    delta: j['delta'] as String,
  );
}

/// Plan/73 — reasoning delta mirroring [AgentChunk]'s turn binding.
class ThinkingChunk extends ServerMessage {
  final String inReplyTo;
  final String delta;
  ThinkingChunk({required this.inReplyTo, required this.delta});

  factory ThinkingChunk.fromJson(Map<String, dynamic> j) => ThinkingChunk(
    inReplyTo: j['in_reply_to'] as String,
    delta: j['delta'] as String,
  );
}

class AgentDone extends ServerMessage {
  final String inReplyTo;
  final Usage? usage;
  AgentDone({required this.inReplyTo, this.usage});

  factory AgentDone.fromJson(Map<String, dynamic> j) => AgentDone(
    inReplyTo: j['in_reply_to'] as String,
    usage: j['usage'] != null
        ? Usage.fromJson(j['usage'] as Map<String, dynamic>)
        : null,
  );
}

/// Model-initiated notification: the agent calls `notify_owner` mid-turn
/// (e.g. 'notify me when tests are done'). Persisted as a chat entry and
/// surfaced as a banner; the relay pushes it when the app is offline.
class AgentNotify extends ServerMessage {
  final String id;
  final String message;
  final String? inReplyTo;
  AgentNotify({required this.id, required this.message, this.inReplyTo});

  factory AgentNotify.fromJson(Map<String, dynamic> j) => AgentNotify(
    id: j['id'] as String,
    message: j['message'] as String,
    inReplyTo: j['in_reply_to'] as String?,
  );
}

class ToolRequest extends ServerMessage {
  final String toolCallId;
  final String tool;
  final dynamic args;
  ToolRequest({
    required this.toolCallId,
    required this.tool,
    required this.args,
  });

  factory ToolRequest.fromJson(Map<String, dynamic> j) => ToolRequest(
    toolCallId: j['tool_call_id'] as String,
    tool: j['tool'] as String,
    args: j['args'],
  );
}

class ToolResult extends ServerMessage {
  final String toolCallId;
  final dynamic result;
  final String? error;
  ToolResult({required this.toolCallId, this.result, this.error});

  factory ToolResult.fromJson(Map<String, dynamic> j) => ToolResult(
    toolCallId: j['tool_call_id'] as String,
    result: j['result'],
    error: j['error'] as String?,
  );
}

class ErrorMessage extends ServerMessage {
  final String? inReplyTo;
  final String code;
  final String message;
  ErrorMessage({this.inReplyTo, required this.code, required this.message});

  factory ErrorMessage.fromJson(Map<String, dynamic> j) => ErrorMessage(
    inReplyTo: j['in_reply_to'] as String?,
    code: j['code'] as String,
    message: j['message'] as String,
  );
}

class Cancelled extends ServerMessage {
  final String inReplyTo;
  final String targetId;
  Cancelled({required this.inReplyTo, required this.targetId});

  factory Cancelled.fromJson(Map<String, dynamic> j) => Cancelled(
    inReplyTo: j['in_reply_to'] as String,
    targetId: j['target_id'] as String,
  );
}

class Pong extends ServerMessage {
  final String inReplyTo;
  Pong({required this.inReplyTo});

  factory Pong.fromJson(Map<String, dynamic> j) =>
      Pong(inReplyTo: j['in_reply_to'] as String);
}

/// Plan/27 Wave A — identifies the agent harness the paired PC is
/// running. Surfaced as a subtitle on the PiCard ("via Pi coding
/// agent"). Pi-extension is expected to publish this in `pair_ok`
/// (contract for the next pi-extension dispatch); the app falls back
/// to a sensible default when the field is absent so legacy Pis keep
/// working.
class PiHarness {
  final String name;
  final String version;
  const PiHarness({required this.name, required this.version});

  /// Default used when `pair_ok` omits `harness` (current
  /// pi-extension behaviour) and when migrating legacy PeerRecords.
  static const PiHarness piCodingAgentUnknown = PiHarness(
    name: 'Pi coding agent',
    version: '—',
  );

  Map<String, dynamic> toJson() => {'name': name, 'version': version};

  static PiHarness fromJson(Map<String, dynamic> j) => PiHarness(
    name: (j['name'] as String?) ?? piCodingAgentUnknown.name,
    version: (j['version'] as String?) ?? piCodingAgentUnknown.version,
  );

  @override
  bool operator ==(Object other) =>
      other is PiHarness && other.name == name && other.version == version;

  @override
  int get hashCode => Object.hash(name, version);
}

class PairOk extends ServerMessage {
  final String inReplyTo;
  final String sessionName;

  /// Epoch-ms timestamp when the Pi started this session. The app caches
  /// it locally so a future `session_sync` can detect a Pi restart (value
  /// changed) and replace the cache instead of appending stale events.
  final int sessionStartedAt;

  /// Plan 17 fix — Pi-side room id (cwd-session) that confirmed this
  /// pair. The app persists this on the PeerRecord so subsequent
  /// reconnects can address the right (peer, room) directly without
  /// having to wait for subscribe_rooms / discovery. Legacy Pis that
  /// don't emit `room_id` fall back to `'main'`.
  final String roomId;

  /// Plan/27 Wave A — agent harness identification. `null` when the
  /// pi-extension hasn't been upgraded to publish it; consumers fall
  /// back to [PiHarness.piCodingAgentUnknown] so the UI never renders
  /// an empty subtitle.
  final PiHarness? harness;

  /// Plan/27 Wave A — hostname hint for the post-pair nickname modal.
  /// The pi-extension reports its OS hostname so the modal can
  /// pre-fill a sensible placeholder ("Mac do Jacob") instead of a
  /// generic "Pi". `null` on legacy Pis.
  final String? hostname;
  PairOk({
    required this.inReplyTo,
    required this.sessionName,
    required this.sessionStartedAt,
    required this.roomId,
    this.harness,
    this.hostname,
  });

  factory PairOk.fromJson(Map<String, dynamic> j) {
    final harnessJson = j['harness'];
    final hostname = j['hostname'];
    final startedAt = j['session_started_at'];
    return PairOk(
      inReplyTo: j['in_reply_to'] as String,
      sessionName: j['session_name'] as String,
      // Legacy Pis (pre-session_sync) don't emit session_started_at.
      // The downstream caller treats `0` as "unknown" and skips the
      // restart-detection branch.
      sessionStartedAt: startedAt is num ? startedAt.toInt() : 0,
      // Backward-compat: pre-fix Pis don't emit room_id → use 'main'.
      // Callers that need to distinguish "Pi said main" from "Pi
      // omitted room" should peek at the raw JSON instead.
      roomId: (j['room_id'] as String?) ?? 'main',
      harness: harnessJson is Map<String, dynamic>
          ? PiHarness.fromJson(harnessJson)
          : null,
      hostname: hostname is String && hostname.isNotEmpty ? hostname : null,
    );
  }
}

/// Mirror of user input typed directly in the Pi's terminal (or injected via
/// RPC). The Pi emits this so the app can show what was sent even though it
/// did not originate from the app's own [UserMessage] flow.
/// Parse an optional `images` array (the Pi echoes back whatever the app
/// sent on `user_message`). Returns the first image — the feature is one
/// image per message — or null when absent/empty.
WireImage? _firstImage(dynamic raw) {
  if (raw is! List || raw.isEmpty) return null;
  final first = raw.first;
  if (first is! Map) return null;
  return WireImage.fromJson(first.cast<String, dynamic>());
}

class QueuedMessageItem {
  final String id;
  final String text;
  final bool editable;
  final DateTime createdAt;

  const QueuedMessageItem({
    required this.id,
    required this.text,
    required this.editable,
    required this.createdAt,
  });

  factory QueuedMessageItem.fromJson(Map<String, dynamic> j) =>
      QueuedMessageItem(
        id: j['id'] as String,
        text: (j['text'] as String?) ?? '',
        editable: (j['editable'] as bool?) ?? true,
        createdAt: DateTime.fromMillisecondsSinceEpoch(
          (j['created_at'] as num?)?.toInt() ?? 0,
        ),
      );
}

class QueuedMessageState extends ServerMessage {
  final List<QueuedMessageItem> items;
  QueuedMessageState({this.items = const []});

  String? get id => items.isEmpty ? null : items.first.id;
  String? get text => items.isEmpty ? null : items.first.text;

  factory QueuedMessageState.fromJson(Map<String, dynamic> j) {
    final rawItems = j['items'];
    if (rawItems is List) {
      return QueuedMessageState(
        items: rawItems
            .whereType<Map>()
            .map((m) => QueuedMessageItem.fromJson(m.cast<String, dynamic>()))
            .where((item) => item.text.isNotEmpty)
            .toList(growable: false),
      );
    }
    final id = j['id'] as String?;
    final text = j['text'] as String?;
    if (id == null || text == null || text.isEmpty) {
      return QueuedMessageState();
    }
    return QueuedMessageState(
      items: [
        QueuedMessageItem(
          id: id,
          text: text,
          editable: true,
          createdAt: DateTime.fromMillisecondsSinceEpoch(0),
        ),
      ],
    );
  }
}

class SteerConsumed extends ServerMessage {
  final String id;
  SteerConsumed({required this.id});

  factory SteerConsumed.fromJson(Map<String, dynamic> j) =>
      SteerConsumed(id: j['id'] as String);
}

class UserInput extends ServerMessage {
  final String id;
  final String text;

  /// Present when the message was sent with `streaming_behavior` (currently used
  /// for steering).
  final UserMessageStreamingBehavior? streamingBehavior;

  /// Plan/30 — echoed-back attached image (the Pi rebroadcasts `images`).
  final WireImage? image;

  UserInput({
    required this.id,
    required this.text,
    this.streamingBehavior,
    this.image,
  });

  factory UserInput.fromJson(Map<String, dynamic> j) => UserInput(
    id: j['id'] as String,
    text: j['text'] as String,
    streamingBehavior: UserMessageStreamingBehavior.fromWire(
      j['streaming_behavior'] as String?,
    ),
    image: _firstImage(j['images']),
  );
}

/// Consolidated assistant reply, used only inside `session_history` events
/// (history dumps); real-time replies still flow as `agent_chunk` +
/// `agent_done`. May also arrive standalone for backfill — treated as a
/// final assistant message for the given `inReplyTo`.
class AgentMessage extends ServerMessage {
  final String inReplyTo;
  final String text;
  final Usage? usage;
  AgentMessage({required this.inReplyTo, required this.text, this.usage});

  factory AgentMessage.fromJson(Map<String, dynamic> j) => AgentMessage(
    inReplyTo: j['in_reply_to'] as String,
    text: j['text'] as String,
    usage: j['usage'] != null
        ? Usage.fromJson(j['usage'] as Map<String, dynamic>)
        : null,
  );
}

/// Plan/32 — emitted by the Pi-extension when a context compaction finishes.
/// Rendered as a system bubble in the chat (✓ Contexto compactado + summary +
/// the token count that was reclaimed). `ts` is optional (epoch millis).
class Compaction extends ServerMessage {
  final String summary;
  final int? tokensBefore;
  final int? ts;
  Compaction({required this.summary, this.tokensBefore, this.ts});

  factory Compaction.fromJson(Map<String, dynamic> j) => Compaction(
    summary: (j['summary'] as String?) ?? '',
    tokensBefore: (j['tokens_before'] as num?)?.toInt(),
    ts: (j['ts'] as num?)?.toInt(),
  );
}

