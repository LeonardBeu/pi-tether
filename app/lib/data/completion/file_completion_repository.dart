// FileCompletionRepository — remote @-file completion.
//
// Sends `file_complete` and resolves with the Pi's `file_suggestions`
// reply, correlated by request id. Same pending-map shape as
// ActionsRepository, but completion is a query (not an action), so it
// lives in its own repository. Failures (offline, timeout, Pi `error`)
// resolve to an empty list: the popup just hides, typing is never
// blocked by a completion round-trip.

import 'dart:async';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/contracts/repository.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/protocol/uuid7.dart';

abstract class IFileCompletionRepository extends Repository {
  /// Fetch @-file candidates for [query] (raw text after `@`).
  /// Empty list when offline, on timeout, or when the Pi has no matches.
  Future<List<FileSuggestion>> completeFiles(String query);
}

class FileCompletionRepository extends Repository
    implements IFileCompletionRepository {
  final ConnectionManager _conn;
  final Duration _timeout;

  StreamSubscription<ConnectionStatus>? _statusSub;
  StreamSubscription<ServerMessage>? _msgSub;
  IChannel? _channel;

  final Map<String, _Pending> _pending = {};

  FileCompletionRepository(
    this._conn, {
    Duration timeout = const Duration(seconds: 5),
  }) : _timeout = timeout {
    _statusSub = _conn.statusStream.listen(_onStatus);
    _onStatus(_conn.status);
  }

  void _onStatus(ConnectionStatus s) {
    _msgSub?.cancel();
    _msgSub = null;
    if (s is StatusOnline) {
      // Channel replacement while staying online: pending requests were
      // sent on the old channel and will never be answered.
      if (_channel != null && !identical(_channel, s.channel)) {
        _failAllPending();
      }
      _channel = s.channel;
      _msgSub = s.channel.serverMessages.listen(
        _onMessage,
        onError: (Object _, StackTrace _) {},
      );
    } else {
      _channel = null;
      _failAllPending();
    }
  }

  void _onMessage(ServerMessage msg) {
    switch (msg) {
      case FileSuggestions(:final inReplyTo, :final suggestions):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) p.completer.complete(suggestions);
      case ErrorMessage(:final inReplyTo):
        if (inReplyTo == null) return;
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(const <FileSuggestion>[]);
        }
      default:
        break;
    }
  }

  void _failAllPending() {
    if (_pending.isEmpty) return;
    final snapshot = List<_Pending>.of(_pending.values);
    _pending.clear();
    for (final p in snapshot) {
      p.timeout.cancel();
      if (!p.completer.isCompleted) {
        p.completer.complete(const <FileSuggestion>[]);
      }
    }
  }

  @override
  Future<List<FileSuggestion>> completeFiles(String query) async {
    final ch = _channel;
    if (ch == null) return const [];
    final id = 'fc_${uuid7()}';
    final completer = Completer<List<FileSuggestion>>();
    final timer = Timer(_timeout, () {
      final p = _pending.remove(id);
      if (p == null) return;
      if (!p.completer.isCompleted) {
        p.completer.complete(const <FileSuggestion>[]);
      }
    });
    _pending[id] = _Pending(completer: completer, timeout: timer);
    // Fire-and-forget: awaiting a send that never settles would hang this
    // future even after the timeout completes the pending entry. Send
    // failures (sync throw or async error) fail the pending entry instead.
    try {
      unawaited(
        ch.send(FileComplete(id: id, query: query)).catchError((Object _) {
          timer.cancel();
          _pending.remove(id);
          if (!completer.isCompleted) {
            completer.complete(const <FileSuggestion>[]);
          }
        }),
      );
    } catch (_) {
      timer.cancel();
      _pending.remove(id);
      return const [];
    }
    return completer.future;
  }

  @override
  void dispose() {
    _statusSub?.cancel();
    _msgSub?.cancel();
    _failAllPending();
    super.dispose();
  }
}

class _Pending {
  final Completer<List<FileSuggestion>> completer;
  final Timer timeout;
  _Pending({required this.completer, required this.timeout});
}
