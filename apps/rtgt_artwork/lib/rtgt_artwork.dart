/// The flags, maps and pictures that the apps ship. The API only names them, by keys such as flag.au and region.europe.
library;

import 'package:flutter/widgets.dart';
import 'package:flutter_svg/flutter_svg.dart';

import 'src/artwork.g.dart';

export 'src/artwork.g.dart' show artworkFiles, artworkVersion, retiredArtwork;

/// What to show for a key that this version of the app does not have, by the first part of the key.
const _fallbacks = {'flag': 'fallback.country', 'region': 'fallback.region', 'collection': 'fallback.collection', 'cruise': 'fallback.cruise'};

/// The key of a picture that the app has: the one asked for, the one that took its place, or the one for its kind. Never an address or a path.
String artworkFor(String? key) {
  if (artworkFiles.containsKey(key)) return key!;
  final replacement = retiredArtwork[key];
  if (artworkFiles.containsKey(replacement)) return replacement!;
  return _fallbacks[key?.split('.').first] ?? 'fallback.region';
}

/// The picture for a key. With [label], screen readers read that. Without it they skip the picture, for where the place's name is next to it.
class Artwork extends StatelessWidget {
  const Artwork(this.assetKey, {super.key, this.label, this.width, this.height, this.fit = BoxFit.contain});

  final String? assetKey;
  final String? label;
  final double? width;
  final double? height;
  final BoxFit fit;

  @override
  Widget build(BuildContext context) {
    final (file, _) = artworkFiles[artworkFor(assetKey)]!;
    return SizedBox(
      width: width,
      height: height,
      child: SvgPicture.asset(
        'assets/$file',
        package: 'rtgt_artwork',
        fit: fit,
        semanticsLabel: label,
        excludeFromSemantics: label == null,
        errorBuilder: (_, _, _) => const SizedBox.shrink(),
      ),
    );
  }
}
