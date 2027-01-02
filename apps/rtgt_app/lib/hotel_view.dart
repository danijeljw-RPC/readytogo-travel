import 'package:material_ui/material_ui.dart';

import 'booking.dart';
import 'l10n/app_localizations.dart';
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
          if (phone != null) Fact.link(texts.phone, phone, telephone(phone)),
          if (email != null) Fact.link(texts.email, email, Uri(scheme: 'mailto', path: email)),
        ]),
      if (hotel.notes.isNotEmpty) Folded(texts.goodToKnow, [for (final note in hotel.notes) Text(ownDirection(context, note))]),
      if (hotel.overview.isNotEmpty) Folded(texts.aboutHotel, [for (final paragraph in hotel.overview) Text(ownDirection(context, paragraph))]),
      if (hotel.facilities.isNotEmpty) Folded(texts.facilities, shown: 6, columnWidth: 220, [for (final facility in hotel.facilities) TickedLine(facility)]),
    ]);
  }
}

/// The hotel's own number, and what it wrote to its guest.
class ArrivalView extends StatelessWidget {
  const ArrivalView(this.arrival, {super.key});

  final Arrival arrival;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Arrival(:number, :notes) = arrival;
    return SelectionArea(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
        Heading(texts.yourArrival, style: context.type.titleLarge),
        if (number != null) Fact(texts.hotelNumber, [number]),
        if (notes != null) ...[
          for (final line in notes.instructions) Text(ownDirection(context, line)),
          if (notes.needsId) TickedLine(texts.bringId),
          if (notes.contactFirst) TickedLine(texts.contactHotelFirst),
          if (notes.tellArrivalTime) TickedLine(texts.tellArrivalTime),
          if (notes.phones.isNotEmpty || notes.email != null)
            FactGrid(minimumWidth: 220, [
              for (final phone in notes.phones) Fact.link(texts.phone, phone, telephone(phone)),
              if (notes.email case final email?) Fact.link(texts.email, email, Uri(scheme: 'mailto', path: email)),
            ]),
        ],
      ]),
    );
  }
}

Uri telephone(String phone) => Uri(scheme: 'tel', path: phone.replaceAll(RegExp(r'[^+\d]'), ''));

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
  const Folded(this.title, this.children, {super.key, this.shown = 4, this.columnWidth, this.style});

  final String title;
  final List<Widget> children;
  final int shown;

  /// The least a column takes, for short lines that fit side by side.
  final double? columnWidth;
  final TextStyle? style;

  @override
  State<Folded> createState() => _FoldedState();
}

class _FoldedState extends State<Folded> {
  bool _isOpen = false;

  @override
  Widget build(BuildContext context) {
    final Folded(:title, :children, :shown, :columnWidth, :style) = widget;
    final visible = [...children.take(_isOpen ? children.length : shown)];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      Heading(title, style: style ?? context.type.titleMedium),
      if (columnWidth == null) ...visible else FactGrid(visible, minimumWidth: columnWidth, gap: 8),
      if (visible.length < children.length)
        TextButton(
          style: TextButton.styleFrom(padding: EdgeInsets.zero), onPressed: () => setState(() => _isOpen = true),
          child: Text(context.texts.showAll(children.length)),
        ),
    ]);
  }
}

/// What a hotel can be chosen by, in the order that it is shown.
Map<String, String> amenityNames(Texts texts) => {
      'FreeWifi': texts.amenityFreeWifi, 'Parking': texts.amenityParking, 'Pool': texts.amenityPool, 'AirConditioning': texts.amenityAirConditioning,
      'WheelchairAccessible': texts.amenityWheelchairAccessible, 'AccessibleParking': texts.amenityAccessibleParking, 'FamilyRooms': texts.amenityFamilyRooms, 'PetsAllowed': texts.amenityPetsAllowed,
      'Restaurant': texts.amenityRestaurant, 'Fitness': texts.amenityFitness, 'AirportShuttle': texts.amenityAirportShuttle,
    };

/// Without a needless ".0".
String scoreText(double score) => score == score.roundToDouble() ? '${score.round()}' : '$score';

/// The meals that come with a stay. Null when a tag says so already.
String? boardText(BuildContext context, StayOffer offer) => switch (offer.board.toLowerCase()) {
      'breakfast included' => null, 'room only' => context.texts.roomOnly, _ => ownDirection(context, offer.board),
    };

/// What a cancellation costs, and until when it is free. Rates of one room can differ by only the hour, which [withTime] adds.
String cancellationText(BuildContext context, StayOffer offer, {bool withTime = false}) {
  final texts = context.texts;
  if (!offer.isRefundable) {
    final now = DateTime.now();
    final due = offer.steps.where((step) => !step.from.isAfter(now)).lastOrNull;
    return due == null ? texts.nonRefundable : texts.cancellationCosts(moneyText(context, Money(offer.price.currency, due.amount)));
  }
  final until = offer.freeUntil;
  if (until == null) return texts.refundable;
  return texts.freeCancellationUntil(_atHotel(context, until, offer.freeUntilLocal, withTime: withTime));
}

