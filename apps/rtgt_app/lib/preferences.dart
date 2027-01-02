import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'flight_requests.dart';
import 'l10n/app_localizations.dart';
import 'stay_requests.dart';
import 'theme.dart';
import 'widgets.dart';

/// What a traveller likes on any trip. It fills in forms, and is never sent by itself.
class Preferences {
  const Preferences({required this.travellerId, this.seat, this.meal, this.room = const {}});
  Preferences.fromJson(Json json)
      : travellerId = json['travellerId'] as String, seat = json['seat'] as String?, meal = json['meal'] as String?, room = {...(json['room'] as List).cast<String>()};

  final String travellerId;

  /// Window or Aisle.
  final String? seat;
  final String? meal;

  /// Kinds of requests to a hotel.
  final Set<String> room;

  bool get isEmpty => seat == null && meal == null && room.isEmpty;
}

extension PreferencesApi on Api {
  List<Preferences> _read(Object? json) => [for (final saved in json as List) Preferences.fromJson(saved as Json)];
  Future<List<Preferences>> preferences() async => _read(await get('v1/preferences'));
  Future<List<Preferences>> savePreferences(Preferences own) async =>
      _read(await put('v1/travellers/${own.travellerId}/preferences', {'seat': own.seat, 'meal': own.meal, 'room': [...own.room]}));

  /// For filling in a form, which works without them.
  Future<Map<String, Preferences>> preferencesOrNone() async {
    try {
      return {for (final saved in await preferences()) saved.travellerId: saved};
    } on ApiFailure {
      return const {};
    }
  }
}

/// Nobody can have both in one room.
const _opposites = [('OneBed', 'SeparateBeds'), ('HighFloor', 'LowFloor')];
String? oppositeOf(String kind) => [
      for (final (one, other) in _opposites) if (kind == one) other else if (kind == other) one,
    ].firstOrNull;

typedef RoomWish = ({int room, String kind, bool isDisputed});

/// What can still be asked of the hotel from what its guests have saved. Where two in one room want the opposite, nobody has decided yet.
List<RoomWish> roomWishes(Booking booking, int rooms, Map<String, Preferences> saved, List<StayRequest> asked) {
  final wishes = <RoomWish>[];
  for (var room = 1; room <= rooms; room++) {
    final guests = [for (final id in booking.names.keys) if ((booking.rooms[id] ?? 1) == room) id];
    final wanted = {for (final id in guests) ...?saved[id]?.room};
    final before = {for (final request in asked) if (request.room == room && request.status != 'Declined') request.kind};
    final declined = {for (final request in asked) if (request.room == room && request.status == 'Declined') request.kind};
    for (final kind in wanted) {
      if (!before.contains(kind) && !declined.contains(kind) && !before.contains(oppositeOf(kind))) wishes.add((room: room, kind: kind, isDisputed: wanted.contains(oppositeOf(kind))));
    }
  }
  return wishes;
}

Map<String, String> _seats(Texts texts) => {'Window': texts.seatWindow, 'Aisle': texts.seatAisle};

/// On the card of a traveller.
class TravellerPreferences extends StatelessWidget {
  const TravellerPreferences({super.key, required this.traveller, required this.saved, required this.onChanged});

  final Traveller traveller;
  final Preferences? saved;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final own = saved;
    Future<void> edit() async {
      final api = context.session.api;
      if (await showAbout<bool>(context, (_) => _PreferencesDialog(api: api, traveller: traveller, saved: own)) ?? false) onChanged();
    }

    if (own == null) {
      return TextButton.icon(
        onPressed: edit, icon: const Icon(Icons.add, size: 20), label: Text(texts.addPreferences, semanticsLabel: '${texts.addPreferences}, ${traveller.name}'));
    }
    return SizedBox(
      width: double.infinity,
      child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, children: [
        MergeSemantics(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(texts.preferences),
            Text([?_seats(texts)[own.seat], ?mealNames(texts)[own.meal], for (final kind in own.room) requestText(texts, kind)].join(' · '), style: context.font(16, color: Brand.muted)),
          ]),
        ),
        TextButton(onPressed: edit, child: Text(texts.change, semanticsLabel: '${texts.change} ${texts.preferences}, ${traveller.name}')),
      ]),
    );
  }
}

