import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../activities.dart';
import '../api.dart';
import '../booking.dart';
import '../extras.dart';
import '../fields.dart';
import '../flight_view.dart';
import '../hotel_addons.dart';
import '../memberships.dart';
import '../rewards.dart';
import '../stay_requests.dart';
import '../theme.dart';
import '../widgets.dart';
import 'bookings.dart';
import 'travellers.dart';

/// Who is going, then the final price and conditions, then the payment page.
class CheckoutPage extends StatelessWidget {
  const CheckoutPage({super.key, required this.tripId, required this.choice});

  final String tripId;
  final Choice choice;

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    return Loaded(
      load: () async => (await session.api.travellers(), choice.isFlight ? await session.api.countries(session.language.code) : const <Country>[]),
      builder: (context, found, reload) => _Checkout(tripId: tripId, choice: choice, travellers: found.$1, countries: found.$2, reload: reload),
    );
  }
}

/// What an airline needs to know. It goes to the airline for this booking and is not kept in the account.
class _Passenger {
  /// On the day of an activity, where its tickets go by age.
  int? age;
  DateTime? born;
  String? gender;
  Country? nationality;

  /// Null unless one is being entered. It goes with this payment only and is never saved.
  _Document? document;
}

class _Document {
  String? _type;
  final number = TextEditingController();
  Country? country;
  DateTime? expires;

  /// The type that was chosen, or the first while the airline takes that one.
  String typeOf(List<String> taken) => taken.contains(_type) ? _type! : taken.first;
}

class _Checkout extends StatefulWidget {
  const _Checkout({required this.tripId, required this.choice, required this.travellers, required this.countries, required this.reload});

  final String tripId;
  final Choice choice;
  final List<Traveller> travellers;
  final List<Country> countries;
  final Future<void> Function() reload;

  @override
  State<_Checkout> createState() => _CheckoutState();
}

class _CheckoutState extends State<_Checkout> with Sending, FollowsLanguage {
  final _given = TextEditingController();
  final _family = TextEditingController();
  final _email = TextEditingController();
  final _dialCode = TextEditingController();
  final _phone = TextEditingController();
  final _coupon = TextEditingController();

  /// Apply or Remove, whichever is shown.
  final _couponButton = FocusNode();
  bool _isFilled = false;

  /// Shows every contact field, not only the missing ones.
  bool _isChangingContact = false;
  bool _savesContact = false;
  final _going = <String, _Passenger>{};

  /// Which room of a stay each of them is in, counted from 1.
  final _rooms = <String, int>{};

  /// The adult chosen as the lead guest of a room. Without a choice it is the first.
  final _leads = <int, String>{};
  /// For the organiser of an activity. They go with the payment request.
  final _answers = OrganiserAnswers();
  Booking? _booking;
  bool _isAccepted = false;
  bool _isChanged = false;

  /// The coupon stopped working after it was applied.
  bool _isCouponLost = false;

  /// Another number of points is used than before, or none.
  bool _arePointsChanged = false;

  /// What went wrong was about the coupon or the points, not the payment.
  bool _isDiscountError = false;

  /// What the member can use. Null when that is nothing, or not known yet.
  UsablePoints? _usable;

  /// Counts the questions about [_usable], because only the newest answer matters.
  int _asked = 0;
  Timer? _askAgain;

  /// Use points or Remove, whichever is shown.
  final _pointsButton = FocusNode();

  /// Where the focus goes when the button that had it is gone.
  final _errorFocus = FocusNode();
  final _totalFocus = FocusNode();

  /// The number that was entered last, while it is not used.
  int? _entered;

  /// The number that was sent for which price, until the API has decided. It is sent again with the same key.
  ({String bookingId, int number, int? points})? _sent;
  String _key = '';

  /// What can be added to the flight, while the customer chooses. They are asked once before they pay.
  OfferedExtras? _extras;
  bool _hasExtras = false;

  /// What can be added to a stay at the price that is shown. Null while nobody knows.
  OfferedAddOns? _addOns;
  bool _areAddOnsLost = false;
  final _esimFocus = FocusNode();
  final _rideFocus = FocusNode();
  Uri? _page;

