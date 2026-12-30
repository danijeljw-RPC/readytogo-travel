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
  bool _isFilled = false;

  /// Shows every contact field, not only the missing ones.
  bool _isChangingContact = false;
  bool _savesContact = false;
  final _going = <String, _Passenger>{};
  Booking? _booking;
  bool _isAccepted = false;
  bool _isChanged = false;

  /// The API has the customer's yes to this price, and takes it only once.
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
    for (final field in [_given, _family, _email, _dialCode, _phone]) {
      field.dispose();
    }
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
      if (mounted) setState(() { _booking = booking; _isAccepted = _isChanged = _isPriceSettled = false; });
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

  Future<void> _pay() => send(() async {
        final session = context.session;
        try {
          if (!_isPriceSettled) await session.api.acceptPrice(_booking!);
          _isPriceSettled = true;
          await session.openPage(await session.api.paymentPage(_booking!.id, _details));
        } on ApiFailure catch (failure) {
          final latest = failure.details['checkout'];
          if (failure.code != 'price_acceptance_required' || latest is! Map<String, dynamic>) rethrow;
          if (mounted) setState(() { _booking = Booking.fromJson(latest); _isAccepted = _isPriceSettled = false; _isChanged = true; });
        }
      }, checksForm: false);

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
        if (_isChanged) ErrorNote(texts.priceChanged),
        Panel(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            BookingDetails(booking),
            const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
            AmountRow(texts.totalToPay, moneyText(context, booking.total), isMain: true),
          ]),
        ),
        const SizedBox(height: 12),
        TickRow(label: texts.acceptConditions, value: _isAccepted, onChanged: (value) => setState(() => _isAccepted = value)), const SizedBox(height: 16),
        ErrorNote(error),
        Wrap(spacing: 12, runSpacing: 12, children: [
          SunButton(label: texts.continueToPayment, onPressed: _isAccepted ? _pay : null, isBusy: isBusy),
          OutlinedButton(
            style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)),
            onPressed: isBusy ? null : () => setState(() { _booking = null; error = null; }), child: Text(texts.back)),
        ]),
      ]),
    );
  }
}
