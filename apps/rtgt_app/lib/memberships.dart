import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'l10n/app_localizations.dart';
import 'theme.dart';
import 'widgets.dart';

/// A loyalty programme. One that the customer entered by name has no key.
class Programme {
  const Programme({required this.key, required this.kind, required this.name});
  Programme.fromJson(Json json) : key = json['key'] as String?, kind = json['kind'] as String, name = json['name'] as String;

  final String? key;
  final String kind;
  final String name;

  Json get asEntered => key == null ? {'name': name, 'kind': kind} : {'programmeKey': key};
}

/// What a traveller has saved.
class Membership {
  Membership.fromJson(Json json)
      : id = json['id'] as String, travellerId = json['travellerId'] as String, programme = Programme.fromJson(json['programme'] as Json),
        isRetired = json['isRetired'] as bool, number = json['number'] as String;

  final String id;
  final String travellerId;
  final Programme programme;
  final bool isRetired;
  final String number;
}

typedef ChosenMembership = ({Programme programme, String number});
typedef BookedMembership = ({String travellerId, Programme programme, String number, String outcome});

extension MembershipsApi on Api {
  static List<Membership> _all(dynamic json) => [for (final membership in json as List) Membership.fromJson(membership as Json)];

  Future<List<Programme>> programmes(String query, {String? kind}) async => [
        for (final programme in await get(Uri(path: 'v1/loyalty-programmes', queryParameters: {'query': query, 'kind': ?kind}).toString()) as List)
          Programme.fromJson(programme as Json),
      ];
  Future<List<Membership>> memberships() async => _all(await get('v1/memberships'));
  Future<List<Membership>> addMembership(String travellerId, ChosenMembership entered) async =>
      _all(await post('v1/travellers/$travellerId/memberships', {...entered.programme.asEntered, 'number': entered.number}));
  Future<List<Membership>> changeMembership(String id, String number) async => _all(await put('v1/memberships/$id', {'number': number}));
  Future<List<Membership>> removeMembership(String id) async => _all(await delete('v1/memberships/$id'));
  Future<List<BookedMembership>> bookedMemberships(Booking booking) async => [
        for (final chosen in await get('v1/checkouts/${booking.id}/components/${booking.componentId}/memberships') as List)
          (
            travellerId: (chosen as Json)['travellerId'] as String, programme: Programme.fromJson(chosen['programme'] as Json),
            number: chosen['number'] as String, outcome: chosen['outcome'] as String,
          ),
      ];
}

Map<String, String> _kinds(Texts texts) => {
      'Airline': texts.airline, 'Hotel': texts.programmeHotel, 'CarRental': texts.programmeCar, 'Lounge': texts.programmeLounge,
      'Cruise': texts.programmeCruise, 'Rail': texts.programmeRail, 'Other': texts.programmeOther,
    };

/// A traveller's own list, on their card.
class TravellerMemberships extends StatelessWidget {
  const TravellerMemberships({super.key, required this.traveller, required this.all, required this.onChanged});

  final Traveller traveller;
  final List<Membership> all;
  final ValueChanged<List<Membership>> onChanged;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final api = context.session.api;
    Future<void> edit([Membership? current]) async {
      final done = await showAbout<_Entered>(context, (_) => _MembershipDialog(api: api, traveller: traveller, current: current));
      if (done?.saved case final saved?) onChanged(saved);
    }

    Future<void> remove(Membership membership) async {
      if (!await confirm(context, title: texts.removeTraveller(membership.programme.name), action: texts.remove)) return;
      try {
        onChanged(await api.removeMembership(membership.id));
      } on ApiFailure catch (failure) {
        if (context.mounted) context.say(failureText(texts, failure));
      }
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      for (final membership in all.where((membership) => membership.travellerId == traveller.id))
        SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, children: [
            MergeSemantics(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(ownDirection(context, membership.programme.name)),
                Text(membership.number, textDirection: TextDirection.ltr, style: context.font(16, color: Brand.muted)),
              ]),
            ),
            Wrap(children: [
              TextButton(onPressed: () => edit(membership), child: Text(texts.change, semanticsLabel: '${texts.change} ${membership.programme.name}, ${traveller.name}')),
              TextButton(onPressed: () => remove(membership), child: Text(texts.remove, semanticsLabel: '${texts.remove} ${membership.programme.name}, ${traveller.name}')),
            ]),
          ]),
        ),
      TextButton.icon(
        onPressed: edit, icon: const Icon(Icons.add, size: 20),
        label: Text(texts.addProgramme, semanticsLabel: '${texts.addProgramme}, ${traveller.name}')),
    ]);
  }
}

