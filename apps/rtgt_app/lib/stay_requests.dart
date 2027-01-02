import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'l10n/app_localizations.dart';
import 'preferences.dart';
import 'theme.dart';
import 'widgets.dart';

/// Something a guest asks of a hotel, and what the hotel said.
class StayRequest {
  StayRequest.fromJson(Json json)
      : id = json['id'] as String, room = json['roomNumber'] as int, kind = json['kind'] as String, arrival = json['arrivalTime'] as String?, note = json['note'] as String?,
        status = json['status'] as String, canWithdraw = json['canWithdraw'] as bool,
        charge = json['charge'] == null ? null : Money((json['charge'] as Json)['currency'] as String, ((json['charge'] as Json)['amount'] as num).toDouble());

  final String id;
  final int room;
  final String kind;

  /// Such as 22:30.
  final String? arrival;
  final String? note;
  final String status;
  final bool canWithdraw;

  /// What the hotel collects for it, on top of the price of the booking.
  final Money? charge;
}

class StayRequests {
  StayRequests.fromJson(Json json)
      : canAsk = json['canAsk'] as bool, rooms = json['roomCount'] as int, requests = [for (final request in json['requests'] as List) StayRequest.fromJson(request as Json)];

  final bool canAsk;
  final int rooms;
  final List<StayRequest> requests;
}

extension StayRequestsApi on Api {
  String _at(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}/requests';
  Future<StayRequests> stayRequests(Booking booking) async => StayRequests.fromJson(await get(_at(booking)) as Json);
  Future<StayRequests> askHotel(Booking booking, {required int room, required String kind, String? arrival, String? note}) async =>
      StayRequests.fromJson(await postOnce(_at(booking), {'roomNumber': room, 'kind': kind, 'arrivalTime': arrival, 'note': note}) as Json);
  Future<StayRequests> withdrawRequest(Booking booking, String id) async => StayRequests.fromJson(await delete('${_at(booking)}/$id') as Json);
}

const _kinds = ['QuietRoom', 'OneBed', 'SeparateBeds', 'HighFloor', 'LowFloor', 'ConnectingRoom', 'AccessibleRoom', 'Cot', 'ExtraBed', 'ArrivalTime', 'Parking', 'Other'];

String requestText(Texts texts, String kind) => switch (kind) {
      'QuietRoom' => texts.quietRoom, 'OneBed' => texts.oneLargeBed, 'SeparateBeds' => texts.separateBeds, 'HighFloor' => texts.highFloor, 'LowFloor' => texts.lowFloor, 'ConnectingRoom' => texts.connectingRooms, 'AccessibleRoom' => texts.accessibleRoom, 'Cot' => texts.cot,
      'ExtraBed' => texts.extraBed, 'ArrivalTime' => texts.arrivalTime, 'Parking' => texts.parking, _ => texts.otherRequest,
    };

/// What was asked of the hotel, and a way to ask for more. Takes no room while there is neither.
class StayRequestsView extends StatefulWidget {
  const StayRequestsView(this.booking, {super.key});

  final Booking booking;

  @override
  State<StayRequestsView> createState() => _StayRequestsViewState();
}

