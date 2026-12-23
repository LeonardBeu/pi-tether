/**
 * Footer/UI chrome helpers — extracted verbatim from index.ts
 * (branch refactor/extract-commands-session, part 3 of 3).
 *
 * Owns the live-ctx resolution chain (issue #55), the throw-safe ctx.ui
 * reader, the best-effort notify, and the TUI footer slot refresh.
 * index-internal state (session name, state machine, peer counts, mesh
 * node, last ctxs) is injected via initUiFooter() — this module never
 * imports index.ts.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { _anyPeerActive, _getPeerShort, _getSessionPeerCount } from "./peer_lifecycle.js";
import type { MeshNode } from "./session/mesh_node.js";
import { updateFooter, type FooterState } from "./ui/footer.js";

/** index.ts-owned state/helpers the footer code reads. Injected once at wiring. */
export type UiFooterDeps = {
  /** `_sessionName` — footer session slot. */
  getSessionName: () => string | null;
  /** `_state` — "idle" renders the relay-off footer. */
  getState: () => "idle" | "started";
  /** `_hasGlobalPairings` — hasPairings footer slot. */
  hasGlobalPairings: () => boolean;
  /** `_meshNode` — agentName footer slot. */
  getMeshNode: () => MeshNode | null;
  getLastCtx: () => Pick<ExtensionContext, "ui" | "abort" | "cwd"> | null;
  getLastEventCtx: () => Pick<ExtensionContext, "compact" | "abort" | "ui"> | null;
};

let _deps: UiFooterDeps | null = null;

export function initUiFooter(deps: UiFooterDeps): void {
  _deps = deps;
}

function deps(): UiFooterDeps {
  if (!_deps) throw new Error("ui_footer: initUiFooter() not called");
  return _deps;
}

/**
 * Prefer an explicit ctx, then the always-fresh session_start ctx, then the
 * last command ctx. Relay/async paths must not rely on `_lastCtx` alone —
 * the SDK marks captured command ctxs stale after session replacement.
 * @see https://github.com/jacobaraujo7/pi_tether/issues/55
 */
export function _liveCtx(
  preferred?: { ui?: unknown } | null,
): { ui?: unknown } | null {
  return preferred ?? deps().getLastEventCtx() ?? deps().getLastCtx() ?? null;
}

/**
 * Read `ctx.ui` without letting a stale-ctx getter become an uncaughtException.
 * Optional chaining does NOT protect against a throwing getter.
 */
export function _ctxUi(preferred?: { ui?: unknown } | null): {
  setStatus?: (k: string, v: string | undefined) => void;
  setTitle?: (t: string) => void;
  notify?: (message: string, level?: string) => void;
} | null {
  const target = _liveCtx(preferred);
  if (!target) return null;
  try {
    return (target.ui as {
      setStatus?: (k: string, v: string | undefined) => void;
      setTitle?: (t: string) => void;
      notify?: (message: string, level?: string) => void;
    } | null | undefined) ?? null;
  } catch {
    // Stale after newSession/fork/switchSession/reload — caller no-ops.
    return null;
  }
}

/** Best-effort TUI notify; never throws (relay reconnect must not crash pi). */
export function _safeNotify(message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    const ui = _ctxUi();
    if (ui && typeof ui.notify === "function") ui.notify(message, level);
  } catch {
    /* never let notify take down the process */
  }
}

/** Refreshes the Pi TUI footer slots from current module state. Safe no-op when ctx lacks ui. */
export function _refreshFooter(ctx?: { ui?: { setStatus?: unknown; setTitle?: unknown } } | null): void {
  // Prefer live session_start ctx over capturable-stale command ctx (issue #55).
  let ui: {
    setStatus?: (k: string, v: string | undefined) => void;
    setTitle?: (t: string) => void;
  } | null;
  try {
    ui = _ctxUi(ctx);
  } catch {
    return;
  }
  if (!ui || typeof ui.setStatus !== "function" || typeof ui.setTitle !== "function") return;
  try {
    const state: FooterState = {
      session: deps().getSessionName() ?? undefined,
      peerCount: _getSessionPeerCount(),
      relayOn: deps().getState() !== "idle",
      // `devicePaired` now reflects "any owner currently attached" — picks one
      // shortid representatively (multi-owner UX detail surfaces in the
      // `/pi-tether status` line, not the footer slot).
      devicePaired: _anyPeerActive() ? _getPeerShort() : undefined,
      hasPairings: deps().hasGlobalPairings(),
      agentName: deps().getMeshNode()?.name(),
    };
    updateFooter(
      { ui: { setStatus: ui.setStatus.bind(ui), setTitle: ui.setTitle.bind(ui) } },
      state,
    );
  } catch {
    // setStatus/setTitle can also throw if the runner went stale mid-call.
  }
}