typedef _Entered = ({ChosenMembership? chosen, List<Membership>? saved});

/// Asks for a programme and a number, or for another number of one that is saved. With [kind] it is for one booking, and saving is up to the customer.
class _MembershipDialog extends StatefulWidget {
  const _MembershipDialog({required this.api, required this.traveller, this.current, this.kind});

  final Api api;
  final Traveller traveller;
  final Membership? current;
  final String? kind;

  @override
  State<_MembershipDialog> createState() => _MembershipDialogState();
}

class _MembershipDialogState extends State<_MembershipDialog> with Sending {
  late final _number = TextEditingController(text: widget.current?.number);
  Programme? _listed;
  String _name = '';
  String? _kind;
  bool _isSaved = false;

  @override
  void dispose() {
    _number.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final _MembershipDialog(:api, :traveller, :current, :kind) = widget;
    late _Entered done;
    final isDone = await send(() async {
      final number = _number.text.trim();
      if (current != null) {
        done = (chosen: null, saved: await api.changeMembership(current.id, number));
        return;
      }
      final entered = (programme: _listed ?? Programme(key: null, kind: kind ?? _kind!, name: _name.trim()), number: number);
      done = (chosen: entered, saved: kind == null || _isSaved ? await api.addMembership(traveller.id, entered) : null);
    });
    if (isDone && mounted) Navigator.pop(context, done);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final _MembershipDialog(:api, :traveller, :current, :kind) = widget;
    return Form(
      key: form,
      child: FormDialog(
        title: current?.programme.name ?? texts.addProgramme, action: kind == null ? texts.save : texts.choose, onSend: _save, isBusy: isBusy, error: error, children: [
          if (current == null) ...[
            SuggestField<Programme>(
              label: texts.programme, acceptsText: true, show: (programme) => programme.name, detail: (programme) => _kinds(texts)[programme.kind] ?? texts.programmeOther,
              search: (text) => api.programmes(text, kind: kind), onChanged: (programme, text) => setState(() { _listed = programme; _name = text; })),
            // Only the customer knows it for one that is not listed.
            if (kind == null && _listed == null && _name.trim().isNotEmpty)
              ChoiceField<String>(label: texts.programmeType, value: _kind, options: _kinds(texts), onChanged: (kind) => setState(() => _kind = kind)),
          ],
          LabelledField(
            label: texts.membershipNumber, controller: _number, maxLength: 40, isPrivate: true, textDirection: TextDirection.ltr,
            validator: (value) => notBlank(value) ?? (RegExp(r'^[A-Za-z0-9][A-Za-z0-9 -]*[A-Za-z0-9]$').hasMatch(value.trim()) ? null : texts.errorMembership)),
          if (kind != null) TickRow(label: texts.saveFor(traveller.name), value: _isSaved, onChanged: (value) => setState(() => _isSaved = value)),
        ]),
    );
  }
}

/// Lets the customer choose a programme for everybody on one booking, or none.
class MembershipChoices extends StatefulWidget {
  const MembershipChoices({super.key, required this.travellers, required this.kind, required this.chosen, required this.isBusy, required this.onChanged});

  final List<Traveller> travellers;
  final String kind;
  final Map<String, ChosenMembership> chosen;
  final bool isBusy;
  final void Function(String travellerId, ChosenMembership? chosen) onChanged;

  @override
  State<MembershipChoices> createState() => _MembershipChoicesState();
}

class _MembershipChoicesState extends State<MembershipChoices> {
  static const _none = '', _other = '+', _entered = '=';
  List<Membership>? _saved;

