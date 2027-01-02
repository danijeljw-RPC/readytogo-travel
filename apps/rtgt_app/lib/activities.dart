import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:qr_flutter/qr_flutter.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'flight_view.dart';
import 'hotel_view.dart';
import 'theme.dart';
import 'widgets.dart';

List<String> _texts(Object? list) => (list! as List).cast<String>();
Money? _money(Object? price) => switch (price) { {'amount': final num amount, 'currency': final String currency} => Money(currency, amount.toDouble()), _ => null };

/// A tour or activity among the results.
class Activity {
  Activity.fromJson(Json json)
      : id = json['experienceId'] as String, title = json['title'] as String, summary = json['summary'] as String?, photo = json['photoUrl'] as String?,
        rating = (json['rating'] as num?)?.toDouble(), ratingCount = json['ratingCount'] as int?, price = _money(json['fromPrice']),
        length = switch (json['duration']) { {'min': final int least, 'max': final int most} => (least: Duration(minutes: least), most: Duration(minutes: most)), _ => null };

  final String id;
  final String title;
  final String? summary;
  final String? photo;
  final double? rating;
  final int? ratingCount;
  final ({Duration least, Duration most})? length;

  /// The lowest for one ticket.
  final Money? price;
}

class TicketKind {
  TicketKind.fromJson(Json json)
      : category = json['category'] as String, name = json['name'] as String, minAge = json['minAge'] as int?, maxAge = json['maxAge'] as int?, needsCompany = json['needsCompany'] as bool;

  final String category;
  final String name;
  final int? minAge;
  final int? maxAge;
  final bool needsCompany;

  /// Who can have one.
  String label(BuildContext context) {
    final shown = ownDirection(context, name);
    return switch ((minAge ?? 0, maxAge)) {
      (0, null) => shown, (final from, null) => context.texts.agesFrom(shown, '$from'), (final from, final to?) => context.texts.agesBetween(shown, '$from', '$to'),
    };
  }
}

class ActivityDetails extends Activity {
  ActivityDetails.fromJson(super.json)
      : description = _texts(json['description']), photos = _texts(json['photoUrls']), highlights = _texts(json['highlights']), included = _texts(json['included']),
        excluded = _texts(json['excluded']), itemsToBring = _texts(json['itemsToBring']), notAllowed = _texts(json['notAllowed']), notSuitableFor = _texts(json['notSuitableFor']),
        goodToKnow = _texts(json['goodToKnow']), meetingPoint = _texts(json['meetingPoint']), cancellation = json['cancellation'] as String?,
        minPeople = json['minPeople'] as int, maxPeople = json['maxPeople'] as int,
        tickets = [for (final kind in json['categories'] as List) TicketKind.fromJson(kind as Json)], days = [for (final day in _texts(json['dates'])) DateTime.parse(day)],
        super.fromJson();

  final List<String> description;
  final List<String> photos;
  final List<String> highlights;
  final List<String> included;
  final List<String> excluded;
  final List<String> itemsToBring;
  final List<String> notAllowed;
  final List<String> notSuitableFor;
  final List<String> goodToKnow;
  final List<String> meetingPoint;

  /// In the organiser's words. Without any it cannot be booked.
  final String? cancellation;
  final int minPeople;
  final int maxPeople;
  final List<TicketKind> tickets;

  /// When it runs, in order.
  final List<DateTime> days;

  bool get canBook => cancellation != null && tickets.isNotEmpty && days.isNotEmpty;
}

/// A start, by the clock there. Without an offer it is sold out.
typedef Slot = ({DateTime starts, Money? price, String? offerId});

/// One way to take an activity, such as in another language.
class ActivityOption {
  ActivityOption.fromJson(Json json)
      : id = json['optionId'] as String, title = json['title'] as String, description = _texts(json['description']), meetingPoint = json['meetingPoint'] as String?,
        length = switch (json['duration']) { final int minutes => Duration(minutes: minutes), _ => null },
        slots = [
          for (final slot in (json['slots'] as List).cast<Json>())
            (starts: DateTime.parse(slot['startsAt'] as String), price: _money(slot['price']), offerId: slot['isAvailable'] == true ? slot['offerId'] as String? : null),
        ];

  final String id;
  final String title;
  final List<String> description;
  final String? meetingPoint;
  final Duration? length;
  final List<Slot> slots;
}

