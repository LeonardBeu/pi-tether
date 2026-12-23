# `config/` Layer

## Purpose

Custodiate all of the app's orchestration decisions: bootstrapping,
dependency configuration (`auto_injector`), environments, keys, global
integrations. This layer knows all the others — it is the only place with
that permission.

## Must do

1. **Declare bindings**: every shared dependency is born here via
   `injector.add...`. Repositories, services, ViewModels — everything goes
   through the registry.
2. **Use automatic injection**: prefer passing the constructor reference
   (`MyClass.new`) instead of instantiating manually. `AutoInjector` resolves
   parameters on its own.
3. **Isolate setup**: SDK initializations, logs, routes, global themes
   happen in clearly named functions (`setupDependencies`,
   `disposeDependencies`, `bootstrap`).
4. **Trust contracts**: use only interfaces exposed by `domain/`,
   `data/` (services) and `ui/` (ViewModels) — do not create business logic.
5. **Document switches**: environment variables and feature flags need a
   description in this file or in `.env.example`.

## Must not do

1. **Encode domain rules** — no computation, validation or business
   rule lives here.
2. **Create manual singletons** — always use `AutoInjector` to control
   lifecycle.
3. **Import widgets or pages** — stay independent from the `ui/` layer
   (except type declarations used to register ViewModels).
4. **Make network calls** — configure clients, but do not consume
   services directly.

## Suggested structure

```
config/
├── dependencies.dart    # setupDependencies / disposeDependencies / ViewmodelProvider
├── env.dart             # reads --dart-define and feature flags
├── theme.dart           # global ThemeData
└── utils/
    └── injector.dart    # CustomInjector — typed facade over auto_injector
```

## DI system — how to use

The [`CustomInjector`](utils/injector.dart) facade wraps `auto_injector`
with per-layer typed methods. Each method declares intent and binds the type
to a domain contract (`Service`, `Repository`, `UseCase`, `ViewModel`).

### Register dependencies

Everything is registered in `setupDependencies()` in
[`config/dependencies.dart`](dependencies.dart), in this order:

```dart
Future<void> setupDependencies() async {
  // 1. Ready instances (SDKs)
  _injector.addInstance<SharedPreferences>(await SharedPreferences.getInstance());

  // 2. Infra services (lazy singleton + automatic dispose)
  _injector.addService<NetworkService>(NetworkServiceImpl.new);

  // 3. Utility factories (no domain contract)
  _injector.addOther<Dio>(dioFactory);

  // 4. Repositories (impl in data/, contract in domain/)
  _injector.addRepository<PairingRepository>(PairingRepositoryImpl.new);

  // 5. Use cases (new instance per call)
  _injector.addUseCase<PairWithPiUseCase>(PairWithPiUseCase.new);

  // 6. ViewModels (new instance per screen)
  _injector.addViewModel<HomeViewModel>(HomeViewModel.new);

  _injector.commit(); // blocks new insertions
}
```

### Lifecycle

- `addService` / `addRepository` → lazy singleton; `dispose()` is
  called when `disposeDependencies()` runs.
- `addUseCase` / `addViewModel` → pure `_injector.add(...)`: every `get`
  returns a **new instance**. Screen state never leaks between routes.
- `addInstance` → exactly the object passed in, forever.
- `addOther` → lazy singleton, **no** dispose hook.

### How the ViewModel reaches the UI

`config/dependencies.dart` exports `ViewmodelProvider<T>` — a
`ChangeNotifierProvider` that asks the injector for a new ViewModel
instance when the route is mounted. The composition in `routing/router.dart` is
the **only** place where ViewmodelProviders are declared:

```dart
GoRoute(
  path: routePaths.home,
  builder: (_, __) => MultiProvider(
    providers: [
      ViewmodelProvider<HomeViewModel>(),
      ViewmodelProvider<HomeFilterViewModel>(),
    ],
    child: const HomePage(),
  ),
)
```

Consumption details in `ui/AGENTS.md`.

## Vocabulary

- **Injector** — single source of truth for dependencies.
- **Binding** — contract that associates a concrete type with its provider
  inside the injector.
- **Bootstrap** — the app's initialization sequence before `runApp`.
