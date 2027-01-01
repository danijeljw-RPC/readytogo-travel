import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'l10n/app_localizations.dart';
import 'theme.dart';
import 'widgets.dart';

typedef DeskTopic = ({String topic, String email, String? phone, bool hasFee});
typedef DeskContact = ({String topic, DateTime at});

/// Who changes the flights of a booking, and how to reach them.
class ServiceDesk {
  ServiceDesk.fromJson(Json json)
      : name = json['name'] as String, hours = json['hours'] as String, languages = json['languages'] as String, bookingId = json['bookingId'] as String,
        bookingReference = json['bookingReference'] as String?,
        fee = switch (json['fee']) { final Json fee => Money(fee['currency'] as String, (fee['amount'] as num).toDouble()), _ => null },
        references = [for (final each in (json['airlineReferences'] as List).cast<Json>()) '${each['airline']} ${each['reference']}'],
        topics = [
          for (final each in (json['topics'] as List).cast<Json>())
            (topic: each['topic'] as String, email: each['email'] as String, phone: each['phone'] as String?, hasFee: each['hasFee'] as bool),
        ];

  final String name;
  final String hours;
  final String languages;
  final String bookingId;
  final String? bookingReference;
  final Money? fee;
  final List<String> references;
  final List<DeskTopic> topics;
}

typedef DeskAnswer = ({ServiceDesk? desk, List<DeskContact> contacts});
DeskAnswer _answer(dynamic json) => (
      desk: switch ((json as Json)['desk']) { final Json desk => ServiceDesk.fromJson(desk), _ => null },
      contacts: [for (final each in (json['contacts'] as List).cast<Json>()) (topic: each['topic'] as String, at: DateTime.parse(each['contactedAt'] as String).toLocal())],
    );

extension ServiceDeskApi on Api {
  String _at(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}/service-desk';
  Future<DeskAnswer> serviceDesk(Booking booking) async => _answer(await get(_at(booking)));
  Future<DeskAnswer> keepDeskContact(Booking booking, String topic, String channel) async => _answer(await postOnce('${_at(booking)}/contacts', {'topic': topic, 'channel': channel}));
}

Map<String, String> _topics(Texts texts) => {
      'Dates': texts.deskDates, 'Name': texts.deskName, 'Cabin': texts.deskCabin, 'OneTraveller': texts.deskOneTraveller, 'Cancellation': texts.cancelBooking,
      'AirlineChange': texts.deskAirlineChange, 'Assistance': texts.deskAssistance, 'Urgent': texts.deskUrgent, 'Other': texts.otherRequest,
    };

/// An email with only the references of the booking in it. Nothing about the people: they can add what they want to say.
Uri deskEmail(ServiceDesk desk, DeskTopic topic, Texts texts) {
  final reference = desk.bookingReference ?? desk.bookingId;
  final lines = [texts.deskSubject(reference), desk.bookingId, ...desk.references, '', ''];
  return Uri.parse('mailto:${topic.email}?subject=${Uri.encodeComponent('${texts.deskSubject(reference)}: ${_topics(texts)[topic.topic]}')}&body=${Uri.encodeComponent(lines.join('\r\n'))}');
}

/// Takes no room where the desk does not help with a booking, and nobody has turned to it.
class ServiceDeskView extends StatefulWidget {
  const ServiceDeskView(this.booking, {super.key});

  final Booking booking;

  @override
  State<ServiceDeskView> createState() => _ServiceDeskViewState();
}

class _ServiceDeskViewState extends State<ServiceDeskView> with Sending {
  DeskAnswer? _all;
  String? _topic;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(ServiceDeskView old) {
    super.didUpdateWidget(old);
    if (old.booking.id != widget.booking.id || old.booking.state != widget.booking.state) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// "Get help" is always there, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final all = await context.session.api.serviceDesk(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _all = all);
    } on ApiFailure {
      return;
    }
  }

  /// Opens the email or the call even when we cannot keep that it was: somebody may be standing at the airport.
  Future<void> _turn(DeskTopic topic, String channel, Uri link) async {
    final session = context.session;
    unawaited(session.openLink(link));
    await send(checksForm: false, () async {
      final all = await session.api.keepDeskContact(widget.booking, topic.topic, channel);
      if (mounted) setState(() => _all = all);
    });
    if (mounted) setState(() => error = null);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final (:desk, :contacts) = _all ?? (desk: null, contacts: const <DeskContact>[]);
    if (desk == null && contacts.isEmpty) return const SizedBox();
    final topics = _topics(texts);
    final offered = [for (final each in desk?.topics ?? const <DeskTopic>[]) if (topics.containsKey(each.topic)) each];
    final chosen = offered.where((each) => each.topic == _topic).firstOrNull;
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.changeFlights, style: context.type.titleLarge),
            if (desk != null) ...[
              FactGrid(minimumWidth: 220, [Fact(texts.contact, [desk.name]), Fact(texts.hours, [desk.hours]), Fact(texts.languages, [desk.languages])]),
              ChoiceField<String>(label: texts.deskTopic, value: chosen?.topic, options: {for (final each in offered) each.topic: topics[each.topic]!}, onChanged: (topic) => setState(() => _topic = topic)),
              if (chosen != null) ...[
                if (desk.fee case final fee? when chosen.hasFee) Text(texts.deskFee(desk.name, moneyText(context, fee))),
                Wrap(spacing: 12, runSpacing: 12, children: [
                  if (chosen.phone case final phone?) SunButton(label: texts.callNumber(ownDirection(context, phone)), icon: Icons.call_outlined, onPressed: () => _turn(chosen, 'Phone', Uri(scheme: 'tel', path: phone))),
                  OutlinedButton.icon(onPressed: () => _turn(chosen, 'Email', deskEmail(desk, chosen, texts)), icon: const Icon(Icons.mail_outline), label: Text(texts.writeTo(ownDirection(context, chosen.email)))),
                ]),
              ],
            ],
            for (final (:topic, :at) in contacts) Text(texts.deskContacted(dateText(context, at), topics[topic] ?? texts.otherRequest), style: context.font(16, color: Brand.muted)),
          ]),
        ),
      ),
    );
  }
}