typedef TicketCode = ({String? label, bool isQr, String code});

/// What gets people in.
class ActivityTicket {
  ActivityTicket.fromJson(Json json)
      : reference = json['reference'] as String?, page = _pageOf(json['ticketUrl']),
        codes = [
          for (final code in (json['codes'] as List).cast<Json>()) (label: code['label'] as String?, isQr: (code['type'] as String? ?? '').toUpperCase().contains('QR'), code: code['code'] as String),
        ],
        meetingPoint = _texts(json['meetingPoint']), instructions = _texts(json['instructions']), itemsToBring = _texts(json['itemsToBring']), notAllowed = _texts(json['notAllowed']),
        phone = json['phone'] as String?, email = json['email'] as String?;

  static Uri? _pageOf(Object? address) {
    final page = address is String ? Uri.tryParse(address) : null;
    return page != null && page.isScheme('https') && page.host.isNotEmpty ? page : null;
  }

  final String? reference;

  /// Shows the ticket to whoever has the address, so it is only opened, never kept.
  final Uri? page;
  final List<TicketCode> codes;
  final List<String> meetingPoint;
  final List<String> instructions;
  final List<String> itemsToBring;
  final List<String> notAllowed;
  final String? phone;
  final String? email;
}

class OrganiserMessage {
  OrganiserMessage.fromJson(Json json)
      : id = json['messageId'] as String, sender = json['sender'] as String?, subject = json['subject'] as String?, text = _texts(json['text']), hasFiles = json['hasFiles'] as bool,
        receivedAt = DateTime.parse(json['receivedAt'] as String).toLocal();

  final String id;
  final String? sender;
  final String? subject;
  final List<String> text;

  /// Our team has them.
  final bool hasFiles;
  final DateTime receivedAt;
}

extension ActivityApi on Api {
  Future<List<Activity>> searchActivities({required String destination, String? placeId, required DateTime from, required DateTime to}) async {
    final answer = await post('v1/search/experiences', {
      'destination': destination, 'destinationId': placeId, 'from': dayOf(from), 'to': dayOf(to), ...BookingApi.market,
    }) as Json;
    return [for (final each in answer['experiences'] as List) Activity.fromJson(each as Json)];
  }

  Future<ActivityDetails> activity(String id) async =>
      ActivityDetails.fromJson(await get('v1/search/experiences/${Uri.encodeComponent(id)}?currency=${BookingApi.market['requestedCurrency']}') as Json);

  /// [people] by the category of their tickets.
  Future<List<ActivityOption>> activityTimes(String id, DateTime day, Map<String, int> people) async {
    final answer = await post('v1/search/experiences/${Uri.encodeComponent(id)}/times', {
      'date': dayOf(day), 'participants': [for (final MapEntry(:key, :value) in people.entries) if (value > 0) {'category': key, 'count': value}], ...BookingApi.market,
    }) as Json;
    return [for (final option in answer['options'] as List) ActivityOption.fromJson(option as Json)];
  }

  static String _part(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}';
  Future<ActivityTicket> activityTicket(Booking booking) async => ActivityTicket.fromJson(await get('${_part(booking)}/voucher') as Json);
  Future<List<OrganiserMessage>> organiserMessages(Booking booking) async =>
      [for (final message in (await get('${_part(booking)}/messages') as Json)['messages'] as List) OrganiserMessage.fromJson(message as Json)];
}

String activityLength(BuildContext context, Duration length) {
  final days = length.inDays;
  final rest = length - Duration(days: days);
  return [if (days > 0) context.texts.dayCount(days), if (days == 0 || rest > Duration.zero) durationText(context, rest)].join(' ');
}

/// What is known of an activity in one line.
List<String> activityFacts(BuildContext context, Activity activity) => [
      if (activity.rating case final rating?) context.texts.ratedOutOfFive(scoreText(rating)),
      if (activity.ratingCount case final count? when activity.rating != null) context.texts.reviewCount(count),
      if (activity.length case (:final least, :final most)) {activityLength(context, least), activityLength(context, most)}.join(' – '),
    ];

/// What the customer has answered so far. It is sent with the payment request and not kept.
class OrganiserAnswers {
  final _written = <(String, String?), TextEditingController>{};
  final _chosen = <(String, String?), String>{};

