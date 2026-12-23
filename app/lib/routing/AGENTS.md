# `routing/` Layer

## Purpose

Describe and coordinate the app's routes, connecting paths to pages/flows
without leaking UI or domain logic. This layer hosts the `GoRouter`,
defines guards and guarantees consistency between declared routes and real
navigation.

## Must do

1. **Centralize paths** — keep constants (e.g.: `routePaths`) to avoid
   magic strings and ease refactors.
2. **Define the navigation topology** — routes, shells, branches and
   redirects live here.
3. **Delegate page construction** — each route instantiates only the matching
   root widget (e.g.: `HomeRoute`); the feature in `ui/` handles the content.
4. **Apply middlewares/guards** — authentication, permission checks,
   onboarding encapsulated in `redirect`/route guards.
5. **Document flows** — always make clear which route starts each module and
   how the user returns.
6. **Inject ViewModels into the tree** — the composition of `MultiProvider` and
   `ViewmodelProvider`s happens exclusively in `routing/router.dart`,
   guaranteeing a single orchestration point per route.

## Must not do

1. **Access stores or services directly** — business logic stays in the
   domain and the UI consumes it via ViewModels.
2. **Create global side effects** — no initializations or tracking here;
   navigation only.
3. **Duplicate routes in features** — any path change goes through
   `routing/` to avoid inconsistencies.
4. **Mix responsibilities** — avoid inline widgets or feature-specific
   logic; use only widgets declared in `ui/`.

## Suggested structure

```
routing/
├── router.dart          # GoRouter + MultiProvider/ViewmodelProvider
├── routes.dart          # path constants (routePaths.home, ...)
└── guards.dart          # redirect logic (auth, onboarding, ...)
```

## Vocabulary

- **Route Path** — string declared in `routes.dart` that identifies a
  navigation.
- **Shell Route** — structure that holds navigation state (e.g.: tabs) and
  injects `NavigationShell`.
- **Route Guard** — verification function before the `builder`/`pageBuilder`.
- **Entry Widget** — a feature's top-level widget (e.g.: `HomeRoute`)
  responsible for providers and wrappers.
