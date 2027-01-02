import 'dart:async';

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData, KeyRepeatEvent, LogicalKeyboardKey;
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show DateFormat, NumberFormat;
import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'l10n/app_localizations.dart';
import 'language.dart';
import 'session.dart';
import 'theme.dart';

extension AppContext on BuildContext {
  Texts get texts => Texts.of(this);
  TextTheme get type => Theme.of(this).textTheme;
  Session get session => SessionScope.of(this);
  bool get isWide => MediaQuery.sizeOf(this).width >= Brand.wide;
  TextStyle font(double size, {int weight = 450, double height = 1.45, Color color = Brand.ink, double spacing = 0}) =>
      Brand.font(session.language, size, weight: weight, height: height, color: color, spacing: spacing);
  void say(String message) => ScaffoldMessenger.of(this).showSnackBar(SnackBar(content: Text(message)));
}

class SessionScope extends InheritedNotifier<Session> {
  const SessionScope({super.key, required Session session, required super.child}) : super(notifier: session);

  static Session of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<SessionScope>()!.notifier!;
}

/// What to tell the customer about a failure.
String failureText(Texts texts, ApiFailure failure) => switch (failure.code) {
      'OFFLINE' => texts.errorOffline,
      'INVALID_EMAIL_OR_PASSWORD' => texts.errorSignIn,
      'INVALID_EMAIL' => texts.errorEmail,
      'PASSWORD_TOO_SHORT' || 'PASSWORD_TOO_LONG' => texts.errorPasswordShort,
      'INVALID_PASSWORD' => texts.errorWrongPassword,
      'INVALID_OTP' || 'OTP_EXPIRED' || 'INVALID_CODE' || 'INVALID_BACKUP_CODE' => texts.errorCode,
      'TOO_MANY_ATTEMPTS' => texts.errorCodeAttempts,
      'INVALID_TWO_FACTOR_COOKIE' => texts.errorTwoStepExpired,
      'ACCOUNT_TEMPORARILY_LOCKED' => texts.errorLocked,
      'EMAIL_PASSWORD_SIGN_UP_DISABLED' => texts.errorRegistrationClosed,
      'adult_confirmation_required' => texts.errorAdult,
      'guardian_authority_required' => texts.errorGuardian,
      'trip_not_found' => texts.tripNotFound,
      'checkout_not_found' => texts.bookingNotFound,
      'ticket_not_found' => texts.requestNotFound,
      'ticket_locked' => texts.errorRequestLocked,
      'search_supplier_unavailable' || 'search_capability_unavailable' || 'search_rejected_by_supplier' => texts.errorSearch,
      'checkout_offer_not_found' || 'checkout_offer_expired' || 'checkout_offer_unavailable' || 'booking_capability_unavailable' ||
      'checkout_cannot_be_repriced' || 'checkout_expired' => texts.errorOfferGone,
      'checkout_not_ready_for_payment' || 'checkout_not_awaiting_acceptance' when failure.booking?.state == BookingState.expired => texts.errorOfferGone,
      'coupon_not_found' => texts.errorCouponNotFound,
      'coupon_expired' => texts.errorCouponExpired,
      'coupon_used_up' => texts.errorCouponUsedUp,
      'coupon_minimum_not_met' => texts.errorCouponMinimum,
      'coupon_not_for_this_booking' => texts.errorCouponBooking,
      'coupon_exceeds_price' => texts.errorCouponPrice,
      'coupon_change_not_allowed' => texts.errorCouponChange,
      'coupon_with_points' || 'points_with_coupon' => texts.errorCouponWithPoints,
      'rewards_off' || 'points_off' => texts.errorPointsOff,
      'points_not_a_member' => texts.errorPointsMember,
      'points_not_for_this_booking' => texts.errorPointsBooking,
      'points_invalid' => texts.errorWholeNumber,
      'points_too_few' => texts.errorPointsTooFew,
      'points_too_many' => texts.errorPayoutMost,
      'points_exceed_price' => texts.errorPointsPrice,
      'points_not_whole_cents' => texts.errorPointsCents,
      'points_change_not_allowed' => texts.errorPointsChange,
      'points_on_their_way_back' => texts.errorPointsOnTheirWay,
      'points_in_use' => texts.errorPointsInUse,
      'rewards_not_running' => texts.errorPointsNotRunning,
      'rewards_terms_changed' => texts.termsChanged,
      'payouts_off' => texts.errorPayoutsOff,
      'payout_open' => texts.errorPayoutOpen,
      'payout_channel_closed' => texts.errorPayoutChannel,
      'payout_recipient_invalid' => texts.errorRecipient,
      'payout_points_invalid' => texts.errorWholeNumber,
      'payout_points_too_few' => texts.errorPayoutTooFew,
      'payout_points_too_many' => texts.errorPayoutMost,
      'payout_amount_too_small' => texts.errorPayoutAmount,
      'payout_changed' => texts.payoutChanged,
      'payout_code_wrong' => texts.errorCode,
      'payout_code_expired' => texts.errorCodeAttempts,
      'payout_code_not_sent' => texts.errorCodeNotSent,
      'too_many_codes' => texts.errorNoMoreCodes,
      'payout_not_cancellable' => texts.errorPayoutNotCancellable,
      'payout_being_paid' => texts.errorPayoutBeingPaid,
      'place_unknown' || 'plan_unavailable' || 'esims_off' || 'cruises_off' => texts.errorPlanGone,
      'quote_expired' => texts.errorQuoteExpired,
      'plan_changed' || 'total_mismatch' || 'place_not_covered' => texts.errorPlanChanged,
      'top_up_incompatible' => texts.errorTopUpUnfit,
      'top_up_unavailable' => texts.errorNoTopUp,
      'supply_unavailable' => texts.errorNoEsims,
      'payment_unavailable' => texts.errorNoPayments,
      'too_many_open_orders' => texts.errorOpenOrders,
      'payment_in_progress' => texts.errorPaymentInProgress,
      'order_not_payable' => texts.errorOrderNotPayable,
      'order_not_cancellable' => texts.errorOrderNotCancellable,
      'amount_not_payable' => texts.errorTotalTooSmall,
      'currency_unavailable' => texts.errorCurrency,
      'points_leave_too_little' => texts.errorPointsLeave,
      'order_not_found' || 'quote_not_found' => texts.errorOrderNotFound,
      'esim_not_found' => texts.errorEsimNotFound,
      'esim_not_ready' => texts.errorEsimNotReady,
      'esim_refunded' => texts.errorEsimRefunded,
      'esim_installed' => texts.errorEsimInstalled,
      'esim_opened' => texts.errorEsimOpened,
      'claim_invalid' => texts.errorClaimInvalid,
      'claim_not_sent' => texts.errorLinkNotSent,
      'too_many_claims' => texts.errorTooManyLinks,
      'code_wrong' => texts.errorCode,
      'code_expired' => texts.errorCodeAttempts,
      'code_not_sent' => texts.errorCodeNotSent,
      'dates_past' || 'dates_invalid' => texts.errorDates,
      'trip_too_long' => texts.errorTripTooLong(365),
      'flight_search_already_used' => texts.errorSearchAgain,
      'flight_services_taken' => texts.errorExtraTaken,
      'flight_services_closed' => texts.errorExtrasClosed,
      'flight_services_unavailable' || 'add_on_unavailable' => texts.errorExtraGone,
      'flight_services_invalid' => texts.errorExtraInvalid,
      'flight_services_changing' || 'payment_already_started' => texts.errorExtrasChanging,
      'flight_services_with_discount' || 'add_ons_with_discount' || 'coupon_with_add_ons' || 'points_with_add_ons' => texts.errorExtrasDiscount,
      'flight_request_repeated' || 'stay_request_repeated' => texts.errorRequestRepeated,
      'stay_change_not_possible' || 'stay_change_in_progress' || 'stay_already_changed' => texts.errorStayChange,
      'guest_name_invalid' => texts.errorNameInvalid,
      'guest_name_unchanged' => texts.errorNameUnchanged,
      'guest_name_not_changeable' => texts.errorNameNotChangeable,
      'stay_request_conflict' => texts.errorRequestConflict,
      'stay_request_not_possible' => texts.errorRequestNotPossible,
      'flight_request_not_possible' => texts.errorFlightRequestNotPossible,
      'membership_invalid' || 'membership_not_found' => texts.errorMembership,
      'membership_exists' => texts.errorMembershipExists,
      'membership_limit' => texts.errorMembershipLimit,
      'flight_not_held' => texts.errorOfferGone,
      'supplier_unavailable' || 'payment_check_unavailable' => texts.errorSupplier,
      'supplier_rejected_details' => texts.errorRejected,
      'participants_need_company' => texts.errorCompany,
      'too_few_participants' => texts.errorTooFew,
      'too_many_participants' => texts.errorTooManyPeople,
      'invalid_participants' || 'invalid_experience_dates' || 'experience_not_found' => texts.errorActivityGone,
      'experience_answers_invalid' => texts.errorAnswers,
      'traveller_party_mismatch' || 'invalid_checkout_travellers' => texts.errorParty,
      'room_allocation_required' || 'room_allocation_invalid' || 'room_lead_required' => texts.errorRooms,
      'booking_contact_required' || 'booking_contact_invalid' || 'contact_invalid' => texts.errorContact,
      'passenger_details_required' || 'passenger_details_invalid' => texts.errorPassenger,
      'passenger_gender_unsupported' => texts.errorGenderX,
      'passenger_nationality_not_accepted' => texts.errorNationality,
      'travel_document_required' => texts.errorDocumentRequired,
      'travel_document_expired' => texts.errorDocumentExpired,
      'travel_document_invalid' || 'travel_document_type_not_accepted' => texts.errorDocument,
      'booking_not_cancellable' => texts.errorCannotCancel,
      'cancellation_quote_changed' => texts.errorQuoteChanged,
      'attachment_type_unsupported' => texts.errorFileType,
      'attachment_too_large' => texts.errorFileSize,
      'attachment_limit_reached' => texts.errorFileLimit,
      _ when failure.status == 429 => texts.errorTooMany,
      _ => texts.errorUnknown,
    };