  TextEditingController written(String question, String? traveller) => _written.putIfAbsent((question, traveller), TextEditingController.new);
  String? chosen(String question, String? traveller) => _chosen[(question, traveller)];
  void choose(String question, String? traveller, String value) => _chosen[(question, traveller)] = value;

  List<Json> toJson(Iterable<Question> questions, Iterable<String> travellers) => [
        for (final question in questions)
          for (final traveller in question.isForEach ? travellers : const [null])
            if (_written[(question.id, traveller)]?.text.trim() ?? _chosen[(question.id, traveller)] case final value? when value.isNotEmpty)
              {'questionId': question.id, 'travellerId': ?traveller, 'value': value},
      ];

  void dispose() {
    for (final field in _written.values) {
      field.dispose();
    }
  }
}

/// What the organiser wants to know, once for the booking and then for each person.
class OrganiserQuestions extends StatefulWidget {
  const OrganiserQuestions(this.questions, {super.key, required this.travellers, required this.answers});

  final List<Question> questions;
  final List<Traveller> travellers;
  final OrganiserAnswers answers;

  @override
  State<OrganiserQuestions> createState() => _OrganiserQuestionsState();
}

class _OrganiserQuestionsState extends State<OrganiserQuestions> {
  Widget _field(Question question, String? traveller) {
    final texts = context.texts;
    final OrganiserQuestions(:answers) = widget;
    final Question(:id, :kind, :isRequired, :choices, :maxLength) = question;
    final label = isRequired ? ownDirection(context, question.label) : texts.optional(ownDirection(context, question.label));
    final chosen = answers.chosen(id, traveller);
    void choose(String value) => setState(() => answers.choose(id, traveller, value));
    final now = DateTime.now();
    return switch (kind) {
      // The empty one takes an answer back.
      'select' => ChoiceField<String>(
          label: label, value: chosen ?? (isRequired ? null : ''), onChanged: choose,
          options: {if (!isRequired) '': '–', for (final MapEntry(:key, :value) in choices.entries) key: ownDirection(context, value)}),
      'date' => PickField<DateTime>(
          label: label, empty: texts.chooseDate, value: chosen == null ? null : DateTime.parse(chosen), error: isRequired ? texts.errorRequired : null, show: (day) => dateText(context, day),
          onPicked: (day) => choose(dayOf(day)),
          pick: () => showDatePicker(
            context: context, firstDate: DateTime(now.year - 119), lastDate: DateTime(now.year + 20, 12, 31), initialDate: chosen == null ? null : DateTime.parse(chosen),
            initialEntryMode: DatePickerEntryMode.input)),
      _ => LabelledField(
          label: label, controller: answers.written(id, traveller), maxLength: (maxLength ?? 2000).clamp(1, 2000), isPrivate: true,
          validator: (value) => isRequired && value.trim().isEmpty ? texts.errorRequired : null),
    };
  }

  @override
  Widget build(BuildContext context) {
    final OrganiserQuestions(:questions, :travellers) = widget;
    final forAll = [for (final question in questions) if (!question.isForEach) _field(question, null)];
    final forEach = questions.where((question) => question.isForEach);
    return Padding(
      padding: const EdgeInsets.only(top: 16, bottom: 20),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
        Heading(context.texts.organiserQuestions, style: context.type.headlineSmall),
        if (forAll.isNotEmpty) FieldRow(forAll),
        if (forEach.isNotEmpty)
          for (final traveller in travellers) ...[
            Text(ownDirection(context, traveller.name), style: context.type.titleMedium),
            FieldRow(key: ValueKey(traveller.id), [for (final question in forEach) _field(question, traveller.id)]),
          ],
      ]),
    );
  }
}

/// The ticket of a booked activity, and what its organiser wrote since.
class ActivityTicketView extends StatefulWidget {
  const ActivityTicketView(this.booking, {super.key});

  final Booking booking;

  @override
  State<ActivityTicketView> createState() => _ActivityTicketViewState();
}

class _ActivityTicketViewState extends State<ActivityTicketView> with Sending, FollowsLanguage {
  ActivityTicket? _ticket;
  bool _isWaiting = false;
  List<OrganiserMessage> _messages = const [];

