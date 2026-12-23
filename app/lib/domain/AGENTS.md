# `domain/` Layer

## Purpose

Materialize business knowledge. Models, use cases and
validators with deterministic rules live here, **independent of UI, database or network**.
This layer is the core — every other layer depends on it; it depends on
none.

## Must do

1. **Model entities and value objects** with immutability and consistent
   equality (`==` / `hashCode`).
2. **Orchestrate rules via Use Cases**: each `*UseCase` exposes a single domain
   verb and delegates integrations to the contracts (`repositories/`, `services/`).
3. **Validate invariants** in `validators/`, throwing typed
   exceptions (`ValidationException`, `DomainException`).
4. **Keep purity**: synchronous or predictably asynchronous code, without side
   effects beyond calls to contracts.
5. **Expose contracts**: interfaces (abstract) for repositories and services live
   here — concrete implementations live in `data/`.

## Must not do

1. **Import Flutter** — no `BuildContext`, widgets, `Material`,
   `Cupertino`. Use pure Dart.
2. **Access infrastructure directly** — databases, HTTP, mDNS, platform
   channels belong to `data/services/`.
3. **Keep global mutable state** — avoid singletons; objects come through the
   injector when needed.
4. **Duplicate logic** — reuse existing validators and models instead of
   recreating rules in every use case.
5. **Know transport details** — if a rule needs to decide between
   "fetch from cache or network", that decision belongs to `data/`, not here.

## Suggested structure

```
domain/
├── entities/           # objects with identity (id + lifecycle)
│   └── <aggregate>/
├── value_objects/      # immutable values without identity (Email, CPF, ...)
├── dtos/               # transfer objects between layers
├── contracts/          # low-level interfaces (clients, gateways)
├── repositories/       # repository interfaces
├── services/           # domain service interfaces
├── usecases/           # unitary operations (one verb each)
├── validators/         # invariants and validation rules
└── exceptions/         # typed domain exceptions
```

## Vocabulary

- **Entity** — object with identity (`id`) and its own lifecycle.
- **Value Object** — immutable value without identity (e.g.: `Email`, `Hostname`).
- **Use Case** — a unitary domain operation exposed to the application.
- **Invariant** — a rule that must always hold true for the domain to
  stay consistent.
- **Contract** — interface declared in the domain and implemented in `data/`.
