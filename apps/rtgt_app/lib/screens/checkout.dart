import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../fields.dart';
import '../flight_view.dart';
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
  DateTime? born;
  String? gender;
  Country? nationality;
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

class _CheckoutState extends State<_Checkout> with Sending {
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
  Booking? _booking;
  bool _isAccepted = false;
  bool _isChanged = false;

  /// The coupon stopped working after it was applied.
  bool _isCouponLost = false;

  /// What went wrong was about the coupon, not the payment.
  bool _isCouponError = false;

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
    for (final field in [_given, _family, _email, _dialCode, _phone, _coupon]) {
      field.dispose();
    }
    _couponButton.dispose();
    super.dispose();
  }

  Future<void> _review() async {
    final Choice(:people, :isFlight) = widget.choice;
    final chosen = widget.travellers.where((traveller) => _going.containsKey(traveller.id));
    final fits = isFlight ? chosen.length == people : chosen.length <= people && chosen.any((traveller) => !traveller.isMinor);
    if (!fits) return setState(() => error = context.texts.errorParty);
    final session = context.session;
    await send(() async {
      if (_savesContact) {
        await session.saveContact(_contact);
        _savesContact = _isChangingContact = false;
      }
      final booking = await session.api.startBooking(widget.tripId, widget.choice.offerId, _going.keys);
      if (mounted) setState(() { _booking = booking; _isAccepted = _isChanged = _isCouponLost = _isPriceSettled = false; });
    });
  }

  Contact get _contact => Contact.typed(givenName: _given.text, familyName: _family.text, dialCode: _dialCode.text, phone: _phone.text);

  Map<String, Object?> get _details => {
        'contact': {..._contact.toJson(), 'email': _email.text.trim()},
        if (widget.choice.isFlight)
          'passengers': [
            for (final MapEntry(:key, :value) in _going.entries)
              {'travellerId': key, 'dateOfBirth': dayOf(value.born!), 'gender': value.gender, 'nationality': value.nationality!.code},
          ],
        'returnTo': 'app',
      };

  Future<void> _pay() async {
    // A code that was only typed is applied first. The box is there only while no coupon is on.
    if (_booking!.couponCode == null && _coupon.text.trim().isNotEmpty) return _applyCoupon();
    await send(() async {
      final session = context.session;
      _isCouponError = false;
      try {
        if (!_isPriceSettled) await session.api.acceptPrice(_booking!);
        _isPriceSettled = true;
        final (:page, :booking) = await session.api.paymentPage(_booking!.id, _details);
        // Another window accepted another price meanwhile, so this one has to be seen first.
        if (booking.number != _booking!.number) {
          if (mounted) context.go('/bookings/${booking.id}');
          return;
        }
        await session.openPage(page);
      } on ApiFailure catch (failure) {
        final latest = failure.booking;
        if (latest == null || !mounted) rethrow;
        if (_isElsewhere(latest)) return;
        if (latest.number != _booking!.number) return _showChanged(latest, isCouponDropped: failure.code == 'price_acceptance_required');
        if (_needsAcceptance.contains(failure.code)) setState(() => _isAccepted = _isPriceSettled = false);
        rethrow;
      }
    }, checksForm: false);
  }

  /// Whether the booking went on somewhere else, and shows it there. One that has expired fails: its offer is gone.
  bool _isElsewhere(Booking latest) {
    if (latest.state == BookingState.unfinished) return false;
    if (latest.state == BookingState.expired) {
      setState(() { _booking = latest; _isAccepted = _isPriceSettled = _isCouponError = false; });
      throw const ApiFailure(409, 'checkout_expired');
    }
    context.go('/bookings/${latest.id}');
    return true;
  }

  /// The API does not have the customer's yes to the price it holds now.
  static const _needsAcceptance = {
    'price_acceptance_required', 'checkout_not_awaiting_acceptance', 'checkout_not_ready_for_payment', 'checkout_acceptance_mismatch', 'checkout_expired',
  };

  /// Shows a booking that is no longer the one on screen, for the customer to accept again.
  /// [isCouponDropped] when the API may have taken the coupon off, not the customer in another window.
  void _showChanged(Booking latest, {bool isCouponDropped = false}) => setState(() {
        _isCouponLost = isCouponDropped && _booking!.couponCode != null && latest.couponCode == null;
        _booking = latest;
        _isAccepted = _isPriceSettled = false;
        _isChanged = true;
      });

  Future<void> _applyCoupon() async {
    final code = _coupon.text.trim();
    if (code.isNotEmpty) await _changeCoupon(code);
  }

  /// Puts a coupon on, or takes it off with null.
  Future<void> _changeCoupon(String? code) async {
    if (isBusy) return;
    await send(() async {
      final api = context.session.api;
      final shown = _booking!;
      _isCouponError = true;
      _isChanged = _isCouponLost = false;
      Booking latest;
      try {
        latest = await api.changeCoupon(shown, code);
      } on ApiFailure catch (failure) {
        if (failure.booking case final refused?) {
          if (!mounted || _isElsewhere(refused)) return;
          if (refused.number != shown.number) _showChanged(refused);
          rethrow;
        }
        // It may have been done all the same, so the price has to be accepted again whatever comes of asking.
        if (mounted) setState(() => _isAccepted = _isPriceSettled = false);
        try {
          latest = await api.booking(shown.id);
        } on ApiFailure {
          throw failure;
        }
        if (!mounted || _isElsewhere(latest)) return;
        if (latest.couponCode != code?.toUpperCase()) {
          if (latest.number != shown.number) _showChanged(latest);
          rethrow;
        }
      }
      if (!mounted) return;
      _coupon.clear();
      setState(() { _booking = latest; _isAccepted = _isPriceSettled = false; });
    }, checksForm: false);
    // Not the box, which would open the keyboard. The button can take the focus once it is enabled again.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _couponButton.requestFocus();
    });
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
      if (booking == null) ...[const SizedBox(height: 28), _form(context)] else _summary(context, booking),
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
          if (widget.choice.isFlight) Text(texts.chooseTravellers(widget.choice.people), style: context.font(17, color: Brand.muted)),
          const SizedBox(height: 10),
          for (final traveller in widget.travellers) ...[
            TickRow(
              label: traveller.name, value: _going.containsKey(traveller.id),
              onChanged: (value) => setState(() {
                    if (!value) {
                      _going.remove(traveller.id);
                    } else {
                      _going[traveller.id] = _Passenger();
                      if (_given.text.isEmpty && _family.text.isEmpty && !traveller.isMinor) {
                        _given.text = traveller.givenName;
                        _family.text = traveller.familyName;
                      }
                    }
                  })),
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
            if (context.session.couponsEnabled && !widget.choice.isFlight) ...[
              if (_isCouponError) ErrorNote(error),
              _couponRow(context, booking),
              const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
            ],
            BookingAmounts(booking, totalLabel: texts.totalToPay, isLive: true),
          ]),
        ),
        const SizedBox(height: 12),
        if (_isChanged) ...[
          const SizedBox(height: 8), ErrorNote([if (_isCouponLost) texts.couponLost, texts.priceChanged].join('\n')),
        ],
        TickRow(label: texts.acceptConditions, value: _isAccepted, onChanged: (value) => setState(() => _isAccepted = value)), const SizedBox(height: 16),
        if (!_isCouponError) ErrorNote(error),
        Wrap(spacing: 12, runSpacing: 12, children: [
          SunButton(label: texts.continueToPayment, onPressed: _isAccepted ? _pay : null, isBusy: isBusy),
          OutlinedButton(
            style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)),
            onPressed: isBusy ? null : () => setState(() { _booking = null; error = null; _isCouponError = false; }), child: Text(texts.back)),
        ]),
      ]),
    );
  }

  /// The coupon on this booking, or a box to enter one.
  Widget _couponRow(BuildContext context, Booking booking) {
    final texts = context.texts;
    if (booking.couponCode case final code?) {
      return SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
          MergeSemantics(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(texts.couponCode, style: context.font(16, color: Brand.muted)),
              Text(code, textDirection: TextDirection.ltr, style: context.font(17, weight: 650)),
            ]),
          ),
          OutlinedButton(focusNode: _couponButton, onPressed: isBusy ? null : () => _changeCoupon(null), child: Text(texts.remove, semanticsLabel: '${texts.remove} $code')),
        ]),
      );
    }
    final field = LabelledField(
      label: texts.couponCode, controller: _coupon, maxLength: 40, isEnabled: !isBusy, textDirection: TextDirection.ltr, onSubmitted: _applyCoupon);
    final button = OutlinedButton(
      focusNode: _couponButton, style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)), onPressed: isBusy ? null : _applyCoupon, child: Text(texts.apply));
    return LayoutBuilder(builder: (context, size) => size.maxWidth < MediaQuery.textScalerOf(context).scale(360)
        ? Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [field, button])
        : Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 12, children: [Expanded(child: field), button]));
  }
}
