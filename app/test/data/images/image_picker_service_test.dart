// Plan/30 — ImagePickerService pick + iterative size-ceiling logic, via the
// ImagePickerBackend seam (no plugins / device).

import 'dart:typed_data';

import 'package:app/data/images/image_picker_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart';

/// Source bytes the fake pick hands back (read via XFile.readAsBytes).
final Uint8List _sourceBytes = Uint8List.fromList(List.generate(64, (i) => i));

class _FakeBackend implements ImagePickerBackend {
  /// null → user cancelled.
  XFile? file = XFile.fromData(_sourceBytes, mimeType: 'image/jpeg');
  bool denied = false;

  /// Bytes returned per compress pass, in order. The last value repeats.
  List<int> sizes = [200 * 1024];
  final List<({Uint8List bytes, int side, int quality})> calls = [];
  ImageSourceKind? pickedSource;

  @override
  Future<XFile?> pick(ImageSourceKind source) async {
    pickedSource = source;
    if (denied) throw const ImagePermissionDeniedException();
    return file;
  }

  @override
  Future<Uint8List> compress(
    Uint8List bytes, {
    required int maxSide,
    required int quality,
  }) async {
    calls.add((bytes: bytes, side: maxSide, quality: quality));
    final idx = calls.length - 1;
    final n = idx < sizes.length ? sizes[idx] : sizes.last;
    return Uint8List(n);
  }
}

void main() {
  test('gallery pick under the ceiling compresses once', () async {
    final backend = _FakeBackend()..sizes = [180 * 1024];
    final svc = ImagePickerService(backend);

    final result = await svc.pickFromGallery();
    expect(result, isNotNull);
    expect(result!.mime, 'image/jpeg');
    expect(result.bytes.length, 180 * 1024);
    expect(backend.pickedSource, ImageSourceKind.gallery);
    expect(backend.calls, hasLength(1));
    expect(backend.calls.first.side, 1568);
    expect(backend.calls.first.quality, 80);
  });

  test('compress receives the exact bytes read from the picked file', () async {
    final backend = _FakeBackend()..sizes = [10 * 1024];
    final svc = ImagePickerService(backend);

    await svc.pickFromGallery();
    expect(backend.calls.single.bytes, _sourceBytes);
  });

  test('oversized result re-compresses with smaller side + quality', () async {
    final backend = _FakeBackend()
      // First two passes blow the 1.5MB ceiling, the third lands under.
      ..sizes = [2000 * 1024, 1700 * 1024, 300 * 1024];
    final svc = ImagePickerService(backend);

    final result = await svc.pickFromCamera();
    expect(result!.bytes.length, 300 * 1024);
    expect(backend.calls.length, 3);
    // Every pass compresses the SAME source bytes.
    for (final c in backend.calls) {
      expect(c.bytes, _sourceBytes);
    }
    // Side + quality shrink monotonically across passes.
    expect(backend.calls[1].side, lessThan(backend.calls[0].side));
    expect(backend.calls[1].quality, lessThan(backend.calls[0].quality));
    expect(backend.calls[2].side, lessThan(backend.calls[1].side));
  });

  test('cancelled pick returns null and never compresses', () async {
    final backend = _FakeBackend()..file = null;
    final svc = ImagePickerService(backend);
    expect(await svc.pickFromGallery(), isNull);
    expect(backend.calls, isEmpty);
  });

  test('denied camera permission propagates as a typed exception', () async {
    final backend = _FakeBackend()..denied = true;
    final svc = ImagePickerService(backend);
    expect(
      () => svc.pickFromCamera(),
      throwsA(isA<ImagePermissionDeniedException>()),
    );
  });
}