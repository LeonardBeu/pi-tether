import 'package:app/domain/contracts/contracts.dart';
import 'package:app/ui/core/viewmodel/viewmodel.dart';
import 'package:auto_injector/auto_injector.dart';

/// Facade over [AutoInjector] that centralizes the configuration of services,
/// repositories, use cases and view models, guaranteeing correct disposal.
///
/// Typed methods (`addService`, `addRepository`, `addUseCase`,
/// `addViewModel`) serve as living documentation: when registering something, you
/// declare which layer it belongs to and which contract it satisfies.
///
/// Use `addInstance` for ready values (e.g.: SDK instances) and
/// `addOther` for types that don't fit the domain contracts (e.g.:
/// `Dio`, `Connectivity`).
class CustomInjector {
  final _injector = AutoInjector();

  /// Resolves a registered instance. For `ViewModel`s, each call
  /// returns a new instance (registered with `add`, not `addLazySingleton`).
  T get<T extends Object>() => _injector.get<T>();

  /// Registers an already-built value (de facto singleton).
  void addInstance<T>(T instance) {
    _injector.addInstance<T>(instance);
  }

  /// Registers a lazy singleton for types that are not `Service`,
  /// `Repository` or `UseCase` — e.g.: `Dio`, SDK factories.
  void addOther<T>(Function constructor) {
    _injector.addLazySingleton<T>(constructor);
  }

  /// Adds a [Service] as a lazy singleton, chaining the
  /// `dispose()` on injector disposal.
  void addService<T extends Service>(Function constructor) {
    _injector.addLazySingleton<T>(
      constructor,
      config: BindConfig(onDispose: (value) => value.dispose()),
    );
  }

  /// Adds a [Repository] as a lazy singleton, chaining the
  /// `dispose()` on injector disposal.
  void addRepository<T extends Repository>(Function constructor) {
    _injector.addLazySingleton<T>(
      constructor,
      config: BindConfig(onDispose: (value) => value.dispose()),
    );
  }

  /// Registers a [ViewModel]; each `get` returns a new instance. State
  /// does not leak across distinct screens.
  void addViewModel<T extends ViewModel>(Function constructor) {
    _injector.add(constructor);
  }

  /// Registers a [UseCase] to be resolved on demand.
  void addUseCase<T extends UseCase>(Function constructor) {
    _injector.add(constructor);
  }

  /// Releases all registered dependencies and resets the injector.
  void dispose() => _injector.dispose();

  /// Finishes dependency registration and blocks new insertions. Must be
  /// called at the end of `setupDependencies()`.
  void commit() => _injector.commit();
}