  /// Draws a list again that was closed without a choice, as it was.
  int _tries = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// A number can still be entered without what is saved, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    List<Membership> saved = const [];
    try {
      saved = await context.session.api.memberships();
    } on ApiFailure {
      // None are offered.
    }
    if (mounted) setState(() => _saved = saved);
  }

  Iterable<Membership> _of(Traveller traveller) =>
      (_saved ?? const []).where((membership) => membership.travellerId == traveller.id && membership.programme.kind == widget.kind && !membership.isRetired);

  Future<void> _choose(Traveller traveller, String option) async {
    if (option == _entered) return;
    if (option != _other) {
      final saved = _of(traveller).where((membership) => membership.id == option).firstOrNull;
      return widget.onChanged(traveller.id, saved == null ? null : (programme: saved.programme, number: saved.number));
    }
    final done = await showAbout<_Entered>(context, (_) => _MembershipDialog(api: context.session.api, traveller: traveller, kind: widget.kind));
    if (!mounted) return;
    setState(() { _tries++; _saved = done?.saved ?? _saved; });
    if (done?.chosen case final chosen?) widget.onChanged(traveller.id, chosen);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    if (_saved == null) return const SizedBox();
    String text(Programme programme, String number) => '${ownDirection(context, programme.name)} · \u2066$number\u2069';
    // Hotels are not told a number, so it is only asked for where there is one already.
    final shown = [for (final traveller in widget.travellers) if (widget.kind != 'Hotel' || _of(traveller).isNotEmpty || widget.chosen[traveller.id] != null) traveller];
    if (shown.isEmpty) return const SizedBox();
    return Padding(
      padding: const EdgeInsets.only(top: 16, bottom: 20),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
        Heading(texts.loyaltyProgrammes, style: context.type.headlineSmall),
        for (final traveller in shown)
          () {
            final chosen = widget.chosen[traveller.id];
            final saved = _of(traveller);
            final same = saved.where((membership) => chosen != null && membership.number == chosen.number && membership.programme.key == chosen.programme.key && membership.programme.name == chosen.programme.name).firstOrNull;
            final value = chosen == null ? _none : same?.id ?? _entered;
            return ChoiceField<String>(
              key: ValueKey((traveller.id, value, _tries, saved.length)), label: traveller.name, value: value, isEnabled: !widget.isBusy,
              options: {
                _none: texts.noAddOn, for (final membership in saved) membership.id: text(membership.programme, membership.number),
                if (value == _entered) _entered: text(chosen!.programme, chosen.number), _other: texts.anotherProgramme,
              },
              onChanged: (option) => unawaited(_choose(traveller, option)));
          }(),
      ]),
    );
  }
}

/// What a booking was made with. Takes no room without any.
class BookedMembershipsView extends StatefulWidget {
  const BookedMembershipsView(this.booking, {super.key});

  final Booking booking;

  @override
  State<BookedMembershipsView> createState() => _BookedMembershipsViewState();
}

class _BookedMembershipsViewState extends State<BookedMembershipsView> {
  List<BookedMembership> _all = const [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(BookedMembershipsView old) {
    super.didUpdateWidget(old);
    if (old.booking.id != widget.booking.id || old.booking.state != widget.booking.state) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without these, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final all = await context.session.api.bookedMemberships(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _all = all);
    } on ApiFailure {
      return;
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    if (_all.isEmpty) return const SizedBox();
    final isFlight = widget.booking.isFlight;
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.loyaltyProgrammes, style: context.type.titleLarge),
            for (final (:travellerId, :programme, :number, :outcome) in _all)
              MergeSemantics(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  if (widget.booking.names[travellerId] case final name?) Text(name, style: context.type.titleMedium),
                  Text('${ownDirection(context, programme.name)} · \u2066$number\u2069'),
                  Text(switch (outcome) {
                    'Submitted' => isFlight ? texts.sentToAirline : texts.sentToHotel,
                    'Rejected' => isFlight ? texts.airlineRefusedNumber : texts.hotelRefusedNumber,
                    'Unknown' => texts.numberUnknown,
                    _ => isFlight ? texts.notSentToAirline : texts.notSentToHotel,
                  }, style: context.font(16, color: Brand.muted)),
                ]),
              ),
          ]),
        ),
      ),
    );
  }
}
