# Pi Tether — App (Flutter)

Mobile client (iOS + Android) for Pi Tether. Pairs via QR, lists Pi sessions,
chat with streaming, approval cards for tool calls.

## Stack

- Flutter 3.41+ / Dart 3.11+
- Platforms: iOS, Android
- State management: `ChangeNotifier` + `provider` (reactive ViewModels)
- DI: `auto_injector` (registry in `lib/config/`)
- Routing: `go_router`
- Typed results: `Result<T, E>` (explicit success/failure)
- Crypto: bindings for libsodium (package to confirm — see `plan/00-decisions.md`)
- WebSocket: `web_socket_channel` or similar

> Decisions still open (final state mgmt, libsodium package) live in
> `../plan/00-decisions.md`. The stack above is the current direction based on
> the inherited architecture; structural changes require a new plan.

## Commands

- `flutter pub get` — installs deps
- `flutter analyze` — static lint (must pass with zero issues)
- `flutter test` — tests
- `flutter run` — opens on a connected simulator/device
- `dart format .` — formats
- `flutter build ios --no-codesign` / `flutter build apk --debug` — verifiable build

## Layered architecture

`lib/` is organized in layers with strict responsibilities. Each folder has
its own `AGENTS.md` describing that layer's persona — **read the layer's
AGENTS.md before editing any file inside it**.

```
lib/
├── main.dart
├── config/          # Bootstrap, DI, env, global setup  → config/AGENTS.md
│   └── utils/       # Horizontal helpers
├── domain/          # Entities, use cases, validators  → domain/AGENTS.md
├── data/            # Repositories, adapters, APIs      → data/AGENTS.md
├── routing/         # GoRouter, paths, guards           → routing/AGENTS.md
└── ui/              # Pages + ViewModels per feature  → ui/AGENTS.md
    └── <feature>/
        ├── states/
        ├── viewmodels/
        ├── widgets/
        └── <feature>_page.dart
```

Golden rule of the dependency flow:

```
ui ──► domain ◄── data
        ▲
        │
     config (injects everything)
     routing (composes routes + ViewModels)
```

- `domain/` imports **nothing** from `data/`, `ui/`, `routing/`, `config/`.
- `data/` imports contracts from `domain/`, never from `ui/`.
- `ui/` consumes `domain/` (use cases) via ViewModels — never calls `data/` directly.
- `config/` is the only place that knows all layers (to register bindings).

## Conventions

- **Naming**: files `snake_case.dart`, classes `PascalCase`, widgets `PascalCase`
- **Imports**: relative within the same feature; absolute via `package:app/...`
  when crossing features or layers
- **Barrel files**: each feature/module may expose a `<name>.dart` aggregating
  public symbols; external consumers import only the barrel
- **Async**: prefer typed `Future`/`Stream`, avoid `dynamic`
- **Errors**: `Result<T, E>` or typed exceptions; never a generic `catch (e)` in production
- **ViewModels**: registered in `config/` and injected in `routing/` via Provider;
  pages never instantiate a ViewModel directly — always `context.watch/read/select`

## Critical rule: `BuildContext` in async code

Accessing `context` after an `await` (or inside `.then/.onSuccess/.flatMap/.whenComplete`)
can crash with `Null check operator used on a null value` if the widget has already
been disposed. The `use_build_context_synchronously` lint **does not detect**
chained callbacks — prevention is manual.

**Mandatory pattern**:

```dart
// CORRECT — await + guard
final result = await viewModel.doSomething();
if (!mounted) return;          // in StatefulWidget
// if (!context.mounted) return; // in StatelessWidget
context.useContextSomehow();
```

```dart
// WRONG — context inside an async callback
await viewModel.doSomething().onSuccess((_) {
  context.useContextSomehow(); // CRASH if disposed
});
```

> Never use `context` inside `.onSuccess()`, `.onFailure()`, `.flatMap()`,
> `.then()` or `.whenComplete()`. Always transform to `await` + guard.

## Do NOT

- Edit files outside `app/`
- Implement crypto manually — use libsodium bindings
- Commit `build/`, `.dart_tool/`, `ios/Pods/` (already in the root `.gitignore`)
- Add a dependency without registering it in the corresponding plan
- Mix responsibilities across layers — when in doubt, read the
  target layer's AGENTS.md

## Orchestrated mode

If you receive a prompt starting with `[ORCH:<task-id>]`, read
`../.orchestration/INSTRUCTIONS.md` before any other action. That marker
means another agent is coordinating the work and has specific rules
(where to write results, not committing, etc).