/// On the hotel's clock, or else named as UTC.
String _atHotel(BuildContext context, DateTime moment, DateTime? local, {required bool withTime}) {
  final shown = local ?? moment.toUtc();
  final text = [dateText(context, shown), if (withTime) clockText(context, shown)].join(', ');
  return local == null ? '$text UTC' : text;
}

/// What cancelling costs later on, and what is paid on arrival, one by one.
List<String> conditionTexts(BuildContext context, StayOffer offer) {
  final texts = context.texts;
  final now = DateTime.now();
  String money(double amount) => moneyText(context, Money(offer.price.currency, amount));
  return [
    for (final (:from, :fromLocal, :amount) in offer.steps)
      if (from.isAfter(now)) texts.cancellationAfter(_atHotel(context, from, fromLocal, withTime: true), money(amount)),
    ?payAtPropertyText(context, offer),
    for (final (:name, :amount, :isDeposit) in offer.charges)
      if (isDeposit) texts.depositAtProperty(money(amount)) else '${ownDirection(context, name ?? texts.otherCharge)}: ${money(amount)}',
  ];
}

/// A perk, whether it is certain, and what the hotel says it is worth.
String perkText(BuildContext context, HotelPerk perk) {
  final texts = context.texts;
  return [
    ownDirection(context, perk.name), for (final room in perk.rooms) texts.roomNumber(room), if (!perk.isGuaranteed) texts.notGuaranteed,
    if (perk.value case final value?) texts.perkValue(moneyText(context, value)),
  ].join(' · ');
}

/// What is paid on arrival. Null when that is nothing.
String? payAtPropertyText(BuildContext context, StayOffer offer) =>
    offer.payAtProperty > 0 ? context.texts.payAtProperty(moneyText(context, Money(offer.price.currency, offer.payAtProperty))) : null;

/// What matters about a stay's conditions, and what is paid on arrival.
class StayTags extends StatelessWidget {
  const StayTags(this.offer, {super.key, this.withTime = false});

  final StayOffer offer;

  final bool withTime;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final cancellation = cancellationText(context, offer, withTime: withTime);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      Wrap(spacing: 8, runSpacing: 8, children: [
        if (offer.hasBreakfast) Tag.good(texts.breakfastIncluded, icon: Icons.free_breakfast_outlined),
        if (!offer.isRefundable) Tag.caution(cancellation, icon: Icons.money_off)
        else if (offer.freeUntil != null) Tag.good(cancellation, icon: Icons.event_available)
        else Tag(cancellation, icon: Icons.currency_exchange, color: Brand.muted, fill: Brand.white),
      ]),
      for (final line in withTime ? conditionTexts(context, offer) : [?payAtPropertyText(context, offer)]) Text(line, style: context.font(16, color: Brand.muted)),
      if (offer.perks.isNotEmpty) Text(texts.hotelPerks, style: context.font(16, weight: 650)),
      for (final perk in offer.perks)
        if (perk.isGuaranteed) TickedLine(perkText(context, perk)) else Text(perkText(context, perk), style: context.font(16, color: Brand.muted)),
    ]);
  }
}

/// A price, and the button that takes it.
class PriceRow extends StatelessWidget {
  const PriceRow(this.price, {super.key, required this.name, required this.action, required this.onChoose, this.isLowest = false, this.usual, this.promotions = const []});

  final Money price;

  /// The higher price that it is usually, and why it is lower.
  final double? usual;
  final List<String> promotions;

  /// What is chosen, for screen readers.
  final String name;
  final String action;
  final VoidCallback onChoose;

  /// There are dearer ones too.
  final bool isLowest;

  @override
  Widget build(BuildContext context) {
    final amount = moneyText(context, price);
    return SizedBox(
      width: double.infinity,
      child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 10, children: [
        Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (usual case final usual?)
            Text(
              moneyText(context, Money(price.currency, usual)), semanticsLabel: context.texts.usualPrice(moneyText(context, Money(price.currency, usual))),
              style: context.font(16, color: Brand.muted).copyWith(decoration: TextDecoration.lineThrough)),
          Text(isLowest ? context.texts.priceFrom(amount) : amount, style: context.type.headlineSmall),
          if (usual case final usual?)
            Text([context.texts.youSave(moneyText(context, Money(price.currency, usual - price.amount))), for (final name in promotions) ownDirection(context, name)].join(' · '),
              style: context.font(16, weight: 650)),
        ]),
        MergeSemantics(child: Semantics(label: name, child: SunButton(label: action, onPressed: onChoose))),
      ]),
    );
  }
}
