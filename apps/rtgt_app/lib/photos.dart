import 'package:material_ui/material_ui.dart';

import 'theme.dart';
import 'widgets.dart';

/// Our own address for a hotel's picture, so no other site sees the customer. Null when it is not one we pass on.
/// Only a hotel's main picture has a small version.
Uri? pictureAddress(Uri base, String? image, {bool isSmall = false}) {
  final found = Uri.tryParse(image ?? '');
  if (found == null || found.host != 'static.cupid.travel') return null;
  return base.resolve('/hotel-pictures${isSmall ? found.path.replaceFirst(RegExp(r'^/hotels/(?=[^/]+$)'), '/hotels/thumbnail/') : found.path}');
}

/// A hotel's picture, or our drawing when there is none.
class HotelPicture extends StatelessWidget {
  const HotelPicture(this.image, {super.key, this.isSmall = false, this.fit = BoxFit.cover});

  final String? image;
  final bool isSmall;
  final BoxFit fit;

  @override
  Widget build(BuildContext context) {
    Widget drawing() => const ColoredBox(color: Brand.skyLight, child: Center(child: Scene('hotel')));
    Widget picture({required bool isSmall}) {
      final address = pictureAddress(context.session.api.base, image, isSmall: isSmall);
      if (address == null) return drawing();
      return Image.network('$address', fit: fit, excludeFromSemantics: true, errorBuilder: (_, _, _) => isSmall ? picture(isSmall: false) : drawing());
    }

    return picture(isSmall: isSmall);
  }
}

/// The first few pictures. Any of them opens them all.
class PhotoWall extends StatelessWidget {
  const PhotoWall(this.photos, {super.key});

  final List<String> photos;

  @override
  Widget build(BuildContext context) {
    final isFull = context.isWide && photos.length >= 5;
    return Container(
      height: context.isWide ? 400 : 240, clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(borderRadius: BorderRadius.circular(18)),
      foregroundDecoration: BoxDecoration(borderRadius: BorderRadius.circular(18), border: Border.fromBorderSide(Brand.border)),
      child: !isFull
          ? PhotoStack(photos)
          : Row(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
              Expanded(child: PhotoStack(photos)),
              for (final start in [1, 3])
                SizedBox(
                  width: 220,
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
                    for (final index in [start, start + 1])
                      Expanded(
                        child: ExcludeSemantics(
                          child: InkWell(canRequestFocus: false, onTap: () => showPhotos(context, photos, index), child: HotelPicture(photos[index])),
                        ),
                      ),
                  ]),
                ),
            ]),
    );
  }
}

/// One picture that says how many more there are, and opens them.
class PhotoStack extends StatelessWidget {
  const PhotoStack(this.photos, {super.key});

  final List<String> photos;

  @override
  Widget build(BuildContext context) => Semantics(
        button: true, label: context.texts.photoCount(photos.length), excludeSemantics: true, onTap: () => showPhotos(context, photos, 0),
        child: InkWell(
          onTap: () => showPhotos(context, photos, 0),
          child: Stack(fit: StackFit.expand, children: [
            HotelPicture(photos.first),
            PositionedDirectional(
              end: 12, bottom: 12,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                decoration: BoxDecoration(color: Brand.white, border: Border.fromBorderSide(Brand.border), borderRadius: BorderRadius.circular(10)),
                child: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
                  const Icon(Icons.photo_library_outlined, size: 18, color: Brand.ink), Text('${photos.length}', style: context.font(16, weight: 700, height: 1.2)),
                ]),
              ),
            ),
          ]),
        ),
      );
}

Future<void> showPhotos(BuildContext context, List<String> photos, int first) =>
    showDialog<void>(context: context, builder: (_) => _PhotoViewer(photos, first: first));

class _PhotoViewer extends StatefulWidget {
  const _PhotoViewer(this.photos, {required this.first});

  final List<String> photos;
  final int first;

  @override
  State<_PhotoViewer> createState() => _PhotoViewerState();
}

class _PhotoViewerState extends State<_PhotoViewer> {
  late final _pages = PageController(initialPage: widget.first);
  late int _shown = widget.first;

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  void _go(int step) => _pages.animateToPage(_shown + step, duration: const Duration(milliseconds: 200), curve: Curves.easeOut);

  @override
  Widget build(BuildContext context) {
    final names = MaterialLocalizations.of(context);
    final count = widget.photos.length;
    return Dialog(
      insetPadding: EdgeInsets.all(context.isWide ? 40 : 12), clipBehavior: Clip.antiAlias,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 1100),
        child: Column(children: [
          Padding(
            padding: const EdgeInsetsDirectional.fromSTEB(20, 8, 8, 8),
            child: Row(children: [
              Expanded(child: Semantics(liveRegion: true, child: Text('${_shown + 1} / $count', textDirection: TextDirection.ltr, style: context.type.titleMedium))),
              IconButton(tooltip: names.previousPageTooltip, icon: const Icon(Icons.chevron_left), onPressed: _shown == 0 ? null : () => _go(-1)),
              IconButton(tooltip: names.nextPageTooltip, icon: const Icon(Icons.chevron_right), onPressed: _shown == count - 1 ? null : () => _go(1)),
              IconButton(tooltip: names.closeButtonTooltip, icon: const Icon(Icons.close), onPressed: () => Navigator.pop(context)),
            ]),
          ),
          Expanded(
            child: ColoredBox(
              color: Brand.skyPale,
              child: PageView.builder(
                controller: _pages, itemCount: count, onPageChanged: (page) => setState(() => _shown = page),
                itemBuilder: (_, index) => HotelPicture(widget.photos[index], fit: BoxFit.contain)),
            ),
          ),
        ]),
      ),
    );
  }
}