class _PreferencesDialog extends StatefulWidget {
  const _PreferencesDialog({required this.api, required this.traveller, required this.saved});

  final Api api;
  final Traveller traveller;
  final Preferences? saved;

  @override
  State<_PreferencesDialog> createState() => _PreferencesDialogState();
}

class _PreferencesDialogState extends State<_PreferencesDialog> with Sending {
  static const _none = '';
  late String _seat = widget.saved?.seat ?? _none;
  late String _meal = widget.saved?.meal ?? _none;
  late final _room = {...?widget.saved?.room};

  Future<void> _save() async {
    final isSaved = await send(() => widget.api.savePreferences(Preferences(
        travellerId: widget.traveller.id, seat: _seat == _none ? null : _seat, meal: _meal == _none ? null : _meal, room: _room)));
    if (isSaved && mounted) Navigator.pop(context, true);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    Widget either(String label, String one, String other) => ChoiceField<String>(
          label: label, value: _room.contains(one) ? one : _room.contains(other) ? other : _none,
          options: {_none: texts.noPreference, one: requestText(texts, one), other: requestText(texts, other)},
          onChanged: (kind) => setState(() {
            _room.removeAll([one, other]);
            if (kind != _none) _room.add(kind);
          }));
    return Form(
      key: form,
      child: FormDialog(title: '${texts.preferences} · ${widget.traveller.name}', action: texts.save, onSend: _save, isBusy: isBusy, error: error, children: [
        ChoiceField<String>(label: texts.seat, value: _seat, options: {_none: texts.noPreference, ..._seats(texts)}, onChanged: (seat) => setState(() => _seat = seat)),
        ChoiceField<String>(label: texts.meal, value: _meal, options: {_none: texts.noPreference, ...mealNames(texts)}, onChanged: (meal) => setState(() => _meal = meal)),
        either(texts.beds, 'OneBed', 'SeparateBeds'),
        either(texts.floor, 'HighFloor', 'LowFloor'),
        TickRow(
          label: texts.quietRoom, value: _room.contains('QuietRoom'), onChanged: (value) => setState(() => value ? _room.add('QuietRoom') : _room.remove('QuietRoom'))),
      ]),
    );
  }
}

/// What the guests have saved, for the customer to check before the hotel is asked. Some may have been sent when it is closed after an error.
class RoomWishesDialog extends StatefulWidget {
  const RoomWishesDialog({super.key, required this.booking, required this.rooms, required this.wishes, required this.api});

  final Booking booking;
  final int rooms;
  final List<RoomWish> wishes;
  final Api api;

  @override
  State<RoomWishesDialog> createState() => _RoomWishesDialogState();
}

class _RoomWishesDialogState extends State<RoomWishesDialog> with Sending {
  late final _chosen = {for (final wish in widget.wishes) if (!wish.isDisputed) wish};
  final _sent = <RoomWish>{};

  Future<void> _save() async {
    final isSent = await send(() async {
      for (final wish in widget.wishes) {
        if (!_chosen.contains(wish) || _sent.contains(wish)) continue;
        await widget.api.askHotel(widget.booking, room: wish.room, kind: wish.kind);
        _sent.add(wish);
      }
    });
    if (isSent && mounted) Navigator.pop(context);
  }

  void _tick(RoomWish wish, bool value) => setState(() {
        if (!value) {
          _chosen.remove(wish);
          return;
        }
        _chosen.removeWhere((other) => other.room == wish.room && other.kind == oppositeOf(wish.kind));
        _chosen.add(wish);
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(title: texts.askHotel, action: texts.askHotel, onSend: _chosen.isEmpty ? null : _save, isBusy: isBusy, error: error, children: [
        for (final wish in widget.wishes)
          TickRow(
            label: [if (widget.rooms > 1) texts.roomNumber(wish.room), requestText(texts, wish.kind)].join(' · '), value: _chosen.contains(wish),
            isEnabled: !isBusy && !_sent.contains(wish), onChanged: (value) => _tick(wish, value)),
      ]),
    );
  }
}