/// The main button: flat fill with one darker strip along the bottom, as on the website.
class SunButton extends StatelessWidget {
  const SunButton({super.key, required this.label, required this.onPressed, this.isBusy = false, this.icon});

  final String label;
  final VoidCallback? onPressed;
  final bool isBusy;
  final IconData? icon;

  bool get _isOff => onPressed == null;

  @override
  Widget build(BuildContext context) => TextButton(
        onPressed: isBusy ? null : onPressed,
        style: ButtonStyle(
          minimumSize: const WidgetStatePropertyAll(Size(48, 54)),
          padding: const WidgetStatePropertyAll(EdgeInsets.fromLTRB(22, 10, 22, 15)),
          foregroundColor: WidgetStatePropertyAll(_isOff ? Brand.muted : Brand.ink),
          overlayColor: const WidgetStatePropertyAll(Colors.transparent),
          textStyle: WidgetStatePropertyAll(context.font(18, weight: 800, height: 1.2)),
          shape: const WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: _SunPainter.corners)),
          backgroundBuilder: (context, states, child) => CustomPaint(painter: _SunPainter(states, isOff: _isOff), child: child),
        ),
        child: Opacity(
          opacity: isBusy && !_isOff ? .55 : 1,
          child: Row(mainAxisSize: MainAxisSize.min, mainAxisAlignment: MainAxisAlignment.center, children: [
            if (icon != null) ...[Icon(icon, size: 22), const SizedBox(width: 8)],
            Flexible(child: Text(label, textAlign: TextAlign.center)),
          ]),
        ),
      );
}