  /// The API has the customer's yes to this price.
  bool _isPriceSettled = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_isFilled) return;
    _isFilled = true;
    final session = context.session;
    final Contact(:givenName, :familyName, :dialCode, :phone, :hasPhone) = session.contact;
    _email.text = session.email;
    _given.text = givenName;
    _family.text = familyName;
    _dialCode.text = dialCode.isEmpty ? '61' : dialCode;
    _phone.text = phone;
    _isChangingContact = !session.contact.hasName && !hasPhone;
  }

  @override
  void dispose() {
    for (final passenger in _going.values) {
      passenger.document?.number.dispose();
    }
    for (final field in [_given, _family, _email, _dialCode, _phone, _coupon]) {
      field.dispose();
    }
    _answers.dispose();
    _couponButton.dispose();
    _pointsButton.dispose();
    _esimFocus.dispose();
    _rideFocus.dispose();
    _errorFocus.dispose();
    _totalFocus.dispose();
    _askAgain?.cancel();
    super.dispose();
  }

  /// For this booking alone, by the travellers' IDs.
  final _memberships = <String, ChosenMembership>{};
  final _decided = <String>{};
  final _toAirline = <String>{};

  /// Counts these questions, because an earlier answer may be in another language.
  int _readings = 0;

  /// An answer to what was sent before another language was chosen is in the earlier one.
  @override
  Future<bool> send(Future<void> Function() work, {bool checksForm = true}) async {
    final session = context.session;
    final language = session.language;
    final isDone = await super.send(work, checksForm: checksForm);
    if (mounted && session.language != language) readAgain();
    return isDone;
  }

  /// The same price in other words stays accepted.
  @override
  void readAgain() => unawaited(_readBooking());

  Future<void> _readBooking() async {
    final shown = _booking;
    if (shown == null) return;
    final reading = ++_readings;
    final Booking latest;
    try {
      latest = await context.session.api.booking(shown.id);
    } on ApiFailure {
      return;
    }
    // What changed it meanwhile reads it again if it has to.
    if (!mounted || reading != _readings || !identical(shown, _booking)) return;
    if (latest.number == shown.number) return setState(() => _take(latest));
    // What is being sent finds out by itself.
    if (isBusy) return;
    _showChanged(latest);
    unawaited(_findPoints());
    unawaited(_findAddOns());
  }

  Future<void> _review() async {
    final Choice(:people, :isStay, :rooms) = widget.choice;
    final chosen = widget.travellers.where((traveller) => _going.containsKey(traveller.id));
    final fits = !isStay ? chosen.length == people : rooms.indexed.every((room) {
      final adults = _adultsIn(room.$1 + 1).length;
      return adults > 0 && adults <= room.$2.adults && chosen.where((traveller) => traveller.isMinor && _rooms[traveller.id] == room.$1 + 1).length <= room.$2.children;
    });
    if (!fits) return setState(() => error = rooms.length > 1 ? context.texts.errorRooms : context.texts.errorParty);
    final session = context.session;
    await send(() async {
      if (_savesContact) {
        await session.saveContact(_contact);
        _savesContact = _isChangingContact = false;
      }
      final booking = await session.api.startBooking(widget.tripId, widget.choice.offerId, [
        for (final MapEntry(key: id, value: _Passenger(:age)) in _going.entries)
          {'travellerId': id, 'ageAtTravel': ?age, if (_rooms[id] case final room?) ...{'roomNumber': room, 'isLead': _leadOf(room)?.id == id}},
      ], replaces: widget.choice.replaces);
      if (!mounted) return;
      setState(() {
        _booking = booking;
        _isAccepted = _isCouponLost = _arePointsChanged = _isPriceSettled = false;
        // The supplier was asked again, and it is no longer what the results showed.
        _isChanged = booking.number > 1;
        _usable = _entered = null;
        _addOns = null;
        _hasExtras = _areAddOnsLost = false;
      });
      unawaited(_findPoints());
      unawaited(_findAddOns());
    });
  }

  /// In the order in which they are listed.
  Iterable<Traveller> _adultsIn(int room) => widget.travellers.where((traveller) => _rooms[traveller.id] == room && !traveller.isMinor);
  Traveller? _leadOf(int room) => _adultsIn(room).where((traveller) => traveller.id == _leads[room]).firstOrNull ?? _adultsIn(room).firstOrNull;

  void _choose(Traveller traveller, bool isGoing, {int? room}) => setState(() {
        if (!isGoing) {
          _going.remove(traveller.id);
          _memberships.remove(traveller.id);
          _decided.remove(traveller.id);
          _toAirline.remove(traveller.id);
          _rooms.remove(traveller.id);
          _leads.removeWhere((_, id) => id == traveller.id);
          return;
        }
        _going[traveller.id] = _Passenger();
        if (room != null) _rooms[traveller.id] = room;
        if (_given.text.isEmpty && _family.text.isEmpty && !traveller.isMinor) {
          _given.text = traveller.givenName;
          _family.text = traveller.familyName;
        }
      });

  /// Who is in a room, leaving out those who are in another one.
  List<Widget> _roomForm(BuildContext context, int room, RoomFor priced) {
    final texts = context.texts;
    final adults = _adultsIn(room);
    final isOnly = widget.choice.rooms.length == 1;
    return [
      if (!isOnly) ...[
        const SizedBox(height: 14), Heading(texts.roomNumber(room), style: context.type.titleLarge),
        Text([texts.adultCount(priced.adults), if (priced.children > 0) texts.childCount(priced.children)].join(', '), style: context.font(17, color: Brand.muted)),
      ],
      for (final traveller in widget.travellers) if ((_rooms[traveller.id] ?? room) == room)
        TickRow(key: ValueKey((room, traveller.id)), label: traveller.name, value: _rooms[traveller.id] == room, onChanged: (value) => _choose(traveller, value, room: room)),
      if (adults.length > 1)
        Padding(
          padding: const EdgeInsets.only(top: 6, bottom: 12),
          child: ChoiceField<String>(
            key: ValueKey((room, [for (final adult in adults) adult.id].join(' '))), label: texts.leadGuest, value: _leadOf(room)!.id,
            options: {for (final adult in adults) adult.id: adult.name}, onChanged: (id) => setState(() => _leads[room] = id))),
    ];
  }

  Contact get _contact => Contact.typed(givenName: _given.text, familyName: _family.text, dialCode: _dialCode.text, phone: _phone.text);

  Map<String, Object?> get _details => {
        'contact': {..._contact.toJson(), 'email': _email.text.trim()},
        if (widget.choice.isFlight)
          'passengers': [
            for (final MapEntry(:key, :value) in _going.entries)
              {
                'travellerId': key, 'dateOfBirth': dayOf(value.born!), 'gender': value.gender, 'nationality': value.nationality!.code,
                if (value.document case final document? when _booking?.documents != null)
                  'document': {
                    'type': document.typeOf(_booking!.documents!.types), 'number': document.number.text.trim(),
                    'issuingCountry': document.country!.code, 'expiresOn': dayOf(document.expires!),
                  },
              },
          ],
        if (_booking case Booking(:final questions) when questions.isNotEmpty) 'answers': _answers.toJson(questions, _going.keys),
        if (_memberships.isNotEmpty)
          'memberships': [
            for (final MapEntry(:key, :value) in _memberships.entries) {'travellerId': key, ...value.programme.asEntered, 'number': value.number, 'mayBeSent': _toAirline.contains(key)},
          ],
        'returnTo': 'app',
      };

  Future<void> _pay() async {
    // A code that was only typed is applied first, if its box is still there.
    if (_booking!.couponCode == null && _booking!.points == null && _coupon.text.trim().isNotEmpty) return _applyCoupon();
    await send(() async {
      final session = context.session;
      _isDiscountError = false;
      try {
        if (!_isPriceSettled) await session.api.acceptPrice(_booking!);
        _isPriceSettled = true;
        final (:page, :booking) = await session.api.paymentPage(_booking!.id, _details);
        // Another window accepted another price meanwhile, so this one has to be seen first.
        if (booking.number != _booking!.number) {
          if (mounted) context.go('/bookings/${booking.id}');
          return;
        }
        _page = page;
        if (!_hasExtras && booking.isFlight && await _offerExtras()) return;
        await session.openPage(page);
      } on ApiFailure catch (failure) {
        final latest = failure.booking;
        if (latest == null || !mounted) rethrow;
        if (_isElsewhere(latest)) return;
        if (latest.number != _booking!.number) {
          _showChanged(latest, isCouponDropped: failure.code == 'price_acceptance_required');
          unawaited(_findPoints());
          unawaited(_findAddOns());
          return;
        }
        // What the airline asks of passengers can be new without another price.
        setState(() {
          _take(latest);
          if (_needsAcceptance.contains(failure.code)) _isAccepted = _isPriceSettled = false;
        });
        rethrow;
      }
    });
  }

  /// Shows what can be added, and tells whether there is anything. The flight can be paid for without it, so a failure is not shown.
  Future<bool> _offerExtras() async {
    final OfferedExtras offered;
    try {
      offered = await context.session.api.offeredExtras(_booking!.id);
    } on ApiFailure {
      return false;
    }
    if (!mounted || !offered.hasChoice) return false;
    setState(() { _extras = offered; _hasExtras = true; });
    return true;
  }

  Future<void> _changeExtras() => send(() async {
        _isDiscountError = false;
        if (!await _offerExtras()) throw const ApiFailure(409, 'flight_services_unavailable');
      }, checksForm: false);

  /// Goes on with what was chosen. Another choice is another price, to be accepted first.
  Future<void> _takeExtras(List<ChosenExtra> chosen, bool isSame) => send(() async {
        final session = context.session;
        final shown = _booking!;
        if (isSame && _isPriceSettled) return session.openPage(_page!);
        if (isSame) return setState(() => _extras = null);
        final Booking latest;
        try {
          latest = await session.api.changeExtras(shown, chosen);
        } on ApiFailure catch (failure) {
          if (!mounted) return;
          final refused = failure.booking;
          if (refused != null && refused.number != shown.number) {
            _extras = null;
            return _showChanged(refused);
          }
          // What is offered may have changed, and with it the choice.
          if (failure.code == 'flight_services_unavailable') await _offerExtras();
          rethrow;
        }
        if (!mounted) return;
        setState(() {
          _booking = latest;
          _extras = null;
          _isAccepted = _isPriceSettled = _isChanged = false;
        });
      }, checksForm: false);

  /// Whether the booking went on somewhere else, and shows it there. One that has expired fails: its offer is gone.
  bool _isElsewhere(Booking latest) {
    if (latest.state == BookingState.unfinished) return false;
    if (latest.state == BookingState.expired) {
      setState(() { _booking = latest; _isAccepted = _isPriceSettled = _isDiscountError = false; });
      throw const ApiFailure(409, 'checkout_expired');
    }
    context.go('/bookings/${latest.id}');
    return true;
  }

  /// The API does not have the customer's yes to the price it holds now.
  static const _needsAcceptance = {
    'price_acceptance_required', 'checkout_not_awaiting_acceptance', 'checkout_not_ready_for_payment', 'checkout_acceptance_mismatch', 'checkout_expired',
  };

  /// The booking as it is now. The number of a document that the airline takes no more is not one of another.
  void _take(Booking latest) {
    final (before, after) = (_booking?.documents?.types, latest.documents?.types);
    if (before != null && after != null) {
      for (final _Passenger(:document) in _going.values) {
        if (document != null && document.typeOf(before) != document.typeOf(after)) document.number.clear();
      }
    }
    _booking = latest;
  }

  /// Shows a booking that is no longer the one on screen, for the customer to accept again.
  /// [isCouponDropped] when the API may have taken the coupon off, not the customer in another window.
  void _showChanged(Booking latest, {bool isCouponDropped = false}) => setState(() {
        _arePointsChanged = _booking!.points != latest.points;
        _areAddOnsLost = _booking!.addOns.difference(latest.addOns).isNotEmpty;
        _isCouponLost = isCouponDropped && _booking!.couponCode != null && latest.couponCode == null;
        _take(latest);
        _isAccepted = _isPriceSettled = false;
        _isChanged = true;
      });

  Future<void> _applyCoupon() async {
    final code = _coupon.text.trim();
    if (code.isNotEmpty) await _changeCoupon(code);
  }

  /// Puts a coupon on, or takes it off with null.
  Future<void> _changeCoupon(String? code) => _changeDiscount(
      _couponButton, (shown) => context.session.api.changeCoupon(shown, code), (latest) => latest.couponCode == code?.toUpperCase(), _coupon.clear);

  /// Uses this many points, or none with null.
  Future<void> _changePoints(int? points) => _changeDiscount(_pointsButton, (shown) async {
        final sent = (bookingId: shown.id, number: shown.number, points: points);
        if (sent != _sent) _key = Api.newKey();
        _sent = sent;
        final Booking latest;
        try {
          latest = await context.session.api.changePoints(shown, points, _key);
        } on ApiFailure catch (failure) {
          // A refusal is kept with its key, and would be the answer for good.
          if (failure.status >= 400 && failure.status < 500) _sent = null;
          if (failure.status == 400 && failure.code == 'request_failed') throw const ApiFailure(400, 'points_invalid');
          rethrow;
        }
        // The first request is still running.
        if (latest.points != points) throw const ApiFailure(202, 'UNKNOWN');
        _sent = null;
        return latest;
      }, (latest) => latest.points == points, () => _entered = null);

  /// [isDone] tells whether a booking has come to what was asked for.
  Future<void> _changeDiscount(FocusNode button, Future<Booking> Function(Booking shown) change, bool Function(Booking latest) isDone, VoidCallback onDone) async {
    if (isBusy) return;
    await send(() async {
      final api = context.session.api;
      final shown = _booking!;
      _isDiscountError = true;
      _isChanged = _isCouponLost = _arePointsChanged = _areAddOnsLost = false;
      Booking latest;
      try {
        latest = await change(shown);
      } on ApiFailure catch (failure) {
        if (!mounted) return;
        if (failure.booking case final refused?) {
          if (_isElsewhere(refused)) return;
          if (refused.number != shown.number) _showChanged(refused);
          rethrow;
        }
        // It may have been done all the same, so the price has to be accepted again whatever comes of asking.
        setState(() => _isAccepted = _isPriceSettled = false);
        try {
          latest = await api.booking(shown.id);
        } on ApiFailure {
          throw failure;
        }
        if (!mounted || _isElsewhere(latest)) return;
        if (!isDone(latest)) {
          if (latest.number != shown.number) _showChanged(latest);
          rethrow;
        }
      }
      if (!mounted) return;
      onDone();
      setState(() {
        _isChanged = latest.price.amount != shown.price.amount || latest.termsHash != shown.termsHash;
        _take(latest);
        _isAccepted = _isPriceSettled = false;
      });
    }, checksForm: false);
    if (!mounted) return;
    unawaited(_findPoints());
    unawaited(_findAddOns());
    _focusOn(button);
  }

  /// Asks what can be added to the stay as it is now. It can be booked without, so a failure is not shown.
  Future<void> _findAddOns() async {
    final booking = _booking;
    if (booking == null || !booking.isStay) return;
    OfferedAddOns? offered;
    try {
      offered = await context.session.api.offeredAddOns(booking);
    } on ApiFailure {
      offered = null;
    }
    if (mounted && _booking?.id == booking.id && _booking?.number == booking.number) setState(() => _addOns = offered);
  }

  Future<void> _changeAddOns(AddOnChoice choice, FocusNode focus) => _changeDiscount(focus, (shown) => context.session.api.changeAddOns(shown, choice),
      (latest) => latest.addOns.contains('esim') == (choice.esim != null) && latest.addOns.contains('ride') == (choice.ride != null), () {});

  /// Not the box, which would open the keyboard. The button can take the focus once it is enabled again.
  void _focusOn(FocusNode button) => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        final isShown = button.context?.mounted ?? false;
        (isShown ? button : _isDiscountError && error != null ? _errorFocus : _totalFocus).requestFocus();
      });

  /// Asks what can be used at the price as it is now. The booking stands without it, so a failure is not shown.
  Future<void> _findPoints([int triesLeft = 10]) async {
    _askAgain?.cancel();
    final asked = ++_asked;
    final booking = _booking;
    final session = context.session;
    if (booking == null || !booking.isStay || !session.pointsAtCheckoutEnabled) return;
    UsablePoints? found;
    try {
      found = await session.api.usablePoints(booking);
    } on ApiFailure catch (failure) {
      if (!mounted || asked != _asked) return;
      if (failure.status == 0 || failure.status >= 500 || const {408, 429}.contains(failure.status)) {
        if (triesLeft > 0) _askAgain = Timer(const Duration(seconds: 5), () => _findPoints(triesLeft - 1));
        return;
      }
    }
    if (!mounted || asked != _asked) return;
    if (found == null && _pointsButton.hasFocus) _focusOn(_pointsButton);
    setState(() => _usable = found);
  }

  Future<void> _choosePoints(UsablePoints usable) async {
    final points = await showAbout<int>(context, (_) => _PointsDialog(usable, entered: _entered));
    if (points == null || !mounted) return;
    _entered = points;
    await _changePoints(points);
  }

  Future<void> _addTraveller() async {
    if (await showDialog<bool>(context: context, builder: (_) => NewTravellerDialog(api: context.session.api)) ?? false) await widget.reload();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final booking = _booking;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.backToResults, () => context.canPop() ? context.pop() : context.go('/trips/${widget.tripId}')), const SizedBox(height: 12),
      if (widget.choice.isBoth) JourneyStep(isFlight: widget.choice.isFlight),
      Heading(texts.reviewBooking, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 20),
      if (booking == null && widget.choice.flight == null)
        Panel(
          color: Brand.skyPale,
          child: Row(children: [
            Expanded(child: Text(asWritten(context, widget.choice.title), style: context.type.titleLarge)), const SizedBox(width: 16),
            Text(moneyText(context, widget.choice.price), style: context.type.titleLarge),
          ]),
        )
      else if (booking == null)
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 760),
          child: Panel(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              FlightView(widget.choice.flight!),
              const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
              AmountRow(texts.total, moneyText(context, widget.choice.price), isMain: true),
            ]),
          ),
        ),
      if (booking == null) ...[const SizedBox(height: 28), _form(context)]
      else if (_extras case final extras?)
        ExtrasStep(offered: extras, names: booking.names, included: widget.choice.flight?.fare?.bags, isBusy: isBusy, error: error, onDone: _takeExtras, onBack: () => setState(() { _extras = null; error = null; }))
      else _summary(context, booking),
    ]);
  }

  Widget _form(BuildContext context) {
    final texts = context.texts;
    final now = DateTime.now();
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 760),
      child: Form(
        key: form,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Heading(texts.whoTravels, style: context.type.headlineSmall), const SizedBox(height: 6),
          if (!widget.choice.isStay) Text([texts.chooseTravellers(widget.choice.people), for (final ticket in widget.choice.tickets) ownDirection(context, ticket.label)].join(' · '), style: context.font(17, color: Brand.muted)),
          const SizedBox(height: 10),
          for (final (index, room) in widget.choice.rooms.indexed) ..._roomForm(context, index + 1, room),
          if (!widget.choice.isStay) for (final traveller in widget.travellers) ...[
            TickRow(
              label: traveller.name, value: _going.containsKey(traveller.id),
              onChanged: (value) => _choose(traveller, value)),
            if (_going[traveller.id] case final passenger? when widget.choice.asksAge(isMinor: traveller.isMinor))
              Padding(
                padding: const EdgeInsets.only(top: 6, bottom: 22),
                child: FieldRow(key: ValueKey(traveller.id), [
                  ChoiceField<int>(
                    label: texts.ageOnTheDay(ownDirection(context, traveller.name)), value: passenger.age, onChanged: (age) => setState(() => passenger.age = age),
                    options: {for (var age = traveller.isMinor ? 0 : 18; age <= (traveller.isMinor ? 17 : 120); age++) age: '$age'}),
                ]),
              ),
            if (_going[traveller.id] case final passenger? when widget.choice.isFlight)
              Padding(
                padding: const EdgeInsets.only(top: 6, bottom: 22),
                child: FieldRow(key: ValueKey(traveller.id), [
                  PickField<DateTime>(
                    label: texts.dateOfBirth, empty: texts.chooseDate, value: passenger.born, error: texts.errorRequired, show: (day) => dateText(context, day),
                    onPicked: (day) => setState(() => passenger.born = day),
                    pick: () => showDatePicker(
                      context: context, firstDate: DateTime(now.year - 119), lastDate: now, initialDate: passenger.born,
                      initialDatePickerMode: DatePickerMode.year, initialEntryMode: DatePickerEntryMode.input)),
                  ChoiceField<String>(
                    label: texts.gender, value: passenger.gender, options: {'F': texts.female, 'M': texts.male, 'X': texts.unspecified}, onChanged: (value) => passenger.gender = value),
                  SuggestField<Country>(
                    label: texts.nationality, show: (country) => country.name, initial: passenger.nationality,
                    search: (text) async => [for (final country in widget.countries) if (country.name.toLowerCase().contains(text.toLowerCase())) country],
                    minimum: 1, onChanged: (country, _) => passenger.nationality = country),
                ]),
              ),
          ],
          TextButton.icon(onPressed: _addTraveller, icon: const Icon(Icons.add, size: 20), label: Text(texts.addTraveller)),
          const SizedBox(height: 24),
          Heading(texts.contactDetails, style: context.type.headlineSmall), const SizedBox(height: 16),
          _contactForm(context), const SizedBox(height: 24), ErrorNote(error),
          SunButton(label: texts.continueLabel, onPressed: _review, isBusy: isBusy),
        ]),
      ),
    );
  }

  /// What the account already holds, then boxes for the rest.
  Widget _contactForm(BuildContext context) {
    final texts = context.texts;
    final saved = context.session.contact;
    final asksName = _isChangingContact || !saved.hasName;
    final asksPhone = _isChangingContact || !saved.hasPhone;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
      if (!_isChangingContact)
        Panel(
          color: Brand.skyPale,
          child: SizedBox(
            width: double.infinity,
            child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
              Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                if (!asksName) Text('${_given.text} ${_family.text}', style: context.type.titleMedium),
                Text(_email.text),
                if (!asksPhone) Text('+${_contact.dialCode} ${_contact.phone}', textDirection: TextDirection.ltr),
              ]),
              OutlinedButton(onPressed: () => setState(() => _isChangingContact = true), child: Text(texts.change)),
            ]),
          ),
        ),
      if (asksName)
        FieldRow([
          LabelledField(label: texts.givenNames, controller: _given, validator: notBlank, maxLength: 100, capitalise: true, autofill: const [AutofillHints.givenName]),
          LabelledField(label: texts.familyName, controller: _family, validator: notBlank, maxLength: 100, capitalise: true, autofill: const [AutofillHints.familyName]),
        ]),
      if (_isChangingContact)
        LabelledField(label: texts.email, controller: _email, validator: validEmail, keyboard: TextInputType.emailAddress, autofill: const [AutofillHints.email]),
      if (asksPhone)
        FieldRow([
          LabelledField(label: texts.phoneCountryCode, controller: _dialCode, validator: notBlank, keyboard: TextInputType.phone, maxLength: 5),
          LabelledField(label: texts.phoneNumber, controller: _phone, validator: notBlank, keyboard: TextInputType.phone, maxLength: 20),
        ]),
      if (asksName || asksPhone) TickRow(label: texts.saveToAccount, value: _savesContact, onChanged: (value) => setState(() => _savesContact = value)),
    ]);
  }

  Widget _summary(BuildContext context, Booking booking) {
    final texts = context.texts;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 760),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Panel(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            BookingDetails(booking),
            const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
            if (_isDiscountError && error != null) Landing(_errorFocus, child: ErrorNote(error)),
            for (final row in [
              if (_addOns case final offered? when offered.esims.isNotEmpty || offered.rides.isNotEmpty)
                AddOnFields(offered: offered, isBusy: isBusy, onChanged: (choice, focus) => unawaited(_changeAddOns(choice, focus)), esimFocus: _esimFocus, rideFocus: _rideFocus),
              if (context.session.couponsEnabled && widget.choice.isStay && booking.points == null && booking.addOns.isEmpty) _couponRow(context, booking),
              if (booking.couponCode == null && booking.addOns.isEmpty) ?_pointsRow(context, booking),
            ]) ...[row, const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider())],
            BookingAmounts(booking, totalLabel: texts.totalToPay, isLive: true, focus: _totalFocus),
          ]),
        ),
        const SizedBox(height: 12),
        if (widget.choice.isStay) StayRequestsView(booking, key: const ValueKey('requests')),
        if (_hasExtras) OutlinedButton(onPressed: isBusy ? null : _changeExtras, child: Text(texts.changeExtras)),
        if (booking.documents case final documents? when widget.choice.isFlight) _documentForm(context, documents),
        if (booking.questions.isNotEmpty)
          Form(
            key: form,
            child: OrganiserQuestions(booking.questions, travellers: [for (final traveller in widget.travellers) if (_going.containsKey(traveller.id)) traveller], answers: _answers)),
        if (!widget.choice.isActivity) MembershipChoices(
          booking: booking, travellers: [for (final traveller in widget.travellers) if (_going.containsKey(traveller.id)) traveller],
          chosen: _memberships, sent: _toAirline, decided: _decided, isBusy: isBusy,
          onChanged: (id, chosen, {required mayBeSent}) => setState(() {
            _decided.add(id);
            mayBeSent ? _toAirline.add(id) : _toAirline.remove(id);
            chosen == null ? _memberships.remove(id) : _memberships[id] = chosen;
          })),
        if (_isChanged) ...[
          const SizedBox(height: 8), ErrorNote([if (_isCouponLost) texts.couponLost, if (_arePointsChanged) texts.pointsChanged, if (_areAddOnsLost) texts.addOnsLost, texts.priceChanged].join('\n')),
        ],
        TickRow(
          label: texts.acceptConditions, value: _isAccepted,
          onChanged: (value) {
            if (!isBusy) setState(() => _isAccepted = value);
          }),
        const SizedBox(height: 16),
        if (!_isDiscountError) ErrorNote(error),
        Wrap(spacing: 12, runSpacing: 12, children: [
          SunButton(label: texts.continueToPayment, onPressed: _isAccepted ? _pay : null, isBusy: isBusy),
          OutlinedButton(
            style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)),
            onPressed: isBusy ? null : () => setState(() { _booking = null; error = null; _isDiscountError = false; }), child: Text(texts.back)),
        ]),
      ]),
    );
  }

  Widget _documentForm(BuildContext context, ({bool isRequired, List<String> types}) asked) {
    final texts = context.texts;
    final now = DateTime.now();
    final names = {for (final type in asked.types) type: type == 'passport' ? texts.passport : texts.identityCard};
    return Padding(
      padding: const EdgeInsets.only(top: 16, bottom: 8),
      child: Form(
        key: form,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Heading(texts.travelDocuments, style: context.type.headlineSmall), const SizedBox(height: 12),
          for (final traveller in widget.travellers)
            if (_going[traveller.id] case final passenger?) ...[
              Text(traveller.name, style: context.type.titleMedium),
              if (!asked.isRequired)
                TickRow(
                  key: ValueKey(('document', traveller.id)), label: texts.addDocument, value: passenger.document != null,
                  onChanged: (value) => setState(() => passenger.document = value ? _Document() : null)),
              if (asked.isRequired ? passenger.document ??= _Document() : passenger.document case final document?)
                Padding(
                  padding: const EdgeInsets.only(top: 10, bottom: 22),
                  child: FieldRow(key: ValueKey(('fields', traveller.id)), [
                    if (names.length > 1)
                      ChoiceField<String>(label: texts.documentType, value: document.typeOf(asked.types), options: names, onChanged: (type) => setState(() => document._type = type)),
                    LabelledField(label: document.typeOf(asked.types) == 'passport' ? texts.passportNumber : texts.identityCardNumber, controller: document.number, validator: notBlank, maxLength: 30),
                    SuggestField<Country>(
                      label: texts.issuingCountry, show: (country) => country.name, initial: document.country,
                      search: (text) async => [for (final country in widget.countries) if (country.name.toLowerCase().contains(text.toLowerCase())) country],
                      minimum: 1, onChanged: (country, _) => document.country = country),
                    PickField<DateTime>(
                      label: texts.expiryDate, empty: texts.chooseDate, value: document.expires, error: texts.errorRequired, show: (day) => dateText(context, day),
                      onPicked: (day) => setState(() => document.expires = day),
                      pick: () => showDatePicker(
                        context: context, firstDate: DateTime(now.year, now.month, now.day), lastDate: DateTime(now.year + 20, 12, 31), initialDate: document.expires,
                        initialDatePickerMode: DatePickerMode.year, initialEntryMode: DatePickerEntryMode.input)),
                  ]),
                ),
            ],
        ]),
      ),
    );
  }

  /// The coupon on this booking, or a box to enter one.
  Widget _couponRow(BuildContext context, Booking booking) {
    final texts = context.texts;
    if (booking.couponCode case final code?) {
      return _Part(
        label: texts.couponCode, values: [Text(code, textDirection: TextDirection.ltr, style: context.font(17, weight: 650))],
        button: OutlinedButton(
          focusNode: _couponButton, onPressed: isBusy ? null : () => _changeCoupon(null), child: Text(texts.remove, semanticsLabel: '${texts.remove} $code')));
    }
    final field = LabelledField(
      label: texts.couponCode, controller: _coupon, maxLength: 40, isEnabled: !isBusy, textDirection: TextDirection.ltr, onSubmitted: _applyCoupon);
    final button = OncePerPress(
      child: OutlinedButton(
        focusNode: _couponButton, style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)), onPressed: isBusy ? null : _applyCoupon, child: Text(texts.apply)));
    return LayoutBuilder(builder: (context, size) => size.maxWidth < MediaQuery.textScalerOf(context).scale(360)
        ? Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [field, button])
        : Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 12, children: [Expanded(child: field), button]));
  }

  /// The points on this booking, or what the member has to use. Null when there are neither.
  Widget? _pointsRow(BuildContext context, Booking booking) {
    final texts = context.texts;
    final strong = context.font(17, weight: 650);
    if (booking.points case final points?) {
      final number = pointsText(context, points);
      return _Part(
        label: texts.points, values: [Text(number, style: strong)],
        button: OutlinedButton(
          focusNode: _pointsButton, onPressed: isBusy ? null : () => _changePoints(null), child: Text(texts.remove, semanticsLabel: '${texts.remove} $number')));
    }
    final usable = _usable;
    if (usable == null) return null;
    return _Part(
      label: texts.points, values: [Text(pointsText(context, usable.balance), style: strong), Text(moneyText(context, usable.value))],
      button: OutlinedButton(focusNode: _pointsButton, onPressed: isBusy ? null : () => _choosePoints(usable), child: Text(texts.usePoints)));
  }
}

