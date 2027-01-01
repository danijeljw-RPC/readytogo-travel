import 'package:flutter_svg/flutter_svg.dart';
import 'package:intl/intl.dart' show DateFormat;
import 'package:material_ui/material_ui.dart';

import 'airline_logos.dart';
import 'booking.dart';
import 'theme.dart';
import 'widgets.dart';

String durationText(BuildContext context, Duration length) => context.texts.travelTime(length.inHours, length.inMinutes % 60);

String cabinText(BuildContext context, String cabin) {
  final texts = context.texts;
  return switch (cabin) { 'Economy' => texts.economy, 'PremiumEconomy' => texts.premiumEconomy, 'Business' => texts.business, 'First' => texts.first, _ => cabin };
}

/// Changes of plane and landings under one flight number alike.
String stopsText(BuildContext context, List<Segment> flights) {
  final stops = flights.length - 1 + flights.fold<int>(0, (sum, flight) => sum + flight.stopsAt.length);
  return stops == 0 ? context.texts.direct : context.texts.stops(stops);
}

String bagText(BuildContext context, Bag bag) {
  final texts = context.texts;
  final name = switch (bag.kind) {
    BagKind.checked => texts.checkedBags(bag.pieces),
    BagKind.cabin => texts.cabinBags(bag.pieces),
    BagKind.personal => texts.personalItems(bag.pieces),
    BagKind.other => texts.otherBags(bag.pieces),
  };
  final weight = bag.weight;
  return weight == null ? name : '$name ${ownDirection(context, '(${weight.toStringAsFixed(weight % 1 == 0 ? 0 : 1)} kg)')}';
}

IconData bagIcon(BagKind kind) => switch (kind) { BagKind.checked => Icons.luggage_outlined, BagKind.personal => Icons.backpack_outlined, _ => Icons.work_outline };

String refundText(BuildContext context, FareRule rule) {
  final texts = context.texts;
  return switch (rule.isAllowed) {
    null => texts.refundUnknown,
    false => texts.nonRefundable,
    true => rule.isFree ? texts.refundFree : rule.fee == null ? texts.refundFeeUnknown : texts.refundFee(moneyText(context, rule.fee!)),
  };
}

String changeText(BuildContext context, FareRule rule) {
  final texts = context.texts;
  return switch (rule.isAllowed) {
    null => texts.changeUnknown,
    false => texts.noChanges,
    true => rule.isFree ? texts.changeFree : rule.fee == null ? texts.changeFeeUnknown : texts.changeFee(moneyText(context, rule.fee!)),
  };
}

/// The airline's own logo, or a plane when we have none. The airline's name is always next to it.
class AirlineLogo extends StatelessWidget {
  const AirlineLogo(this.code, {super.key});

  final String code;

  @override
  Widget build(BuildContext context) {
    final logo = airlineLogos[code];
    return logo == null
        ? const PictureBox.icon(Icons.flight_takeoff)
        : PictureBox(color: Brand.white, child: SvgPicture.asset('assets/airlines/$logo.svg', excludeFromSemantics: true));
  }
}

/// The square at the start of a card, the same size whatever is in it.
class PictureBox extends StatelessWidget {
  const PictureBox({super.key, required this.color, required Widget this.child}) : icon = null;
  const PictureBox.icon(IconData this.icon, {super.key}) : color = Brand.skyLight, child = null;

  final Color color;
  final Widget? child;
  final IconData? icon;

  @override
  Widget build(BuildContext context) => Container(
        width: 52, height: 52, padding: const EdgeInsets.all(6),
        decoration: BoxDecoration(color: color, border: Border.all(color: Brand.outline, width: 2), borderRadius: BorderRadius.circular(12)),
        child: child ?? Icon(icon, size: 26, color: Brand.ink),
      );
}

/// When a leg leaves and lands, such as "20:00" and "07:15 +1" for the next day.
(String, String) timesOf(BuildContext context, List<Segment> leg) {
  final clock = DateFormat.Hm(Localizations.localeOf(context).toLanguageTag());
  final (leaves, lands) = (leg.first.departure, leg.last.arrival);
  final days = (DateUtils.dateOnly(lands).difference(DateUtils.dateOnly(leaves)).inHours / 24).round();
  return (clock.format(leaves), '${clock.format(lands)}${switch (days) { 0 => '', > 0 => ' +$days', _ => ' $days' }}');
}

/// One way in two lines: where and which day, then the times and stops.
class ShortWay extends StatelessWidget {
  const ShortWay(this.flights, {super.key});

  final List<Segment> flights;