class _SunPainter extends CustomPainter {
  _SunPainter(Set<WidgetState> states, {required bool isOff})
      : strip = states.contains(WidgetState.pressed) ? 5 : 9,
        fill = isOff ? Brand.skyPale : states.contains(WidgetState.hovered) ? Brand.sunLight : Brand.sun,
        shade = isOff ? Brand.whiteShade : Brand.sunShade,
        line = isOff ? Brand.muted : states.contains(WidgetState.focused) ? Brand.blue : Brand.outline;

  static const corners = BorderRadius.all(Radius.circular(16));

  final double strip;
  final Color fill;
  final Color shade;
  final Color line;

  @override
  void paint(Canvas canvas, Size size) {
    final shape = corners.toRRect(Offset.zero & size).deflate(Brand.line / 2);
    canvas
      ..save()
      ..clipRRect(shape)
      ..drawColor(shade, BlendMode.src)
      ..drawRect(Offset.zero & Size(size.width, size.height - strip), Paint()..color = fill)
      ..restore()
      ..drawRRect(shape, Paint()..color = line..style = PaintingStyle.stroke..strokeWidth = line == Brand.blue ? 5 : Brand.line);
  }

  @override
  bool shouldRepaint(_SunPainter old) => old.strip != strip || old.fill != fill || old.shade != shade || old.line != line;
}

/// A label above its box.
class LabelledField extends StatelessWidget {
  const LabelledField({
    super.key, required this.label, required this.controller, this.helper, this.validator, this.autofill, this.keyboard,
    this.onSubmitted, this.isCode = false, this.autofocus = false, this.maxLength, this.capitalise = false, this.isEnabled = true, this.textDirection, this.focus, this.isPrivate = false,
  });

  final String label;
  final TextEditingController controller;
  final String? helper;
  final String? Function(String)? validator;
  final List<String>? autofill;
  final TextInputType? keyboard;
  final VoidCallback? onSubmitted;
  final bool isCode;
  final bool autofocus;
  final int? maxLength;
  final bool capitalise;
  final bool isEnabled;
  final TextDirection? textDirection;
  final FocusNode? focus;

  /// Keeps what is typed out of what the keyboard learns.
  final bool isPrivate;

  @override
  Widget build(BuildContext context) => Labelled(
        label: label,
        child: TextFormField(
          controller: controller, focusNode: focus, enabled: isEnabled, textDirection: textDirection, autofillHints: autofill, keyboardType: keyboard, autofocus: autofocus, maxLength: maxLength,
          autocorrect: false, enableSuggestions: false, enableIMEPersonalizedLearning: !isPrivate, textCapitalization: capitalise ? TextCapitalization.words : TextCapitalization.none,
          style: isCode ? context.font(24, weight: 750, spacing: 4) : null,
          decoration: InputDecoration(helperText: helper, counterText: ''),
          validator: (value) => validator?.call(value ?? ''),
          onFieldSubmitted: onSubmitted == null ? null : (_) => onSubmitted!(),
        ),
      );
}

