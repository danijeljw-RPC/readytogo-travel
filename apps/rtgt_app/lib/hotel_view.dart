import 'package:material_ui/material_ui.dart';

import 'booking.dart';
import 'theme.dart';
import 'widgets.dart';

/// Where a hotel is, how to reach it, when to arrive and leave, and what it says about itself.
class HotelView extends StatelessWidget {
  const HotelView(this.hotel, {super.key});

  final Hotel hotel;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Hotel(:address, :phone, :email, :checkInFrom, :checkInUntil, :checkOutBy) = hotel;
    final arrive = switch ((checkInFrom, checkInUntil)) {
      (final from?, final until?) => texts.timeBetween(from, until),
      (final from?, _) => texts.timeFrom(from),
      _ => null,
    };
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
      if (address != null) Fact(texts.address, [address]),
      if (arrive != null || checkOutBy != null || phone != null || email != null)
        FactGrid(minimumWidth: 220, [
          if (arrive != null) Fact(texts.checkIn, [arrive]),
          if (checkOutBy != null) Fact(texts.checkOut, [texts.timeBy(checkOutBy)]),
          if (phone != null) Fact.link(texts.phone, phone, Uri(scheme: 'tel', path: phone.replaceAll(RegExp(r'[^+\d]'), ''))),
          if (email != null) Fact.link(texts.email, email, Uri(scheme: 'mailto', path: email)),
        ]),
      if (hotel.notes.isNotEmpty) Folded(texts.goodToKnow, [for (final note in hotel.notes) Text(ownDirection(context, note))]),
      if (hotel.overview.isNotEmpty) Folded(texts.aboutHotel, [for (final paragraph in hotel.overview) Text(ownDirection(context, paragraph))]),
      if (hotel.facilities.isNotEmpty) Folded(texts.facilities, shown: 6, columnWidth: 220, [for (final facility in hotel.facilities) TickedLine(facility)]),
    ]);
  }
}

class TickedLine extends StatelessWidget {
  const TickedLine(this.text, {super.key});

  final String text;

  @override
  Widget build(BuildContext context) => Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
        const Padding(padding: EdgeInsets.only(top: 3), child: Icon(Icons.check, size: 20, color: Brand.ok)), Expanded(child: Text(ownDirection(context, text))),
      ]);
}

/// A heading and the start of a list, with the rest behind a button.
class Folded extends StatefulWidget {
  const Folded(this.title, this.children, {super.key, this.shown = 4, this.columnWidth});

  final String title;
  final List<Widget> children;
  final int shown;

  /// The least a column takes, for short lines that fit side by side.
  final double? columnWidth;

  @override
  State<Folded> createState() => _FoldedState();
}

class _FoldedState extends State<Folded> {
  bool _isOpen = false;

  @override
  Widget build(BuildContext context) {
    final Folded(:title, :children, :shown, :columnWidth) = widget;
    final visible = [...children.take(_isOpen ? children.length : shown)];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      Heading(title, style: context.type.titleMedium),
      if (columnWidth == null) ...visible else FactGrid(visible, minimumWidth: columnWidth, gap: 8),
      if (visible.length < children.length)
        TextButton(
          style: TextButton.styleFrom(padding: EdgeInsets.zero), onPressed: () => setState(() => _isOpen = true),
          child: Text(context.texts.showAll(children.length)),
        ),
    ]);
  }
}