  @override
  Widget build(BuildContext context) {
    final (leaves, lands) = timesOf(context, flights);
    // Codes and times read from left to right in every language.
    return MergeSemantics(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Wrap(spacing: 10, children: [
          Text(asWritten(context, '${flights.first.origin} – ${flights.last.destination}'), style: context.font(17, weight: 700)),
          Text(shortDate(context, flights.first.departure, withWeekday: true), style: context.font(17)),
        ]),
        Text('${asWritten(context, '$leaves – $lands')} · ${stopsText(context, flights)}', style: context.font(16, color: Brand.muted)),
      ]),
    );
  }
}

/// A flight in full: each way with every flight and wait, then the bags and conditions of its fare.
class FlightView extends StatelessWidget {
  const FlightView(this.flight, {super.key});

  final FlightDetails flight;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final FlightDetails(:legs, :fare) = flight;
    final ways = [
      for (final (index, leg) in legs.indexed) _Way(leg, label: legs.length != 2 ? texts.flight : index == 0 ? texts.outboundFlight : texts.inboundFlight),
    ];
    return LayoutBuilder(builder: (context, size) {
      Widget sideBySide(List<Widget> parts) => size.maxWidth >= 600 && parts.length > 1
          ? Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 32, children: [for (final part in parts) Expanded(child: part)])
          : Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 24, children: parts);
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          AirlineLogo(flight.carrierCode), const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(asWritten(context, flight.carrier), style: context.type.titleLarge),
              if (fare != null) Text(ownDirection(context, fare.name), style: context.font(16, color: Brand.muted)),
            ]),
          ),
        ]),
        const SizedBox(height: 20),
        sideBySide(ways),
        if (fare != null) ...[
          const Padding(padding: EdgeInsets.symmetric(vertical: 18), child: Divider()),
          sideBySide([
            _Points(texts.baggage, [
              if (fare.bags.isEmpty) (Icons.no_luggage_outlined, texts.noBags, Brand.caution),
              for (final bag in fare.bags) (bagIcon(bag.kind), bagText(context, bag), Brand.ink),
            ]),
            _Points(texts.conditions, [
              (fare.refund.isAllowed == false ? Icons.money_off : Icons.currency_exchange, refundText(context, fare.refund),
                fare.refund.isAllowed == false ? Brand.caution : Brand.ink),
              (fare.change.isAllowed == false ? Icons.event_busy_outlined : Icons.edit_calendar_outlined, changeText(context, fare.change),
                fare.change.isAllowed == false ? Brand.caution : Brand.ink),
            ]),
          ]),
        ],
      ]);
    });
  }
}

class _Points extends StatelessWidget {
  const _Points(this.title, this.points);

  final String title;
  final List<(IconData, String, Color)> points;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
        Text(title, style: context.type.titleMedium),
        for (final (icon, text, color) in points)
          Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
            Icon(icon, size: 22, color: color), Expanded(child: Text(text, style: context.font(17, weight: 600, color: color))),
          ]),
      ]);
}

class _Way extends StatelessWidget {
  const _Way(this.flights, {required this.label});

  final List<Segment> flights;
  final String label;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    var day = DateUtils.dateOnly(flights.first.departure);
    // Says the day again only when it has changed since the line above.
    DateTime? newDay(DateTime moment) {
      final date = DateUtils.dateOnly(moment);
      if (date == day) return null;
      return day = date;
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(label, style: context.type.titleMedium),
      Text(dateText(context, flights.first.departure), style: context.font(17)),
      Text([
        texts.totalTravelTime(durationText(context, FlightDetails.lengthOf(flights))),
        stopsText(context, flights),
      ].join(' · '), style: context.font(16, color: Brand.muted)),
      const SizedBox(height: 12),
      for (final (index, flight) in flights.indexed) ...[
        if (index > 0) _Layover(flight.leavesAt.difference(flights[index - 1].landsAt)),
        MergeSemantics(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
            _Stop(flight.departure, code: flight.origin, name: flight.originName, day: newDay(flight.departure)),
            Padding(
              padding: const EdgeInsetsDirectional.only(start: _Stop.timeWidth),
              child: Text('${ownDirection(context, flight.flight)} · ${durationText(context, flight.length)}', style: context.font(16, color: Brand.muted)),
            ),
            _Stop(flight.arrival, code: flight.destination, name: flight.destinationName, day: newDay(flight.arrival)),
          ]),
        ),
        Padding(padding: const EdgeInsetsDirectional.only(start: _Stop.timeWidth, top: 4), child: FlightFacts(flight)),
      ],
    ]);
  }
}

/// Who flies it, in what, and what is on board once it is opened. Takes no room when nobody says.
class FlightFacts extends StatefulWidget {
  const FlightFacts(this.flight, {super.key, this.isOpen = false});