class PasswordField extends StatefulWidget {
  const PasswordField({super.key, required this.label, required this.controller, this.isNew = false, this.onSubmitted, this.autofocus = false});

  final String label;
  final TextEditingController controller;
  final bool isNew;
  final VoidCallback? onSubmitted;
  final bool autofocus;

  @override
  State<PasswordField> createState() => _PasswordFieldState();
}

class _PasswordFieldState extends State<PasswordField> {
  bool _isShown = false;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Labelled(
      label: widget.label,
      child: TextFormField(
        controller: widget.controller, obscureText: !_isShown, autofocus: widget.autofocus, autocorrect: false, enableSuggestions: false,
        autofillHints: [widget.isNew ? AutofillHints.newPassword : AutofillHints.password],
        decoration: InputDecoration(
          helperText: widget.isNew ? texts.passwordRule : null,
          suffixIcon: Padding(
            padding: const EdgeInsetsDirectional.only(end: 8),
            child: IconButton(
              tooltip: _isShown ? texts.hidePassword : texts.showPassword,
              icon: Icon(_isShown ? Icons.visibility_off_outlined : Icons.visibility_outlined, color: Brand.ink),
              onPressed: () => setState(() => _isShown = !_isShown),
            ),
          ),
        ),
        validator: (value) => (value ?? '').isEmpty
            ? texts.errorRequired
            : widget.isNew && value!.length < 12 ? texts.errorPasswordShort : null,
        onFieldSubmitted: widget.onSubmitted == null ? null : (_) => widget.onSubmitted!(),
      ),
    );
  }
}

class Labelled extends StatelessWidget {
  const Labelled({super.key, required this.label, required this.child});

  final String label;
  final Widget child;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
        ExcludeSemantics(child: Text(label, style: context.type.titleSmall)),
        const SizedBox(height: 6),
        // Screen readers hear the label as part of the box.
        MergeSemantics(child: Semantics(label: label, child: child)),
      ]);
}

/// A tick box with its words beside it.
class TickRow extends StatelessWidget {
  const TickRow({super.key, required this.label, this.detail, required this.value, required this.onChanged, this.isEnabled = true});

  final String label;

  /// Smaller, below the label.
  final String? detail;
  final bool value;
  final ValueChanged<bool> onChanged;
  final bool isEnabled;

  @override
  Widget build(BuildContext context) => CheckboxListTile(
        value: value, hoverColor: Colors.transparent, onChanged: isEnabled ? (next) => onChanged(next ?? false) : null, title: Text(label),
        subtitle: detail == null ? null : Text(detail!, style: context.font(16, color: Brand.muted)), contentPadding: EdgeInsets.zero,
        controlAffinity: ListTileControlAffinity.leading, activeColor: Brand.blue,
      );
}

/// Something that went wrong, read out as it appears.
class ErrorNote extends StatelessWidget {
  const ErrorNote(this.message, {super.key});

  final String? message;

  @override
  Widget build(BuildContext context) => message == null
      ? const SizedBox.shrink()
      : Padding(padding: const EdgeInsets.only(bottom: 20), child: _Note(message!, Brand.error, Icons.error_outline));
}

class OkNote extends StatelessWidget {
  const OkNote(this.message, {super.key});

  final String message;

  @override
  Widget build(BuildContext context) =>
      Padding(padding: const EdgeInsets.only(bottom: 20), child: _Note(message, Brand.ok, Icons.check_circle_outline));
}

class _Note extends StatelessWidget {
  const _Note(this.message, this.color, this.icon);

  final String message;
  final Color color;
  final IconData icon;

  @override
  Widget build(BuildContext context) => Semantics(
        liveRegion: true, container: true,
        child: Container(
          width: double.infinity, padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          decoration: BoxDecoration(border: Border.all(color: color, width: Brand.line), borderRadius: BorderRadius.circular(10)),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Icon(icon, color: color, size: 22), const SizedBox(width: 10),
            Expanded(child: Text(message, style: context.font(16, weight: 700, color: color, height: 1.35))),
          ]),
        ),
      );
}

class Heading extends StatelessWidget {
  const Heading(this.text, {super.key, this.style});

  final String text;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => Semantics(header: true, child: Text(text, style: style ?? context.type.headlineMedium));
}

/// One of the drawings. They are decoration, so screen readers skip them.
class Scene extends StatelessWidget {
  const Scene(this.name, {super.key, this.height, this.fit = BoxFit.contain, this.alignment = Alignment.center});

  final String name;
  final double? height;
  final BoxFit fit;
  final Alignment alignment;

  @override
  Widget build(BuildContext context) =>
      Image.asset('assets/scenes/$name.webp', height: height, fit: fit, alignment: alignment, excludeFromSemantics: true);
}

class BrandName extends StatelessWidget {
  const BrandName({super.key, this.isShort = false});

  final bool isShort;

