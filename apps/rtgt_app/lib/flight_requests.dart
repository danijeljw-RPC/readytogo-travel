import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'l10n/app_localizations.dart';
import 'preferences.dart';
import 'theme.dart';
import 'widgets.dart';

typedef RequestedFlight = ({String id, String number, String origin, String destination, DateTime date});
RequestedFlight _flight(dynamic json) => (
      id: (json as Json)['id'] as String, number: json['number'] as String, origin: json['origin'] as String, destination: json['destination'] as String,
      date: DateTime.parse(json['date'] as String),
    );

/// Something a traveller asks of the airline for one flight, and what it said.
class FlightRequest {
  FlightRequest.fromJson(Json json)
      : id = json['id'] as String, travellerId = json['travellerId'] as String, flight = _flight(json['flight']), kind = json['kind'] as String,
        meal = json['meal'] as String?, note = json['note'] as String?, status = json['status'] as String;

  final String id;
  final String travellerId;
  final RequestedFlight flight;
  final String kind;
  final String? meal;
  final String? note;
  final String status;
}

class FlightRequests {
  FlightRequests.fromJson(Json json)
      : flights = [for (final flight in json['flights'] as List) _flight(flight)], requests = [for (final request in json['requests'] as List) FlightRequest.fromJson(request as Json)];

  /// Those that something can be asked for.
  final List<RequestedFlight> flights;
  final List<FlightRequest> requests;
}

extension FlightRequestsApi on Api {
  String _at(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}/flight-requests';
  Future<FlightRequests> flightRequests(Booking booking) async => FlightRequests.fromJson(await get(_at(booking)) as Json);
  Future<FlightRequests> askAirline(Booking booking, {required String travellerId, required List<String> flights, required String kind, String? meal, String? note}) async =>
      FlightRequests.fromJson(await postOnce(
        _at(booking), {'travellerId': travellerId, 'flights': flights, 'kind': kind, 'meal': meal, 'note': note, 'hasConsent': true}) as Json);
  Future<FlightRequests> withdrawFlightRequest(Booking booking, String id) async => FlightRequests.fromJson(await delete('${_at(booking)}/$id') as Json);
}

Map<String, String> _kinds(Texts texts) => {
      'Wheelchair': texts.wheelchair, 'Mobility': texts.helpWalking, 'Vision': texts.helpVision, 'Hearing': texts.helpHearing, 'MedicalEquipment': texts.medicalEquipment,
      'Bassinet': texts.bassinet, 'Meal': texts.meal, 'Pet': texts.pet, 'SportsEquipment': texts.sportsEquipment, 'Other': texts.otherRequest,
    };
Map<String, String> mealNames(Texts texts) => {
      'Vegetarian': texts.mealVegetarian, 'Vegan': texts.mealVegan, 'Halal': texts.mealHalal, 'Kosher': texts.mealKosher, 'GlutenFree': texts.mealGlutenFree,
      'Diabetic': texts.mealDiabetic, 'LowLactose': texts.mealLowLactose, 'Child': texts.mealChild,
    };
String _flightText(BuildContext context, RequestedFlight flight) => '${flight.number} · ${flight.origin} – ${flight.destination} · ${dateText(context, flight.date)}';

/// What was asked of the airline, and a way to ask for more. Takes no room while there is neither.
class FlightRequestsView extends StatefulWidget {
  const FlightRequestsView(this.booking, {super.key});

  final Booking booking;

  @override
  State<FlightRequestsView> createState() => _FlightRequestsViewState();
}