/// A coupon or points, with a button at the end of the line.
class _Part extends StatelessWidget {
  const _Part({required this.label, required this.values, required this.button});

  final String label;
  final List<Widget> values;
  final Widget button;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
          MergeSemantics(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Text(label, style: context.font(16, color: Brand.muted)), ...values]),
          ),
          OncePerPress(child: button),
        ]),
      );
}

/// Asks how many points to use, and gives a number that can be.
class _PointsDialog extends StatefulWidget {
  const _PointsDialog(this.usable, {this.entered});

  final UsablePoints usable;

  /// What was asked for before, and not done.
  final int? entered;

  @override
  State<_PointsDialog> createState() => _PointsDialogState();
}

class _PointsDialogState extends State<_PointsDialog> {
  final _form = GlobalKey<FormState>();
  final _box = GlobalKey();
  final _focus = FocusNode();
  late final _points = TextEditingController(text: widget.entered?.toString());

  /// From the first try on, what is wrong is said while it is typed.
  bool _isChecked = false;

  @override
  void dispose() {
    _points.dispose();
    _focus.dispose();
    super.dispose();
  }

  int? _read(String text) => readPoints(withoutSeparators(text, thousandsMark(context)));

  String? _problem(String text) {
    final texts = context.texts;
    final UsablePoints(:smallest, :largest, :step) = widget.usable;
    if (text.trim().isEmpty) return texts.errorRequired;
    return switch (_read(text)) {
      null => texts.errorWholeNumber,
      final points when points < smallest => texts.errorPayoutFewest(pointsText(context, smallest)),
      final points when points > largest => texts.errorPointsMost(pointsText(context, largest)),
      final points when points % step != 0 => texts.errorPointsStep(pointsText(context, points - points % step)),
      _ => null,
    };
  }