  @override
  Widget build(BuildContext context) => Row(mainAxisSize: MainAxisSize.min, children: [
        Transform.rotate(
          angle: -.1,
          child: Container(
            width: 42, height: 42, padding: const EdgeInsets.all(6),
            decoration: BoxDecoration(color: Brand.blue, border: Border.all(color: Brand.outline, width: Brand.line), borderRadius: BorderRadius.circular(13)),
            child: Image.asset('assets/brand-mark.png', excludeFromSemantics: true),
          ),
        ),
        const SizedBox(width: 12),
        Flexible(child: Text(context.texts.brand, style: context.font(21, weight: 900, height: 1, spacing: -.4), maxLines: 1, overflow: TextOverflow.ellipsis)),
      ]);
}

/// Changes the language straight away.
class LanguageMenu extends StatelessWidget {
  const LanguageMenu({super.key});

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    return MenuAnchor(
      style: const MenuStyle(
        backgroundColor: WidgetStatePropertyAll(Brand.white),
        shape: WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(14)), side: Brand.border)),
      ),
      menuChildren: [
        for (final language in Language.values)
          Semantics(
            selected: language == session.language,
            child: MenuItemButton(
              onPressed: () => session.setLanguage(language),
              trailingIcon: language == session.language ? const Icon(Icons.check, size: 20) : const SizedBox(width: 20),
              child: Text(language.label, locale: language.locale, style: Brand.font(language, 17, weight: 650)),
            ),
          ),
      ],
      builder: (context, menu, _) => Semantics(
        label: context.texts.language,
        child: OutlinedButton.icon(
          onPressed: () => menu.isOpen ? menu.close() : menu.open(), icon: const Icon(Icons.language, size: 20), label: Text(session.language.label),
          style: OutlinedButton.styleFrom(backgroundColor: Brand.white, padding: const EdgeInsets.symmetric(horizontal: 14)),
        ),
      ),
    );
  }
}

/// One of a few choices next to each other.
class ChoiceButton extends StatelessWidget {
  const ChoiceButton(this.label, {super.key, required this.isChosen, required this.onPressed});

  final String label;
  final bool isChosen;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => Semantics(
        selected: isChosen,
        child: OutlinedButton(
          onPressed: onPressed,
          style: OutlinedButton.styleFrom(backgroundColor: isChosen ? Brand.sun : Brand.white, padding: const EdgeInsets.symmetric(horizontal: 14)),
          child: Text(label),
        ),
      );
}

/// An outlined panel. With [onTap] the whole of it is a button.
class Panel extends StatelessWidget {
  const Panel({super.key, required this.child, this.onTap, this.color = Brand.white, this.padding = const EdgeInsets.all(20)});

  final Widget child;
  final VoidCallback? onTap;
  final Color color;
  final EdgeInsets padding;

  @override
  Widget build(BuildContext context) => Material(
        color: color, clipBehavior: Clip.antiAlias,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18), side: Brand.border),
        child: onTap == null
            ? Padding(padding: padding, child: child)
            : InkWell(onTap: onTap, hoverColor: Brand.skyLight, child: Padding(padding: padding, child: child)),
      );
}

/// A list with nothing in it yet.
class EmptyScene extends StatelessWidget {
  const EmptyScene({super.key, required this.scene, required this.message, this.action});

  final String scene;
  final String message;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Scene(scene, height: 260), const SizedBox(height: 16),
            Heading(message, style: context.type.headlineSmall),
            if (action != null) ...[const SizedBox(height: 20), action!],
          ]),
        ),
      );
}

/// Somewhere to put the focus when what had it is gone. It is not a stop for the tab key.
class Landing extends StatelessWidget {
  const Landing(this.focus, {super.key, required this.child});

  final FocusNode focus;
  final Widget child;

  @override
  Widget build(BuildContext context) => MergeSemantics(child: Focus(focusNode: focus, skipTraversal: true, child: child));
}

/// Ignores Enter and the space bar while they are held. The button that takes the focus next would be pressed too.
class OncePerPress extends StatelessWidget {
  const OncePerPress({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) => Focus(
        canRequestFocus: false, skipTraversal: true, includeSemantics: false,
        onKeyEvent: (_, event) => event is KeyRepeatEvent && {LogicalKeyboardKey.enter, LogicalKeyboardKey.numpadEnter, LogicalKeyboardKey.space}.contains(event.logicalKey)
            ? KeyEventResult.handled : KeyEventResult.ignored,
        child: child,
      );
}

/// For what the server writes in the customer's language, and has to be asked for again when they choose another.
mixin FollowsLanguage<T extends StatefulWidget> on State<T> {
  Language? _language;

  void readAgain();

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final chosen = context.session.language;
    if (_language != null && _language != chosen) readAgain();
    _language = chosen;
  }
}

/// Loads something, shows it, and offers another try when that fails.
class Loaded<T> extends StatefulWidget {
  const Loaded({super.key, required this.load, required this.builder});