class _StayRequestsViewState extends State<StayRequestsView> with Sending {
  StayRequests? _all;
  Map<String, Preferences> _saved = const {};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(StayRequestsView old) {
    super.didUpdateWidget(old);
    if (old.booking.id != widget.booking.id || old.booking.state != widget.booking.state) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without these, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final api = context.session.api;
      final all = await api.stayRequests(booking);
      final saved = all.canAsk ? await api.preferencesOrNone() : const <String, Preferences>{};
      if (mounted && booking.id == widget.booking.id) setState(() { _all = all; _saved = saved; });
    } on ApiFailure {
      return;
    }
  }

  Future<void> _ask() async {
    final all = await showAbout<StayRequests>(context, (_) => _AskDialog(booking: widget.booking, rooms: _all!.rooms, api: context.session.api));
    if (all != null && mounted) setState(() => _all = all);
  }

  Future<void> _useSaved(List<RoomWish> wishes) async {
    await showAbout<void>(context, (_) => RoomWishesDialog(booking: widget.booking, rooms: _all!.rooms, wishes: wishes, api: context.session.api));
    await _read();
  }

  Future<void> _withdraw(StayRequest request) => send(checksForm: false, () async {
        final all = await context.session.api.withdrawRequest(widget.booking, request.id);
        if (mounted) setState(() => _all = all);
      });

  String _title(StayRequest request) => [
        if (_all!.rooms > 1) context.texts.roomNumber(request.room),
        requestText(context.texts, request.kind), if (request.arrival case final time?) _timeText(context, time),
      ].join(' · ');

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final all = _all;
    if (all == null || (!all.canAsk && all.requests.isEmpty)) return const SizedBox();
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.hotelRequests, style: context.type.titleLarge),
            for (final request in all.requests)
              Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 6, children: [
                MergeSemantics(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(_title(request), style: context.type.titleMedium),
                    if (request.note case final note?) Text(ownDirection(context, note)),
                    if (!request.canWithdraw)
                      Text(switch (request.status) {
                        'Accepted' => texts.requestAccepted, 'Declined' => texts.requestDeclined, 'AwaitingQuote' => texts.requestAwaitingPrice, _ => texts.requestRequested,
                      }, style: context.font(16, color: Brand.muted)),
                    if (request.charge case final charge?) Text('${texts.paidAtProperty}: ${moneyText(context, charge)}', style: context.font(16, color: Brand.muted)),
                  ]),
                ),
                if (request.canWithdraw)
                  OutlinedButton(
                    onPressed: isBusy ? null : () => _withdraw(request), child: Text(texts.remove, semanticsLabel: '${texts.remove} ${_title(request)}')),
              ]),
            if (error != null) ErrorNote(error),
            if (all.canAsk)
              Wrap(spacing: 12, runSpacing: 12, children: [
                if (roomWishes(widget.booking, all.rooms, _saved, all.requests) case final wishes when wishes.isNotEmpty)
                  OutlinedButton(onPressed: isBusy ? null : () => _useSaved(wishes), child: Text(texts.usePreferences)),
                OutlinedButton.icon(onPressed: isBusy ? null : _ask, icon: const Icon(Icons.add, size: 20), label: Text(texts.askHotel)),
              ]),
          ]),
        ),
      ),
    );
  }
}

TimeOfDay _timeOf(String text) => TimeOfDay(hour: int.parse(text.substring(0, 2)), minute: int.parse(text.substring(3)));
String _timeText(BuildContext context, String text) =>
    MaterialLocalizations.of(context).formatTimeOfDay(_timeOf(text), alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context));

class _AskDialog extends StatefulWidget {
  const _AskDialog({required this.booking, required this.rooms, required this.api});

  final Booking booking;
  final int rooms;
  final Api api;

  @override
  State<_AskDialog> createState() => _AskDialogState();
}

class _AskDialogState extends State<_AskDialog> with Sending {
  final _note = TextEditingController();
  late int? _room = widget.rooms == 1 ? 1 : null;
  String? _kind;
  String? _arrival;

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    late StayRequests all;
    final note = _note.text.trim();
    final isSent = await send(() async => all = await widget.api.askHotel(
        widget.booking, room: _room!, kind: _kind!, arrival: _kind == 'ArrivalTime' ? _arrival : null, note: note.isEmpty ? null : note));
    if (isSent && mounted) Navigator.pop(context, all);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(title: texts.askHotel, action: texts.save, onSend: _save, isBusy: isBusy, error: error, children: [
        if (widget.rooms > 1)
          ChoiceField<int>(
            label: texts.room, value: _room, options: {for (var room = 1; room <= widget.rooms; room++) room: texts.roomNumber(room)}, onChanged: (room) => setState(() => _room = room)),
        ChoiceField<String>(
          label: texts.requestKind, value: _kind, options: {for (final kind in _kinds) kind: requestText(texts, kind)}, onChanged: (kind) => setState(() => _kind = kind)),
        if (_kind == 'ArrivalTime')
          PickField<String>(
            label: texts.arrivalTime, empty: texts.chooseTime, value: _arrival, error: texts.errorRequired, show: (time) => _timeText(context, time),
            onPicked: (time) => setState(() => _arrival = time),
            pick: () async {
              final time = await showTimePicker(
                context: context, initialTime: _arrival == null ? const TimeOfDay(hour: 15, minute: 0) : _timeOf(_arrival!), initialEntryMode: TimePickerEntryMode.input);
              return time == null ? null : '${'${time.hour}'.padLeft(2, '0')}:${'${time.minute}'.padLeft(2, '0')}';
            }),
        LabelledField(
          label: _kind == 'Other' ? texts.note : texts.optional(texts.note), controller: _note, maxLength: 300, isPrivate: true,
          validator: _kind == 'Other' ? notBlank : null),
      ]),
    );
  }
}
