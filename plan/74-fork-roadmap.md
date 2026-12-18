# Plano 74 — Roadmap do fork (improvements planejados)

**Contexto**: fork do remote_pi com escopo pi-extension + relay + app (cockpit/site/rp-s3 removidos).
Este arquivo é a lista mestre de features planejadas — não esquecer. Decisões fechadas vivem em
`plan/00-decisions.md`; a feature de thinking tem plano próprio (`plan/73-thinking-content.md`).

Referência de design externa: <https://github.com/jmfederico/pi-web> (MIT) — **não** é base do fork
(server roda na máquina do pi, oposto do requisito de separação), mas é referência para: tray de
notificações in-app, reconnect com transcript snapshot + watermark, persistência independente do
browser, UI web responsiva/temas, arquitetura de plugins.

---

## 1. Thinking blocks (plano 73) — 🟢 small

Código já existe no stash upstream (Waves A–C). Restam os fixes do review:
- dup replay id: id único por bloco (`thinking_${inReplyTo}_${i}`) + teste multi-bloco por turn;
- capability: add/delete por sync (sem stickiness);
- reset defensivo de `thinkingBuffer` em `_finalizeThinkingSegment`;
- release: pi-extension antes/do mesmo que o app.

## 2. Fix pi-ask — 🟢🟡 small–medium (diagnóstico primeiro)

Config em `~/.pi/agent/extensions/eko24ive-pi-ask.json` usa extraction models
`openai-codex`/`github-copilot`/`anthropic`; num box strata-proxy esses providers podem não
resolver — causa provável do "fails". Config-level até que se prove o contrário.

## 3. acp_delegate (billion-context) — 🟡 medium (diagnóstico; fora do fork)

É harness-side (proxy + plugin pi), não código do fork. README documenta conflito com outros
plugins de subagent e contenção de load de modelo (llama-swap). Ambiguidade a resolver:
*display* de delegate runs no app vs. confiabilidade da ferramenta aqui.

## 4. Imagens — 🟢🟡 small–medium

Quase pronto: PROTOCOL.md plan/30 (`user_message.images`, base64, echo a todos os owners) +
app já tem picker/compressão. Gap: imagens agent→app e polish de render.

## 5. Painel de utilitários (pi-vram, pi-token-speed, pi-chonk, todo) — 🟠 medium–hard

Stats vivem só no status bar do pi TUI; nada exporta por protocolo. Opção: recomputar
VRAM/RAM/TPS no pi-extension + frame novo + UI de painel no app. Acoplamento cross-extension é
frágil; recomputar é mais honesto.

## 6. pi-diff — 🟠 medium

Diff é texto; protocolo provavelmente não muda. Trabalho é render no app (diff colapsável).
Atenção: extensão pi-diff não está instalada nesta máquina (só `~/.pi/agent/data/pi-diff`).

## 7. PWA — 🟢 small–medium, PRIORIDADE (prior sobre APK/IPA)

Sem forma de deployar iOS; web é o caminho primário. Audit feito — sem blockers duros,
~6–8 edits pequenos:
1. `flutter create --platforms=web .`
2. `ws_transport.dart` — conditional import `web_socket_channel/html.dart` (perde `pingInterval`; app-level Ping/Pong cobre)
3. 4 arquivos com `dart:io show Platform` → `kIsWeb`/`defaultTargetPlatform`
4. `boxes.dart` — `Hive.init` on web (JS backend/IndexedDB)
5. identity store web: `InMemoryOwnerIdentityStore` (re-pair por refresh) ou ~30 linhas localStorage-backed
6. esconder ação `AppSettings.openAppSettings` no web
7. opcional: `SpeechService` no-op no web (STT do browser vaza áudio pro vendor — contrary ao plano 29)
Degradações aceitas: identity persistence, STT on-device, secure storage → localStorage.

## 8. Notificações — 🟢 in-app / 🟠 background push (custo zero em infra)

**In-app (tab aberta)**: eventos já fluem (`agent_done`, `tool_request` do pi-ask). Semelântica
pi-beep: `beepOnSettled`/`beepOnQuestion`/`minRunMs`. App: permissão Notification + tray
(roubar design do `NotificationArea` do pi-web). Sem mudança de protocolo/relay/extension.

**Push background (tab fechada)** — free, sem relay:
1. subscriptions por device em disco na máquina do pi (ao lado de `peers.json`);
2. sender VAPID no pi-extension (HTTPS POST pro push service do browser; chaves auto-geradas);
3. app: prompt de permissão → `PushManager.subscribe()` → frame novo `push_subscribe`;
4. iOS: push só funciona com PWA instalado (Add to Home Screen, iOS 16.4+, via APNs); Chrome/Android completo.
Não precisa: push service próprio, storage no relay, OneSignal/Pushover.

## 9. Picker de comandos `/` — 🔴 hard, CONTRADIZ decisão registrada

PROTOCOL.md:277 rejeitou picker genérico: SDK não expõe invocação genérica; paridade = mirror
manual de builtins + matriz de invocabilidade. Versão honesta mais barata: lista read-only de
skills/comandos vinda do extension + mapear os que têm equivalente em API.

---

## Ordem sugerida

7 (PWA) → 1 (thinking) → 4 (imagens) → 2/3 (diagnóstico) → 5/6 (painéis) → 8-in-app →
8-push e 9 por último (infra/decisão).

## O que já está fechado (00-decisions.md, seção Fork)

- Escopo do fork; thinking adotada; ids únicos de thinking; capability por sync; PWA antes de nativo.