  final Future<T> Function() load;
  final Widget Function(BuildContext context, T value, Future<void> Function() reload) builder;

  @override
  State<Loaded<T>> createState() => _LoadedState<T>();
}

class _LoadedState<T> extends State<Loaded<T>> with FollowsLanguage {
  T? _value;
  ApiFailure? _failure;

  /// Counts the questions, because an earlier answer may be in another language.
  int _asked = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_reload());
  }

  /// What is shown already stays when this fails.
  @override
  void readAgain() => unawaited(_reload(keepsValue: true));

  Future<void> _reload({bool keepsValue = false}) async {
    final asked = ++_asked;
    try {
      final value = await widget.load();
      if (mounted && asked == _asked) setState(() { _value = value; _failure = null; });
    } on ApiFailure catch (failure) {
      if (mounted && asked == _asked && !(keepsValue && _value != null)) setState(() => _failure = failure);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_failure case final failure?) {
      return EmptyScene(
        scene: 'error', message: failureText(context.texts, failure),
        action: OutlinedButton(
          onPressed: () { setState(() { _failure = null; _value = null; }); unawaited(_reload()); }, child: Text(context.texts.retry)),
      );
    }
    final value = _value;
    if (value == null) return const Center(child: Padding(padding: EdgeInsets.all(64), child: CircularProgressIndicator()));
    return widget.builder(context, value, _reload);
  }
}

/// A form that is sent once at a time and says what went wrong.
mixin Sending<T extends StatefulWidget> on State<T> {
  final form = GlobalKey<FormState>();
  bool isBusy = false;
  String? error;

  /// Returns true when the work succeeded.
  Future<bool> send(Future<void> Function() work, {bool checksForm = true}) async {
    if (isBusy || (checksForm && !(form.currentState?.validate() ?? true))) return false;
    // The button cannot be pressed meanwhile, and its focus would go back to the last box and open the keyboard again.
    // Only a box or button gives it up: without the page's own scope, Tab would no longer go anywhere.
    final focus = FocusManager.instance.primaryFocus;
    if (focus is! FocusScopeNode) focus?.unfocus();
    setState(() { isBusy = true; error = null; });
    try {
      await work();
      return true;
    } on ApiFailure catch (failure) {
      if (mounted) setState(() => error = failureText(context.texts, failure));
      return false;
    } finally {
      if (mounted) setState(() => isBusy = false);
    }
  }

  String? notBlank(String value) => value.trim().isEmpty ? context.texts.errorRequired : null;
  String? validEmail(String value) => RegExp(r'^\S+@\S+\.\S+$').hasMatch(value.trim()) ? null : context.texts.errorEmail;
}

/// Opens a dialog about the page at [context]. It goes when that page does, and then the answer is null.
Future<T?> showAbout<T>(BuildContext context, WidgetBuilder builder) async {
  final page = ModalRoute.of(context);
  final addresses = GoRouter.of(context).routerDelegate;
  ModalRoute<Object?>? dialog;
  bool isPageGone() => !context.mounted || !(page?.isActive ?? true);
  // The back button of a browser changes the page below and leaves a dialog where it is.
  void follow() => WidgetsBinding.instance.addPostFrameCallback((_) {
        final open = dialog;
        if (isPageGone() && open != null && open.isActive) open.navigator?.removeRoute(open);
      });
  addresses.addListener(follow);
  try {
    final answer = await showDialog<T>(
      context: context,
      builder: (context) {
        dialog = ModalRoute.of(context);
        return builder(context);
      },
    );
    return isPageGone() ? null : answer;
  } finally {
    addresses.removeListener(follow);
  }
}

/// Asks a question about the page at [context]. When that page goes, the answer is no.
/// A [warning] says what cannot be undone.
Future<bool> confirm(BuildContext context, {required String title, String? detail, String? warning, Widget? content, required String action, String? keep}) async =>
    await showAbout<bool>(
      context,
      (context) => AlertDialog(
        // With large text a question is longer than a phone. The buttons scroll with it, or they would leave it no room.
        scrollable: true,
        title: Text(title),
        content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          ?content ?? (warning != null ? ErrorNote(warning) : detail == null ? null : Text(detail)),
          const SizedBox(height: 24),
          Align(
            alignment: AlignmentDirectional.centerEnd,
            child: OverflowBar(alignment: MainAxisAlignment.end, overflowAlignment: OverflowBarAlignment.end, spacing: 8, overflowSpacing: 8, children: [
              TextButton(onPressed: () => Navigator.pop(context, false), child: Text(keep ?? context.texts.cancel)),
              OutlinedButton(
                onPressed: () => Navigator.pop(context, true),
                style: warning == null ? null : OutlinedButton.styleFrom(foregroundColor: Brand.error), child: Text(action)),
            ]),
          ),
        ]),
      ),
    ) ?? false;

/// The frame around a form in a dialog.
class FormDialog extends StatelessWidget {
  const FormDialog({super.key, required this.title, required this.children, required this.action, required this.onSend, required this.isBusy, this.error});