  /// Counts the questions, because only the newest answers matter.
  int _readings = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(ActivityTicketView old) {
    super.didUpdateWidget(old);
    if (!identical(old.booking, widget.booking)) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void readAgain() => unawaited(_read());

  Future<void> _read() async {
    if (!mounted) return;
    final reading = ++_readings;
    final booking = widget.booking;
    await Future.wait([_readTicket(booking, reading), _readMessages(booking, reading)]);
  }

  bool _isLatest(int reading) => mounted && reading == _readings;

  Future<void> _readTicket(Booking booking, int reading) async {
    // It gets nobody in any more.
    if (booking.state == BookingState.cancelled) return setState(() { _ticket = null; _isWaiting = false; error = null; });
    try {
      final ticket = await context.session.api.activityTicket(booking);
      if (_isLatest(reading)) setState(() { _ticket = ticket; _isWaiting = false; error = null; });
    } on ApiFailure catch (failure) {
      if (!_isLatest(reading)) return;
      final isWaiting = failure.code == 'voucher_not_available';
      setState(() { _isWaiting = isWaiting; error = isWaiting ? null : failureText(context.texts, failure); });
    }
  }

  /// They come by email too, so a failure is not shown.
  Future<void> _readMessages(Booking booking, int reading) async {
    try {
      final messages = await context.session.api.organiserMessages(booking);
      if (_isLatest(reading)) setState(() => _messages = messages);
    } on ApiFailure {
      return;
    }
  }

  Widget _code(TicketCode code) {
    final label = code.label == null ? context.texts.ticketCode : ownDirection(context, code.label!);
    // A QR code holds little more than this.
    if (!code.isQr || code.code.length > 1000) return CopyLine(label, code.code);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      Text(label, style: context.font(16, color: Brand.muted)),
      // Scanners need the light edge.
      ColoredBox(
        color: Brand.white,
        child: Padding(padding: const EdgeInsets.all(12), child: Semantics(image: true, label: label, child: ExcludeSemantics(child: QrImageView(data: code.code, size: 200, padding: EdgeInsets.zero)))),
      ),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final ticket = _ticket;
    Widget list(String title, List<String> lines) => Folded(title, [for (final line in lines) Text(ownDirection(context, line))]);
    Widget panel(List<Widget> children) => Padding(
          padding: const EdgeInsets.only(top: 20),
          child: Panel(child: SizedBox(width: double.infinity, child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: children))),
        );
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (ticket != null || _isWaiting || error != null)
        panel([
          Heading(texts.yourTicket, style: context.type.titleLarge),
          if (_isWaiting) Text(texts.notGivenYet),
          if (error != null) ...[ErrorNote(error), OutlinedButton(onPressed: () => unawaited(_read()), child: Text(texts.retry))],
          if (ticket case ActivityTicket(:final reference, :final page, :final codes, :final meetingPoint, :final instructions, :final itemsToBring, :final notAllowed, :final phone, :final email)) ...[
            if (reference != null) SelectionArea(child: Fact(texts.bookingReference, [reference])),
            for (final code in codes) _code(code),
            if (page != null) OutlinedButton.icon(onPressed: () => context.session.openLink(page), icon: const Icon(Icons.open_in_new, size: 18), label: Text(texts.openTicket)),
            for (final (title, lines) in [
              (texts.meetingPoint, meetingPoint), (texts.instructions, instructions), (texts.whatToBring, itemsToBring), (texts.notAllowed, notAllowed),
            ])
              if (lines.isNotEmpty) list(title, lines),
            if (phone != null || email != null)
              FactGrid(minimumWidth: 220, [
                if (phone != null) Fact.link(texts.organiserPhone, phone, telephone(phone)),
                if (email != null) Fact.link(texts.organiserEmail, email, Uri(scheme: 'mailto', path: email)),
              ]),
          ],
        ]),
      if (_messages.isNotEmpty)
        panel([
          Heading(texts.organiserMessages, style: context.type.titleLarge),
          for (final (index, message) in _messages.indexed) ...[
            if (index > 0) const Divider(),
            Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
              Text([if (message.sender case final sender?) ownDirection(context, sender), dateText(context, message.receivedAt), clockText(context, message.receivedAt)].join(' · '),
                style: context.font(16, color: Brand.muted)),
              if (message.subject case final subject?) Text(ownDirection(context, subject), style: context.type.titleMedium),
              for (final paragraph in message.text) Text(ownDirection(context, paragraph)),
              if (message.hasFiles) OutlinedButton(onPressed: () => context.go('/help/new?booking=${widget.booking.id}'), child: Text(texts.askForFiles)),
            ]),
          ],
        ]),
    ]);
  }
}
