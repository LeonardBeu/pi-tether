/** Single source of truth for harness ports (env-overridable so CI can shift them). */
export const RELAY_PORT = Number(process.env['E2E_RELAY_PORT'] ?? 3100);
export const MOCK_PORT = Number(process.env['E2E_MOCK_PORT'] ?? 3199);
export const RELAY_HTTP = `http://127.0.0.1:${RELAY_PORT}`;
export const RELAY_WS = `ws://127.0.0.1:${RELAY_PORT}`;
export const MOCK_HTTP = `http://127.0.0.1:${MOCK_PORT}`;