  final String title;
  final List<Widget> children;
  final String action;
  /// Null while something is missing.
  final VoidCallback? onSend;
  final bool isBusy;
  final String? error;

  @override
  Widget build(BuildContext context) => Dialog(
        insetPadding: const EdgeInsets.all(16),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 480),
          child: PageScroll(
            // On the narrowest phone a word of a title in large text needs the room.
            padding: EdgeInsets.all(context.isWide ? 24 : 20),
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Heading(title, style: context.type.headlineSmall), const SizedBox(height: 20),
              ErrorNote(error),
              for (final child in children) ...[child, const SizedBox(height: 18)],
              const SizedBox(height: 6),
              Wrap(spacing: 12, runSpacing: 12, children: [
                SunButton(label: action, onPressed: onSend, isBusy: isBusy),
                TextButton(onPressed: () => Navigator.pop(context), child: Text(context.texts.cancel)),
              ]),
            ]),
          ),
        ),
      );
}

/// Marks the pages of a journey that books a stay, then a flight. Each is paid for by itself.
const bothParameter = 'both';

/// Where the customer is in that journey.
class JourneyStep extends StatelessWidget {
  const JourneyStep({super.key, required this.isFlight});

  final bool isFlight;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Text(isFlight ? context.texts.stepTwoOfTwo : context.texts.stepOneOfTwo, style: context.type.titleSmall),
      );
}

String clockText(BuildContext context, DateTime time) => DateFormat.jm(Localizations.localeOf(context).toLanguageTag()).format(time);

String dateText(BuildContext context, DateTime date) => DateFormat('EEE d MMM y', Localizations.localeOf(context).toLanguageTag()).format(date);

/// Without the year, for a trip that is less than a year away.
String shortDate(BuildContext context, DateTime date, {bool withWeekday = false}) {
  final locale = Localizations.localeOf(context).toLanguageTag();
  if (locale.startsWith('zh')) return (withWeekday ? DateFormat.MMMEd(locale) : DateFormat.MMMd(locale)).format(date);
  return DateFormat(withWeekday ? 'EEE d MMM' : 'd MMM', locale).format(date);
}

String tripDates(BuildContext context, DateTime? start, DateTime? end) => switch ((start, end)) {
      (final start?, final end?) => '${dateText(context, start)} – ${dateText(context, end)}',
      (final day?, null) || (null, final day?) => dateText(context, day),
      _ => context.texts.noDates,
    };

/// "AUD 1,234.50", with the customer's own separators. The code is spelled out because many currencies share a sign.
///
/// [isShort] leaves out cents that are zero, as in "AUD 20 off".
String moneyText(BuildContext context, Money money, {bool isShort = false}) {
  final locale = Localizations.localeOf(context).toLanguageTag();
  final digits = isShort && money.amount == money.amount.roundToDouble() ? 0 : NumberFormat.simpleCurrency(name: money.currency).decimalDigits ?? 2;
  return '${money.currency} ${NumberFormat.decimalPatternDigits(locale: locale, decimalDigits: digits).format(money.amount)}';
}

/// "1,234 points", or up to three decimals when they are not whole, with a sign below zero. [isChange] puts one before what was added, too.
/// The sign is also handed over by itself, for a language that says "two points" in one word.
String pointsText(BuildContext context, num points, {bool isChange = false}) {
  final digits = NumberFormat.decimalPattern(Localizations.localeOf(context).toLanguageTag()).format(points.abs());
  final sign = points < 0 ? '−' : isChange && points > 0 ? '+' : '';
  return context.texts.pointsCount(points.abs(), sign, sign.isEmpty ? digits : asWritten(context, '$sign$digits'));
}

/// What stands between thousands in the customer's language.
String thousandsMark(BuildContext context) => NumberFormat.decimalPattern(Localizations.localeOf(context).toLanguageTag()).symbols.GROUP_SEP;

/// "12.5%", as the customer's language writes it.
String percentText(BuildContext context, double percentage) =>
    (NumberFormat.percentPattern(Localizations.localeOf(context).toLanguageTag())..maximumFractionDigits = 2).format(percentage / 100);

/// Scrolls what does not fit. Use this for every page and dialog, not a plain scroll view.
///
/// Flutter's web engine keeps the last scroll offset when a page becomes short enough to fit, and then puts the clickable
/// area of every button that far below its drawing. It clears the offset if it first hears that the page is at the top, so
/// the page stays scrollable, by empty space at the end, for one more frame.
class PageScroll extends StatefulWidget {
  const PageScroll({super.key, required this.child, this.padding = EdgeInsets.zero});

  final Widget child;
  final EdgeInsets padding;

  @override
  State<PageScroll> createState() => _PageScrollState();
}

class _PageScrollState extends State<PageScroll> {
  bool _hasScrolled = false;

  /// The height of the page while the last offset is being cleared, and null at any other time.
  double? _clearing;

