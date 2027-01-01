import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rtgt_artwork/rtgt_artwork.dart';

void main() {
  test('is the same as the manifest', () {
    final manifest = jsonDecode(File('manifest.json').readAsStringSync()) as Map<String, dynamic>;
    expect(artworkVersion, manifest['version']);
    expect({for (final MapEntry(:key, :value) in artworkFiles.entries) key: value.$1}, (manifest['assets'] as Map).map((key, value) => MapEntry(key, value['file'])));
    expect({for (final MapEntry(:key, :value) in artworkFiles.entries) key: value.$2}, (manifest['assets'] as Map).map((key, value) => MapEntry(key, value['label'])));
    expect(retiredArtwork, manifest['retired']);
  });

  test('ships every picture, and every picture can be drawn', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    for (final (file, _) in artworkFiles.values) {
      final text = await rootBundle.loadString('packages/rtgt_artwork/assets/$file');
      final picture = await vg.loadPicture(SvgStringLoader(text), null);
      expect(picture.size.isEmpty, isFalse, reason: file);
      picture.picture.dispose();
    }
  });

  test('finds a picture for every key', () {
    expect(artworkFor('flag.au'), 'flag.au');
    // New on the server, and not in this version of the app.
    expect(artworkFor('flag.zz'), 'fallback.country');
    expect(artworkFor('region.atlantis'), 'fallback.region');
    expect(artworkFor('collection.moon-mars'), 'fallback.collection');
    expect(artworkFor('cruise.submarine'), 'fallback.cruise');
    for (final key in [null, '', '.', 'flag', 'FLAG.AU', 'https://example.com/a.png', '../flag/au.svg', 'data:image/png;base64,AAAA', 'flag.au.svg', 'new.kind']) {
      expect(artworkFiles, contains(artworkFor(key)), reason: '$key');
    }
    expect(artworkFor('https://example.com/a.png'), 'fallback.region');
    for (final MapEntry(key: retired, value: now) in retiredArtwork.entries) {
      expect(artworkFor(retired), now);
      expect(artworkFiles, contains(now));
      expect(artworkFiles, isNot(contains(retired)));
    }
  });

  testWidgets('is read aloud only with a label', (tester) async {
    final semantics = tester.ensureSemantics();
    await tester.pumpWidget(const Directionality(textDirection: TextDirection.ltr, child: Column(children: [Artwork('flag.au', width: 40, height: 30), Artwork('flag.nz', label: 'New Zealand', width: 40, height: 30)])));
    await tester.pumpAndSettle();
    expect(find.bySemanticsLabel('New Zealand'), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp('Australia|Flag')), findsNothing);
    expect(tester.getSize(find.byType(Artwork).first), const Size(40, 30));
    semantics.dispose();
  });
}