  /// The keyboard, once it is up, leaves less room than there was.
  bool _keepInView(ScrollMetricsNotification _) {
    if (_focus.hasFocus) _showBox();
    return false;
  }

  /// With what is wrong with it. That is at the end, which matters most when there is no room for all.
  void _showBox() => WidgetsBinding.instance.addPostFrameCallback((_) {
        for (final edge in [ScrollPositionAlignmentPolicy.keepVisibleAtStart, ScrollPositionAlignmentPolicy.keepVisibleAtEnd]) {
          if (_box.currentContext case final box?) unawaited(Scrollable.ensureVisible(box, alignmentPolicy: edge));
        }
      });

  void _apply() {
    setState(() => _isChecked = true);
    if (!_form.currentState!.validate()) return _showBox();
    Navigator.pop(context, _read(_points.text));
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final UsablePoints(:balance, :largest, :worthOf) = widget.usable;
    return Form(
      key: _form,
      autovalidateMode: _isChecked ? AutovalidateMode.always : AutovalidateMode.disabled,
      child: NotificationListener<ScrollMetricsNotification>(onNotification: _keepInView, child: FormDialog(title: texts.usePoints, action: texts.apply, onSend: _apply, isBusy: false, children: [
        AmountRow(texts.pointsAvailable, pointsText(context, balance)),
        LabelledField(
          key: _box, label: texts.points, controller: _points, focus: _focus, autofocus: true, validator: _problem, keyboard: TextInputType.number, textDirection: TextDirection.ltr, onSubmitted: _apply),
        OutlinedButton(
          onPressed: () => _points.text = '$largest', child: Text(texts.useAllPoints, semanticsLabel: '${texts.useAllPoints}, ${pointsText(context, largest)}')),
        ValueListenableBuilder(
          valueListenable: _points,
          builder: (context, typed, _) => AmountRow(
            texts.pointsValue, switch (_read(typed.text)) { final points? when points <= balance => moneyText(context, worthOf(points)), _ => '–' }, isLive: true)),
      ])),
    );
  }
}