  bool _measured(ScrollMetricsNotification change) {
    if (change.depth != 0) return false;
    final scrolls = change.metrics.maxScrollExtent > 0;
    if (_clearing != null) {
      if (scrolls) setState(() => _clearing = null);
      return false;
    }
    if (_hasScrolled && !scrolls) setState(() => _clearing = change.metrics.viewportDimension);
    _hasScrolled = scrolls;
    return false;
  }

  @override
  Widget build(BuildContext context) => NotificationListener<ScrollMetricsNotification>(
        onNotification: _measured,
        // A dialog is as tall as what it holds, so its height is held still meanwhile.
        child: SizedBox(
          height: _clearing,
          child: SingleChildScrollView(padding: widget.padding + EdgeInsets.only(bottom: _clearing == null ? 0 : _clearing! + 1), child: widget.child),
        ),
      );
}

class BackLink extends StatelessWidget {
  const BackLink(this.label, this.onPressed, {super.key});

  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) =>
      TextButton.icon(onPressed: onPressed, icon: const Icon(Icons.arrow_back, size: 20), label: Text(label));
}

/// A name or address from a supplier. The marks keep its own order, such as a street number first, inside right-to-left text.
String asWritten(BuildContext context, String text) => Directionality.of(context) == TextDirection.rtl ? '\u2066$text\u2069' : text;

/// Keeps each supplier's or date's own direction, whichever language surrounds it.
String ownDirection(BuildContext context, String text) => Directionality.of(context) == TextDirection.rtl ? '\u2068$text\u2069' : text;

/// Something to type in elsewhere, with a button that copies it.
class CopyLine extends StatelessWidget {
  const CopyLine(this.label, this.text, {super.key});

  final String label;
  final String text;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(label, style: context.font(16, color: Brand.muted)),
        Row(children: [
          Expanded(child: SelectionArea(child: Text(text, textDirection: TextDirection.ltr, style: context.font(16, weight: 650)))),
          TextButton(
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: text));
              if (context.mounted) context.say(context.texts.copied);
            },
            child: Text(context.texts.copy, semanticsLabel: '${context.texts.copy} $label')),
        ]),
      ]);
}

/// A label above what it describes.
class Fact extends StatelessWidget {
  const Fact(this.label, this.values, {super.key}) : link = null;
  Fact.link(this.label, String value, Uri this.link, {super.key}) : values = [value];

  final String label;
  final List<String> values;

  /// Opened by a tap, such as to call a number.
  final Uri? link;

  @override
  Widget build(BuildContext context) {
    final style = context.font(17, weight: 650, color: link == null ? Brand.ink : Brand.blue);
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(label, style: context.font(16, color: Brand.muted)),
      // A phone number reads from the left in every language.
      for (final value in values) Text(link == null ? ownDirection(context, value) : asWritten(context, value), style: style),
    ]);
    return MergeSemantics(
      child: link == null ? words : Semantics(link: true, child: InkWell(onTap: () => context.session.openLink(link!), child: words)),
    );
  }
}

/// Things side by side in even columns, as many as fit, up to three.
class FactGrid extends StatelessWidget {
  const FactGrid(this.facts, {super.key, required this.minimumWidth, this.gap = 14});

  final List<Widget> facts;
  final double minimumWidth;

  /// Between one row and the next.
  final double gap;

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (context, size) {
        const between = 16.0;
        final columns = ((size.maxWidth + between) / (minimumWidth + between)).floor().clamp(1, 3);
        return Column(spacing: gap, children: [
          for (var start = 0; start < facts.length; start += columns)
            Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: between, children: [
              for (var index = start; index < start + columns; index++) Expanded(child: index < facts.length ? facts[index] : const SizedBox.shrink()),
            ]),
        ]);
      });
}

/// A short, coloured mark that stands out in a list.
class Tag extends StatelessWidget {
  const Tag(this.label, {super.key, required this.icon, required this.color, required this.fill});
  const Tag.good(this.label, {super.key, required this.icon}) : color = Brand.ok, fill = Brand.okPale;
  const Tag.caution(this.label, {super.key, required this.icon}) : color = Brand.caution, fill = Brand.cautionPale;

  final String label;
  final IconData icon;
  final Color color;
  final Color fill;

  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsetsDirectional.fromSTEB(8, 4, 11, 4),
        decoration: BoxDecoration(color: fill, border: Border.all(color: color, width: 1.5), borderRadius: BorderRadius.circular(9)),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Icon(icon, size: 18, color: color), const SizedBox(width: 6),
          Flexible(child: Text(label, style: context.font(16, weight: 700, height: 1.25, color: color))),
        ]),
      );
}

/// Dates in Arabic use the same digits as the prices and booking references beside them.
void useOneKindOfDigits() => DateFormat.useNativeDigitsByDefaultFor('ar', false);

/// Turns the page's accessibility tree on from the start, so nobody has to find the switch for it.
void alwaysDescribe() => RendererBinding.instance.ensureSemantics();
