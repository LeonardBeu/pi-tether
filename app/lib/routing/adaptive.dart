import 'package:flutter/widgets.dart';

/// Shorter side (in logical pixels) at which the app switches to tablet
/// two-pane mode (master + detail).
const double kTabletBreakpoint = 600.0;

/// `true` when the window is "tablet class" — wide enough, in any
/// orientation, for the two-pane layout.
///
/// We classify by `shortestSide` (= `min(width, height)`), **not** by
/// `width`, because width alone confuses device class with orientation:
/// a PHONE in landscape has `width >= 600` and would wrongly become "tablet" (the
/// bug this fixes). `shortestSide` is rotation-invariant:
///   • Phone:   shortestSide ~360–430 (< 600) in any orientation → phone.
///   • Tablet:  shortestSide >= 768 in any orientation → tablet.
///
/// iPadOS Split View / Slide Over still collapses to a single pane:
/// `MediaQuery` measures the WINDOW given to the app, not the physical device. When the user
/// shrinks the app into a narrow column, `shortestSide` drops below 600 too and
/// we go back to phone. In other words, `shortestSide` satisfies both goals at once
/// — stable as device class AND sensitive to narrow multitasking.
///
/// It is strictly stricter than `width` (requires BOTH dimensions >= 600). The
/// only behavior difference vs. the old criterion is exactly
/// "landscape with height < 600" (= phones) becoming phone — which is desired.
bool isWideLayout(BuildContext context) =>
    MediaQuery.sizeOf(context).shortestSide >= kTabletBreakpoint;

/// Maximum content width for single-column screens (onboarding, empty states).
/// Above that the content is centered instead of stretching edge-to-edge —
/// avoids the "giant phone UI" effect on tablet.
const double kMaxContentWidth = 460.0;

/// Centers and caps the width of [child] on wide screens; at phone widths
/// it is practically a passthrough (the content already fills the screen).
/// Centers on both axes, so it works for both minimum-height content
/// (empty states) and full-height columns (onboarding with
/// `Expanded`).
class ResponsiveCenter extends StatelessWidget {
  final Widget child;
  final double maxWidth;
  const ResponsiveCenter({
    super.key,
    required this.child,
    this.maxWidth = kMaxContentWidth,
  });

  @override
  Widget build(BuildContext context) {
    return Center(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: child,
      ),
    );
  }
}

/// Layout state of the adaptive shell. Today it carries only `isZeroState`:
/// `true` when Home has nothing to list/select (no paired Pi
/// or empty list). In that case the shell collapses to a single full-width,
/// centered pane instead of showing the split with a big empty placeholder.
///
/// Default `false` (split by default on wide screens) to avoid flickering
/// single→split in the common case where sessions already exist at boot.
class ShellLayout extends ChangeNotifier {
  bool _zeroState = false;
  bool get isZeroState => _zeroState;

  void setZeroState(bool value) {
    if (value == _zeroState) return;
    _zeroState = value;
    notifyListeners();
  }
}

/// Session currently selected in the UI (the chat shown in the tablet detail
/// pane and highlighted in the master list).
///
/// It is **distinct** from the connected peer (`Preferences.selectedPeerEpk`, set
/// at boot): it starts `null` on purpose so that, when the app opens, no
/// chat appears pre-selected — the placeholder is shown until the first
/// tap. It lives while the app runs (not restored between runs, since
/// we always want to start without a selection).
class SessionSelection extends ChangeNotifier {
  ({String epk, String roomId, String title, String device, bool online})?
  _current;

  ({String epk, String roomId, String title, String device, bool online})?
  get current => _current;

  /// `true` if `(epk, roomId)` is the session selected right now.
  bool matches(String epk, String roomId) {
    final c = _current;
    return c != null && c.epk == epk && c.roomId == roomId;
  }

  /// Plan/32g — `device` is the paired device name (nickname /
  /// sessionName) that Home already knows; the tablet detail pane passes it to
  /// `ChatPage.initialDevice` to render the AppBar's second line right away, without
  /// waiting for the async PeerRecord. `online` is the tile's live state (green),
  /// passed to `ChatPage.initialOnline` so the status dot doesn't flicker
  /// "reconnecting" at runtime boot. Both optional so as not to break
  /// legacy/test calls that only pass the title.
  void select(
    String epk,
    String roomId,
    String title, [
    String device = '',
    bool online = false,
  ]) {
    final c = _current;
    if (c != null && c.epk == epk && c.roomId == roomId) {
      return; // no-op — avoids detail/master rebuild
    }
    _current = (
      epk: epk,
      roomId: roomId,
      title: title,
      device: device,
      online: online,
    );
    notifyListeners();
  }

  void clear() {
    if (_current == null) return;
    _current = null;
    notifyListeners();
  }
}