class _FlightRequestsViewState extends State<FlightRequestsView> with Sending {
  FlightRequests? _all;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(FlightRequestsView old) {
    super.didUpdateWidget(old);
    if (old.booking.id != widget.booking.id || old.booking.state != widget.booking.state) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without these, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final all = await context.session.api.flightRequests(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _all = all);
    } on ApiFailure {
      return;
    }
  }

  Future<void> _ask() async {
    var saved = const <String, Preferences>{};
    await send(checksForm: false, () async => saved = await context.session.api.preferencesOrNone());
    if (!mounted) return;
    final all = await showAbout<FlightRequests>(context, (_) => _AskDialog(booking: widget.booking, all: _all!, saved: saved, api: context.session.api));
    if (all != null && mounted) setState(() => _all = all);
  }

  Future<void> _withdraw(FlightRequest request) => send(checksForm: false, () async {
        final all = await context.session.api.withdrawFlightRequest(widget.booking, request.id);
        if (mounted) setState(() => _all = all);
      });

  String _title(FlightRequest request) => [
        ?widget.booking.names[request.travellerId], _kinds(context.texts)[request.kind] ?? context.texts.otherRequest, ?mealNames(context.texts)[request.meal],
      ].join(' · ');

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final all = _all;
    if (all == null || (all.flights.isEmpty && all.requests.isEmpty)) return const SizedBox();
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.airlineRequests, style: context.type.titleLarge),
            for (final request in all.requests)
              Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 6, children: [
                MergeSemantics(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(_title(request), style: context.type.titleMedium),
                    Text(_flightText(context, request.flight)),
                    if (request.note case final note?) Text(ownDirection(context, note)),
                    Text(switch (request.status) {
                      'Confirmed' => texts.airlineConfirmed, 'Declined' => texts.airlineDeclined, _ => texts.requestRequested,
                    }, style: context.font(16, color: Brand.muted)),
                  ]),
                ),
                if (request.status != 'Declined')
                  OutlinedButton(
                    onPressed: isBusy ? null : () => _withdraw(request),
                    child: Text(texts.withdraw, semanticsLabel: '${texts.withdraw} ${_title(request)} ${_flightText(context, request.flight)}')),
              ]),
            if (error != null) ErrorNote(error),
            if (all.flights.isNotEmpty) OutlinedButton.icon(onPressed: isBusy ? null : _ask, icon: const Icon(Icons.add, size: 20), label: Text(texts.askAirline)),
          ]),
        ),
      ),
    );
  }
}

class _AskDialog extends StatefulWidget {
  const _AskDialog({required this.booking, required this.all, required this.saved, required this.api});

  final Booking booking;
  final FlightRequests all;
  final Map<String, Preferences> saved;
  final Api api;

  @override
  State<_AskDialog> createState() => _AskDialogState();
}

class _AskDialogState extends State<_AskDialog> with Sending {
  final _note = TextEditingController();
  late String? _traveller = widget.booking.names.length == 1 ? widget.booking.names.keys.single : null;
  late final _flights = {for (final flight in widget.all.flights) flight.id};
  String? _kind;
  String? _meal;
  bool _isMealChosen = false;
  bool _hasConsent = false;

  @override
  void initState() {
    super.initState();
    _suggest();
  }

  /// Starts with the meal that the traveller has saved, unless it was asked for already. The customer can still ask for anything else.
  void _suggest() {
    if (_isMealChosen) return;
    _meal = widget.saved[_traveller]?.meal;
    final isAsked = widget.all.requests.any((request) => request.travellerId == _traveller && request.kind == 'Meal');
    if (_meal != null && !isAsked) {
      _kind ??= 'Meal';
    }
  }

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    late FlightRequests all;
    final note = _note.text.trim();
    final isSent = await send(() async => all = await widget.api.askAirline(
        widget.booking, travellerId: _traveller!, flights: [for (final flight in widget.all.flights) if (_flights.contains(flight.id)) flight.id],
        kind: _kind!, meal: _kind == 'Meal' ? _meal : null, note: note.isEmpty ? null : note));
    if (isSent && mounted) Navigator.pop(context, all);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(
        title: texts.askAirline, action: texts.save, onSend: _hasConsent && _flights.isNotEmpty ? _save : null, isBusy: isBusy, error: error, children: [
          if (widget.booking.names.length > 1)
            ChoiceField<String>(label: texts.traveller, value: _traveller, options: widget.booking.names, onChanged: (id) => setState(() { _traveller = id; _suggest(); })),
          ChoiceField<String>(label: texts.requestKind, value: _kind, options: _kinds(texts), onChanged: (kind) => setState(() => _kind = kind)),
          if (_kind == 'Meal') ChoiceField<String>(label: texts.meal, value: _meal, options: mealNames(texts), onChanged: (meal) => setState(() { _meal = meal; _isMealChosen = true; })),
          if (widget.all.flights.length > 1)
            Column(children: [
              for (final flight in widget.all.flights)
                TickRow(
                  label: _flightText(context, flight), value: _flights.contains(flight.id),
                  onChanged: (value) => setState(() => value ? _flights.add(flight.id) : _flights.remove(flight.id))),
            ]),
          LabelledField(
            label: _kind == 'Other' ? texts.note : texts.optional(texts.note), controller: _note, maxLength: 300, isPrivate: true, validator: _kind == 'Other' ? notBlank : null),
          TickRow(label: texts.airlineConsent, value: _hasConsent, onChanged: (value) => setState(() => _hasConsent = value)),
        ]),
    );
  }
}