  final Segment flight;

  /// Without a button to open it.
  final bool isOpen;

  @override
  State<FlightFacts> createState() => _FlightFactsState();
}

class _FlightFactsState extends State<FlightFacts> {
  late bool _isOpen = widget.isOpen;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Segment(:operatedBy, :onboard, :flight, :cabin, :stopsAt) = widget.flight;
    final small = context.font(16, color: Brand.muted);
    final hasMore = onboard != null && (onboard.items.isNotEmpty || onboard.pitch != null);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (stopsAt.isNotEmpty) Text(texts.stopsAt(asWritten(context, stopsAt.join(', '))), style: small),
      if (cabin != null) Text(cabinText(context, cabin), style: small),
      if (operatedBy != null) Text(texts.operatedBy(ownDirection(context, operatedBy)), style: small),
      if (onboard?.aircraft case final aircraft?) Text(texts.plannedAircraft(ownDirection(context, aircraft)), style: small),
      if (hasMore && !widget.isOpen)
        Semantics(
          expanded: _isOpen,
          child: TextButton.icon(
            onPressed: () => setState(() => _isOpen = !_isOpen), iconAlignment: IconAlignment.end, icon: Icon(_isOpen ? Icons.expand_less : Icons.expand_more, size: 20),
            label: Text(texts.onBoard, semanticsLabel: '${texts.onBoard}, $flight'))),
      if (hasMore && _isOpen)
        for (final (icon, text, isGood) in onboardLines(context, onboard))
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
              Icon(icon, size: 20, color: isGood ? Brand.ink : Brand.muted), Expanded(child: Text(text, style: context.font(16, color: isGood ? Brand.ink : Brand.muted))),
            ]),
          ),
    ]);
  }
}

/// One line for each kind, such as "Power: AC, USB-A · Free", and whether there is any.
List<(IconData, String, bool)> onboardLines(BuildContext context, Onboard onboard) {
  final texts = context.texts;
  String option(String name) => switch (name) {
        'Streaming' => texts.optionStreaming, 'Seatback' => texts.optionSeatback, 'Overhead' => texts.optionOverhead, 'Meal' => texts.meal, 'LightMeal' => texts.optionLightMeal,
        'Snack' => texts.optionSnack, _ => asWritten(context, name),
      };
  return [
    for (final (kind, name, icon) in [
      ('Wifi', texts.wifi, Icons.wifi), ('Power', texts.powerSockets, Icons.power_outlined), ('Entertainment', texts.entertainment, Icons.movie_outlined), ('Food', texts.food, Icons.restaurant_outlined),
    ])
      switch (onboard.items[kind]) {
        null => (icon, '$name: ${texts.notKnown}', false),
        (isAvailable: false, isPaid: _, options: _) => (icon, '$name: ${texts.notOnBoard}', false),
        (isAvailable: true, :final isPaid, :final options) => (
            icon,
            '$name: ${[if (options.isNotEmpty) options.map(option).join(', '), switch (isPaid) { true => texts.forAFee, false => texts.free, null => texts.costNotKnown }].join(' · ')}', true),
      },
    if (onboard.pitch case final pitch?) (Icons.airline_seat_legroom_normal_outlined, texts.seatPitch((pitch * 2.54).round(), pitch), true),
  ];
}

class _Stop extends StatelessWidget {
  const _Stop(this.moment, {required this.code, required this.name, required this.day});

  static const timeWidth = 64.0;

  final DateTime moment;
  final String code;
  final String? name;
  final DateTime? day;

  @override
  Widget build(BuildContext context) => Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SizedBox(width: timeWidth, child: Text(DateFormat.Hm(Localizations.localeOf(context).toLanguageTag()).format(moment), style: context.font(17, weight: 750))),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(ownDirection(context, name == null ? code : '$name ($code)'), style: context.font(17, weight: 600)),
            if (day != null) Text(dateText(context, day!), style: context.font(16, color: Brand.muted)),
          ]),
        ),
      ]);
}

class _Layover extends StatelessWidget {
  const _Layover(this.wait);

  final Duration wait;

  @override
  Widget build(BuildContext context) => Container(
        margin: const EdgeInsets.symmetric(vertical: 10), padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        decoration: BoxDecoration(color: Brand.skyPale, borderRadius: BorderRadius.circular(9)),
        child: Row(mainAxisSize: MainAxisSize.min, spacing: 8, children: [
          const Icon(Icons.schedule, size: 18, color: Brand.blue),
          Flexible(child: Text(context.texts.layover(durationText(context, wait)), style: context.font(16, weight: 650))),
        ]),
      );
}
