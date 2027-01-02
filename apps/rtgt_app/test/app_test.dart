import 'dart:async';
import 'dart:typed_data';

import 'dart:convert';
import 'dart:io';

import 'dart:ui' show SemanticsAction, SemanticsFlag;

import 'package:flutter/foundation.dart' show debugDefaultTargetPlatformOverride;
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter/services.dart' show FontLoader, LogicalKeyboardKey, MethodCall, SystemChannels, rootBundle;
import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show DateFormat;
import 'package:material_ui/material_ui.dart';
import 'package:rtgt_app/booking.dart' show Choice, Money, Product;
import 'package:rtgt_app/airline_logos.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:rtgt_app/api.dart';
import 'package:rtgt_app/app.dart';
import 'package:rtgt_app/extras.dart';
import 'package:rtgt_app/fields.dart';
import 'package:rtgt_app/flight_view.dart';
import 'package:rtgt_app/hotel_view.dart';
import 'package:rtgt_app/files.dart';
import 'package:rtgt_app/l10n/app_localizations.dart';
import 'package:rtgt_app/language.dart';
import 'package:rtgt_app/licences.dart';
import 'package:rtgt_app/photos.dart';
import 'package:rtgt_app/rewards.dart';
import 'package:rtgt_app/screens/bookings.dart';
import 'package:rtgt_app/screens/checkout.dart';
import 'package:rtgt_app/screens/esim_planner.dart';
import 'package:rtgt_app/screens/esims.dart';
import 'package:rtgt_app/screens/help.dart';
import 'package:rtgt_app/screens/my_esims.dart';
import 'package:rtgt_app/screens/payout.dart';
import 'package:rtgt_app/screens/register.dart';
import 'package:rtgt_app/screens/rewards.dart';
import 'package:rtgt_app/screens/search.dart';
import 'package:rtgt_app/screens/sign_in.dart';
import 'package:rtgt_app/screens/trips.dart';
import 'package:rtgt_app/session.dart';
import 'package:rtgt_app/theme.dart';
import 'package:rtgt_app/widgets.dart';

import 'fake_api.dart';

void main() {
  setUpAll(() async {
    for (final (family, file) in [('Gabarito', 'gabarito/Gabarito'), ('Baloo Bhaijaan 2', 'baloo/BalooBhaijaan2')]) {
      await (FontLoader(family)..addFont(rootBundle.load('assets/fonts/$file.ttf'))).load();
    }
  });

  final opened = <Uri>[];
  final links = <Uri>[];
  var picked = <PickedFile>[];
  PickedFile file(String name, [int size = 2048]) => PickedFile(name, size, () async => Uint8List(size));
  const phone = Size(360, 740);
  const desktop = Size(1280, 800);

  Future<Session> open(WidgetTester tester, FakeApi api, {String at = '/', Size size = phone, Language language = Language.english, List<Language>? saved}) async {
    tester.view
      ..physicalSize = size
      ..devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final session = Session(Api(api.client, Uri.parse('https://app.example.com/')), language: language, saveLanguage: saved?.add, openPage: (page) async => opened.add(page), openLink: (link) async => links.add(link), pickFiles: () async => picked);
    await tester.pumpWidget(RtgtApp(session: session, initialLocation: at));
    await tester.pumpAndSettle();
    return session;
  }

  Finder field(String label) => find.descendant(of: find.bySemanticsLabel(RegExp('^${RegExp.escape(label)}')), matching: find.byType(TextField)).first;
  Future<void> type(WidgetTester tester, Map<String, String> values) async {
    for (final MapEntry(:key, :value) in values.entries) {
      await tester.enterText(field(key), value);
    }
  }

  Future<void> press(WidgetTester tester, String label) async {
    final button = find.ancestor(of: find.text(label), matching: find.byWidgetPredicate((widget) => widget is ButtonStyleButton)).last;
    await tester.ensureVisible(button);
    await tester.pumpAndSettle();
    await tester.tap(button);
    await tester.pumpAndSettle();
  }

  Future<void> tick(WidgetTester tester, String label) async {
    await tester.ensureVisible(find.text(label));
    await tester.pumpAndSettle();
    await tester.tap(find.text(label));
    await tester.pumpAndSettle();
  }

  bool isTicked(WidgetTester tester) => tester.widget<Checkbox>(find.byType(Checkbox)).value!;
  bool isEnabled(WidgetTester tester, String label) =>
      tester.widget<ButtonStyleButton>(find.ancestor(of: find.text(label), matching: find.byWidgetPredicate((widget) => widget is ButtonStyleButton)).last).enabled;

  /// As when the person looks at another tab or app, and then at this one again.
  Future<void> comeBack(WidgetTester tester) async {
    for (final state in [AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await tester.pumpAndSettle();
  }

  /// As the back button of a browser does it.
  Future<void> browseTo(WidgetTester tester, String path) async {
    await tester.binding.defaultBinaryMessenger.handlePlatformMessage(SystemChannels.navigation.name,
        SystemChannels.navigation.codec.encodeMethodCall(MethodCall('pushRouteInformation', {'location': path, 'state': null})), (_) {});
    await tester.pumpAndSettle();
  }

  Future<void> suggest(WidgetTester tester, Finder box, String text, String option) async {
    await tester.ensureVisible(box);
    await tester.enterText(box, text);
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    await tester.tap(find.text(option).last);
    await tester.pumpAndSettle();
  }

  Future<void> signIn(WidgetTester tester, {String password = FakeApi.password}) async {
    await type(tester, {'Email': FakeApi.email, 'Password': password});
    await press(tester, 'Sign in');
  }

  testWidgets('signs in and shows the trips', (tester) async {
    final api = FakeApi()..trips.add({'id': 'a', 'title': 'Hobart', 'primaryDestination': 'Tasmania', 'startDate': '2027-01-09', 'endDate': null, 'status': 'Planning'});
    await open(tester, api);
    expect(find.text('Forgot your password?'), findsOneWidget);
    await signIn(tester);
    expect(find.text('Hobart'), findsOneWidget);
    expect(find.text('Sat 9 Jan 2027'), findsOneWidget);
  });

  testWidgets('goes back to the trips from the name at the top', (tester) async {
    for (final size in [phone, desktop]) {
      for (final path in ['/help/new', '/account', '/trips/a']) {
        final api = FakeApi(isSignedIn: true);
        api.trips.add({'id': 'a', 'title': 'Hobart', 'primaryDestination': 'Tasmania', 'startDate': null, 'endDate': null, 'status': 'Planning'});
        await open(tester, api, at: path, size: size);
        await tester.tap(find.text('Ready To Go Travel'));
        await tester.pumpAndSettle();
        expect(find.byType(TripsPage), findsOneWidget, reason: path);
        await tester.pumpWidget(const SizedBox());
      }
    }
  });

  testWidgets('says why signing in failed', (tester) async {
    final api = FakeApi();
    await open(tester, api);
    await press(tester, 'Sign in');
    expect(find.text('Enter an email address'), findsOneWidget);
    await signIn(tester, password: 'wrong');
    expect(find.text("That email and password don't match."), findsOneWidget);
    api.isOffline = true;
    await signIn(tester);
    expect(find.textContaining("We can't reach"), findsOneWidget);
  });

  testWidgets('asks for the second step', (tester) async {
    await open(tester, FakeApi()..hasTwoStep = true);
    await signIn(tester);
    await type(tester, {'Code from your authenticator app': '1'});
    await press(tester, 'Sign in');
    expect(find.text('That code is wrong or has expired.'), findsOneWidget);
    await type(tester, {'Code from your authenticator app': '1234 5678'});
    await press(tester, 'Sign in');
    expect(find.text('Your trips'), findsOneWidget);
  });

  testWidgets('opens the trips after signing out and in again', (tester) async {
    await open(tester, FakeApi(), at: '/account');
    await signIn(tester);
    expect(find.text('Close account'), findsOneWidget);
    await press(tester, 'Sign out');
    await signIn(tester);
    expect(find.text('Your trips'), findsOneWidget);
  });

  testWidgets('registers, confirms the address and starts a profile', (tester) async {
    final api = FakeApi();
    await open(tester, api, language: Language.english);
    await press(tester, 'Create an account');
    await type(tester, {'Your name': 'Marlowe', 'Email': FakeApi.email, 'Password': 'short'});
    await press(tester, 'Create an account');
    expect(find.text('Use at least 12 characters'), findsOneWidget);
    await type(tester, {'Password': FakeApi.password});
    await press(tester, 'Create an account');
    expect(find.text('We sent a code to ${FakeApi.email}.'), findsOneWidget);
    await type(tester, {'Code': FakeApi.code});
    await press(tester, 'Confirm email');
    expect(find.text('Welcome aboard'), findsOneWidget);
    await press(tester, 'Get started');
    expect(api.hasProfile, isFalse);
    await tester.ensureVisible(find.byType(Checkbox));
    await tester.tap(find.byType(Checkbox));
    await press(tester, 'Get started');
    expect(find.text('No trips yet'), findsOneWidget);
  });

  testWidgets('hides registration while it is closed', (tester) async {
    await open(tester, FakeApi(registrationOpen: false), at: '/register');
    expect(find.text('Forgot your password?'), findsOneWidget);
    expect(find.text('Create an account'), findsNothing);
  });

  testWidgets('resets a password', (tester) async {
    await open(tester, FakeApi(), at: '/reset-password');
    await type(tester, {'Email': FakeApi.email});
    await press(tester, 'Send code');
    await type(tester, {'Code': FakeApi.code, 'New password': 'another long password'});
    await press(tester, 'Change password');
    expect(find.text('Your password is changed. Sign in with the new one.'), findsOneWidget);
  });

  testWidgets('returns to the page that was asked for, but never to another site', (tester) async {
    final api = FakeApi();
    await open(tester, api, at: '/travellers');
    await signIn(tester);
    expect(find.text('No travellers yet'), findsOneWidget);

    api.isSignedIn = false;
    await tester.pumpWidget(const SizedBox());
    await open(tester, api, at: '/sign-in?from=https%3A%2F%2Fevil.example%2Ftrips');
    await signIn(tester);
    expect(find.text('Your trips'), findsOneWidget);
  });

  testWidgets('goes back to signing in when the session has ended', (tester) async {
    final api = FakeApi(isSignedIn: true);
    await open(tester, api);
    api.isSignedIn = false;
    await tester.tap(find.byIcon(Icons.group_outlined));
    await tester.pumpAndSettle();
    expect(find.text('Forgot your password?'), findsOneWidget);
  });

  testWidgets('adds a trip and a traveller', (tester) async {
    final api = FakeApi(isSignedIn: true);
    await open(tester, api, size: desktop);
    await press(tester, 'New trip');
    await type(tester, {'Trip name': 'Japan', 'Destination (optional)': 'Kyoto'});
    await press(tester, 'Save');
    expect(find.text('Kyoto'), findsOneWidget);
    expect(find.text('Archive trip'), findsOneWidget);

    await press(tester, 'Travellers');
    await press(tester, 'Add traveller');
    await type(tester, {'Given names': 'Sam', 'Family name': 'Taylor'});
    await tester.tap(find.byType(Checkbox));
    await tester.pumpAndSettle();
    await press(tester, 'Save');
    expect(find.text('Confirm that you may book for them.'), findsOneWidget);
    await tester.tap(find.byType(Checkbox).last);
    await press(tester, 'Save');
    expect(find.text('Sam Taylor'), findsOneWidget);
    expect(find.text('Under 18'), findsOneWidget);
  });

  testWidgets('turns two-step sign-in on', (tester) async {
    await open(tester, FakeApi(isSignedIn: true), at: '/account');
    expect(find.text('Off'), findsOneWidget);
    await press(tester, 'Turn on');
    await type(tester, {'Enter your password': FakeApi.password});
    await press(tester, 'Continue');
    expect(find.text('SETUPKEY'), findsOneWidget);
    expect(find.textContaining('one-1'), findsOneWidget);
    await type(tester, {'Code from your authenticator app': FakeApi.code});
    await press(tester, 'Turn on');
    expect(find.text('On'), findsOneWidget);
  });

  testWidgets('lines up the buttons on the account page', (tester) async {
    await open(tester, FakeApi(isSignedIn: true), at: '/account', size: const Size(1280, 2000));
    final signOut = tester.getRect(find.widgetWithText(OutlinedButton, 'Sign out'));
    expect(signOut.right, moreOrLessEquals(tester.getRect(find.byType(SunButton).last).right));
    final save = tester.getRect(find.widgetWithText(SunButton, 'Save'));
    final mobile = tester.getRect(field('Mobile number'));
    expect(save.left, moreOrLessEquals(mobile.left));
    expect(save.top, greaterThan(mobile.bottom));
  });

  testWidgets('saves contact details, and clears them', (tester) async {
    final api = FakeApi(isSignedIn: true);
    await open(tester, api, at: '/account');
    await type(tester, {'Given names': 'Sam', 'Family name': 'Taylor', 'Country code': '+61', 'Mobile number': '0400 000 000'});
    await press(tester, 'Save');
    expect(api.contact, {'givenName': 'Sam', 'familyName': 'Taylor', 'phoneCountryCode': '61', 'phoneNumber': '400000000'});
    await press(tester, 'Clear');
    expect(api.contact.values, everyElement(isNull));
    expect(tester.widget<TextField>(field('Given names')).controller!.text, isEmpty);
    expect(find.text('Clear'), findsNothing);
  });

  testWidgets('lists the coupons that the customer has', (tester) async {
    final copies = <Object?>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copies.add((call.arguments as Map)['text']);
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
    final api = FakeApi(isSignedIn: true)..coupons.addAll([
      FakeApi.coupon(), FakeApi.coupon(code: 'RTGT-SECOND', kind: 'percentage', value: 12.5, maximum: 15.5, minimum: 1200, terms: 'Hotels only.'),
    ]);
    await open(tester, api, at: '/account');
    for (final text in ['Coupons', FakeApi.couponCode, 'AUD 20 off', 'One stay booked with us.', 'RTGT-SECOND', '12.5% off, up to AUD 15.50', 'Minimum spend AUD 1,200', 'Hotels only.']) {
      expect(find.text(text), findsOneWidget, reason: text);
    }
    expect(find.text('Valid until Wed 30 June 2027'), findsNWidgets(2));
    expect(find.textContaining('Minimum spend'), findsOneWidget);
    await press(tester, 'Copy');
    expect(copies, ['RTGT-SECOND']);
    expect(find.text('Copied'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
    api.locale = 'ar';
    await open(tester, api, at: '/account');
    expect(find.text('خصم AUD 20'), findsOneWidget);
    expect(find.text('\u2068Hotels only.\u2069'), findsOneWidget);
    expect(tester.widget<Text>(find.text(FakeApi.couponCode)).textDirection, TextDirection.ltr);
  });

  testWidgets('keeps the account page as it is without coupons', (tester) async {
    final api = FakeApi(isSignedIn: true);
    await open(tester, api, at: '/account');
    expect(api.calls, contains('GET v1/me/coupons'));
    expect(find.text('Coupons'), findsNothing);
    await tester.pumpWidget(const SizedBox());
    api.refusals['GET v1/me/coupons'] = (500, {'code': 'request_failed'});
    await open(tester, api..coupons.add(FakeApi.coupon()), at: '/account');
    expect(find.text('Coupons'), findsNothing);
    expect(find.text('Two-step sign-in'), findsOneWidget);
    expect(find.byType(EmptyScene), findsNothing);
    expect(find.text('Something went wrong. Try again.'), findsNothing);
  });

  testWidgets('signs a closed account out', (tester) async {
    await open(tester, FakeApi()..isClosed = true);
    await signIn(tester);
    expect(find.text('This account is closed.'), findsOneWidget);
  });

  testWidgets('offers another try when the API cannot be reached', (tester) async {
    final api = FakeApi()..isOffline = true;
    await open(tester, api);
    api.isOffline = false;
    await press(tester, 'Try again');
    expect(find.text('Forgot your password?'), findsOneWidget);
  });

  test('can draw every airline logo it ships', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    expect(airlineLogos.keys, containsAll(['QF', 'JQ', 'VA', 'NZ', 'SQ', 'EK']));
    expect({for (final file in Directory('assets/airlines').listSync()) if (file.path.endsWith('.svg')) file.uri.pathSegments.last}, {for (final slug in airlineLogos.values) '$slug.svg'});
    for (final slug in airlineLogos.values.toSet()) {
      final picture = await vg.loadPicture(SvgStringLoader(File('assets/airlines/$slug.svg').readAsStringSync()), null);
      expect(picture.size.shortestSide, greaterThan(0), reason: slug);
      picture.picture.dispose();
    }
  });

  test('counts days by the calendar, also where the clocks change', () {
    // Only tells more than UTC would on a computer whose clocks do change.
    for (var day = 1; day <= 365; day++) {
      expect(daysBetween(DateTime(2027, 1, day), DateTime(2027, 1, day + 2)), 2);
      expect(daysBetween(DateTime(2027, 1, day, 23, 30), DateTime(2027, 1, day + 1, 0, 10)), 1);
    }
  });

  test('drops the first zero of a phone number, except where it belongs to the number', () {
    String typed(String dialCode, String phone) => Contact.typed(givenName: '', familyName: '', dialCode: dialCode, phone: phone).phone;
    expect(typed('+61', '0400 000 000'), '400000000');
    expect(typed('39', '06 1234 5678'), '0612345678');
    for (final (code, phone) in [('378', '0549886377'), ('225', '0712345678'), ('226', '07921370'), ('229', '0195123456'), ('241', '06031234'), ('242', '061234567'), ('992', '099407972')]) {
      expect(typed(code, phone), phone, reason: code);
      expect(readRecipientAccount('Revolut', '+$code$phone'), '+$code$phone', reason: 'also for a payout');
    }
    // Gabon's nine digits at home are eight from abroad, and the eight of before keep their zero.
    expect(typed('+241', '065 38 18 41'), '65381841');
    expect(typed('241', '65381841'), '65381841');
    expect(typed('241', '06763339'), '06763339');
  });

  // Flutter's web engine keeps the last scroll offset of a page that stops scrolling, and puts every button's
  // clickable area that far from where it is drawn. It has to hear that the page is at the top first.
  testWidgets('goes back to the top for clicks before a page stops scrolling', (tester) async {
    final height = ValueNotifier<double>(2000);
    addTearDown(height.dispose);
    await tester.pumpWidget(MaterialApp(
      home: PageScroll(child: ValueListenableBuilder(valueListenable: height, builder: (_, value, _) => SizedBox(height: value, child: const Text('Page'))))));
    ({double at, bool scrolls}) described() {
      final page = find.semantics.byFlag(SemanticsFlag.hasImplicitScrolling).evaluate().single.getSemanticsData();
      return (at: page.scrollPosition!, scrolls: page.hasAction(SemanticsAction.scrollUp) || page.hasAction(SemanticsAction.scrollDown));
    }

    await tester.drag(find.byType(PageScroll), const Offset(0, -700));
    await tester.pumpAndSettle();
    expect(described(), (at: 700.0, scrolls: true));
    height.value = 100;
    final seen = [for (var frame = 0; frame < 4; frame++) await tester.pump().then((_) => described())];
    expect(seen, contains((at: 0.0, scrolls: true)));
    expect(seen.last, (at: 0.0, scrolls: false));
    expect(tester.binding.hasScheduledFrame, isFalse);
  });

  test('shows hotel pictures from our own address only', () {
    final base = Uri.parse('https://app.example.com/');
    expect(pictureAddress(base, 'https://static.cupid.travel/hotels/12.jpg', isSmall: true), Uri.parse('https://app.example.com/hotel-pictures/hotels/thumbnail/12.jpg'));
    expect(pictureAddress(base, 'https://static.cupid.travel/rooms-large-pictures/12.jpg'), Uri.parse('https://app.example.com/hotel-pictures/rooms-large-pictures/12.jpg'));
    expect(pictureAddress(base, 'https://elsewhere.example/hotels/12.jpg'), isNull);
    expect(pictureAddress(base, null), isNull);
  });

  group('booking', () {
    final leaves = dayOf(DateTime.now().add(const Duration(days: 20)));
    final returns = dayOf(DateTime.now().add(const Duration(days: 23)));
    final trip = {'id': 'a', 'title': 'Hobart', 'primaryDestination': 'Hobart', 'startDate': leaves, 'endDate': returns, 'status': 'Planning'};
    final sam = {'id': 't1', 'givenName': 'Sam', 'familyName': 'Taylor', 'relationshipLabel': null, 'isMinor': false};
    FakeApi signedIn() => FakeApi(isSignedIn: true)..trips.add(trip)..travellers.add(sam);

    testWidgets('finds a stay, takes the details and goes to the payment page', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a', size: desktop);
      await press(tester, 'Find a stay');
      await press(tester, 'Search');
      expect(api.sent['POST v1/search/hotels'], containsPair('checkIn', leaves));
      expect(find.text('From AUD 450.50'), findsNWidgets(2));
      await tick(tester, 'Free cancellation only');
      expect(find.text('Harbour Hotel'), findsNothing);
      expect(find.textContaining('Free cancellation until'), findsOneWidget);
      await press(tester, 'See rooms');
      await press(tester, 'Choose');

      await press(tester, 'Continue');
      expect(api.calls, isNot(contains('POST v1/checkouts')));
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '0400 000 000'});
      await press(tester, 'Continue');
      expect(api.sent['POST v1/checkouts'], {'tripId': 'a', 'offerIds': ['o2'], 'travellerAssignments': [{'travellerId': 't1', 'roomNumber': 1, 'isLead': true}]});
      expect(find.text('Harbour Hotel'), findsOneWidget);
      expect(find.text('Check-in'), findsOneWidget);
      expect(find.text('9 Jan 2027'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Who is travelling?'), findsOneWidget);
      await press(tester, 'Continue');

      opened.clear();
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      await tick(tester, 'I accept this price and these conditions');
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/checkouts/b1/acceptance'],
          {'revisionNumber': 1, 'acceptedTotal': 450.5, 'currency': 'AUD', 'termsHash': 'hash', 'policyVersion': 'checkout-v1'});
      expect(api.sent['POST v1/checkouts/b1/payment-session'], {
        'contact': {'givenName': 'Sam', 'familyName': 'Taylor', 'email': FakeApi.email, 'phoneCountryCode': '61', 'phoneNumber': '400000000'}, 'returnTo': 'app',
      });
      expect(opened, [Uri.parse('https://api.example.com/pay/secret')]);
    });

    testWidgets('asks only for the contact details that are missing, and saves them when asked', (tester) async {
      final api = signedIn()..contact = {'givenName': 'Marlowe', 'familyName': 'Pemberton', 'phoneCountryCode': null, 'phoneNumber': null};
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      await press(tester, 'See rooms');
      await press(tester, 'Choose');
      expect(find.text('Marlowe Pemberton'), findsOneWidget);
      expect(find.text('Given names'), findsNothing);
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '0400 000 000'});
      await tick(tester, 'Save to my account');
      await press(tester, 'Continue');
      expect(api.contact, {'givenName': 'Marlowe', 'familyName': 'Pemberton', 'phoneCountryCode': '61', 'phoneNumber': '400000000'});

      // Next time there is nothing left to ask, but it can still be changed.
      await press(tester, 'Back');
      expect(find.text('Mobile number'), findsNothing);
      expect(find.text('+61 400000000'), findsOneWidget);
      await press(tester, 'Change');
      await type(tester, {'Given names': 'Alex'});
      await press(tester, 'Continue');
      expect(api.contact['givenName'], 'Marlowe');
      await tick(tester, 'I accept this price and these conditions');
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/checkouts/b1/payment-session']!['contact'],
          {'givenName': 'Alex', 'familyName': 'Pemberton', 'email': FakeApi.email, 'phoneCountryCode': '61', 'phoneNumber': '400000000'});
    });

    testWidgets('books a stay for the people it was priced for, not the ones in the form since', (tester) async {
      final api = signedIn()..travellers.add({...sam, 'id': 't2', 'givenName': 'Alex'});
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      await tester.tap(find.byTooltip('More: Adults'));
      await tester.pumpAndSettle();
      await press(tester, 'See rooms');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await tick(tester, 'Alex Taylor');
      await type(tester, {'Mobile number': '0400 000 000'});
      await press(tester, 'Continue');
      expect(api.calls, isNot(contains('POST v1/checkouts')));
    });

    testWidgets('sorts and filters stays, and marks what matters', (tester) async {
      final api = signedIn()..stays = [
        FakeApi.stay(id: 'a', name: 'Middle', price: 300, stars: 3, score: 9.4),
        FakeApi.stay(id: 'b', name: 'Dear', price: 500, stars: 5, score: null, hasBreakfast: false, freeUntil: '2027-01-05T00:00:00Z'),
        FakeApi.stay(id: 'c', name: 'Cheap', price: 100, stars: 2, score: 6.1, hasBreakfast: false),
      ];
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      List<String> order() => [for (final text in tester.widgetList<Text>(find.byType(Text))) if (const {'Middle', 'Dear', 'Cheap'}.contains(text.data)) text.data!];
      Future<void> sort(String option) async {
        await tester.ensureVisible(find.byType(DropdownButtonFormField<StaySort>));
        await tester.tap(find.byType(DropdownButtonFormField<StaySort>));
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      expect(order(), ['Cheap', 'Middle', 'Dear']);
      await sort('Most stars');
      expect(order(), ['Dear', 'Middle', 'Cheap']);
      await sort('Best guest score');
      expect(order(), ['Middle', 'Cheap', 'Dear']);
      expect(find.widgetWithText(Tag, 'Breakfast included'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Non-refundable'), findsNWidgets(2));
      expect(find.descendant(of: find.byType(Tag), matching: find.textContaining('Free cancellation until')), findsOneWidget);
      await tick(tester, 'Breakfast included only');
      expect(order(), ['Middle']);
      await tick(tester, 'Free cancellation only');
      expect(order(), isEmpty);
      expect(find.text('Nothing found for those details'), findsOneWidget);
    });

    testWidgets('finds hotels by what they are known to have and by distance', (tester) async {
      final api = signedIn()..stays = [
        FakeApi.stay(id: 'a', name: 'Far', price: 100, amenities: ['Pool', 'FreeWifi'], distance: 12.5),
        FakeApi.stay(id: 'b', name: 'Near', price: 300, amenities: ['WheelchairAccessible', 'Pool', 'SomethingNew'], distance: 0.4),
        FakeApi.stay(id: 'c', name: 'Unknown', price: 200),
      ];
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      List<String> order() => [for (final text in tester.widgetList<Text>(find.byType(Text))) if (const {'Far', 'Near', 'Unknown'}.contains(text.data)) text.data!];
      expect(order(), ['Far', 'Unknown', 'Near']);
      expect(find.textContaining('12.5 km from'), findsOneWidget);
      expect(find.textContaining(' km from'), findsNWidgets(2));
      // Only what one of them has can be picked.
      expect([for (final name in ['Free Wi-Fi', 'Pool', 'Wheelchair accessible', 'Restaurant']) find.text(name).evaluate().length], [1, 1, 1, 0]);
      await tester.ensureVisible(find.byType(DropdownButtonFormField<StaySort>));
      await tester.tap(find.byType(DropdownButtonFormField<StaySort>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Closest').last);
      await tester.pumpAndSettle();
      expect(order(), ['Near', 'Far', 'Unknown']);
      await tick(tester, 'Pool');
      expect(order(), ['Near', 'Far']);
      await tick(tester, 'Wheelchair accessible');
      expect(order(), ['Near']);
      await tick(tester, 'Free Wi-Fi');
      expect(order(), isEmpty);
    });

    testWidgets('offers no distance or facilities when none are known', (tester) async {
      await open(tester, signedIn()..stays = [FakeApi.stay()], at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      expect(find.text('Facilities'), findsNothing);
      await tester.ensureVisible(find.byType(DropdownButtonFormField<StaySort>));
      await tester.tap(find.byType(DropdownButtonFormField<StaySort>));
      await tester.pumpAndSettle();
      expect(find.text('Closest'), findsNothing);
    });

    // The hotel's date is days from the UTC one, so no device's time zone could turn one into the other.
    for (final (server, local, date, time) in [
      ('gives the hotel\'s time', '2027-01-16T09:59', 'Sat 16 Jan 2027', '9:59\u202fam'),
      ('gives only the moment', null, 'Tue 5 Jan 2027 UTC', '11:30\u202fpm UTC'),
    ]) {
      testWidgets('shows the free cancellation deadline unconverted when the server $server', (tester) async {
        final stay = FakeApi.stay(freeUntil: '2027-01-05T23:30:00Z', freeUntilLocal: local);
        final api = signedIn()..stays = [stay]..hotelPage = FakeApi.hotelWith([FakeApi.room([stay])]);
        await open(tester, api, at: '/trips/a/stays', size: desktop);
        await press(tester, 'Search');
        expect(find.text('Free cancellation until $date'), findsOneWidget);
        await press(tester, 'See rooms');
        expect(find.text('Free cancellation until ${date.replaceFirst(' UTC', '')}, $time'), findsOneWidget);
      });
    }

    testWidgets('lists each hotel once, by its lowest price that fits the filters', (tester) async {
      final api = signedIn()..stays = [
        FakeApi.stay(id: 'a', price: 300, hasBreakfast: true), FakeApi.stay(id: 'b', price: 200, hasBreakfast: false), {...FakeApi.stay(id: 'c', price: 250), 'address': 'Another city'}];
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      expect(find.text('Harbour Hotel'), findsNWidgets(2));
      expect(find.text('From AUD 200.00'), findsOneWidget);
      expect(find.text('From AUD 300.00'), findsNothing);
      await tick(tester, 'Breakfast included only');
      expect(find.text('From AUD 300.00'), findsOneWidget);
    });

    testWidgets('shows a hotel\'s rooms, pictures and reviews, and books the rate that was picked', (tester) async {
      const photo = 'https://static.cupid.travel/rooms-large-pictures';
      final api = signedIn()..hotelPage = FakeApi.hotelWith(
        [FakeApi.room([FakeApi.stay(id: 'cheap', hasBreakfast: false), FakeApi.stay(id: 'dear', price: 520, freeUntil: '2027-01-05T09:30:00Z')], photos: ['$photo/1.jpg', '$photo/2.jpg', '$photo/3.jpg']),
          FakeApi.room([FakeApi.stay(id: 'suite', price: 900)], name: 'Suite')],
        photos: [for (var i = 0; i < 6; i++) '$photo/$i.jpg'], adults: 3, roomCount: 2,
        reviews: [{'name': 'Ana', 'date': '2026-12-26', 'score': 9, 'headline': null, 'liked': 'The view', 'disliked': 'The lift'}]);
      await open(tester, api, at: '/trips/a/stays/o1', size: desktop);
      expect(api.asked.last.queryParameters, {'locale': 'en-AU'});
      for (final text in ['Sat 9 Jan 2027 – Tue 12 Jan 2027 · 3 adults, 2 rooms', '4 stars · Guest score 8.6 · 6812 reviews', '1 × Queen bed · 28 m² · Sleeps 2', 'Room only', 'AUD 520.00', 'Free cancellation until Tue 5 Jan 2027, 9:30\u202fam UTC', 'Suite', '1 Quay Street, Hobart 7000, Australia', 'The view', 'The lift']) {
        expect(find.text(text), findsWidgets, reason: text);
      }
      expect(find.text('Sat 26 Dec 2026'), findsNothing);
      expect(find.text('Ana · Sat 26 Dec 2026 · Guest score 9'), findsOneWidget);

      await tester.ensureVisible(find.bySemanticsLabel('3 photos'));
      await tester.tap(find.bySemanticsLabel('3 photos'));
      await tester.pumpAndSettle();
      expect(find.text('1 / 3'), findsOneWidget);
      await tester.tap(find.byTooltip('Next page'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Next page'));
      await tester.pumpAndSettle();
      expect(find.text('3 / 3'), findsOneWidget);
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();

      final dear = find.widgetWithText(PriceRow, 'AUD 520.00');
      await tester.ensureVisible(dear);
      await tester.tap(find.descendant(of: dear, matching: find.text('Choose')));
      await tester.pumpAndSettle();
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '0400 000 000'});
      await press(tester, 'Continue');
      expect(api.sent['POST v1/checkouts']!['offerIds'], ['dear']);
    });

    testWidgets('says when a hotel has no rooms left', (tester) async {
      await open(tester, signedIn()..hotelPage = FakeApi.hotelWith([]), at: '/trips/a/stays/o1');
      expect(find.text('No rooms are left for these dates'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Search'), findsOneWidget);
    });

    testWidgets('leaves the boxes and their suggestions alone while searching', (tester) async {
      await open(tester, signedIn(), at: '/trips/a/flights');
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      final search = find.widgetWithText(SunButton, 'Search');
      await tester.ensureVisible(search);
      // As a browser does it: the button has the focus, and then cannot be pressed until the answer is there.
      Focus.of(tester.element(find.descendant(of: search, matching: find.text('Search')))).requestFocus();
      await tester.pump();
      await press(tester, 'Search');
      expect(tester.testTextInput.isVisible, isFalse);
      expect(find.text('Hobart Airport'), findsNothing);

      // Coming back to a box that is filled in does not offer the list again either.
      await tester.tap(find.byIcon(Icons.expand_more));
      await tester.pumpAndSettle();
      await tester.showKeyboard(field('To'));
      await tester.pumpAndSettle();
      expect(find.text('Hobart Airport'), findsNothing);
    });

    testWidgets('shows prices for nearby dates, and searches the chosen ones for the same journey', (tester) async {
      final day = DateUtils.dateOnly(DateTime.now()).add(const Duration(days: 20));
      String at(int days) => dayOf(DateTime(day.year, day.month, day.day + days));
      final api = signedIn()..flights = [FakeApi.flight()];
      await open(tester, api, at: '/trips/a/flights', size: phone);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      expect(find.text('Prices for nearby dates'), findsNothing);

      api.flightDatesEnabled = true;
      Map<String, Object?> price(int out, int back, num? total) => {'departureDate': at(out), 'returnDate': at(back), 'total': total};
      api.datePrices = [price(-1, 3, 210.2), price(-1, 4, null), price(0, 3, 300), price(0, 4, 280), price(1, 3, null)];
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/trips/a/flights', size: phone);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      await press(tester, 'Prices for nearby dates');
      expect(api.sent['POST v1/search/flights/dates'], api.sent['POST v1/search/flights']);
      expect(find.text('From, in total for 1 adult. Prices can change.'), findsOneWidget);
      String shown() => [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].nonNulls.join('|');
      // The lowest of each departure, then the returns that go with the chosen one.
      expect(shown(), matches(r'AUD 211\|[^|]*\|AUD 280\|[^|]*\|No price\|Return date\|[^|]*\|AUD 300\|[^|]*\|AUD 280'));
      expect(find.text('Search these dates'), findsNothing);
      final prices = find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains('AUD 211'));
      await tester.ensureVisible(prices);
      await tester.tap(prices);
      await tester.pumpAndSettle();
      await press(tester, 'Search these dates');
      expect((api.sent['POST v1/search/flights']!['legs'] as List).map((leg) => [(leg as Map)['origin'], leg['departureDate']]), [['SYD', at(-1)], ['HBA', at(3)]]);
      expect(api.sent['POST v1/search/flights'], containsPair('cabinClass', 'Economy'));
      expect(find.text('Prices for nearby dates'), findsOneWidget);
    });

    testWidgets('offers no nearby dates that the form cannot take', (tester) async {
      final now = DateUtils.dateOnly(DateTime.now());
      DateTime after(int days) => DateTime(now.year, now.month, now.day + days);
      final api = signedIn()..flights = [FakeApi.flight()]..flightDatesEnabled = true;
      api.datePrices = [for (final days in [-1, 0, 329, 332]) {'departureDate': dayOf(after(days)), 'returnDate': null, 'total': 400 + days}];
      await open(tester, api, at: '/trips/a/flights', size: phone);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      await press(tester, 'Prices for nearby dates');
      String shown() => [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data].nonNulls.join('|');
      expect([for (final total in ['AUD 399', 'AUD 400', 'AUD 729', 'AUD 732']) shown().contains(total)], [false, true, true, false]);
    });

    testWidgets('shows the airline by its logo, or a plane when there is none', (tester) async {
      final api = signedIn()..flights = [FakeApi.flight(carrier: 'Jetstar', code: 'JQ'), FakeApi.flight(id: 'f2', carrier: 'Unknown Air')];
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      Finder on(String airline, Finder finder) => find.descendant(of: find.widgetWithText(Panel, airline), matching: finder);
      expect(on('Jetstar', find.byType(SvgPicture)), findsOneWidget);
      expect(on('Jetstar', find.byIcon(Icons.flight_takeoff)), findsNothing);
      expect(on('Unknown Air', find.byType(SvgPicture)), findsNothing);
      expect(on('Unknown Air', find.byIcon(Icons.flight_takeoff)), findsOneWidget);
    });

    testWidgets('folds a flight search into one line on phones once it finds something', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a/flights');
      double top(String label) => tester.getTopLeft(find.text(label)).dy;
      double bottom(int index) => tester.getBottomLeft(find.byType(CountField).at(index)).dy;
      expect(top('Departure date'), top('Return date'));
      expect(tester.getBottomLeft(find.widgetWithText(ChoiceField<String>, 'Cabin')).dy, bottom(0));
      expect(bottom(1), bottom(2));
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      Future<void> add(int index) async {
        final more = find.descendant(of: find.byType(CountField).at(index), matching: find.byIcon(Icons.add));
        await tester.ensureVisible(more);
        await tester.tap(more);
        await tester.pumpAndSettle();
      }

      await add(2);
      await press(tester, 'Search');
      String day(int days) => DateFormat('d MMM', 'en').format(DateTime.now().add(Duration(days: days)));
      final summary = find.text('SYD – HBA · ${day(20)} – ${day(23)} · 1 adult, 1 infant');
      expect(summary, findsOneWidget);
      expect(find.text('Cabin'), findsNothing);
      // In sight, though the search button was further down.
      expect(tester.getRect(summary).top, inInclusiveRange(0, phone.height));

      // It opens and closes with everything still filled in, and goes on naming what was searched for.
      await tester.tap(summary);
      await tester.pumpAndSettle();
      expect(find.text('Sydney (SYD)'), findsOneWidget);
      await add(0);
      expect(summary, findsOneWidget);
      await tester.ensureVisible(summary);
      await tester.pumpAndSettle();
      await tester.tap(summary);
      await tester.pumpAndSettle();
      expect(find.text('Cabin'), findsNothing);

      // A wide window always shows the whole form.
      tester.view.physicalSize = desktop;
      await tester.pumpAndSettle();
      expect(summary, findsNothing);
      expect(find.text('Sydney (SYD)'), findsOneWidget);
      tester.view.physicalSize = phone;
      await tester.pumpAndSettle();

      // It folds as well when nothing is found, so that the answer is in sight, without anything to sort or filter.
      await tester.ensureVisible(summary);
      await tester.pumpAndSettle();
      await tester.tap(summary);
      await tester.pumpAndSettle();
      api.flights = [];
      await press(tester, 'Search');
      final nothing = tester.getRect(find.text('Nothing found for those details'));
      expect(nothing.top, greaterThanOrEqualTo(0));
      expect(nothing.bottom, lessThanOrEqualTo(phone.height));
      for (final label in ['Cabin', 'Sort by', 'Departure time', 'Direct flights only', 'Checked bag included only', 'Refundable only']) {
        expect(find.text(label), findsNothing, reason: label);
      }
      // A tap opens it again, to change the details.
      await tester.tap(find.byIcon(Icons.expand_more));
      await tester.pumpAndSettle();
      expect(find.text('Cabin'), findsOneWidget);
      expect(find.text('Sydney (SYD)'), findsOneWidget);
    });

    testWidgets('folds the search on phones as soon as it starts, with the spinner in sight', (tester) async {
      for (final (kind, call, summary) in [
        ('flights', 'POST v1/search/flights', RegExp(r'^SYD – HBA · ')), ('stays', 'POST v1/search/hotels', RegExp(r'^Hobart · ')),
      ]) {
        final api = signedIn();
        await open(tester, api, at: '/trips/a/$kind');
        if (kind == 'flights') {
          await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
          await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
        }
        Future<Completer<void>> start() async {
          final answer = api.waits[call] = Completer<void>();
          final button = find.widgetWithText(SunButton, 'Search');
          await tester.ensureVisible(button);
          await tester.pumpAndSettle();
          await tester.tap(button);
          for (var frame = 0; frame < 5; frame++) {
            await tester.pump(const Duration(milliseconds: 100));
          }
          return answer;
        }

        var answer = await start();
        expect(find.textContaining(summary), findsOneWidget, reason: kind);
        expect(find.byType(CountField), findsNothing, reason: kind);
        final spinner = tester.getRect(find.byType(CircularProgressIndicator));
        expect(spinner.top, greaterThanOrEqualTo(0), reason: kind);
        expect(spinner.bottom, lessThanOrEqualTo(phone.height), reason: kind);

        // A search that fails opens again, to be changed or sent once more, with the reason in sight.
        api.refusals[call] = (503, {'code': 'search_unavailable'});
        answer.complete();
        await tester.pumpAndSettle();
        expect(find.byType(CountField), findsWidgets, reason: kind);
        final note = tester.getRect(find.byType(ErrorNote));
        expect(note.height, greaterThan(0), reason: kind);
        expect(note.top, greaterThanOrEqualTo(0), reason: kind);
        expect(note.bottom, lessThanOrEqualTo(phone.height), reason: kind);

        answer = await start();
        answer.complete();
        await tester.pumpAndSettle();
        expect(find.byType(CountField), findsNothing, reason: kind);
        expect(find.textContaining(summary), findsOneWidget, reason: kind);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('keeps the whole search on a wide window while it runs', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      final answer = api.waits['POST v1/search/hotels'] = Completer<void>();
      await tester.tap(find.widgetWithText(SunButton, 'Search'));
      await tester.pump();
      expect(find.byType(CountField), findsWidgets);
      answer.complete();
      await tester.pumpAndSettle();
    });

    testWidgets('draws the return flight box like the fields around it', (tester) async {
      for (final size in [phone, desktop]) {
        await open(tester, signedIn(), at: '/trips/a/flights', size: size);
        final box = find.widgetWithText(TickField, 'Return flight');
        final dates = find.ancestor(of: find.byIcon(Icons.calendar_today_outlined), matching: find.byWidgetPredicate((widget) => widget is OutlinedButton));
        expect(tester.getSize(box).height, tester.getSize(dates.first).height, reason: '$size');
        expect(tester.getTopLeft(box).dx, tester.getTopLeft(find.byType(TextField).first).dx, reason: '$size');
        if (size == phone) expect(tester.getSize(box).width, tester.getSize(find.byType(TextField).first).width);
        final tile = tester.widget<CheckboxListTile>(find.descendant(of: box, matching: find.byType(CheckboxListTile)));
        expect(tile.tileColor, Brand.white);
        expect((tile.shape! as RoundedRectangleBorder).side, Brand.border);

        // Anywhere in the box ticks it, and a one way flight has no return date.
        expect(dates, findsNWidgets(2));
        await tester.tapAt(tester.getRect(box).centerRight - const Offset(12, 0));
        await tester.pumpAndSettle();
        expect(dates, findsOneWidget);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('keeps short fields whole on every width of phone', (tester) async {
      for (final kind in ['flights', 'stays']) {
        await open(tester, signedIn(), at: '/trips/a/$kind', size: const Size(320, 740));
        for (var width = 320.0; width <= 440; width += 2) {
          tester.view.physicalSize = Size(width, 740);
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull, reason: '$kind at $width');
        }
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('folds a stay search into one line on phones', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a/stays');
      double bottom(int index) => tester.getBottomLeft(find.byType(CountField).at(index)).dy;
      expect(bottom(0), bottom(1));
      expect(bottom(2), greaterThan(bottom(1)));
      for (var child = 0; child < 2; child++) {
        final more = find.descendant(of: find.byType(CountField).at(1), matching: find.byIcon(Icons.add));
        await tester.ensureVisible(more);
        await tester.tap(more);
        await tester.pumpAndSettle();
      }
      expect(tester.getTopLeft(find.text('Age of child 1')).dy, tester.getTopLeft(find.text('Age of child 2')).dy);
      await press(tester, 'Search');
      expect(find.textContaining(RegExp(r'^Hobart · .* · 1 adult, 2 children$')), findsOneWidget);
      expect(find.text('Age of child 1'), findsNothing);
      await tester.tap(find.byIcon(Icons.expand_more));
      await tester.pumpAndSettle();
      final room = find.descendant(of: find.byType(CountField).at(2), matching: find.byIcon(Icons.add));
      await tester.ensureVisible(room);
      await tester.tap(room);
      await tester.pumpAndSettle();
      await press(tester, 'Search');
      expect(find.textContaining(RegExp(r'^Hobart · .* · 1 adult, 2 children, 2 rooms$')), findsOneWidget);
      api.stays = [];
      await tester.tap(find.byIcon(Icons.expand_more));
      await tester.pumpAndSettle();
      await press(tester, 'Search');
      final nothing = tester.getRect(find.text('Nothing found for those details'));
      expect(nothing.top, greaterThanOrEqualTo(0));
      expect(nothing.bottom, lessThanOrEqualTo(phone.height));
      expect(find.text('Rooms'), findsNothing);
      expect(find.text('Free cancellation only'), findsNothing);
    });

    testWidgets('stacks the flight filters without gaps on a phone, each still tall enough to tap', (tester) async {
      await open(tester, signedIn(), at: '/trips/a/flights');
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      final boxes = [for (final label in ['Direct flights only', 'Checked bag included only', 'Refundable only']) tester.getRect(find.widgetWithText(TickRow, label))];
      for (final (index, box) in boxes.indexed) {
        expect(box.height, greaterThanOrEqualTo(48));
        if (index > 0) expect(box.top, moreOrLessEquals(boxes[index - 1].bottom));
      }
    });

    testWidgets('sorts and filters flights', (tester) async {
      final api = signedIn()..flights = [
        FakeApi.flight(id: 'a', carrier: 'Late', price: 300, leaves: '18:00', isRefundable: true, bags: [FakeApi.bag('cabin', weight: 7)]),
        FakeApi.flight(id: 'b', carrier: 'Slow', price: 100, isDirect: false),
        FakeApi.flight(id: 'c', carrier: 'Noon', price: 200, leaves: '12:00', bags: const [], isRefundable: null),
        FakeApi.flight(id: 'd', carrier: 'Early', price: 400),
      ];
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      const carriers = {'Late', 'Slow', 'Noon', 'Early'};
      List<String> order() => [for (final text in tester.widgetList<Text>(find.byType(Text))) if (carriers.contains(text.data)) text.data!];
      Future<void> choose(Type list, String option) async {
        await tester.ensureVisible(find.byType(list));
        await tester.pumpAndSettle();
        await tester.tap(find.byType(list));
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      expect(order(), ['Slow', 'Noon', 'Late', 'Early']);
      expect(find.widgetWithText(Tag, '1 cabin bag (7 kg)'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'No baggage included'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Refundable, the airline sets any fee'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Refund rules set by the airline'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Changes allowed, fee up to AUD 95.00'), findsNWidgets(4));
      await choose(DropdownButtonFormField<FlightSort>, 'Shortest trip');
      expect(order(), ['Early', 'Late', 'Slow', 'Noon']);
      await choose(DropdownButtonFormField<FlightSort>, 'Earliest departure');
      expect(order(), ['Early', 'Noon', 'Late', 'Slow']);

      for (final (part, shown) in [('Morning, before 12:00', ['Early']), ('Afternoon, 12:00 to 18:00', ['Noon']), ('Evening, from 18:00', ['Late', 'Slow']), ('Any time', ['Early', 'Noon', 'Late', 'Slow'])]) {
        await choose(DropdownButtonFormField<DayPart>, part);
        expect(order(), shown, reason: part);
      }
      for (final (box, shown) in [('Checked bag included only', ['Early', 'Slow']), ('Refundable only', ['Late']), ('Direct flights only', ['Early', 'Noon', 'Late'])]) {
        await tick(tester, box);
        expect(order(), shown, reason: box);
        await tick(tester, box);
      }
      await tick(tester, 'Refundable only');
      await tick(tester, 'Checked bag included only');
      expect(order(), isEmpty);
      expect(find.text('Nothing found for those details'), findsOneWidget);
      await tick(tester, 'Refundable only');
      await tick(tester, 'Checked bag included only');

      final airline = find.byWidgetPredicate((widget) => widget is ChoiceField<String> && widget.label == 'Airline');
      await tester.ensureVisible(airline);
      await tester.tap(find.descendant(of: airline, matching: find.byType(DropdownButtonFormField<String>)));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Noon').last);
      await tester.pumpAndSettle();
      expect(order().toSet(), {'Noon'});
      // An airline that a new search does not find is not left hiding everything.
      api.flights = [FakeApi.flight(id: 'e', carrier: 'Late'), FakeApi.flight(id: 'f', carrier: 'Early')];
      await press(tester, 'Search');
      expect(order().toSet(), {'Late', 'Early'});
    });

    testWidgets('adds up a trip, leaving out what will not be paid', (tester) async {
      final api = signedIn()..bookings.addAll([
        FakeApi.booking(status: 'Completed', total: 100), FakeApi.booking(id: 'b2', status: 'Completed', total: 20.5, product: 'Flight'),
        FakeApi.booking(id: 'b3', status: 'Cancelled', total: 1000), FakeApi.booking(id: 'b4', status: 'Failed', total: 1000),
        FakeApi.booking(id: 'b5', status: 'Expired', total: 1000), FakeApi.booking(id: 'b6', status: 'PaymentPending', payment: 'ActionRequired', total: 7),
      ]);
      await open(tester, api, at: '/trips/a');
      Finder total(String amount) => find.descendant(of: find.byType(TripTotal), matching: find.text(amount));
      expect(total('AUD 120.50'), findsOneWidget);
      expect(total('AUD 7.00'), findsOneWidget);
      expect(find.textContaining('SYD – HBA'), findsWidgets);
    });

    testWidgets('lists a trip\'s bookings by logo, route, times, status and price', (tester) async {
      final api = signedIn()..bookings.addAll([
        FakeApi.booking(status: 'Completed', product: 'Flight', total: 2358.44), FakeApi.booking(id: 'b2', status: 'Completed'), FakeApi.booking(id: 'b3', status: 'Completed', isOld: true)]);
      for (final size in [phone, desktop]) {
        await open(tester, api, at: '/trips/a', size: size);
        final flight = find.ancestor(of: find.text('Duffel Airways'), matching: find.byType(BookingCard));
        for (final text in ['SYD – HBA', '09:05 – 07:15 +1 · 1 stop', 'HBA – SYD', '18:00 – 19:50 · Direct', 'Booked', 'AUD 2,358.44']) {
          expect(find.descendant(of: flight, matching: find.text(text)), findsOneWidget, reason: text);
        }
        expect(find.textContaining('ZZ12'), findsNothing);
        expect(find.text('Harbour Hotel'), findsOneWidget);
        expect(find.text('Harbour Hotel, Queen room'), findsOneWidget);
        // Bags and conditions are on the booking's own page.
        expect(find.textContaining('Non-refundable'), findsNothing);
        expect(find.textContaining('checked bag'), findsNothing);
        final [logo, bed, _] = [for (final box in tester.widgetList(find.byType(PictureBox))) tester.getRect(find.byWidget(box))];
        expect(logo.size, bed.size);
        expect(logo.left, bed.left);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('keeps the sentence of a booking made before its details were kept', (tester) async {
      await open(tester, signedIn()..bookings.add(FakeApi.booking(status: 'Completed', isOld: true)), at: '/bookings/b1');
      expect(find.text('Harbour Hotel, Queen room'), findsOneWidget);
    });

    testWidgets('opens the calendar for a trip that is too far off to book yet', (tester) async {
      final start = DateTime.now().add(const Duration(days: 500));
      final api = FakeApi(isSignedIn: true)..trips.add({...trip, 'startDate': dayOf(start), 'endDate': dayOf(start.add(const Duration(days: 3)))});
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Choose dates');
      expect(tester.takeException(), isNull);
      expect(find.byType(DateRangePickerDialog), findsOneWidget);
    });

    testWidgets('books a stay, then a flight, in one journey', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a', size: desktop);
      await press(tester, 'Stay and flight');
      expect(find.text('Step 1 of 2: Stay'), findsOneWidget);
      await press(tester, 'Search');
      await press(tester, 'See rooms');
      expect(find.text('Step 1 of 2: Stay'), findsOneWidget);
      await press(tester, 'Choose');
      expect(find.text('Step 1 of 2: Stay'), findsOneWidget);

      // Back from paying for the stay, in a freshly loaded app.
      api.bookings..clear()..add(FakeApi.booking(status: 'Completed'));
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: desktop);
      await press(tester, 'Find a flight');
      expect(find.text('Step 2 of 2: Flight'), findsOneWidget);

      api.bookings.add(FakeApi.booking(id: 'b2', status: 'Completed', product: 'Flight'));
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b2', size: desktop);
      expect(find.text('Rest of your trip'), findsOneWidget);
      expect(find.text('Booked'), findsNWidgets(2));
      expect(find.text('Find a stay'), findsNothing);
      expect(find.text('Find a flight'), findsNothing);
      await press(tester, 'Back to trip');
      expect(find.text('Stay and flight'), findsNothing);
    });

    testWidgets('asks who sleeps in which room, and gives the hotel one adult for each', (tester) async {
      final api = signedIn();
      Future<void> put(Finder where) async {
        await tester.ensureVisible(where);
        await tester.pumpAndSettle();
        await tester.tap(where);
        await tester.pumpAndSettle();
      }
      for (final (id, name, isMinor) in [('t2', 'Bob', false), ('t3', 'Cleo', false), ('t4', 'Kim', true)]) {
        api.travellers.add({...api.travellers.first, 'id': id, 'givenName': name, 'familyName': 'Example', 'isMinor': isMinor});
      }
      api.hotelPage = FakeApi.hotelWith([FakeApi.room([FakeApi.stay()])], adults: 3, children: 1, roomCount: 2, occupancies: [
        {'adults': 2, 'childAges': [6]}, {'adults': 1, 'childAges': <int>[]},
      ]);
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      await press(tester, 'See rooms');
      await press(tester, 'Choose');
      expect(find.text('2 adults, 1 child'), findsOneWidget);
      expect(find.text('Bob Example'), findsNWidgets(2));
      await put(find.text('Sam Taylor').first);
      // Whoever is in one room cannot be put in the other.
      expect(find.text('Sam Taylor'), findsOneWidget);
      expect(find.text('Lead guest'), findsNothing);
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      expect(find.textContaining('Each room needs an adult'), findsOneWidget);
      expect(api.sent['POST v1/checkouts'], isNull);

      await put(find.text('Bob Example').first);
      await put(find.text('Kim Example').first);
      expect(find.text('Lead guest'), findsOneWidget);
      await put(find.byType(DropdownButtonFormField<String>));
      await tester.tap(find.text('Bob Example').last);
      await tester.pumpAndSettle();
      await put(find.text('Cleo Example').last);
      await press(tester, 'Continue');
      expect(api.sent['POST v1/checkouts'], {'tripId': 'a', 'offerIds': ['o1'], 'travellerAssignments': [
        {'travellerId': 't1', 'roomNumber': 1, 'isLead': false}, {'travellerId': 't2', 'roomNumber': 1, 'isLead': true},
        {'travellerId': 't4', 'roomNumber': 1, 'isLead': false}, {'travellerId': 't3', 'roomNumber': 2, 'isLead': true},
      ]});

      // The booking keeps it.
      Map<String, Object?> guest(String name, int? room, {bool isLead = false}) => {'travellerId': name, 'givenName': name, 'familyName': 'Example', 'roomNumber': room, 'isLead': isLead};
      api.bookings..clear()..add({...FakeApi.booking(status: 'Completed'), 'travellers': [guest('Cleo', 2, isLead: true), guest('Kim', 1), guest('Bob', 1, isLead: true)]});
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: desktop);
      for (final text in ['Room 1', 'Room 2', 'Bob Example · Lead guest', 'Kim Example', 'Cleo Example · Lead guest']) { expect(find.text(text), findsOneWidget, reason: text); }
    });

    testWidgets('offers only what is sold, and opens nothing else', (tester) async {
      final api = signedIn()..flightsEnabled = false;
      await open(tester, api, at: '/trips/a', size: desktop);
      expect(find.text('Find a stay'), findsOneWidget);
      for (final text in ['Stay and flight', 'Find a flight']) { expect(find.text(text), findsNothing, reason: text); }
      for (final address in ['/trips/a/flights', '/trips/a/flights?both']) {
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: address, size: desktop);
        expect(find.text('Find a stay'), findsOneWidget, reason: address);
      }
      // An address from before has no second step any more.
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/trips/a/stays?both', size: desktop);
      expect(find.text('Search'), findsOneWidget);
      expect(find.textContaining('Step 1 of 2'), findsNothing);

      // What is booked stays, without an offer of what is not sold.
      api.bookings..clear()..add(FakeApi.booking(status: 'Completed'));
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: desktop);
      expect(find.text('Booked'), findsOneWidget);
      expect(find.text('Find a flight'), findsNothing);

      api.hotelsEnabled = false;
      for (final address in ['/trips/a/stays', '/trips/a/stays/offer-1']) {
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: address, size: desktop);
        for (final text in ['Find a stay', 'Find a flight', 'Search']) { expect(find.text(text), findsNothing, reason: address); }
      }
    });

    testWidgets('opens the other booking of a trip in place of this one', (tester) async {
      final api = signedIn()..bookings.addAll([FakeApi.booking(status: 'Completed'), FakeApi.booking(id: 'b2', status: 'Completed', product: 'Flight')]);
      await open(tester, api, at: '/bookings/b1', size: desktop);
      BookingDetails details() => tester.widget<BookingDetails>(find.byType(BookingDetails).first);
      expect(details().booking.id, 'b1');
      await tester.ensureVisible(find.byType(BookingCard));
      await tester.tap(find.byType(BookingCard));
      await tester.pumpAndSettle();
      expect(details().booking.id, 'b2');
      expect(tester.widget<BookingCard>(find.byType(BookingCard)).booking.id, 'b1');
    });

    testWidgets('shows which of the two was not booked, and what happens to its payment', (tester) async {
      final api = signedIn()..bookings.addAll([
        FakeApi.booking(status: 'Completed'), FakeApi.booking(id: 'b0', status: 'Failed', product: 'Flight'), FakeApi.booking(id: 'b2', status: 'Failed', product: 'Flight')]);
      await open(tester, api, at: '/bookings/b2', size: desktop);
      expect(find.text('Not booked'), findsNWidgets(2));
      expect(find.text('Booked'), findsOneWidget);
      expect(find.text('You have not been charged.'), findsNWidgets(2));
      await press(tester, 'Find a flight');
      expect(find.text('Step 2 of 2: Flight'), findsOneWidget);

      // A later try stands, so the failed ones no longer matter. The other half is owed a refund.
      api.bookings..removeLast()..add(FakeApi.booking(id: 'b3', status: 'Completed', product: 'Flight'))
        ..[0] = FakeApi.booking(status: 'Cancelled', refund: {'currency': 'AUD', 'amount': 450.5, 'paidAmount': null});
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b3', size: desktop);
      expect(find.text('Not booked'), findsNothing);
      expect(find.text('Refund owed'), findsOneWidget);
      expect(find.text('Find a stay'), findsOneWidget);
    });

    testWidgets('offers no next step for a trip that is over', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
      api.trips.first = {...api.trips.first, 'endDate': '2020-01-02'};
      await open(tester, api, at: '/bookings/b1', size: desktop);
      expect(find.text('Booked'), findsOneWidget);
      expect(find.text('Find a flight'), findsNothing);
    });

    testWidgets('asks again when the price has changed', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      await press(tester, 'See rooms');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      api.refusals['POST v1/checkouts/b1/payment-session'] =
          (409, {'code': 'price_acceptance_required', 'checkout': FakeApi.booking(total: 499, revision: 2)});
      await tick(tester, 'I accept this price and these conditions');
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(find.textContaining('The price or conditions have changed'), findsOneWidget);
      expect(find.text('AUD 499.00'), findsOneWidget);
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, isFalse);
      expect(opened, isEmpty);
    });

    testWidgets('says so at once when the price is no longer the one in the results', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      await press(tester, 'See rooms');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '400000000'});
      api.refusals['POST v1/checkouts'] = (201, FakeApi.booking(total: 499, revision: 2));
      await press(tester, 'Continue');
      expect(find.textContaining('The price or conditions have changed'), findsOneWidget);
      expect(find.text('AUD 499.00'), findsOneWidget);
      expect(isTicked(tester), isFalse);
      await press(tester, 'Back');
      await press(tester, 'Continue');
      expect(find.textContaining('The price or conditions have changed'), findsNothing);
    });

    testWidgets('can try the payment page again without accepting the price twice', (tester) async {
      final api = signedIn();
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      await press(tester, 'Search');
      await press(tester, 'See rooms');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      await tick(tester, 'I accept this price and these conditions');
      api.refusals['POST v1/checkouts/b1/payment-session'] = (502, {'code': 'supplier_unavailable'});
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(find.textContaining('did not answer'), findsOneWidget);
      await press(tester, 'Continue to payment');
      expect(opened, hasLength(1));
    });

    const accept = 'I accept this price and these conditions';
    const coupon = 'PUT v1/checkouts/b1/coupon';
    const payment = 'POST v1/checkouts/b1/payment-session';

    /// As far as "Check and pay" for a hotel at AUD 450.50.
    Future<FakeApi> toPay(WidgetTester tester, {Map<String, Object?>? platform, Size size = phone, String locale = 'en-AU', void Function(FakeApi)? prepare}) async {
      final api = signedIn()..couponsEnabled = true..locale = locale;
      prepare?.call(api);
      if (platform != null) api.refusals['GET v1/platform'] = (200, platform);
      await open(tester, api, at: '/trips/a/stays', size: size);
      for (final index in [0, 1, 0]) {
        await tester.ensureVisible(find.byType(SunButton).at(index));
        await tester.pumpAndSettle();
        await tester.tap(find.byType(SunButton).at(index));
        await tester.pumpAndSettle();
      }
      await tick(tester, 'Sam Taylor');
      await tester.enterText(find.byType(TextField).last, '400000000');
      await tester.ensureVisible(find.byType(SunButton));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(SunButton));
      await tester.pumpAndSettle();
      expect(find.byType(BookingDetails), findsOneWidget);
      return api;
    }

    testWidgets('takes a coupon off the price, and puts it back', (tester) async {
      final api = await toPay(tester);
      expect(find.text('Price'), findsNothing);
      expect(find.text('Discount'), findsNothing);
      await tick(tester, accept);
      await type(tester, {'Coupon code': ' rtgt-mj6ker7nuk'});
      await press(tester, 'Apply');
      for (final text in ['Price', 'AUD 450.50', 'Discount', '−AUD 20.00', 'Total to pay now', 'AUD 430.50', FakeApi.couponCode]) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(find.text('Apply'), findsNothing);
      expect(isTicked(tester), isFalse);
      expect(isEnabled(tester, 'Continue to payment'), isFalse);

      await tick(tester, accept);
      await press(tester, 'Remove');
      expect(api.sent[coupon], {'code': null});
      expect(find.text('AUD 450.50'), findsOneWidget);
      expect(find.text('Discount'), findsNothing);
      expect(isTicked(tester), isFalse);
      expect(tester.widget<TextField>(field('Coupon code')).controller!.text, isEmpty);

      await type(tester, {'Coupon code': FakeApi.couponCode});
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      final keys = [for (final (call, key) in api.keys) if (call == coupon) key];
      expect(keys, hasLength(3));
      expect(keys.toSet(), hasLength(3));

      opened.clear();
      await tick(tester, accept);
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/checkouts/b1/acceptance'], containsPair('acceptedTotal', 430.5));
      expect(opened, hasLength(1));
    });

    testWidgets('says why a coupon was refused, and keeps what was typed', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      await type(tester, {'Coupon code': 'WINTER'});
      for (final (code, message) in [
        ('coupon_not_found', "We can't find that coupon."), ('coupon_expired', 'This coupon has expired.'), ('coupon_used_up', 'This coupon is used up.'),
        ('coupon_minimum_not_met', "The price is below this coupon's minimum spend."), ('coupon_not_for_this_booking', "This coupon can't be used for this booking."),
        ('coupon_exceeds_price', 'The price is too low for this coupon.'), ('coupon_change_not_allowed', 'The coupon can no longer be changed.'),
      ]) {
        api.refusals[coupon] = (code == 'coupon_not_found' ? 404 : 409, {'code': code, 'checkout': api.bookings.last});
        await press(tester, 'Apply');
        expect(find.text(message), findsOneWidget, reason: code);
        expect(find.byType(ErrorNote).evaluate().where((note) => (note.widget as ErrorNote).message != null), hasLength(1));
        expect(tester.widget<TextField>(field('Coupon code')).controller!.text, 'WINTER');
      }
      expect(isTicked(tester), isTrue, reason: 'the price is still the one that was accepted');
      await type(tester, {'Coupon code': ''});
      api.refusals[payment] = (502, {'code': 'supplier_unavailable', 'checkout': api.bookings.last});
      await press(tester, 'Continue to payment');
      expect(find.text('The coupon can no longer be changed.'), findsNothing);
      expect(tester.getTopLeft(find.textContaining('did not answer')).dy, greaterThan(tester.getTopLeft(find.text(accept)).dy), reason: 'beside the button that failed');
    });

    testWidgets('does one thing at a time with a coupon and the payment', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      await press(tester, 'Apply');
      await type(tester, {'Coupon code': '  '});
      await press(tester, 'Apply');
      expect(api.calls, isNot(contains(coupon)));

      await type(tester, {'Coupon code': FakeApi.couponCode});
      Future<void> whileRunning(String call, String label, List<String> buttons) async {
        final wait = api.waits[call] = Completer<void>();
        await tester.ensureVisible(find.text(label));
        await tester.pumpAndSettle();
        await tester.tap(find.text(label));
        await tester.tap(find.text(label));
        await tester.pump();
        for (final button in buttons) {
          expect(isEnabled(tester, button), isFalse, reason: '$button during $call');
        }
        expect(api.calls.where((made) => made == call), hasLength(1));
        wait.complete();
        api.waits.remove(call);
        await tester.pumpAndSettle();
        api.calls.clear();
      }

      await whileRunning(coupon, 'Apply', ['Apply', 'Continue to payment', 'Back']);
      await tick(tester, accept);
      await whileRunning(payment, 'Continue to payment', ['Remove', 'Continue to payment', 'Back']);
      api.bookings.last['status'] = 'ReadyForPayment';
      await whileRunning(coupon, 'Remove', ['Remove', 'Continue to payment', 'Back']);
    });

    testWidgets('goes on with a payment when the same person comes back, and not when it is somebody else', (tester) async {
      var api = await toPay(tester);
      await type(tester, {'Coupon code': FakeApi.couponCode});
      await press(tester, 'Apply');
      await tick(tester, accept);
      api.calls.clear();
      await comeBack(tester);
      expect(api.calls, ['GET v1/me']);
      expect(isTicked(tester), isTrue);
      expect(find.text('AUD 430.50'), findsOneWidget);
      opened.clear();
      final wait = api.waits[payment] = Completer<void>();
      await press(tester, 'Continue to payment');
      await comeBack(tester);
      expect(find.byType(BookingDetails), findsOneWidget);
      wait.complete();
      await tester.pumpAndSettle();
      expect(opened, hasLength(1));
      expect(api.calls.where((made) => made == payment), hasLength(1));
      // Back from the payment page, which opens outside the app on a phone.
      await comeBack(tester);
      expect(find.byType(BookingDetails), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
      api = await toPay(tester);
      api.customerId = 'c2';
      await comeBack(tester);
      expect(find.byType(CheckoutPage), findsNothing);
      expect(find.byType(TripsPage), findsOneWidget);
    });

    testWidgets('shows nothing about coupons while they are off', (tester) async {
      for (final platform in [{'registrationOpen': true, 'couponsEnabled': false}, {'registrationOpen': true}, {'registrationOpen': true, 'couponsEnabled': 'yes'}]) {
        await toPay(tester, platform: platform);
        expect(find.text('Coupon code'), findsNothing, reason: '$platform');
        expect(find.text('Apply'), findsNothing);
        await tester.pumpWidget(const SizedBox());
      }
      await toPay(tester);
      expect(find.text('Coupon code'), findsOneWidget);
    });

    testWidgets('says when a coupon stopped working during payment, and asks about the full price', (tester) async {
      final api = await toPay(tester);
      await type(tester, {'Coupon code': FakeApi.couponCode});
      await press(tester, 'Apply');
      await tick(tester, accept);
      api.refusals[payment] = (409, {'code': 'price_acceptance_required', 'checkout': FakeApi.booking(revision: 3)});
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(api.refusals, isEmpty);
      api.bookings.last = FakeApi.booking(revision: 3);
      expect(find.textContaining('Coupon no longer valid'), findsOneWidget);
      expect(find.text('AUD 450.50'), findsOneWidget);
      expect(find.text('Discount'), findsNothing);
      expect(isTicked(tester), isFalse);
      expect(opened, isEmpty);
      await tick(tester, accept);
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/checkouts/b1/acceptance'], containsPair('acceptedTotal', 450.5));
      expect(opened, hasLength(1));
    });

    testWidgets('shows the total the API holds when the booking changed somewhere else', (tester) async {
      final api = await toPay(tester);
      Future<void> tryToPay() async {
        await tick(tester, accept);
        opened.clear();
        await press(tester, 'Continue to payment');
        expect(opened, isEmpty);
        expect(isTicked(tester), isFalse);
        expect(find.textContaining('no longer available'), findsNothing);
      }

      // A coupon put on in another window, before the price was accepted here.
      api.bookings.last = FakeApi.booking(total: 430.5, discount: 20, coupon: FakeApi.couponCode, revision: 2);
      await tryToPay();
      expect(find.text('AUD 430.50'), findsOneWidget);
      expect(find.textContaining('The price or conditions have changed'), findsOneWidget);
      for (final (index, code) in ['checkout_not_ready_for_payment', 'checkout_not_awaiting_acceptance'].indexed) {
        final latest = FakeApi.booking(total: 499 + index, revision: 3 + index);
        api.refusals[payment] = (409, {'code': code, 'checkout': latest});
        await tryToPay();
        expect(api.refusals, isEmpty, reason: code);
        api.bookings.last = latest;
        expect(find.text('AUD ${499 + index}.00'), findsOneWidget);
      }
      // The same price, but not accepted as far as the API knows.
      api.refusals[payment] = (409, {'code': 'checkout_not_ready_for_payment', 'checkout': api.bookings.last});
      await tryToPay();
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
    });

    testWidgets('goes to the booking when its payment was opened somewhere else', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      api.bookings.last = FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired', total: 499, revision: 2);
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      expect(find.text('Waiting for payment'), findsOneWidget);
      expect(find.text('AUD 499.00'), findsOneWidget);
      expect(find.text('Pay now'), findsOneWidget);
    });

    for (final (button, isOn) in [('Continue to payment', false), ('Apply', false), ('Remove', true)]) {
      Future<FakeApi> readyTo(WidgetTester tester) async {
        final api = await toPay(tester);
        if (isOn) {
          await type(tester, {'Coupon code': FakeApi.couponCode});
          await press(tester, 'Apply');
        }
        await tick(tester, accept);
        if (!isOn) await type(tester, {'Coupon code': FakeApi.couponCode});
        api.calls.clear();
        opened.clear();
        return api;
      }

      for (final isLost in [false, true]) {
        final how = '$button${isLost ? ', without hearing back' : ''}';
        testWidgets('goes to the booking when its payment was opened somewhere else: $how', (tester) async {
          final api = await readyTo(tester);
          api.bookings.last = FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired', total: 499, revision: 4);
          if (isLost) api.refusals[coupon] = (502, {'code': 'request_failed'});
          await press(tester, button);
          expect(api.calls, contains(coupon));
          expect(find.text('Waiting for payment'), findsOneWidget);
          expect(find.text('Pay now'), findsOneWidget);
          expect(opened, isEmpty);
        });

        testWidgets('says that the offer is gone when the booking has expired: $how', (tester) async {
          final api = await readyTo(tester);
          api.bookings.last = FakeApi.booking(status: 'Expired', payment: 'ActionRequired', total: 499, revision: 4);
          if (isLost) api.refusals[coupon] = (502, {'code': 'request_failed'});
          await press(tester, button);
          expect(find.textContaining('This offer is no longer available'), findsOneWidget);
          expect(find.textContaining('can no longer be changed'), findsNothing);
          expect(find.textContaining('have changed'), findsNothing);
          expect(find.text('AUD 499.00'), findsOneWidget);
          expect(isTicked(tester), isFalse);
          expect(isEnabled(tester, 'Continue to payment'), isFalse);
          expect(opened, isEmpty);
        });
      }
    }

    testWidgets('shows when the main button cannot be pressed', (tester) async {
      final api = await toPay(tester);
      final button = find.widgetWithText(SunButton, 'Continue to payment');
      double opacity() => tester.widget<Opacity>(find.descendant(of: button, matching: find.byType(Opacity))).opacity;
      Color textColor() => DefaultTextStyle.of(tester.element(find.text('Continue to payment'))).style.color!;
      expect(button, paints..rect(color: Brand.skyPale));
      expect(textColor(), Brand.muted);
      final (light, dark) = (Brand.skyPale.computeLuminance(), textColor().computeLuminance());
      expect((light + .05) / (dark + .05), greaterThan(4.5));
      await tick(tester, accept);
      expect(button, paints..rect(color: Brand.sun));
      expect(textColor(), Brand.ink);
      // One that is working looks as it always did.
      final wait = api.waits[payment] = Completer<void>();
      await tester.ensureVisible(button);
      await tester.pumpAndSettle();
      await tester.tap(button);
      await tester.pump(const Duration(seconds: 1));
      expect(button, paints..rect(color: Brand.sun));
      expect((textColor(), opacity()), (Brand.ink, .55));
      wait.complete();
      await tester.pumpAndSettle();
    });

    testWidgets('opens the same payment page when it was opened for this price already', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      api.bookings.last = FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired');
      opened.clear();
      await press(tester, 'Continue to payment');
      await press(tester, 'Continue to payment');
      expect(opened, hasLength(2));
      expect(opened.toSet(), hasLength(1));
    });

    testWidgets('applies a coupon that was only typed before paying', (tester) async {
      final api = await toPay(tester);
      opened.clear();
      await tick(tester, accept);
      await type(tester, {'Coupon code': 'WINTER'});
      await press(tester, 'Continue to payment');
      expect(find.text("We can't find that coupon."), findsOneWidget);
      expect(tester.widget<TextField>(field('Coupon code')).controller!.text, 'WINTER');
      expect(api.calls.where((call) => call.startsWith('POST v1/checkouts/')), isEmpty);

      await type(tester, {'Coupon code': FakeApi.couponCode});
      await press(tester, 'Continue to payment');
      expect(find.text('AUD 430.50'), findsOneWidget);
      expect(isTicked(tester), isFalse);
      expect(api.calls.where((call) => call.startsWith('POST v1/checkouts/')), isEmpty);
      expect(opened, isEmpty);
      await tick(tester, accept);
      await press(tester, 'Continue to payment');
      expect(opened, hasLength(1));
    });

    testWidgets('pays as usual once a typed coupon is cleared, or another is on the booking', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      await type(tester, {'Coupon code': 'WINTER'});
      await press(tester, 'Apply');
      // The box is gone once a coupon was put on in another window, and what was typed in it must not count.
      api.bookings.last = FakeApi.booking(total: 430.5, discount: 20, coupon: FakeApi.couponCode, revision: 2);
      await press(tester, 'Apply');
      expect(find.text('Remove'), findsOneWidget);
      await tick(tester, accept);
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(opened, hasLength(1));

      await tester.pumpWidget(const SizedBox());
      await toPay(tester);
      await tick(tester, accept);
      await type(tester, {'Coupon code': 'WINTER'});
      await press(tester, 'Continue to payment');
      await type(tester, {'Coupon code': ''});
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(opened, hasLength(1));
    });

    testWidgets('reads the new total out, and keeps the focus by the coupon', (tester) async {
      await toPay(tester);
      List<String> live() => [for (final node in find.semantics.byFlag(SemanticsFlag.isLiveRegion).evaluate()) node.getSemanticsData().label];
      bool hasFocus(String label) => Focus.of(tester.element(find.text(label))).hasPrimaryFocus;
      expect(live(), [allOf(contains('Total to pay now'), contains('AUD 450.50'))]);
      await type(tester, {'Coupon code': 'WINTER'});
      await press(tester, 'Apply');
      expect(hasFocus('Apply'), isTrue, reason: 'refused');
      await type(tester, {'Coupon code': FakeApi.couponCode});
      await press(tester, 'Apply');
      expect(live(), [allOf(contains('Total to pay now'), contains('AUD 430.50'))]);
      expect(hasFocus('Remove'), isTrue, reason: 'applied');
      await press(tester, 'Remove');
      expect(live(), [allOf(contains('Total to pay now'), contains('AUD 450.50'))]);
      expect(hasFocus('Apply'), isTrue, reason: 'removed');
      expect(tester.testTextInput.isVisible, isFalse);
    });

    testWidgets('never opens a payment for another total than the one on screen', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      api.refusals[payment] = (502, {'code': 'supplier_unavailable', 'checkout': api.bookings.last});
      await press(tester, 'Continue to payment');
      expect(isTicked(tester), isTrue);
      // Another window puts a coupon on and accepts that price.
      api.bookings.last = FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired', total: 430.5, discount: 20, coupon: FakeApi.couponCode, revision: 2);
      opened.clear();
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      expect(find.text('AUD 430.50'), findsOneWidget);
      expect(find.text('Pay now'), findsOneWidget);
    });

    testWidgets('says that an offer is gone only when it is', (tester) async {
      final api = await toPay(tester);
      for (final (code, status) in [('checkout_expired', 'AwaitingAcceptance'), ('checkout_not_awaiting_acceptance', 'Expired')]) {
        await tick(tester, accept);
        api.refusals['POST v1/checkouts/b1/acceptance'] = (409, {'code': code, 'checkout': FakeApi.booking(status: status, total: status == 'Expired' ? 499 : 450.5)});
        await press(tester, 'Continue to payment');
        expect(find.textContaining('This offer is no longer available'), findsOneWidget, reason: code);
        expect(isTicked(tester), isFalse, reason: code);
        expect(isEnabled(tester, 'Continue to payment'), isFalse, reason: code);
      }
    });

    testWidgets('says that the price changed when the coupon was taken off somewhere else', (tester) async {
      final api = await toPay(tester);
      await type(tester, {'Coupon code': FakeApi.couponCode});
      await press(tester, 'Apply');
      await tick(tester, accept);
      api.bookings.last = FakeApi.booking(revision: 3);
      await press(tester, 'Continue to payment');
      expect(find.text('AUD 450.50'), findsOneWidget);
      expect(find.textContaining('The price or conditions have changed'), findsOneWidget);
      expect(find.textContaining('Coupon no longer valid'), findsNothing);
    });

    testWidgets('finds out what became of a coupon when the answer is lost', (tester) async {
      final api = await toPay(tester);
      await tick(tester, accept);
      await type(tester, {'Coupon code': FakeApi.couponCode});
      api.lost.add(coupon);
      await press(tester, 'Apply');
      expect(find.text('AUD 430.50'), findsOneWidget);
      expect(find.text('Remove'), findsOneWidget);
      expect(find.textContaining('Check your connection'), findsNothing);
      expect(isTicked(tester), isFalse);

      // Nothing can be reached, so nobody knows whether the coupon is still on.
      await tick(tester, accept);
      api.isOffline = true;
      await press(tester, 'Remove');
      expect(find.textContaining('Check your connection'), findsOneWidget);
      expect(isTicked(tester), isFalse);
      expect(isEnabled(tester, 'Continue to payment'), isFalse);
    });

    testWidgets('fits a coupon on the smallest phone with large text, in both directions', (tester) async {
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      for (final locale in ['de', 'ar']) {
        tester.platformDispatcher.clearTextScaleFactorTestValue();
        final api = await toPay(tester, size: const Size(320, 640), locale: locale);
        tester.platformDispatcher.textScaleFactorTestValue = 2;
        await tester.pumpAndSettle();
        api.refusals[coupon] = (409, {'code': 'coupon_minimum_not_met', 'checkout': api.bookings.last});
        for (final _ in [1, 2]) {
          await tester.enterText(find.byType(TextField), FakeApi.couponCode);
          await tester.testTextInput.receiveAction(TextInputAction.done);
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull, reason: locale);
        }
        final code = find.text(FakeApi.couponCode);
        expect(Directionality.of(tester.element(code)), locale == 'ar' ? TextDirection.rtl : TextDirection.ltr);
        expect(tester.widget<Text>(code).textDirection, TextDirection.ltr);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('shows what a coupon took off a booking', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed', total: 430.5, discount: 20, coupon: FakeApi.couponCode));
      await open(tester, api, at: '/trips/a');
      expect(find.text('AUD 430.50'), findsWidgets);
      expect(find.text('AUD 450.50'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1');
      for (final text in ['Price', 'AUD 450.50', 'Discount', '−AUD 20.00', 'Total', 'AUD 430.50']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      await tester.pumpWidget(const SizedBox());
      await open(tester, api..bookings.last = FakeApi.booking(status: 'Completed'), at: '/bookings/b1');
      expect(find.text('Price'), findsNothing);
      expect(find.text('Discount'), findsNothing);
    });

    group('with points', () {
      const options = 'GET v1/checkouts/b1/points';
      const change = 'PUT v1/checkouts/b1/points';
      final sheet = find.byType(Dialog);
      final shownError = find.byWidgetPredicate((widget) => widget is ErrorNote && widget.message != null);
      Finder inSheet(String text) => find.descendant(of: sheet, matching: find.text(text));
      TextEditingController typed(WidgetTester tester) => tester.widget<TextField>(find.descendant(of: sheet, matching: find.byType(TextField))).controller!;
      List<String> keysOf(FakeApi api) => [for (final (call, key) in api.keys) if (call == change) key];

      Future<FakeApi> withPoints(WidgetTester tester, {Map<String, Object?>? usable, Size size = phone, String locale = 'en-AU', void Function(FakeApi)? prepare}) => toPay(
        tester, size: size, locale: locale, prepare: (api) {
          api.pointsAtCheckoutEnabled = api.rewardsEnabled = true;
          if (usable != null) api.usable = usable;
          prepare?.call(api);
        });

      Future<void> apply(WidgetTester tester) async {
        final button = find.descendant(of: sheet, matching: find.byType(SunButton));
        await tester.ensureVisible(button);
        await tester.pumpAndSettle();
        await tester.tap(button);
        await tester.pumpAndSettle();
      }

      Future<void> enter(WidgetTester tester, String number) async {
        await tester.enterText(find.descendant(of: sheet, matching: find.byType(TextField)), number);
        await tester.pumpAndSettle();
      }

      Future<void> use(WidgetTester tester, String number) async {
        await press(tester, 'Use points');
        await enter(tester, number);
        await apply(tester);
      }

      testWidgets('takes them off the price, and gives them back', (tester) async {
        final api = await withPoints(tester);
        expect(find.text('5,000 points'), findsOneWidget);
        expect(find.text('AUD 50.00'), findsOneWidget);
        expect(find.text('Points used'), findsNothing);
        await tick(tester, accept);
        await use(tester, '2327');
        expect(sheet, findsNothing);
        expect(api.sent[change], {'points': 2327});
        for (final text in ['2,327 points', 'Price', 'AUD 450.50', 'Points used', '−AUD 23.27', 'Total to pay now', 'AUD 427.23']) {
          expect(find.text(text), findsOneWidget, reason: text);
        }
        expect(find.text('Discount'), findsNothing);
        expect(find.text('Use points'), findsNothing);
        expect(find.text('Coupon code'), findsNothing, reason: 'it would be refused');
        expect(isTicked(tester), isFalse);
        expect(isEnabled(tester, 'Continue to payment'), isFalse);

        await tick(tester, accept);
        await press(tester, 'Remove');
        expect(api.sent[change], {'points': null});
        expect(find.text('AUD 450.50'), findsOneWidget);
        expect(find.text('Points used'), findsNothing);
        expect(find.text('Use points'), findsOneWidget);
        expect(find.text('Coupon code'), findsOneWidget);
        expect(isTicked(tester), isFalse);

        await press(tester, 'Use points');
        expect(typed(tester).text, isEmpty);
        await enter(tester, '100');
        await tester.testTextInput.receiveAction(TextInputAction.done);
        await tester.pumpAndSettle();
        expect(keysOf(api).toSet(), hasLength(3));
        opened.clear();
        await tick(tester, accept);
        await press(tester, 'Continue to payment');
        expect(api.sent['POST v1/checkouts/b1/acceptance'], containsPair('acceptedTotal', 449.5));
        expect(opened, hasLength(1));
      });

      testWidgets('shows nothing where none can be used', (tester) async {
        Future<void> isNowhere(FakeApi api, String reason, {bool isAsked = true}) async {
          expect(tester.takeException(), isNull, reason: reason);
          expect(find.textContaining('oints'), findsNothing, reason: reason);
          expect(find.text('Coupon code'), findsOneWidget, reason: reason);
          expect(api.calls.contains(options), isAsked, reason: reason);
          await tester.pumpWidget(const SizedBox());
        }

        for (final platform in [{'registrationOpen': true, 'couponsEnabled': true}, {'couponsEnabled': true, 'pointsAtCheckoutEnabled': false}, {'couponsEnabled': true, 'pointsAtCheckoutEnabled': 'yes'}]) {
          await isNowhere(await toPay(tester, platform: platform), '$platform', isAsked: false);
        }
        for (final reason in ['points_off', 'points_not_a_member', 'points_not_for_this_booking', 'points_too_few', 'points_change_not_allowed', 'something_new']) {
          await isNowhere(await withPoints(tester, usable: FakeApi.noPoints(reason)), reason);
        }
        for (final odd in <Map<String, Object?>>[
          {}, {'canUse': true}, {...FakeApi.usablePoints(), 'step': 0}, {...FakeApi.usablePoints(), 'largest': 'many'}, {...FakeApi.usablePoints(), 'pointsPerAud': null}, {...FakeApi.usablePoints(), 'largest': 50},
        ]) {
          await isNowhere(await withPoints(tester, usable: odd), '$odd');
        }
        await isNowhere(await withPoints(tester, prepare: (api) => api.refusals[options] = (404, {'code': 'route_not_found'})), 'an older server');
      });

      testWidgets('offers a coupon or points, and not both', (tester) async {
        final api = await withPoints(tester);
        await type(tester, {'Coupon code': FakeApi.couponCode});
        final wait = api.waits[options] = Completer<void>();
        await press(tester, 'Apply');
        expect(find.text(FakeApi.couponCode), findsOneWidget);
        expect(find.text('Use points'), findsNothing, reason: 'before the API says so');
        wait.complete();
        api.waits.clear();
        await tester.pumpAndSettle();
        expect(find.text('Use points'), findsNothing);
        await press(tester, 'Remove');
        expect(find.text('Use points'), findsOneWidget);

        // Typed, and then points were chosen instead.
        await type(tester, {'Coupon code': 'WINTER'});
        await use(tester, '500');
        await tick(tester, accept);
        opened.clear();
        api.calls.clear();
        await press(tester, 'Continue to payment');
        expect(api.calls, isNot(contains(coupon)));
        expect(opened, hasLength(1));
      });

      testWidgets('says why a coupon or points were refused because of the other', (tester) async {
        final api = await withPoints(tester);
        api.bookings.last = FakeApi.booking(total: 445.5, discount: 5, points: 500, revision: 2);
        await type(tester, {'Coupon code': FakeApi.couponCode});
        await press(tester, 'Apply');
        expect(find.text("A coupon and points can't be used together."), findsOneWidget);
        expect(find.text('500 points'), findsOneWidget);
        expect(find.text('Coupon code'), findsNothing);

        await tester.pumpWidget(const SizedBox());
        final other = await withPoints(tester);
        other.bookings.last = FakeApi.booking(total: 430.5, discount: 20, coupon: FakeApi.couponCode, revision: 2);
        await use(tester, '500');
        expect(find.text("A coupon and points can't be used together."), findsOneWidget);
        expect(find.text(FakeApi.couponCode), findsOneWidget);
        expect(find.text('Use points'), findsNothing);
      });

      testWidgets('shows what a number is worth while it is typed, and what is wrong with it', (tester) async {
        final api = await withPoints(tester, usable: FakeApi.usablePoints(balance: 5000, smallest: 102, largest: 4500, step: 3, pointsPerAud: 150));
        expect(find.text('AUD 33.33'), findsOneWidget);
        await press(tester, 'Use points');
        expect(inSheet('5,000 points'), findsOneWidget);
        expect(inSheet('–'), findsOneWidget);
        for (final (number, worth) in [('3', 'AUD 0.02'), ('30', 'AUD 0.20'), ('301', 'AUD 2.00'), ('3000', 'AUD 20.00'), ('30x', '–'), ('9999999999999999999', '–')]) {
          await enter(tester, number);
          expect(inSheet(worth), findsOneWidget, reason: number);
        }
        for (final (number, problem) in [
          ('', 'Fill this in'), ('  ', 'Fill this in'), ('abc', 'Enter a whole number, in digits only'), ('-300', 'Enter a whole number, in digits only'), ('300.5', 'Enter a whole number, in digits only'),
          ('0', 'Enter at least 102 points'), ('99', 'Enter at least 102 points'), ('4503', 'Enter at most 4,500 points'), ('99999999', 'Enter at most 4,500 points'),
          ('301', 'Only whole cents can be used. Try 300 points'),
        ]) {
          await enter(tester, number);
          await apply(tester);
          expect(inSheet(problem), findsOneWidget, reason: number);
        }
        expect(api.calls, isNot(contains(change)));
        await press(tester, 'Use all');
        expect(typed(tester).text, '4500');
        expect(inSheet('AUD 30.00'), findsOneWidget);
        expect(find.textContaining('Only whole cents'), findsNothing);
        await apply(tester);
        expect(api.sent[change], {'points': 4500});
        expect(find.text('AUD 420.50'), findsOneWidget);
      });

      testWidgets('reads a number that was pasted as the customer\'s language writes it', (tester) async {
        for (final (locale, right, wrong) in [
          ('en-AU', ['2,000', ' 2 000 ', '2\u00a0000', '٢٠٠٠', '\u20662,000\u2069'], ['2.000', '2,00', '2,0000', ',200', '20,00', '2,000.5', '1,000 000']),
          ('de', ['2.000', '2\u202f000'], ['2,000', '2.00']), ('ar', ['2,000', '٢٬٠٠٠'], ['2.000']),
        ]) {
          for (final number in [...wrong, ...right]) {
            final api = await withPoints(tester, locale: locale);
            await tester.ensureVisible(find.byType(OutlinedButton).at(1));
            await tester.pumpAndSettle();
            await tester.tap(find.byType(OutlinedButton).at(1));
            await tester.pumpAndSettle();
            await enter(tester, number);
            await apply(tester);
            expect(api.sent[change]?['points'], right.contains(number) ? 2000 : null, reason: '$locale "$number"');
            await tester.pumpWidget(const SizedBox());
          }
        }
      });

      testWidgets('says why they were refused, keeps the number, and reads the figures again', (tester) async {
        final api = await withPoints(tester);
        await tick(tester, accept);
        for (final (code, message) in [
          ('points_invalid', 'Enter a whole number, in digits only'), ('request_failed', 'Enter a whole number, in digits only'), ('points_off', 'Points are not available.'),
          ('points_not_a_member', 'You are not a member of RTGT travel points.'), ('points_not_for_this_booking', "Points can't be used for this booking."),
          ('points_too_few', 'That is fewer points than can be used.'), ('points_too_many', 'That is more than you have available'), ('points_exceed_price', 'That is more than the price allows.'),
          ('points_not_whole_cents', 'Only whole cents can be used.'), ('points_change_not_allowed', 'The points can no longer be changed.'), ('idempotency_conflict', 'Something went wrong. Try again.'),
        ]) {
          final isBare = const {'request_failed', 'idempotency_conflict'}.contains(code);
          api.refusals[change] = (switch (code) { 'points_off' => 404, 'points_invalid' || 'request_failed' => 400, _ => 409 }, {'code': code, if (!isBare) 'checkout': api.bookings.last});
          await use(tester, '700');
          expect(find.text(message), findsOneWidget, reason: code);
          expect(shownError, findsOneWidget, reason: code);
          if (!isBare) expect(isTicked(tester), isTrue, reason: 'the price is still the one that was accepted');
          if (!isTicked(tester)) await tick(tester, accept);
        }
        expect(keysOf(api).toSet(), hasLength(11), reason: 'the API keeps a refusal with its key');

        api.usable = FakeApi.usablePoints(balance: 600);
        await press(tester, 'Use points');
        expect(typed(tester).text, '700');
        await apply(tester);
        expect(find.text('That is more than you have available'), findsOneWidget);
        expect(find.text('600 points'), findsOneWidget);
        await press(tester, 'Use points');
        await press(tester, 'Use all');
        await apply(tester);
        expect(find.text('−AUD 6.00'), findsOneWidget);
        expect(shownError, findsNothing);

        await press(tester, 'Remove');
        api.usable = FakeApi.noPoints('points_not_a_member');
        await use(tester, '500');
        expect(find.text('You are not a member of RTGT travel points.'), findsOneWidget);
        expect(find.text('Use points'), findsNothing);
      });

      testWidgets('asks once, however often it is tapped, and does nothing else meanwhile', (tester) async {
        final api = await withPoints(tester);
        await tick(tester, accept);
        await press(tester, 'Use points');
        await enter(tester, '500');
        final wait = api.waits[change] = Completer<void>();
        final button = find.descendant(of: sheet, matching: find.byType(SunButton));
        await tester.tap(button);
        await tester.tap(button, warnIfMissed: false);
        await tester.testTextInput.receiveAction(TextInputAction.done);
        await tester.pump();
        await tester.tap(button, warnIfMissed: false);
        await tester.pump(const Duration(seconds: 1));
        expect(find.byType(CheckoutPage), findsOneWidget);
        for (final label in ['Use points', 'Apply', 'Continue to payment', 'Back']) {
          expect(isEnabled(tester, label), isFalse, reason: label);
        }
        expect(api.calls.where((call) => call == change), hasLength(1));
        wait.complete();
        api.waits.clear();
        await tester.pumpAndSettle();
        final removing = api.waits[change] = Completer<void>();
        await tester.ensureVisible(find.text('Remove'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Remove'));
        await tester.tap(find.text('Remove'));
        await tester.pump();
        expect(isEnabled(tester, 'Remove'), isFalse);
        removing.complete();
        await tester.pumpAndSettle();
        expect(api.calls.where((call) => call == change), hasLength(2));
      });

      testWidgets('finds out what became of them when the answer is lost', (tester) async {
        final api = await withPoints(tester);
        await tick(tester, accept);
        api.lost.add(change);
        await use(tester, '500');
        expect(find.text('−AUD 5.00'), findsOneWidget);
        expect(shownError, findsNothing);
        expect(isTicked(tester), isFalse);
        api.lost.add(change);
        await press(tester, 'Remove');
        expect(find.text('Points used'), findsNothing);
        expect(shownError, findsNothing);
      });

      testWidgets('tries again with the same key for the same number, and another for another', (tester) async {
        final api = await withPoints(tester);
        await tick(tester, accept);
        Future<void> lose(String number) async {
          // Neither the change nor the question about it gets an answer.
          api.refusals[change] = (502, {'code': 'request_failed'});
          api.refusals['GET v1/checkouts/b1'] = (502, {'code': 'request_failed'});
          await use(tester, number);
          expect(shownError, findsOneWidget);
          expect(isTicked(tester), isFalse);
          expect(isEnabled(tester, 'Continue to payment'), isFalse);
        }

        await lose('500');
        await press(tester, 'Use points');
        expect(typed(tester).text, '500');
        await apply(tester);
        expect(find.text('−AUD 5.00'), findsOneWidget);
        expect(shownError, findsNothing);
        await press(tester, 'Remove');
        await lose('500');
        await lose('600');
        await use(tester, '500');
        expect(find.text('−AUD 5.00'), findsOneWidget);
        final [first, again, removed, third, other, last] = keysOf(api);
        expect(again, first);
        expect({first, removed, third, other, last}, hasLength(5));

        // An answer that is still on its way is not taken for the result.
        await press(tester, 'Remove');
        api.refusals[change] = (202, api.bookings.last);
        await use(tester, '500');
        expect(find.text('Something went wrong. Try again.'), findsOneWidget);
        expect(find.text('Points used'), findsNothing);
        await use(tester, '500');
        expect(find.text('−AUD 5.00'), findsOneWidget);
        expect(keysOf(api).reversed.take(2).toSet(), hasLength(1));
      });

      testWidgets('say when the price or the terms changed along with them', (tester) async {
        final said = find.textContaining('The price or conditions have changed');
        Map<String, Object?> dearer({num discount = 0, int? points, String? coupon}) => FakeApi.booking(total: 520 - discount, discount: discount, points: points, coupon: coupon, revision: 4);
        for (final isLost in [false, true]) {
          Future<void> answer(FakeApi api, String call, Map<String, Object?> latest) async {
            if (isLost) {
              api.bookings.last = latest;
              api.refusals[call] = (502, {'code': 'request_failed'});
            } else {
              api.refusals[call] = (200, latest);
            }
          }

          final api = await withPoints(tester);
          await use(tester, '500');
          expect(said, findsNothing);
          // The payment found the new price, and its answer was lost.
          await answer(api, change, dearer());
          await press(tester, 'Remove');
          expect(find.text('AUD 520.00'), findsOneWidget);
          expect(said, findsOneWidget, reason: 'taken off, lost: $isLost');
          expect(isTicked(tester), isFalse);

          await answer(api, change, dearer(discount: 5, points: 500));
          await use(tester, '500');
          expect(find.text('−AUD 5.00'), findsOneWidget);
          expect(said, findsNothing, reason: 'the new price has been seen');
          await tester.pumpWidget(const SizedBox());

          final chosen = await withPoints(tester);
          await answer(chosen, change, dearer(discount: 5, points: 500));
          await use(tester, '500');
          expect(find.text('AUD 515.00'), findsOneWidget);
          expect(said, findsOneWidget, reason: 'chosen, lost: $isLost');
          await tester.pumpWidget(const SizedBox());

          final other = await withPoints(tester);
          await answer(other, coupon, dearer(discount: 20, coupon: FakeApi.couponCode));
          await type(tester, {'Coupon code': FakeApi.couponCode});
          await press(tester, 'Apply');
          expect(find.text('AUD 500.00'), findsOneWidget);
          expect(said, findsOneWidget, reason: 'coupon, lost: $isLost');
          await tester.pumpWidget(const SizedBox());

          final terms = await withPoints(tester);
          await answer(terms, change, FakeApi.booking(total: 445.5, discount: 5, points: 500, revision: 3, terms: 'other'));
          await use(tester, '500');
          expect(said, findsOneWidget, reason: 'terms, lost: $isLost');
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('leave the box alone while they are changed', (tester) async {
        final api = await withPoints(tester);
        final wait = api.waits[change] = Completer<void>();
        await use(tester, '500');
        await tester.ensureVisible(find.text(accept));
        await tester.pump();
        await tester.tap(find.text(accept));
        await tester.pump();
        expect(isTicked(tester), isFalse);
        api.refusals[change] = (502, {'code': 'request_failed'});
        api.refusals['GET v1/checkouts/b1'] = (502, {'code': 'request_failed'});
        wait.complete();
        await tester.pumpAndSettle();
        expect(shownError, findsOneWidget);
        expect(isTicked(tester), isFalse);
      });

      testWidgets('stay on while Enter is held, and the coupon too', (tester) async {
        final api = await withPoints(tester);
        await press(tester, 'Use points');
        await enter(tester, '500');
        Future<void> hold(Finder button, String call) async {
          await tester.ensureVisible(button);
          Focus.of(tester.element(button)).requestFocus();
          await tester.pump();
          await tester.sendKeyDownEvent(LogicalKeyboardKey.enter);
          for (var i = 0; i < 5; i++) {
            await tester.pumpAndSettle();
            await tester.sendKeyRepeatEvent(LogicalKeyboardKey.enter);
          }
          await tester.sendKeyUpEvent(LogicalKeyboardKey.enter);
          await tester.pumpAndSettle();
          expect(api.calls.where((made) => made == call), hasLength(1));
          api.calls.clear();
        }

        await hold(inSheet('Apply'), change);
        expect(find.text('Points used'), findsOneWidget);
        await hold(find.text('Remove'), change);
        expect(sheet, findsNothing);
        await type(tester, {'Coupon code': FakeApi.couponCode});
        await hold(find.text('Apply'), coupon);
        expect(find.text(FakeApi.couponCode), findsOneWidget);
        // Pressed anew, the button works.
        await tester.sendKeyEvent(LogicalKeyboardKey.enter);
        await tester.pumpAndSettle();
        expect(find.text(FakeApi.couponCode), findsNothing);
      });

      testWidgets('keep the focus near when their button goes', (tester) async {
        String? focused() => FocusManager.instance.primaryFocus?.context?.findRenderObject() == null ? null : [
          for (final text in find.descendant(of: find.byElementPredicate((element) => element == FocusManager.instance.primaryFocus!.context), matching: find.byType(Text)).evaluate()) (text.widget as Text).data,
        ].join(' ');
        final api = await withPoints(tester);
        await press(tester, 'Use points');
        await enter(tester, '500');
        api.usable = FakeApi.noPoints('points_not_a_member');
        await apply(tester);
        expect(find.text('Use points'), findsNothing);
        expect(focused(), 'You are not a member of RTGT travel points.');
        await tester.pumpWidget(const SizedBox());
        // Taken off, and none can be used any more.
        final last = await withPoints(tester);
        await use(tester, '500');
        last.usable = FakeApi.noPoints('points_too_few');
        await press(tester, 'Remove');
        expect(find.text('Use points'), findsNothing);
        expect(focused(), 'Total to pay now AUD 450.50');
      });

      testWidgets('show the box above the keyboard with large text', (tester) async {
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        for (final language in [Language.english, Language.german]) {
          tester.platformDispatcher.clearTextScaleFactorTestValue();
          await withPoints(tester, size: const Size(320, 640), locale: language.code);
          tester.platformDispatcher.textScaleFactorTestValue = 2;
          await tester.pumpAndSettle();
          await press(tester, lookupTexts(language.locale).usePoints);
          tester.view.viewInsets = const FakeViewPadding(bottom: 300);
          await tester.pumpAndSettle();
          final box = tester.getRect(find.descendant(of: sheet, matching: find.byType(TextField)));
          final view = tester.getRect(find.descendant(of: sheet, matching: find.byType(PageScroll)));
          expect(view.bottom, lessThanOrEqualTo(340));
          expect(box.top, greaterThanOrEqualTo(view.top), reason: '$language');
          expect(box.bottom, lessThanOrEqualTo(view.bottom), reason: '$language');
          tester.view.resetViewInsets();
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('are counted again when a new language brings a new price', (tester) async {
        final api = await withPoints(tester);
        api.bookings.last = FakeApi.booking(total: 499, revision: 2);
        api.usable = FakeApi.noPoints('points_too_few');
        await SessionScope.of(tester.element(find.byType(CheckoutPage))).setLanguage(Language.german);
        await tester.pumpAndSettle();
        expect(find.text('AUD 499,00'), findsOneWidget);
        expect(find.text(lookupTexts(const Locale('de')).usePoints), findsNothing);
      });

      testWidgets('show what is wrong above the keyboard with large text', (tester) async {
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        for (final language in Language.values) {
          for (final byButton in [true, false]) {
            final texts = lookupTexts(language.locale);
            tester.platformDispatcher.clearTextScaleFactorTestValue();
            await withPoints(tester, size: const Size(320, 568), locale: language.code);
            tester.platformDispatcher.textScaleFactorTestValue = 2;
            await tester.pumpAndSettle();
            await press(tester, texts.usePoints);
            tester.view.viewInsets = const FakeViewPadding(bottom: 253);
            await tester.pumpAndSettle();
            await tester.enterText(find.descendant(of: sheet, matching: find.byType(TextField)), '99999999');
            await tester.pumpAndSettle();
            if (byButton) {
              await apply(tester);
            } else {
              await tester.testTextInput.receiveAction(TextInputAction.done);
              await tester.pumpAndSettle();
            }
            final reason = '$language, button: $byButton';
            final field = find.descendant(of: sheet, matching: find.byType(TextField));
            final error = tester.state<FormFieldState<String>>(find.descendant(of: sheet, matching: find.byType(TextFormField))).errorText!;
            final view = tester.getRect(find.descendant(of: sheet, matching: find.byType(PageScroll)));
            final said = tester.getRect(find.descendant(of: sheet, matching: find.text(error)));
            expect(said.bottom, lessThanOrEqualTo(view.bottom + 0.1), reason: reason);
            expect(said.top, greaterThanOrEqualTo(view.top - 0.1), reason: reason);
            expect(tester.getRect(field).top, greaterThanOrEqualTo(view.top - 0.1), reason: '$reason, box $said $view');
            tester.view.resetViewInsets();
            await tester.pumpWidget(const SizedBox());
          }
        }
      });

      testWidgets('have a title that breaks between words only', (tester) async {
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        for (final language in Language.values.where((language) => !const {Language.chinese, Language.arabic}.contains(language))) {
          tester.platformDispatcher.clearTextScaleFactorTestValue();
          await withPoints(tester, size: const Size(320, 568), locale: language.code);
          tester.platformDispatcher.textScaleFactorTestValue = 3;
          await tester.pumpAndSettle();
          final title = lookupTexts(language.locale).usePoints;
          await press(tester, title);
          final written = tester.renderObject<RenderParagraph>(find.descendant(of: find.descendant(of: sheet, matching: find.text(title)), matching: find.byType(RichText)));
          expect(written.getMinIntrinsicWidth(double.infinity), lessThanOrEqualTo(written.size.width + 0.1), reason: '$language');
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('asks for the figures again when they could not be read', (tester) async {
        for (final status in [502, 408, 429]) {
          final api = await withPoints(tester, prepare: (api) => api.refusals[options] = (status, {'code': 'request_failed'}));
          expect(find.text('Use points'), findsNothing);
          expect(shownError, findsNothing);
          await tester.pump(const Duration(seconds: 6));
          await tester.pumpAndSettle();
          expect(find.text('Use points'), findsOneWidget, reason: '$status');
          expect(api.calls.where((call) => call == options), hasLength(2));
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('leaves out figures that arrive late', (tester) async {
        final wait = Completer<void>();
        final api = await withPoints(tester, prepare: (api) => api.waits[options] = wait);
        expect(find.text('Use points'), findsNothing);
        api.waits.clear();
        await type(tester, {'Coupon code': FakeApi.couponCode});
        await press(tester, 'Apply');
        await press(tester, 'Remove');
        expect(find.text('5,000 points'), findsOneWidget);
        api.refusals[options] = (200, FakeApi.usablePoints(balance: 9999));
        wait.complete();
        await tester.pumpAndSettle();
        expect(api.refusals, isEmpty);
        expect(find.text('5,000 points'), findsOneWidget);
      });

      testWidgets('starts afresh after going back, whatever was on the booking before', (tester) async {
        final api = await withPoints(tester);
        await use(tester, '500');
        await press(tester, 'Back');
        api.usable = FakeApi.usablePoints(balance: 800);
        final wait = api.waits[options] = Completer<void>();
        await press(tester, 'Continue');
        expect(find.text('Points used'), findsNothing);
        expect(find.text('5,000 points'), findsNothing);
        wait.complete();
        await tester.pumpAndSettle();
        expect(find.text('800 points'), findsOneWidget);
        await press(tester, 'Use points');
        expect(typed(tester).text, isEmpty);
      });

      testWidgets('goes to the booking when its payment has been opened since', (tester) async {
        final api = await withPoints(tester);
        await use(tester, '500');
        await tick(tester, accept);
        opened.clear();
        await press(tester, 'Continue to payment');
        expect(opened, hasLength(1));
        await comeBack(tester);
        expect(find.text('Points used'), findsOneWidget);
        await press(tester, 'Remove');
        expect(find.byType(CheckoutPage), findsNothing);
        expect(find.text('Waiting for payment'), findsOneWidget);
        expect(api.bookings.last['status'], 'PaymentPending');
      });

      testWidgets('shows nothing of them to whoever is next', (tester) async {
        var api = await withPoints(tester);
        await press(tester, 'Use points');
        api.customerId = 'c2';
        await comeBack(tester);
        expect(sheet, findsNothing);
        expect(find.byType(TripsPage), findsOneWidget);
        expect(find.textContaining('points'), findsNothing);

        await tester.pumpWidget(const SizedBox());
        api = await withPoints(tester);
        await press(tester, 'Use points');
        await enter(tester, '500');
        final wait = api.waits[change] = Completer<void>();
        await apply(tester);
        api.isSignedIn = false;
        await comeBack(tester);
        expect(find.text('Forgot your password?'), findsOneWidget);
        wait.complete();
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        expect(find.text('Forgot your password?'), findsOneWidget);
        expect(find.textContaining('points'), findsNothing);
      });

      testWidgets('goes with the page under the sheet', (tester) async {
        await withPoints(tester);
        await press(tester, 'Use points');
        await browseTo(tester, '/trips');
        expect(sheet, findsNothing);
        expect(tester.takeException(), isNull);
      });

      testWidgets('asks again when fewer can be used at the payment, or none', (tester) async {
        for (final latest in [FakeApi.booking(total: 447.5, discount: 3, points: 300, revision: 3), FakeApi.booking(revision: 3)]) {
          final api = await withPoints(tester);
          await use(tester, '500');
          await tick(tester, accept);
          opened.clear();
          api.refusals[payment] = (409, {'code': 'price_acceptance_required', 'checkout': latest});
          await press(tester, 'Continue to payment');
          expect(opened, isEmpty);
          expect(find.textContaining('The points used have changed'), findsOneWidget);
          expect(find.textContaining('Coupon no longer valid'), findsNothing);
          expect(find.text((latest['currentRevision']! as Map)['points'] == 300 ? 'AUD 447.50' : 'AUD 450.50'), findsOneWidget);
          expect(isTicked(tester), isFalse);
          api.bookings.last = latest;
          await tick(tester, accept);
          await press(tester, 'Continue to payment');
          expect(opened, hasLength(1));
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('says that the points of an earlier payment are not back yet', (tester) async {
        final api = await withPoints(tester);
        await use(tester, '500');
        await tick(tester, accept);
        api.refusals[payment] = (409, {'code': 'points_on_their_way_back', 'checkout': api.bookings.last});
        await press(tester, 'Continue to payment');
        expect(find.text('Points from an earlier payment are still on their way back. Try again in a minute.'), findsOneWidget);
        expect(isTicked(tester), isTrue);
        opened.clear();
        await press(tester, 'Continue to payment');
        expect(opened, hasLength(1));
      });

      testWidgets('can be used by keyboard and with a screen reader', (tester) async {
        final semantics = tester.ensureSemantics();
        await withPoints(tester);
        List<String> live() => [for (final node in find.semantics.byFlag(SemanticsFlag.isLiveRegion).evaluate()) node.getSemanticsData().label];
        bool hasFocus(String label) => Focus.of(tester.element(find.text(label))).hasPrimaryFocus;
        expect(find.bySemanticsLabel(RegExp(r'^Points\n5,000 points\nAUD 50\.00$')), findsOneWidget);
        await tester.ensureVisible(find.text('Use points'));
        Focus.of(tester.element(find.text('Use points'))).requestFocus();
        await tester.pump();
        await tester.sendKeyEvent(LogicalKeyboardKey.enter);
        await tester.pumpAndSettle();
        expect(find.descendant(of: sheet, matching: find.bySemanticsLabel(RegExp('^Points'))), findsWidgets);
        expect(find.bySemanticsLabel('Use all, 5,000 points'), findsOneWidget);
        await enter(tester, '500');
        expect(live(), contains(allOf(contains('Value'), contains('AUD 5.00'))));
        await tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await tester.pumpAndSettle();
        expect(sheet, findsNothing);
        expect(hasFocus('Use points'), isTrue, reason: 'closed');

        await use(tester, '500');
        expect(live(), [allOf(contains('Total to pay now'), contains('AUD 445.50'))]);
        expect(hasFocus('Remove'), isTrue, reason: 'used');
        expect(find.bySemanticsLabel('Remove 500 points'), findsOneWidget);
        expect(find.bySemanticsLabel(RegExp(r'^Points used\n−AUD 5\.00$')), findsOneWidget);
        await press(tester, 'Remove');
        expect(live(), [allOf(contains('Total to pay now'), contains('AUD 450.50'))]);
        expect(hasFocus('Use points'), isTrue, reason: 'taken off');
        expect(tester.testTextInput.isVisible, isFalse);
        semantics.dispose();
      });

      testWidgets('fits the smallest phone with large text, in every language', (tester) async {
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        // Nothing may be cut off, and no word may be broken for want of room.
        final shown = find.descendant(of: find.byWidgetPredicate((widget) => widget is CheckoutPage || widget is Dialog), matching: find.byType(RichText));
        void fits(String reason) {
          expect(tester.takeException(), isNull, reason: reason);
          for (final element in shown.evaluate()) {
            final paragraph = element.renderObject! as RenderParagraph;
            final text = paragraph.text.toPlainText();
            expect(paragraph.didExceedMaxLines, isFalse, reason: '$reason: $text');
            // Chinese may break anywhere.
            if (!RegExp('[\u4e00-\u9fff]').hasMatch(text)) expect(paragraph.size.width, greaterThanOrEqualTo(paragraph.getMinIntrinsicWidth(double.infinity) - .5), reason: '$reason: $text');
          }
        }

        for (final language in Language.values) {
          tester.platformDispatcher.clearTextScaleFactorTestValue();
          final texts = lookupTexts(language.locale);
          final api = await withPoints(
            tester, size: const Size(320, 640), locale: language.code, usable: FakeApi.usablePoints(balance: 123456789, smallest: 102, largest: 39000, step: 3));
          tester.platformDispatcher.textScaleFactorTestValue = 2;
          await tester.pumpAndSettle();
          fits('$language summary');
          await press(tester, texts.usePoints);
          fits('$language sheet');
          for (final number in ['1', '99999999', '301', 'x']) {
            await enter(tester, number);
            await apply(tester);
            expect(sheet, findsOneWidget);
            fits('$language $number');
          }
          await press(tester, texts.useAllPoints);
          await apply(tester);
          expect(find.text(texts.pointsUsed), findsOneWidget);
          expect(Directionality.of(tester.element(find.text(texts.pointsUsed))), language == Language.arabic ? TextDirection.rtl : TextDirection.ltr);
          fits('$language used');
          api.refusals[change] = (409, {'code': 'points_change_not_allowed', 'checkout': api.bookings.last});
          await press(tester, texts.remove);
          fits('$language refused');
          await tester.pumpWidget(const SizedBox());
        }
      });
    });

    testWidgets('shows the points that a booking used, and those that came back', (tester) async {
      Map<String, Object?> used({num returned = 0, bool isReturning = false}) => {'used': 2327, 'value': 23.27, 'returned': returned, 'isReturning': isReturning};
      Map<String, Object?> booked(String status, Object? points, {Object? refund}) =>
          FakeApi.booking(status: status, total: 455.23, discount: 23.27, points: 2327, used: points, refund: refund);
      final refund = {'currency': 'AUD', 'amount': 227.62, 'paidAmount': null};
      for (final (booking, shown, hidden) in [
        (booked('Completed', used()), ['Points used', '2,327 points', '−AUD 23.27', 'AUD 478.50', 'AUD 455.23'], ['Points returned', 'Discount', 'On their way back']),
        (booked('Cancelled', used(returned: 1163.5), refund: refund), ['Points used', 'Refund owed', 'AUD 227.62', 'Points returned', '1,163.5 points'], ['On their way back']),
        (booked('Cancelled', used(isReturning: true), refund: refund), ['Points used', 'Points returned', 'On their way back'], ['0 points']),
        (booked('Cancelled', used(), refund: {...refund, 'amount': null}), ['Refund owed', 'Amount to be confirmed', 'Points returned', 'To be confirmed'], ['On their way back']),
        (booked('Cancelled', used(returned: 2327), refund: {...refund, 'amount': null, 'paidAmount': 455.23}), ['Refund paid', 'Points returned', '2,327 points'], ['To be confirmed']),
        (booked('Failed', used(returned: 2327)), ['Points used', 'Points returned', '2,327 points'], ['On their way back']),
        // Before payment opens, and from a server that sends something else.
        (booked('Completed', null), ['Points used', '2,327 points'], ['Points returned']),
        (booked('Completed', {'state': 'Paused'}), ['Points used', '2,327 points'], ['Points returned']),
        // An earlier attempt's points, while another price is being accepted.
        (booked('ReadyForPayment', used(returned: 2327)), ['Points used'], ['Points returned']),
      ]) {
        await open(tester, signedIn()..bookings.add(booking), at: '/bookings/b1');
        for (final text in shown) {
          expect(find.text(text), findsWidgets, reason: '$booking: $text');
        }
        for (final text in hidden) {
          expect(find.text(text), findsNothing, reason: '$booking: $text');
        }
        await tester.pumpWidget(const SizedBox());
      }
      // The list of the trip has them beside the money.
      await open(tester, signedIn()..bookings.add(booked('Cancelled', used(returned: 1163.5), refund: refund)), at: '/trips/a');
      expect(find.text('Points returned'), findsOneWidget);
      expect(find.text('1,163.5 points'), findsOneWidget);
    });

    testWidgets('reads bookings from a server that knows nothing of points', (tester) async {
      final booking = FakeApi.booking(status: 'Completed', total: 430.5, discount: 20, coupon: FakeApi.couponCode);
      (booking['currentRevision']! as Map).remove('points');
      ((booking['components']! as List).first as Map).remove('points');
      await open(tester, signedIn()..bookings.add(booking), at: '/bookings/b1');
      expect(find.text('Discount'), findsOneWidget);
      expect(find.textContaining('oints'), findsNothing);
      await press(tester, 'Cancel booking');
      expect(find.textContaining('oints'), findsNothing);
    });

    testWidgets('names the points that come back in the question about cancelling', (tester) async {
      for (final (extra, line) in [
        ({'pointsReturned': 1163.5}, 'Points back: 1,163.5 points'), ({'pointsReturned': 0}, 'Points back: 0 points'), ({'pointsReturned': null}, 'Points back: not known yet'),
        ({'pointsReturned': null, 'refundAmount': null, 'cancellationFee': null}, 'Points back: not known yet'), ({'pointsReturned': 1163.5, 'isEstimate': true}, 'Points back: about 1,163.5 points'),
        (<String, Object?>{}, 'Points back: not known yet'),
      ]) {
        final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed', total: 455.23, discount: 23.27, points: 2327));
        api.quote = {...api.quote, ...extra};
        await open(tester, api, at: '/bookings/b1');
        await press(tester, 'Cancel booking');
        final question = tester.widget<Text>(find.descendant(of: find.byType(AlertDialog), matching: find.textContaining('back'))).data!.split('\n');
        expect(question[1], line, reason: '$extra');
        expect(question.first, api.quote['refundAmount'] == null ? 'The refund amount is not known yet.' : contains('AUD 400.00'));
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('fits the points of a booking on the smallest phone with large text, in every language', (tester) async {
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      tester.platformDispatcher.textScaleFactorTestValue = 2;
      for (final language in Language.values) {
        final texts = lookupTexts(language.locale);
        for (final isReturning in [true, false]) {
          final points = {'used': 123456, 'value': 1234.56, 'returned': isReturning ? 0 : 61728.125, 'isReturning': isReturning};
          final booking = FakeApi.booking(status: 'Cancelled', total: 12345.67, discount: 1234.56, points: 123456, used: points, refund: {'currency': 'AUD', 'amount': 1234.5, 'paidAmount': null});
          final api = signedIn()..locale = language.code..bookings.add(booking);
          await open(tester, api, at: '/bookings/b1', language: language, size: const Size(320, 640));
          expect(tester.takeException(), isNull, reason: '$language $isReturning');
          expect(find.text(texts.pointsReturned), findsOneWidget);
          await tester.pumpWidget(const SizedBox());
        }
        final api = signedIn()..locale = language.code..bookings.add(FakeApi.booking(status: 'Completed', discount: 1234.56, points: 123456));
        api.quote = {...api.quote, 'isEstimate': true, 'pointsReturned': 61728.125};
        await open(tester, api, at: '/bookings/b1', language: language, size: const Size(320, 640));
        await press(tester, texts.cancelBooking);
        expect(find.byType(AlertDialog), findsOneWidget);
        expect(tester.takeException(), isNull, reason: '$language question');
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('are read again in a language that is chosen meanwhile', (tester) async {
      // As a server answers that words them for whoever asks.
      Map<String, Object?> arabic(Map<String, Object?> booking) => jsonDecode(jsonEncode(booking).replaceAll('Check-in', 'الوصول')) as Map<String, Object?>;
      for (final (path, words) in [('/trips/a', 1), ('/bookings/b1', 2), ('/help/h1', 1)]) {
        final api = signedIn()
          ..bookings.addAll([FakeApi.booking(status: 'Completed'), if (path == '/bookings/b1') FakeApi.booking(id: 'b2', status: 'Completed')])
          ..tickets.add(FakeApi.ticket(booking: 'b1'));
        final session = await open(tester, api, at: path);
        expect(find.textContaining('Check-in', findRichText: true), findsNWidgets(words), reason: path);
        if (path == '/help/h1') await tester.enterText(find.byType(TextField), 'Not sent yet');
        for (var i = 0; i < api.bookings.length; i++) {
          api.bookings[i] = arabic(api.bookings[i]);
        }
        await session.setLanguage(Language.arabic);
        await tester.pumpAndSettle();
        expect(find.textContaining('Check-in', findRichText: true), findsNothing, reason: path);
        expect(find.textContaining('الوصول', findRichText: true), findsNWidgets(words), reason: path);
        if (path == '/help/h1') expect(find.text('Not sent yet'), findsOneWidget);

        // What cannot be read again stays.
        api.isOffline = true;
        await session.setLanguage(Language.german);
        await tester.pumpAndSettle();
        expect(find.textContaining('الوصول', findRichText: true), findsNWidgets(words), reason: '$path offline');
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('leave out an answer in the language before', (tester) async {
      final api = signedIn()..trips[0] = {...trip, 'title': 'Zweite'};
      final session = await open(tester, api, at: '/account');
      final wait = api.waits['GET v1/trips/a'] = Completer<void>();
      // Not settled, which would go on until the question times out.
      GoRouter.of(tester.element(find.text('Two-step sign-in'))).go('/trips/a');
      await tester.pump();
      await tester.pump();
      expect(api.calls, contains('GET v1/trips/a'));
      api.waits.clear();
      await session.setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(find.text('Zweite'), findsWidgets);
      api.trips[0] = {...trip, 'title': 'Erste'};
      wait.complete();
      await tester.pumpAndSettle();
      expect(find.text('Zweite'), findsWidgets);
      expect(find.text('Erste'), findsNothing);
    });

    testWidgets('keep a checkout and what was accepted when the language changes', (tester) async {
      final api = await toPay(tester);
      final session = SessionScope.of(tester.element(find.byType(CheckoutPage)));
      await tick(tester, accept);
      await type(tester, {'Coupon code': 'WINTER'});
      api.bookings.last = jsonDecode(jsonEncode(api.bookings.last).replaceAll('Check-in', 'Anreise')) as Map<String, Object?>;
      await session.setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(find.text('Anreise'), findsOneWidget);
      expect(find.text('AUD 450,50'), findsOneWidget);
      expect(isTicked(tester), isTrue);
      expect(find.text('WINTER'), findsOneWidget);

      // Another price than the one on screen is never taken as accepted.
      api.bookings.last = FakeApi.booking(total: 499, revision: 2);
      await session.setLanguage(Language.english);
      await tester.pumpAndSettle();
      expect(find.text('AUD 499.00'), findsOneWidget);
      expect(isTicked(tester), isFalse);
      expect(find.textContaining('The price or conditions have changed'), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
      await open(tester, signedIn(), at: '/trips/a/stays', size: desktop);
      for (final button in ['Search', 'See rooms', 'Choose']) {
        await press(tester, button);
      }
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '400000000'});
      await SessionScope.of(tester.element(find.byType(CheckoutPage))).setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(find.text('400000000'), findsOneWidget);
      expect(tester.widgetList<Checkbox>(find.byType(Checkbox)).first.value, isTrue);
    });

    /// What the router leaves with the browser, for its back and forward buttons.
    List<MethodCall> browserHistory(WidgetTester tester) {
      final left = <MethodCall>[];
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.navigation, (call) async {
        if (call.method == 'routeInformationUpdated') left.add(call);
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.navigation, null));
      return left;
    }

    Future<void> goBackTo(WidgetTester tester, MethodCall left) async {
      final Map<Object?, Object?> page = left.arguments as Map<Object?, Object?>;
      await tester.binding.defaultBinaryMessenger.handlePlatformMessage(SystemChannels.navigation.name,
          SystemChannels.navigation.codec.encodeMethodCall(MethodCall('pushRouteInformation', {'location': page['uri'], 'state': page['state']})), (_) {});
      await tester.pumpAndSettle();
    }

    testWidgets('keeps a checkout from the next person in the same tab', (tester) async {
      final history = browserHistory(tester);
      final api = signedIn();
      final session = await open(tester, api, at: '/trips/a/stays', size: desktop);
      for (final button in ['Search', 'See rooms', 'Choose']) {
        await press(tester, button);
      }
      expect(find.byType(CheckoutPage), findsOneWidget);
      final checkout = history.lastWhere((call) => '${call.arguments}'.contains('/checkout'));
      // It is open through a change of the session.
      await session.setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(find.byType(CheckoutPage), findsOneWidget);
      for (final call in history) {
        expect('${call.arguments}', isNot(anyOf(contains('Harbour'), contains('450'), contains('sam@'))));
      }

      await session.signOut();
      await tester.pumpAndSettle();
      expect(find.byType(SignInPage), findsOneWidget);
      api
        ..customerId = 'c2'
        ..isSignedIn = true
        ..trips.clear();
      await session.start();
      await tester.pumpAndSettle();
      expect(session.customerId, 'c2');
      for (final left in [checkout, history.lastWhere((call) => '${call.arguments}'.contains('/checkout'))]) {
        await goBackTo(tester, left);
        expect(tester.takeException(), isNull);
        expect(find.byType(CheckoutPage), findsNothing);
        expect(find.textContaining('Harbour'), findsNothing);
      }
    });

    testWidgets('forgets the password of a new account with its page', (tester) async {
      final history = browserHistory(tester);
      final api = FakeApi();
      final session = await open(tester, api, at: '/register', size: desktop);
      await type(tester, {'Your name': 'Marlowe', 'Email': FakeApi.email, 'Password': FakeApi.password});
      await press(tester, 'Create an account');
      expect(find.byType(ConfirmEmailPage), findsOneWidget);
      final confirm = history.lastWhere((call) => '${call.arguments}'.contains('/confirm-email'));
      await session.setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(find.byType(ConfirmEmailPage), findsOneWidget);
      expect(find.textContaining(FakeApi.email), findsOneWidget);
      for (final call in history) {
        expect('${call.arguments}', isNot(anyOf(contains(FakeApi.email), contains(FakeApi.password))));
      }

      await press(tester, lookupTexts(const Locale('de')).backToSignIn);
      await goBackTo(tester, confirm);
      expect(tester.takeException(), isNull);
      expect(find.byType(ConfirmEmailPage), findsNothing);
      expect(find.byType(SignInPage), findsOneWidget);
      expect(find.textContaining(FakeApi.email), findsNothing);
    });

    testWidgets('take the newest of two languages chosen quickly', (tester) async {
      for (final isCheckout in [true, false]) {
        final FakeApi api;
        final Session session;
        if (isCheckout) {
          api = await toPay(tester);
          session = SessionScope.of(tester.element(find.byType(CheckoutPage)));
        } else {
          api = signedIn()..bookings.addAll([FakeApi.booking(status: 'Completed'), FakeApi.booking(id: 'b2', status: 'Completed')]);
          api.hotel = {...FakeApi.hotelDetails(), 'address': 'Check-in'};
          session = await open(tester, api, at: '/bookings/b1');
        }
        final calls = isCheckout ? ['GET v1/checkouts/b1'] : ['GET v1/checkouts/b1', 'GET v1/checkouts', api.calls.lastWhere((call) => call.endsWith('/hotel'))];
        void words(String word) {
          for (var i = 0; i < api.bookings.length; i++) {
            api.bookings[i] = jsonDecode(jsonEncode(api.bookings[i]).replaceAll(RegExp('Check-in|Anreise|Llegada'), word)) as Map<String, Object?>;
          }
          api.hotel = {...FakeApi.hotelDetails(), 'address': word};
        }

        // The answer to the first question comes last, and the other way round.
        for (final isLate in [true, false]) {
          final waits = [for (final call in calls) api.waits[call] = Completer<void>()];
          await session.setLanguage(Language.german);
          await tester.pump();
          await tester.pump();
          api.waits.clear();
          void answerFirst() {
            for (final wait in waits) {
              wait.complete();
            }
          }

          if (isLate) {
            words('Llegada');
            await session.setLanguage(Language.spanish);
            await tester.pump(const Duration(milliseconds: 100));
            words('Anreise');
            answerFirst();
          } else {
            final later = [for (final call in calls) api.waits[call] = Completer<void>()];
            await session.setLanguage(Language.spanish);
            await tester.pump();
            await tester.pump();
            words('Anreise');
            answerFirst();
            await tester.pump(const Duration(milliseconds: 100));
            api.waits.clear();
            words('Llegada');
            for (final wait in later) {
              wait.complete();
            }
          }
          await tester.pumpAndSettle();
          final reason = 'checkout: $isCheckout, late: $isLate';
          expect(find.textContaining('Anreise', findRichText: true), findsNothing, reason: reason);
          expect(find.textContaining('Llegada', findRichText: true), findsNWidgets(isCheckout ? 1 : 3), reason: reason);
          words('Check-in');
          await session.setLanguage(Language.english);
          await tester.pumpAndSettle();
        }
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('names each offer of a room by what tells it apart', (tester) async {
      const until = '2027-01-05T00:00:00Z';
      final offers = {
        'Queen room, Breakfast included, Non-refundable, AUD 450.50': FakeApi.stay(id: 'r1'),
        'Queen room, Room only, Non-refundable, AUD 450.50': FakeApi.stay(id: 'r2', hasBreakfast: false),
        'Queen room, Breakfast included, Non-refundable, AUD 480.00': FakeApi.stay(id: 'r3', price: 480),
        'Queen room, Breakfast included, Free cancellation until Tue 5 Jan 2027, 11:00 am, AUD 450.50': FakeApi.stay(id: 'r4', freeUntil: until, freeUntilLocal: '2027-01-05T11:00:00'),
        'Queen room, Breakfast included, Free cancellation until Tue 5 Jan 2027, 12:00 pm, AUD 450.50': FakeApi.stay(id: 'r5', freeUntil: until, freeUntilLocal: '2027-01-05T12:00:00'),
        'Queen room, Breakfast included, Refundable, fees may apply, AUD 450.50': {...FakeApi.stay(id: 'r6'), 'refundable': true},
        'Queen room, Breakfast included, Non-refundable, AUD 30.00 of this is paid at the property, AUD 450.50': {...FakeApi.stay(id: 'r7'), 'payAtProperty': 30},
      };
      final api = signedIn()..hotelPage = FakeApi.hotelWith([FakeApi.room(offers.values.toList())]);
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      for (final button in ['Search', 'See rooms']) {
        await press(tester, button);
      }
      String plain(String? label) => (label ?? '').replaceAll('\u202f', ' ');
      for (final name in offers.keys) {
        final named = find.byWidgetPredicate((widget) => widget is Semantics && plain(widget.properties.label) == name);
        expect(named, findsOneWidget, reason: name);
        await tester.ensureVisible(named);
        await tester.pumpAndSettle();
        expect(plain(tester.getSemantics(named).getSemanticsData().label), '$name\nChoose');
      }
    });

    testWidgets('say what cancelling costs from when, and what the hotel collects', (tester) async {
      final api = signedIn()
        ..hotelPage = FakeApi.hotelWith([
          FakeApi.room([
            {
              ...FakeApi.stay(id: 'r1', freeUntil: '2099-01-05T00:00:00Z', freeUntilLocal: '2099-01-05T11:00:00'), 'payAtProperty': 44,
              'cancellationSteps': [{'from': '2099-01-05T00:00:00Z', 'fromLocal': '2099-01-05T11:00', 'amount': 120}, {'from': '2099-01-07T00:00:00Z', 'fromLocal': null, 'amount': 450.5}],
              'propertyCharges': [{'name': 'City tax', 'amount': 40, 'isDeposit': false}, {'name': null, 'amount': 4, 'isDeposit': false}, {'name': 'Security deposit', 'amount': 200, 'isDeposit': true}],
            },
            {
              ...FakeApi.stay(id: 'r2', price: 460),
              'cancellationSteps': [{'from': '2020-01-05T00:00:00Z', 'fromLocal': '2020-01-05T11:00', 'amount': 90}, {'from': '2099-01-07T00:00:00Z', 'fromLocal': '2099-01-07T11:00', 'amount': 460}],
            },
          ]),
        ]);
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      for (final button in ['Search', 'See rooms']) {
        await press(tester, button);
      }
      final shown = {for (final text in tester.widgetList<Text>(find.byType(Text))) (text.data ?? '').replaceAll('\u202f', ' ')};
      expect(shown, containsAll([
        'Free cancellation until Mon 5 Jan 2099, 11:00 am', 'Cancelling after Mon 5 Jan 2099, 11:00 am costs up to AUD 120.00', 'Cancelling after Wed 7 Jan 2099, 12:00 am UTC costs up to AUD 450.50',
        'AUD 44.00 of this is paid at the property', 'City tax: AUD 40.00', 'Other charge: AUD 4.00', 'Deposit at the property: AUD 200.00',
        'Cancelling costs up to AUD 90.00', 'Cancelling after Wed 7 Jan 2099, 11:00 am costs up to AUD 460.00',
      ]));
      expect(shown.where((text) => text == 'Non-refundable' || text.contains('2020')), isEmpty);
    });

    testWidgets('show the usual price only beside a lower one, and why it is lower', (tester) async {
      final sale = {...FakeApi.stay(id: 'r1', price: 400), 'usualPrice': 500.5, 'promotions': ['Early booker', 'Long stay']};
      final api = signedIn()
        ..stays = [sale]
        ..hotelPage = FakeApi.hotelWith([FakeApi.room([sale, {...FakeApi.stay(id: 'r2', price: 460), 'usualPrice': null, 'promotions': <String>[]}])]);
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      for (final button in ['Search', 'See rooms']) {
        await press(tester, button);
        final usual = tester.widget<Text>(find.textContaining('500.50'));
        expect(usual.style!.decoration, TextDecoration.lineThrough);
        expect(usual.semanticsLabel, startsWith('Usually AUD'));
        expect(find.textContaining('Save'), findsOneWidget);
        expect(find.textContaining('100.50 · Early booker · Long stay'), findsOneWidget);
      }
    });

    testWidgets('list what the hotel gives, and say what is not certain', (tester) async {
      final perks = [
        {'name': 'Daily breakfast for 2', 'isGuaranteed': true, 'rooms': <int>[], 'value': {'amount': 40, 'currency': 'USD'}},
        {'name': 'Late check-out if available', 'isGuaranteed': false, 'rooms': [1, 2], 'value': null},
      ];
      final api = signedIn()
        ..stays = [{...FakeApi.stay(id: 'r1', price: 400), 'perks': perks}]
        ..hotelPage = FakeApi.hotelWith([FakeApi.room([{...FakeApi.stay(id: 'r1', price: 400), 'perks': perks}, FakeApi.stay(id: 'r2', price: 460)])]);
      await open(tester, api, at: '/trips/a/stays', size: desktop);
      for (final button in ['Search', 'See rooms']) {
        await press(tester, button);
        expect(find.text('Perks from the hotel'), findsOneWidget);
        final shown = {for (final text in tester.widgetList<Text>(find.byType(Text))) (text.data ?? '').replaceAll('\u202f', ' ')};
        expect(shown, containsAll(['Daily breakfast for 2 · Value: USD 40.00', 'Late check-out if available · Room 1 · Room 2 · Not guaranteed']));
        // Their value is no discount.
        expect(find.textContaining('Save'), findsNothing);
      }
    });

    testWidgets('keep the house rules, the total and the reminder on the page of a booking', (tester) async {
      final booking = FakeApi.booking(status: 'Completed');
      ((booking['components']! as List).first as Map)['deadline'] = {'freeUntil': '2099-01-05T00:00:00Z', 'remindAt': '2099-01-04T00:00:00Z', 'isOn': false};
      final chosen = ((booking['currentRevision']! as Map)['components'] as List).first as Map;
      chosen['payAtProperty'] = 44;
      (chosen['lines'] as List).add({'kind': 'terms', 'isLong': true, 'label': 'Notes from the hotel', 'values': ['Minimum check-in age 21.', 'Two.', 'Three.', 'Four.', 'Five.']});
      final api = signedIn()..bookings.add(booking);
      await open(tester, api, at: '/bookings/b1');
      for (final text in ['Notes from the hotel', 'Minimum check-in age 21.', 'Paid at the property', 'AUD 44.00', 'Total for the stay', 'AUD 494.50']) { expect(find.text(text), findsOneWidget, reason: text); }
      expect(find.text('Five.'), findsNothing);
      await press(tester, 'Show all 5');
      expect(find.text('Five.'), findsOneWidget);
      bool isOn() => tester.widget<TickRow>(find.widgetWithText(TickRow, 'Email me a day before free cancellation ends')).value;
      expect(isOn(), isFalse);
      await tick(tester, 'Email me a day before free cancellation ends');
      expect(isOn(), isTrue);
      expect(api.calls, contains('PUT v1/checkouts/b1/components/c1/cancellation-reminder'));
      // The day before has begun, so it is too late to ask.
      ((booking['components']! as List).first as Map)['deadline'] = {'freeUntil': '2020-01-05T00:00:00Z', 'remindAt': '2020-01-04T00:00:00Z', 'isOn': true};
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1');
      expect(find.text('Email me a day before free cancellation ends'), findsNothing);
    });

    testWidgets('show what the hotel has sent, and the receipt', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
      await open(tester, api, at: '/bookings/b1');
      expect(api.calls, contains('GET v1/checkouts/b1/components/c1/arrival'));
      for (final text in ['Your arrival', 'Receipt']) { expect(find.text(text), findsNothing); }
      api.arrival = {
        'confirmationNumber': '48213077', 'hasReceipt': true,
        'notes': {
          'instructions': ['Door code 4711', 'Use the side entrance.'], 'needsId': true, 'contactFirst': false, 'tellArrivalTime': true,
          'phones': ['+61 3 5550 0100'], 'email': 'desk@example.com', 'changedAt': '2026-12-28T09:00:00Z',
        },
      };
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1');
      for (final text in ['Your arrival', '48213077', 'Door code 4711', 'Use the side entrance.', 'Bring identification', 'Tell the hotel when you will arrive']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(find.text('Contact the hotel before you come'), findsNothing);
      links.clear();
      for (final text in ['+61 3 5550 0100', 'desk@example.com']) {
        await tester.ensureVisible(find.text(text));
        await tester.tap(find.text(text));
      }
      await press(tester, 'Receipt');
      expect(links.map((link) => '$link'), ['tel:+61355500100', 'mailto:desk@example.com', 'https://app.example.com/api/v1/checkouts/b1/components/c1/receipt']);
      links.clear();
    });

    group('what it costs', () {
      Map<String, Object?> sum(num amount, [String currency = 'AUD']) => {'currency': currency, 'amount': amount};
      String amountOf(WidgetTester tester, String label) => tester.widget<AmountRow>(find.byWidgetPredicate((widget) => widget is AmountRow && widget.label == label)).amount;
      bool has(WidgetTester tester, String label) => find.byWidgetPredicate((widget) => widget is AmountRow && widget.label == label).evaluate().isNotEmpty;

      testWidgets('is listed part by part, with what was bought later apart from the total', (tester) async {
        final api = signedIn()
          ..bookings.add(FakeApi.withCosts(FakeApi.booking(status: 'Completed', product: 'Flight', total: 480.5), {
            'price': 440.5, 'base': 380.25, 'taxes': 50.25, 'fees': 10, 'extras': [FakeApi.costItem('Seat 12A', 15, category: 'seat', seat: '12A'), FakeApi.costItem('Checked bag', 25)],
            'later': [FakeApi.costItem('Second bag', 30, currency: 'EUR')], 'paid': [sum(480.5), sum(30, 'EUR')],
          }));
        await open(tester, api, at: '/bookings/b1');
        expect({for (final label in ['Base price', 'Taxes', 'Fees', '12A · SYD – HBA', 'Checked bag · SYD – HBA', 'Total']) label: amountOf(tester, label)},
            {'Base price': 'AUD 380.25', 'Taxes': 'AUD 50.25', 'Fees': 'AUD 10.00', '12A · SYD – HBA': 'AUD 15.00', 'Checked bag · SYD – HBA': 'AUD 25.00', 'Total': 'AUD 480.50'});
        expect(amountOf(tester, 'Second bag · SYD – HBA'), 'EUR 30.00');
        expect([for (final row in tester.widgetList<AmountRow>(find.byType(AmountRow))) if (row.label == 'Paid') row.amount], ['AUD 480.50', 'EUR 30.00']);
        expect([has(tester, 'Due now'), has(tester, 'Price')], [false, false]);
      });

      testWidgets('shows the price when the supplier does not split it, and what is still to be paid', (tester) async {
        final api = signedIn()
          ..bookings.add(FakeApi.withCosts(FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired', total: 430.5, discount: 20, coupon: 'TEST'), {'dueNow': 430.5}));
        await open(tester, api, at: '/bookings/b1');
        expect([amountOf(tester, 'Price'), amountOf(tester, 'Discount'), amountOf(tester, 'Total'), amountOf(tester, 'Due now')], ['AUD 450.50', '−AUD 20.00', 'AUD 430.50', 'AUD 430.50']);
        expect([has(tester, 'Base price'), has(tester, 'Paid')], [false, false]);
      });

      testWidgets('tells what came back in part, and what is still owed', (tester) async {
        final api = signedIn()
          ..bookings.add(FakeApi.withCosts(FakeApi.booking(status: 'Completed'), {'paid': [sum(450.5)], 'refunded': [sum(30)], 'refundOwed': [sum(6)], 'isRefundUnknown': true}));
        await open(tester, api, at: '/bookings/b1');
        expect(amountOf(tester, 'Refund paid'), 'AUD 30.00');
        expect([for (final row in tester.widgetList<AmountRow>(find.byType(AmountRow))) if (row.label == 'Refund owed') row.amount], ['AUD 6.00', 'Amount to be confirmed']);
      });

      testWidgets('adds up over a trip in each currency', (tester) async {
        final stay = FakeApi.withCosts(FakeApi.booking(status: 'Completed'), {'paid': [sum(450.5)], 'refunded': [sum(30)]});
        (((stay['currentRevision']! as Map)['components'] as List).first as Map)['payAtProperty'] = 12.5;
        final api = signedIn()
          ..bookings.addAll([stay, FakeApi.withCosts(FakeApi.booking(id: 'b2', status: 'Completed', product: 'Flight', total: 0.1), {'later': [FakeApi.costItem('Bag', 0.2, currency: 'AUD'), FakeApi.costItem('Bag', 30, currency: 'EUR')]})]);
        await open(tester, api, at: '/trips/a');
        final shown = find.byType(TripTotal);
        for (final text in ['Trip total', 'AUD 450.80', 'EUR 30.00', 'Refund paid', 'AUD 30.00', 'Paid at the property', 'AUD 12.50']) {
          expect(find.descendant(of: shown, matching: find.text(text)), findsOneWidget, reason: text);
        }
      });
    });

    group('an eSIM and rides with a stay', () {
      Future<void> choose(WidgetTester tester, String label, String option) async {
        final box = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
        await tester.ensureVisible(box);
        await tester.pumpAndSettle();
        await tester.tap(box);
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      Future<FakeApi> review(WidgetTester tester) async {
        final api = signedIn()
          ..esimPackages = [{'id': 1, 'name': '1 GB', 'dataMb': 1024, 'validityDays': 7, 'price': 4}, {'id': 2, 'name': '5 GB', 'dataMb': null, 'validityDays': null, 'price': 11.5}]
          ..rides = [10, 20];
        await open(tester, api, at: '/trips/a', size: desktop);
        for (final button in ['Find a stay', 'Search', 'See rooms', 'Choose']) { await press(tester, button); }
        await tick(tester, 'Sam Taylor');
        await type(tester, {'Mobile number': '0400 000 000'});
        await press(tester, 'Continue');
        return api;
      }

      testWidgets('are chosen before payment, and change the total and its conditions', (tester) async {
        final api = await review(tester);
        await choose(tester, 'eSIM', '1 GB · 7 days · USD 4.00');
        expect(api.sent['PUT v1/checkouts/b1/add-ons'], {'revisionNumber': 1, 'esimPackageId': 1, 'rideValue': null});
        expect(find.text('AUD 456.50'), findsWidgets);
        expect(find.text('Non-refundable, also if you cancel the stay.'), findsOneWidget);
        await choose(tester, 'Uber voucher', 'USD 20.00');
        expect(api.sent['PUT v1/checkouts/b1/add-ons'], {'revisionNumber': 2, 'esimPackageId': 1, 'rideValue': 20});
        expect(find.text('AUD 486.50'), findsWidgets);
        await choose(tester, 'eSIM', 'None');
        expect(api.sent['PUT v1/checkouts/b1/add-ons'], {'revisionNumber': 3, 'esimPackageId': null, 'rideValue': 20});
        expect(find.text('AUD 480.50'), findsWidgets);
      });

      testWidgets('leave the price alone when one is no longer sold', (tester) async {
        final api = await review(tester)..areAddOnsGone = true;
        await choose(tester, 'eSIM', '5 GB · USD 11.50');
        expect(find.textContaining('This is no longer available.'), findsOneWidget);
        expect(find.text('AUD 450.50'), findsWidgets);
        expect(api.calls.where((call) => call.startsWith('PUT v1/checkouts/b1/add-ons')), hasLength(1));
      });

      testWidgets('are found with the booking once they are delivered, also after the stay was cancelled', (tester) async {
        Map<String, Object?> sale(String kind, String name, String status, {Map<String, Object?>? refund}) => {
              'id': kind, 'travellerId': 't1', 'category': kind, 'name': name, 'seat': null, 'origin': null, 'destination': null, 'quantity': 1, 'amount': 6, 'currency': 'AUD', 'status': status, 'refund': refund,
            };
        for (final status in ['Completed', 'Cancelled']) {
          final booking = FakeApi.withAddOns(FakeApi.booking(status: status), esim: true, ride: 20);
          ((booking['components']! as List).first as Map)['extras'] = [sale('esim', 'AU 1 GB', 'Confirmed'), sale('ride', 'USD 20', 'Confirmed')];
          final api = signedIn()
            ..bookings.add(booking)
            ..deliveredAddOns = [
              {'kind': 'esim', 'name': 'AU 1 GB', 'status': 'Confirmed', 'url': null, 'installation': {
                'iccid': null, 'smdpAddress': 'lpa.example.com', 'activationCode': 'TEST-1', 'qr': r'LPA:1$lpa.example.com$TEST-1', 'appleUrl': 'https://esimsetup.apple.com/x', 'androidUrl': 'https://esimsetup.android.com/x'}},
              {'kind': 'ride', 'name': 'USD 20', 'status': 'Confirmed', 'url': 'https://r.uber.com/abc', 'installation': null},
            ];
          links.clear();
          await open(tester, api, at: '/bookings/b1');
          expect(find.textContaining(r'LPA:1$lpa.example.com$TEST-1'), findsOneWidget);
          expect(find.text('ICCID'), findsNothing);
          await press(tester, 'Open voucher');
          expect(links, [Uri.parse('https://r.uber.com/abc')]);
          links.clear();
          await tester.pumpWidget(const SizedBox());
        }

        final booking = FakeApi.withAddOns(FakeApi.booking(status: 'Completed'), esim: true, ride: 20);
        ((booking['components']! as List).first as Map)['extras'] = [
          sale('esim', 'AU 1 GB', 'Failed', refund: {'amount': 6, 'currency': 'AUD', 'createdAt': '2027-01-02T00:00:00Z', 'paidAmount': null, 'paidAt': null}), sale('ride', 'USD 20', 'Waiting'),
        ];
        await open(tester, signedIn()..bookings.add(booking), at: '/bookings/b1');
        expect(find.textContaining('Refund owed: AUD 6.00'), findsOneWidget);
        expect(find.text('USD 20 · Being confirmed'), findsOneWidget);
        expect(find.text('Open voucher'), findsNothing);
      });
    });

    group('requests to the hotel', () {
      Future<void> choose(WidgetTester tester, String label, String option) async {
        final box = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
        await tester.ensureVisible(box);
        await tester.pumpAndSettle();
        await tester.tap(box);
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      testWidgets('are made for a room, with a time or a note', (tester) async {
        final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
        api.stayRequests = {'canAsk': true, 'roomCount': 2, 'requests': <Object>[]};
        await open(tester, api, at: '/bookings/b1');
        await press(tester, 'Ask the hotel');
        await press(tester, 'Save');
        expect(api.calls, isNot(contains('POST v1/checkouts/b1/components/c1/requests')));
        await choose(tester, 'Room', 'Room 2');
        await choose(tester, 'Request', 'Arrival time');
        await press(tester, 'Choose a time');
        await tester.tap(find.text('OK'));
        await tester.pumpAndSettle();
        await press(tester, 'Save');
        expect(api.sent['POST v1/checkouts/b1/components/c1/requests'], {'roomNumber': 2, 'kind': 'ArrivalTime', 'arrivalTime': '15:00', 'note': null});
        expect(find.text('Requested'), findsOneWidget);
        expect(find.textContaining('Room 2 · Arrival time · '), findsOneWidget);

        await press(tester, 'Ask the hotel');
        await choose(tester, 'Room', 'Room 1');
        await choose(tester, 'Request', 'Something else');
        final asked = api.calls.where((call) => call.startsWith('POST') && call.endsWith('/requests')).length;
        await press(tester, 'Save');
        expect(api.calls.where((call) => call.startsWith('POST') && call.endsWith('/requests')).length, asked);
        await type(tester, {'Note': ' High floor '});
        await press(tester, 'Save');
        expect(api.sent['POST v1/checkouts/b1/components/c1/requests'], {'roomNumber': 1, 'kind': 'Other', 'arrivalTime': null, 'note': 'High floor'});
        expect(find.text('High floor'), findsOneWidget);
      });

      testWidgets('can start from what the guests have saved, once the customer has checked it', (tester) async {
        const call = 'POST v1/checkouts/b1/components/c1/requests';
        Map<String, Object?> guest(String id, String name, int room) => {'travellerId': id, 'givenName': name, 'familyName': 'Taylor', 'roomNumber': room, 'isLead': name != 'Jo'};
        Map<String, Object?> likes(String id, List<String> room) => {'travellerId': id, 'seat': null, 'meal': 'Halal', 'room': room};
        final api = signedIn()
          ..bookings.add({...FakeApi.booking(status: 'Completed'), 'travellers': [guest('t1', 'Sam', 1), guest('t2', 'Jo', 1), guest('t3', 'Kim', 2)]})
          ..preferences = [likes('t1', ['HighFloor', 'QuietRoom']), likes('t2', ['LowFloor', 'QuietRoom']), likes('t3', ['LowFloor', 'SeparateBeds'])]
          ..stayRequests = {'canAsk': true, 'roomCount': 2, 'requests': <Object>[FakeApi.stayRequest('q1', 'OneBed', room: 2)]};
        await open(tester, api, at: '/bookings/b1');
        expect(api.calls, isNot(contains(call)));
        await press(tester, 'Use saved preferences');
        bool isOn(String label) => tester.widget<TickRow>(find.byWidgetPredicate((widget) => widget is TickRow && widget.label == label)).value;
        // Two in one room want the opposite, so nobody has decided that yet. The hotel was asked for one bed in the other room already.
        expect([for (final label in ['Room 1 · High floor', 'Room 1 · Quiet room', 'Room 1 · Low floor', 'Room 2 · Low floor']) isOn(label)], [false, true, false, true]);
        expect(find.byType(TickRow), findsNWidgets(4));
        Future<void> tap(String label) async {
          await tester.tap(find.text(label));
          await tester.pumpAndSettle();
        }

        await tap('Room 1 · High floor');
        await tap('Room 1 · Low floor');
        expect([isOn('Room 1 · High floor'), isOn('Room 1 · Low floor')], [false, true]);
        // For this stay only.
        await tap('Room 2 · Low floor');
        await press(tester, 'Ask the hotel');
        expect([for (final request in api.stayRequests['requests']! as List) (request as Map)['kind']], ['OneBed', 'QuietRoom', 'LowFloor']);
        expect(api.preferences, hasLength(3));
        expect(find.text('Room 1 · Low floor'), findsOneWidget);
        expect(find.text('Use saved preferences'), findsOneWidget);
      });

      testWidgets('keep what was sent when a later one fails', (tester) async {
        final api = signedIn()
          ..bookings.add(FakeApi.booking(status: 'Completed'))
          ..preferences = [{'travellerId': 't1', 'seat': null, 'meal': null, 'room': ['QuietRoom']}]
          ..stayRequests = {'canAsk': true, 'roomCount': 1, 'requests': <Object>[]};
        await open(tester, api, at: '/bookings/b1');
        await press(tester, 'Use saved preferences');
        (api.stayRequests['requests']! as List).add(FakeApi.stayRequest('q9', 'QuietRoom'));
        api.refusals['POST v1/checkouts/b1/components/c1/requests'] = (409, {'code': 'stay_request_conflict'});
        await press(tester, 'Ask the hotel');
        expect(find.text('This contradicts another request for the same room.'), findsOneWidget);
        await press(tester, 'Cancel');
        expect(find.text('Quiet room'), findsOneWidget);
        expect(find.text('Use saved preferences'), findsNothing);
      });

      testWidgets('offer nothing from what was saved when the hotel cannot be asked', (tester) async {
        final api = signedIn()
          ..bookings.add(FakeApi.booking(status: 'Completed'))
          ..preferences = [{'travellerId': 't1', 'seat': null, 'meal': null, 'room': ['QuietRoom']}];
        await open(tester, api, at: '/bookings/b1');
        expect(find.text('Use saved preferences'), findsNothing);
      });

      testWidgets('show what the hotel said, apart from the price of the booking', (tester) async {
        final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
        api.stayRequests = {
          'canAsk': false, 'roomCount': 1,
          'requests': [
            FakeApi.stayRequest('q1', 'ExtraBed', status: 'Accepted', charge: {'amount': 45.5, 'currency': 'AUD'}), FakeApi.stayRequest('q2', 'Parking', status: 'Declined'),
            FakeApi.stayRequest('q3', 'Cot', status: 'AwaitingQuote'), FakeApi.stayRequest('q4', 'QuietRoom'),
          ],
        };
        await open(tester, api, at: '/bookings/b1');
        for (final text in ['Extra bed', 'Accepted by the hotel', 'Declined by the hotel', "Waiting for the hotel's price", 'Requested']) { expect(find.text(text), findsOneWidget, reason: text); }
        expect(find.textContaining('AUD 45.50'), findsOneWidget);
        expect(find.textContaining('AUD 450.50'), findsWidgets);
        expect(find.textContaining('AUD 496.00'), findsNothing);
        for (final text in ['Ask the hotel', 'Remove']) { expect(find.text(text), findsNothing); }
      });

      testWidgets('are made while booking, and can be taken back before payment', (tester) async {
        final api = signedIn()..stayRequests = {'canAsk': true, 'roomCount': 1, 'requests': <Object>[]};
        await open(tester, api, at: '/trips/a', size: desktop);
        for (final button in ['Find a stay', 'Search', 'See rooms', 'Choose']) { await press(tester, button); }
        await tick(tester, 'Sam Taylor');
        await type(tester, {'Mobile number': '0400 000 000'});
        await press(tester, 'Continue');
        await press(tester, 'Ask the hotel');
        expect(find.text('Room'), findsNothing);
        await choose(tester, 'Request', 'Cot');
        await press(tester, 'Save');
        expect(find.text('Cot'), findsOneWidget);
        expect(find.text('Requested'), findsNothing);
        await press(tester, 'Remove');
        expect(api.calls, contains('DELETE v1/checkouts/b1/components/c1/requests/q1'));
        expect(find.text('Cot'), findsNothing);
        await tick(tester, 'I accept this price and these conditions');
        await press(tester, 'Continue to payment');
        expect(api.sent['POST v1/checkouts/b1/acceptance'], containsPair('acceptedTotal', 450.5));
      });
    });

    testWidgets('take seats and bags after they are booked, and pay for them by themselves', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(id: 'b9', status: 'Completed', product: 'Flight'));
      await open(tester, api, at: '/bookings/b9');
      expect(find.text('Add seats or bags'), findsNothing);
      api.laterExtras = {
        ...api.laterExtras, 'isOpen': true, 'travellers': [{'travellerId': 't1', 'type': 'adult', 'isMinor': false}],
        'segments': [for (final (from, to, number) in [('SYD', 'HBA', 'ZZ12'), ('HBA', 'SYD', 'ZZ13')]) {'origin': from, 'destination': to, 'number': number, 'departure': '2027-01-09T09:05:00'}],
        'extras': [FakeApi.extraBag('e1', 'Checked bag', amount: 45), FakeApi.extraBag('e2', 'Bag home', segment: 1)],
        'taken': [{'travellerId': 't1', 'segment': 1, 'category': 'bag'}],
      };
      await tester.pumpWidget(const SizedBox());
      opened.clear();
      await open(tester, api, at: '/bookings/b9');
      await press(tester, 'Add seats or bags');
      // The airline takes no second bag for the same flight.
      expect(find.textContaining('Bag home'), findsNothing);
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      await tick(tester, 'Checked bag · AUD 45.00');
      await press(tester, 'Continue to payment');
      expect(api.sent['PUT v1/checkouts/b9/components/c1/extras'], {'returnTo': 'app', 'extras': [{'travellerId': 't1', 'extraId': 'e1', 'quantity': 1}]});
      expect(opened, [Uri.parse('https://pay.example/later')]);
      for (final text in ['Checked bag · SYD – HBA', 'AUD 45.00', 'Pay now', 'Change extras']) { expect(find.text(text), findsOneWidget, reason: text); }

      await press(tester, 'Remove');
      expect(find.text('Pay now'), findsNothing);
      expect(find.text('Add seats or bags'), findsOneWidget);
      api.laterExtras = {
        ...api.laterExtras, 'isOpen': false, 'extras': <Object>[],
        'pending': {'status': 'Confirming', 'total': 45.0, 'currency': 'AUD', 'paymentUrl': null, 'extras': [{'travellerId': 't1', 'name': 'Checked bag', 'seat': null, 'origin': null, 'destination': null, 'quantity': 1}]},
      };
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b9');
      expect(find.text('Being confirmed'), findsOneWidget);
      for (final text in ['Pay now', 'Change extras', 'Remove', 'Add seats or bags']) { expect(find.text(text), findsNothing, reason: text); }
    });

    testWidgets('carry requests to the airline, for each traveller and flight', (tester) async {
      Future<void> choose(String label, String option) async {
        final box = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
        await tester.ensureVisible(box);
        await tester.pumpAndSettle();
        await tester.tap(box);
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }
      const path = 'POST v1/checkouts/b9/components/c1/flight-requests';
      final api = signedIn()..bookings.add(FakeApi.booking(id: 'b9', status: 'Completed', product: 'Flight'));
      api.flightRequests['flights'] = [FakeApi.requestedFlight('ZZ12', 'SYD', 'HBA', '2027-01-09'), FakeApi.requestedFlight('ZZ13', 'HBA', 'SYD', '2027-01-12')];
      await open(tester, api, at: '/bookings/b9');
      await press(tester, 'Ask the airline');
      await choose('Request', 'Meal');
      await choose('Meal', 'Halal');
      await tick(tester, 'ZZ12 · SYD – HBA · Sat 9 Jan 2027');
      // Nothing is sent before the traveller agrees.
      await press(tester, 'Save');
      expect(api.calls, isNot(contains(path)));
      await tick(tester, 'The traveller agrees that this is passed on to the airline');
      await press(tester, 'Save');
      expect(api.sent[path], {'travellerId': 't1', 'flights': ['ZZ13-HBA-SYD'], 'kind': 'Meal', 'meal': 'Halal', 'note': null, 'hasConsent': true});
      for (final text in ['Sam Taylor · Meal · Halal', 'ZZ13 · HBA – SYD · Tue 12 Jan 2027', 'Requested']) { expect(find.text(text), findsOneWidget, reason: text); }

      final [asked as Map] = api.flightRequests['requests']! as List;
      api.flightRequests['requests'] = [{...asked, 'status': 'Confirmed'}, {...asked, 'id': 'q2', 'status': 'Declined'}];
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b9');
      for (final text in ['Confirmed by the airline', 'Declined by the airline', 'Withdraw']) { expect(find.text(text), findsOneWidget, reason: text); }
      await press(tester, 'Withdraw');
      expect(api.calls, contains('DELETE v1/checkouts/b9/components/c1/flight-requests/q1'));
      expect(find.text('Confirmed by the airline'), findsNothing);
    });

    testWidgets('a saved meal fills in the request to the airline, which the traveller still has to agree to', (tester) async {
      const path = 'POST v1/checkouts/b9/components/c1/flight-requests';
      final api = signedIn()
        ..preferences = [{'travellerId': 't1', 'seat': null, 'meal': 'Vegan', 'room': <String>[]}]
        ..bookings.add(FakeApi.booking(id: 'b9', status: 'Completed', product: 'Flight'));
      api.flightRequests = {'flights': [FakeApi.requestedFlight('ZZ12', 'SYD', 'HBA', '2027-01-09')], 'requests': <Object>[]};
      await open(tester, api, at: '/bookings/b9');
      await press(tester, 'Ask the airline');
      expect([find.text('Meal').evaluate().length, find.text('Vegan').evaluate().length], [greaterThan(0), greaterThan(0)]);
      await press(tester, 'Save');
      expect(api.calls, isNot(contains(path)));
      // Another one for this trip leaves the saved one alone.
      await tester.tap(find.text('Vegan').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Kosher').last);
      await tester.pumpAndSettle();
      await tick(tester, 'The traveller agrees that this is passed on to the airline');
      await press(tester, 'Save');
      expect(api.sent[path], containsPair('meal', 'Kosher'));
      expect(api.preferences.single['meal'], 'Vegan');
      // It was asked for already, so the next request starts empty.
      await press(tester, 'Ask the airline');
      expect(find.text('Vegan'), findsNothing);
    });

    testWidgets('preferences are saved for a traveller, changed and taken back', (tester) async {
      Future<void> choose(String label, String option) async {
        final box = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
        await tester.ensureVisible(box);
        await tester.pumpAndSettle();
        await tester.tap(box);
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      const call = 'PUT v1/travellers/t1/preferences';
      final api = signedIn();
      await open(tester, api, at: '/travellers');
      await press(tester, 'Add preferences');
      await choose('Seat', 'aisle');
      await choose('Floor', 'High floor');
      await choose('Floor', 'Low floor');
      await press(tester, 'Save');
      expect(api.sent[call], {'seat': 'Aisle', 'meal': null, 'room': ['LowFloor']});
      expect(find.text('aisle · Low floor'), findsOneWidget);
      await press(tester, 'Change');
      await choose('Seat', 'No preference');
      await choose('Floor', 'No preference');
      await choose('Meal', 'Vegan');
      await press(tester, 'Save');
      expect(api.sent[call], {'seat': null, 'meal': 'Vegan', 'room': <String>[]});
      await press(tester, 'Change');
      await choose('Meal', 'No preference');
      await press(tester, 'Save');
      expect(api.preferences, isEmpty);
      expect(find.text('Add preferences'), findsOneWidget);
    });

    group('tours and activities', () {
      const child = {'id': 't2', 'givenName': 'Kim', 'familyName': 'Taylor', 'relationshipLabel': null, 'isMinor': true};
      FakeApi shop() => signedIn()..activitiesEnabled = true;
      Future<void> toTimes(WidgetTester tester, FakeApi api, {Size size = phone}) async {
        await open(tester, api, at: '/trips/a/activities/7?day=2027-06-02', size: size);
        await press(tester, 'See times');
      }

      testWidgets('are only there while they are sold', (tester) async {
        await open(tester, signedIn(), at: '/trips/a');
        expect(find.text('Find an activity'), findsNothing);
        await tester.pumpWidget(const SizedBox());
        final api = signedIn();
        await open(tester, api, at: '/trips/a/activities/7');
        expect(api.calls.where((call) => call.contains('experiences')), isEmpty);
        await tester.pumpWidget(const SizedBox());
        await open(tester, shop(), at: '/trips/a');
        await press(tester, 'Find an activity');
        expect(find.text('Tours and activities'), findsOneWidget);
      });

      testWidgets('are found, chosen for the people who come, and paid for', (tester) async {
        opened.clear();
        final api = shop()
          ..travellers.add(child)
          ..questions = [
            FakeApi.question('q1', 'Hotel name', isRequired: false), FakeApi.question('q2', 'Shoe size', isForEach: true),
            FakeApi.question('q3', 'Language', kind: 'select', choices: [('English', 'en'), ('German', 'de')]),
          ];
        await open(tester, api, at: '/trips/a/activities', size: desktop);
        await press(tester, 'Search');
        expect(api.sent['POST v1/search/experiences'], {
          'destination': 'Hobart', 'destinationId': null, 'from': trip['startDate'], 'to': trip['endDate'], 'requestedCurrency': 'AUD', 'pointOfSale': 'AU',
        });
        expect(find.text('Rated 4.6 out of 5 · 231 reviews · 2h 0m – 3h 0m'), findsOneWidget);
        expect(find.text('From AUD 45.00'), findsOneWidget);
        expect(find.text('Night market walk'), findsOneWidget);
        // A picture from a site that we do not pass on would show the customer to it.
        expect(find.byType(Image).evaluate().map((image) => '${(image.widget as Image).image}').where((image) => image.contains('example.com')), isEmpty);
        await tester.ensureVisible(find.text('Choose').first);
        await tester.tap(find.text('Choose').first);
        await tester.pumpAndSettle();
        expect(find.text('Free cancellation up to 24 hours before.'), findsOneWidget);
        expect(find.text('Lunch'), findsOneWidget);
        await tester.tap(find.byTooltip('More: Child (4–12)'));
        await press(tester, 'See times');
        expect(api.sent['POST v1/search/experiences/7/times']!['participants'], [{'category': 'child', 'count': 1}, {'category': 'adult', 'count': 1}]);
        expect(find.text('Sold out'), findsOneWidget);
        expect(find.textContaining('9:30'), findsOneWidget);
        await press(tester, 'Choose');
        expect(find.textContaining('Choose 2 travellers · Child: 1 · Adult: 1'), findsOneWidget);
        await tick(tester, 'Sam Taylor');
        await type(tester, {'Mobile number': '0412 345 678'});
        await press(tester, 'Continue');
        expect(api.calls, isNot(contains('POST v1/checkouts')));
        await tick(tester, 'Kim Taylor');
        // Nothing about Sam, whose ticket is for anybody from 13 on.
        expect(find.byType(DropdownButtonFormField<int>), findsOneWidget);
        await press(tester, 'Continue');
        expect(api.calls, isNot(contains('POST v1/checkouts')));
        await tester.tap(find.byType(DropdownButtonFormField<int>));
        await tester.pumpAndSettle();
        expect(find.text('18'), findsNothing);
        await tester.tap(find.text('9').last);
        await tester.pumpAndSettle();
        await press(tester, 'Continue');
        expect(api.sent['POST v1/checkouts'], containsPair('offerIds', ['e1']));
        expect(api.sent['POST v1/checkouts'], containsPair('travellerAssignments', [{'travellerId': 't1'}, {'travellerId': 't2', 'ageAtTravel': 9}]));
        expect(find.text('Loyalty programmes'), findsNothing);
        expect(api.calls.where((call) => RegExp('add-ons|points|requests|memberships').hasMatch(call)), isEmpty);
        await tick(tester, 'I accept this price and these conditions');
        await press(tester, 'Continue to payment');
        expect(opened, isEmpty);
        expect(api.calls.where((call) => call.contains('payment-session')), isEmpty);
        final sizes = find.descendant(of: find.byWidgetPredicate((widget) => widget is LabelledField && widget.label == 'Shoe size'), matching: find.byType(TextField));
        await tester.enterText(sizes.first, '42');
        await tester.enterText(sizes.last, '30');
        await tester.tap(find.byType(DropdownButtonFormField<String>));
        await tester.pumpAndSettle();
        await tester.tap(find.text('German').last);
        await tester.pumpAndSettle();
        await press(tester, 'Continue to payment');
        final details = api.sent['POST v1/checkouts/b1/payment-session']!;
        expect(details['answers'], [
          {'questionId': 'q2', 'travellerId': 't1', 'value': '42'}, {'questionId': 'q2', 'travellerId': 't2', 'value': '30'}, {'questionId': 'q3', 'value': 'de'},
        ]);
        expect(details.keys, isNot(contains('passengers')));
        expect(opened, hasLength(1));
      });

      test('ask for an age only where it decides the ticket', () {
        List<bool> asks(List<(int?, int?)> ages) {
          final choice = Choice(offerId: 'o', product: Product.activity, title: 'x', price: const Money('AUD', 1), adults: 1, tickets: [for (final (from, to) in ages) (label: 'x', minAge: from, maxAge: to)]);
          return [choice.asksAge(isMinor: false), choice.asksAge(isMinor: true)];
        }
        expect([asks([]), asks([(null, null)]), asks([(18, 99), (4, 17)]), asks([(18, 64), (65, null)]), asks([(13, 25)])], [[false, false], [false, false], [false, true], [true, true], [true, true]]);
      });

      testWidgets('forget the times when the people or the day change', (tester) async {
        final api = shop();
        await toTimes(tester, api);
        expect(api.sent['POST v1/search/experiences/7/times']!['date'], '2027-06-03');
        expect(find.textContaining('9:30'), findsOneWidget);
        for (final _ in [1, 2]) {
          await tester.ensureVisible(find.byTooltip('More: Adult (13+)'));
          await tester.tap(find.byTooltip('More: Adult (13+)'));
          await tester.pumpAndSettle();
        }
        expect(find.textContaining('9:30'), findsNothing);
        // Three is the most.
        expect(tester.widget<IconButton>(find.ancestor(of: find.byTooltip('More: Child (4–12)'), matching: find.byType(IconButton)).first).onPressed, isNull);
        api.refusals['POST v1/search/experiences/7/times'] = (400, {'code': 'participants_need_company'});
        await press(tester, 'See times');
        expect(find.textContaining("can't be booked on their own"), findsOneWidget);
        api.activityOptions = [];
        await press(tester, 'See times');
        expect(find.text('No times on this day'), findsOneWidget);
      });

      testWidgets('cannot be booked without cancellation terms', (tester) async {
        await open(tester, shop()..activityPage['cancellation'] = null, at: '/trips/a/activities/7');
        expect(find.text('Not available'), findsOneWidget);
        expect(find.text('See times'), findsNothing);
      });

      testWidgets('show the ticket and the messages once booked', (tester) async {
        links.clear();
        final api = shop()
          ..organiserMessages = [{'messageId': 'm1', 'sender': 'Kayak Co', 'subject': 'New meeting point', 'text': ['Meet at the north jetty.'], 'hasFiles': true, 'receivedAt': '2027-05-30T03:00:00Z'}];
        api.bookings.add(api.activityBooking(status: 'Completed'));
        await open(tester, api, at: '/bookings/b1');
        expect(find.text('Tour or activity'), findsOneWidget);
        expect(find.byType(QrImageView), findsOneWidget);
        expect(find.text('4711'), findsOneWidget);
        expect(find.text('Meet at the north jetty.'), findsOneWidget);
        expect(find.text('Ask us for the attached files'), findsOneWidget);
        await press(tester, 'Open ticket');
        expect(links, [Uri.parse('https://tickets.example.com/t/1')]);
        expect(find.text('Cancel booking'), findsOneWidget);
        // Nothing of a stay is asked for.
        expect(api.calls.where((call) => RegExp('/(hotel|arrival|names|stay-change|requests|memberships|add-ons|ticket)').hasMatch(call)), isEmpty);
        expect(find.text('Find a flight'), findsNothing);
      });

      testWidgets('say when there is no ticket yet, and show none for a cancelled one', (tester) async {
        final api = shop()..voucher = null;
        api.bookings.add(api.activityBooking(status: 'Completed'));
        await open(tester, api, at: '/bookings/b1');
        expect(find.text('Your ticket'), findsOneWidget);
        expect(find.byType(ErrorNote).evaluate().where((note) => (note.widget as ErrorNote).message != null), isEmpty);
        await tester.pumpWidget(const SizedBox());
        api.refusals['GET v1/checkouts/b1/components/c1/voucher'] = (502, {'code': 'supplier_unavailable'});
        await open(tester, api, at: '/bookings/b1');
        api.voucher = shop().voucher;
        await press(tester, 'Try again');
        expect(find.byType(QrImageView), findsOneWidget);
        await tester.pumpWidget(const SizedBox());
        api.bookings..clear()..add(api.activityBooking(status: 'Cancelled'));
        await open(tester, api, at: '/bookings/b1');
        expect(find.text('Your ticket'), findsNothing);
      });

      testWidgets('do not stand in for the stay or the flight of a trip', (tester) async {
        final api = shop();
        api.bookings.add(api.activityBooking(status: 'Completed'));
        await open(tester, api, at: '/trips/a');
        expect(find.text('Stay and flight'), findsOneWidget);
        expect(find.text('Harbour kayak tour'), findsOneWidget);
      });

      testWidgets('fit a small phone with large text in every language', (tester) async {
        tester.platformDispatcher.textScaleFactorTestValue = 2;
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        for (final language in Language.values) {
          FakeApi api() {
            final made = FakeApi(isSignedIn: true, locale: language.code)
              ..trips.add(trip)..travellers.add(sam)..activitiesEnabled = true
              ..organiserMessages = [{'messageId': 'm1', 'sender': 'Kayak Co', 'subject': 'New meeting point', 'text': ['Meet at the north jetty.'], 'hasFiles': true, 'receivedAt': '2027-05-30T03:00:00Z'}]
              ..questions = [FakeApi.question('q1', 'Hotel name', isRequired: false), FakeApi.question('q2', 'Date of birth', kind: 'date', isForEach: true)];
            return made..bookings.add(made.activityBooking(id: 'b0', status: 'Completed'));
          }
          for (final path in ['/trips/a', '/trips/a/activities', '/trips/a/activities/7', '/bookings/b0']) {
            await open(tester, api(), at: path, language: language, size: const Size(320, 640));
            expect(tester.takeException(), isNull, reason: '$language $path');
            if (path.contains('activities')) {
              final texts = tester.element(find.byType(SunButton).first).texts;
              await press(tester, path.endsWith('7') ? texts.seeTimes : texts.search);
              expect(tester.takeException(), isNull, reason: '$language $path answer');
              if (path.endsWith('7')) {
                await press(tester, texts.choose);
                await tick(tester, 'Sam Taylor');
                await type(tester, {texts.phoneNumber: '0412 345 678'});
                await press(tester, texts.continueLabel);
                expect(find.text(texts.organiserQuestions), findsOneWidget, reason: '$language');
                expect(tester.takeException(), isNull, reason: '$language checkout');
              }
            }
            await tester.pumpWidget(const SizedBox());
          }
        }
      });
    });

    group('loyalty programmes', () {
      Finder box(String label) => find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label), matching: find.byType(TextField));
      Future<void> choose(WidgetTester tester, String label, String option) async {
        final list = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
        await tester.ensureVisible(list);
        await tester.pumpAndSettle();
        await tester.tap(list);
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      Map<String, Object?> saved(String id, {String traveller = 't1', int programme = 0, String number = '0012345678', bool isRetired = false}) =>
          {'id': id, 'travellerId': traveller, 'programme': FakeApi.programmes[programme], 'isRetired': isRetired, 'number': number};

      testWidgets('are saved for a traveller, changed and removed', (tester) async {
        final api = signedIn();
        await open(tester, api, at: '/travellers');
        await press(tester, 'Add loyalty programme');
        await suggest(tester, box('Programme'), 'qan', 'Qantas Frequent Flyer');
        expect(find.text('Type of programme'), findsNothing);
        await type(tester, {'Membership number': '?'});
        await press(tester, 'Save');
        expect(find.text('Check the programme and the membership number.'), findsOneWidget);
        await type(tester, {'Membership number': ' 0012345678 '});
        await press(tester, 'Save');
        expect(api.sent['POST v1/travellers/t1/memberships'], {'programmeKey': 'qantas-frequent-flyer', 'number': '0012345678'});
        expect(find.text('0012345678'), findsOneWidget);

        // One that is not in the list needs a type.
        await press(tester, 'Add loyalty programme');
        await type(tester, {'Programme': 'Regional Club', 'Membership number': '77'});
        await tester.pumpAndSettle(const Duration(milliseconds: 300));
        await press(tester, 'Save');
        expect(api.memberships, hasLength(1));
        await choose(tester, 'Type of programme', 'Lounge');
        await press(tester, 'Save');
        expect(api.sent['POST v1/travellers/t1/memberships'], {'name': 'Regional Club', 'kind': 'Lounge', 'number': '77'});

        await press(tester, 'Change');
        await type(tester, {'Membership number': '78'});
        await press(tester, 'Save');
        expect(api.sent['PUT v1/memberships/m2'], {'number': '78'});
        await tester.ensureVisible(find.text('78'));
        final remove = find.descendant(of: find.ancestor(of: find.text('78'), matching: find.byType(Wrap)).first, matching: find.text('Remove'));
        await tester.tap(remove);
        await tester.pumpAndSettle();
        await press(tester, 'Remove');
        expect(api.calls, contains('DELETE v1/memberships/m2'));
        expect(find.text('78'), findsNothing);
        expect(find.text('0012345678'), findsOneWidget);
      });

      Future<void> toReview(WidgetTester tester, FakeApi api) async {
        await open(tester, api, at: '/trips/a/stays', size: desktop);
        for (final button in ['Search', 'See rooms', 'Choose']) {
          await press(tester, button);
        }
        await tick(tester, 'Sam Taylor');
      }

      testWidgets('are chosen for one stay, only from those that are saved', (tester) async {
        final api = signedIn()..memberships = [saved('m1'), saved('m2', programme: 1, number: '555123')];
        await toReview(tester, api);
        await type(tester, {'Mobile number': '0400 000 000'});
        await press(tester, 'Continue');
        await choose(tester, 'Sam Taylor', 'Hilton Honors · \u2066555123\u2069');
        await tick(tester, 'I accept this price and these conditions');
        await press(tester, 'Continue to payment');
        expect((api.sent['POST v1/checkouts/b1/payment-session']! as Map)['memberships'], [{'travellerId': 't1', 'programmeKey': 'hilton-honors', 'number': '555123', 'mayBeSent': false}]);

        // Without one there is nothing to choose, as hotels are not told a number.
        await tester.pumpWidget(const SizedBox());
        await toReview(tester, signedIn()..memberships = [saved('m1')]);
        await type(tester, {'Mobile number': '0400 000 000'});
        await press(tester, 'Continue');
        expect(find.text('Loyalty programmes'), findsNothing);
      });

      testWidgets('show on the booking what became of them', (tester) async {
        final api = signedIn()..bookings.add(FakeApi.booking(id: 'b9', status: 'Completed', product: 'Flight'));
        await open(tester, api, at: '/bookings/b9');
        expect(find.text('Loyalty programmes'), findsNothing);
        for (final (outcome, text) in [('SavedOnly', 'Not sent to the airline'), ('Submitted', 'Sent to the airline'), ('Rejected', 'Not accepted by the airline'), ('Unknown', 'Not known whether it was accepted')]) {
          api.bookedMemberships = [{'travellerId': 't1', 'programme': FakeApi.programmes[0], 'number': '•••• 678', 'outcome': outcome}];
          await tester.pumpWidget(const SizedBox());
          await open(tester, api, at: '/bookings/b9');
          expect(find.text(text), findsOneWidget);
          expect(find.text('Qantas Frequent Flyer · \u2066•••• 678\u2069'), findsOneWidget);
        }
      });
    });

    testWidgets('have no arrival details once cancelled', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Cancelled'));
      await open(tester, api, at: '/bookings/b1');
      expect(api.calls, isNot(contains('GET v1/checkouts/b1/components/c1/arrival')));
      expect(find.text('Your arrival'), findsNothing);
    });

    testWidgets('keep no arrival details that come after they were cancelled', (tester) async {
      const reading = 'GET v1/checkouts/b1/components/c1/arrival';
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
      api.arrival = {
        'confirmationNumber': '48213077', 'hasReceipt': true,
        'notes': {'instructions': ['Door code 4711'], 'needsId': false, 'contactFirst': false, 'tellArrivalTime': false, 'phones': <String>[], 'email': null, 'changedAt': '2026-12-28T09:00:00Z'},
      };
      final wait = api.waits[reading] = Completer<void>();
      await open(tester, api, at: '/bookings/b1');
      expect(api.calls, contains(reading));
      await press(tester, 'Cancel booking');
      await press(tester, 'Cancel booking');
      expect(find.text('Cancelled'), findsWidgets);
      wait.complete();
      await tester.pumpAndSettle();
      for (final text in ['Your arrival', 'Door code 4711', 'Receipt']) { expect(find.text(text), findsNothing, reason: text); }
    });

    testWidgets('follow a language chosen while a checkout is being changed', (tester) async {
      const reading = 'GET v1/checkouts/b1';
      Map<String, Object?> german(Map<String, Object?> booking) => jsonDecode(jsonEncode(booking).replaceAll('Check-in', 'Anreise')) as Map<String, Object?>;
      for (final isCoupon in [true, false]) {
        for (final isChangeFirst in [true, false]) {
          final reason = 'coupon: $isCoupon, change first: $isChangeFirst';
          final api = await toPay(tester, prepare: (api) => api.pointsAtCheckoutEnabled = api.rewardsEnabled = true);
          final session = SessionScope.of(tester.element(find.byType(CheckoutPage)));
          final call = isCoupon ? 'PUT v1/checkouts/b1/coupon' : 'PUT v1/checkouts/b1/points';
          final changed = isCoupon ? FakeApi.booking(total: 430.5, discount: 20, coupon: FakeApi.couponCode, revision: 2) : FakeApi.booking(total: 445.5, discount: 5, points: 500, revision: 2);
          final before = api.bookings.last;
          final change = api.waits[call] = Completer<void>();
          if (isCoupon) {
            await type(tester, {'Coupon code': FakeApi.couponCode});
            await press(tester, 'Apply');
          } else {
            await press(tester, 'Use points');
            final sheet = find.byType(Dialog);
            await tester.enterText(find.descendant(of: sheet, matching: find.byType(TextField)), '500');
            await press(tester, 'Apply');
          }
          expect(api.calls, contains(call), reason: reason);
          final read = api.waits[reading] = Completer<void>();
          await session.setLanguage(Language.german);
          await tester.pump();
          await tester.pump();
          expect(api.calls.last, reading, reason: reason);
          // The API began the change in English.
          void answerChange() {
            api.refusals[call] = (200, changed);
            api.bookings.last = german(changed);
            change.complete();
          }

          if (isChangeFirst) {
            answerChange();
            await tester.pump(const Duration(milliseconds: 100));
            api.waits.clear();
            read.complete();
          } else {
            api.waits.clear();
            api.bookings.last = german(before);
            read.complete();
            await tester.pump(const Duration(milliseconds: 100));
            answerChange();
          }
          await tester.pumpAndSettle();
          expect(find.text('Anreise'), findsOneWidget, reason: reason);
          expect(find.text('Check-in'), findsNothing, reason: reason);
          expect(find.text(isCoupon ? 'AUD 430,50' : 'AUD 445,50'), findsOneWidget, reason: reason);
          expect(isTicked(tester), isFalse);
          await tester.pumpWidget(const SizedBox());
        }
      }
    });

    testWidgets('names each flight by what tells it apart', (tester) async {
      const base = 'Duffel Airways, ZZ12, SYD – HBA, 09:05, ZZ12, HBA – SYD, 18:00, Basic, AUD 210.00';
      final offers = {
        base: FakeApi.flight(),
        'Duffel Airways, ZZ507, SYD – HBA, 09:05, ZZ12, HBA – SYD, 18:00, Basic, AUD 210.00': FakeApi.flight(id: 'f2', number: '507'),
        'Duffel Airways, ZZ12, SYD – LST, 09:05, ZZ12, LST – SYD, 18:00, Basic, AUD 210.00': FakeApi.flight(id: 'f3', to: 'LST'),
        'Duffel Airways, ZZ12, SYD – HBA, 09:05, ZZ12, HBA – SYD, 18:00, Flex, AUD 210.00': FakeApi.flight(id: 'f4', fare: 'Flex'),
        'Duffel Airways, ZZ12, SYD – HBA, 09:05, ZZ12, HBA – SYD, 17:30, Basic, AUD 210.00': FakeApi.flight(id: 'f5', returns: '17:30'),
        'Duffel Airways, ZZ12, SYD – HBA, 09:05, ZZ12, HBA – SYD, 18:00, Basic, AUD 230.00': FakeApi.flight(id: 'f6', price: 230),
        'Slow Air, ZZ12, ZZ12, SYD – HBA, 20:00, ZZ12, HBA – SYD, 18:00, Basic, AUD 210.00': FakeApi.flight(id: 'f7', isDirect: false),
      };
      await open(tester, signedIn()..flights = offers.values.toList(), at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      for (final name in offers.keys) {
        final named = find.byWidgetPredicate((widget) => widget is Semantics && widget.properties.label == name);
        await tester.ensureVisible(named);
        await tester.pumpAndSettle();
        expect(tester.getSemantics(named).getSemanticsData().label, '$name\nChoose');
      }
    });

    testWidgets('says first what comes back when a question is longer than the phone', (tester) async {
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      tester.platformDispatcher.textScaleFactorTestValue = 2;
      for (final language in Language.values) {
        final texts = lookupTexts(language.locale);
        final api = signedIn()..locale = language.code..bookings.add(FakeApi.booking(status: 'Completed', total: 427.23, discount: 23.27, points: 2327));
        api.quote = {...api.quote, 'pointsReturned': 1163.5};
        await open(tester, api, at: '/bookings/b1', language: language, size: const Size(320, 640));
        await press(tester, texts.cancelBooking);
        final question = find.byType(AlertDialog);
        final detail = tester.getRect(find.descendant(of: question, matching: find.byType(Text)).at(1));
        final view = find.descendant(of: question, matching: find.byType(Scrollable));
        expect(tester.getRect(view).bottom - detail.top, greaterThan(200), reason: '$language');
        final position = tester.state<ScrollableState>(view).position;
        position.jumpTo(position.maxScrollExtent);
        await tester.pump();
        for (final button in [texts.keepBooking, texts.cancelBooking]) {
          expect(find.descendant(of: question, matching: find.text(button)).hitTestable(), findsOneWidget, reason: '$language $button');
        }
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('finds a flight and sends what the airline needs', (tester) async {
      final api = signedIn()..couponsEnabled = true..pointsAtCheckoutEnabled = true;
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      expect(api.sent['POST v1/search/flights']!['legs'], [
        {'origin': 'SYD', 'destination': 'HBA', 'departureDate': leaves}, {'origin': 'HBA', 'destination': 'SYD', 'departureDate': returns},
      ]);
      for (final text in ['09:05', '10:55', '1h 50m', '20:00', '07:15 +1', '11h 15m', '1 stop · MEL']) {
        expect(find.text(text), text == '1h 50m' ? findsNWidgets(3) : findsOneWidget, reason: text);
      }
      expect(find.text('Outbound · Sat 9 Jan 2027'), findsNWidgets(2));
      expect(find.text('Return · Tue 12 Jan 2027'), findsNWidgets(2));
      expect(find.widgetWithText(Tag, '1 checked bag'), findsNWidgets(2));
      expect(find.widgetWithText(Tag, '2 cabin bags'), findsNWidgets(2));
      expect(find.widgetWithText(Tag, 'Non-refundable'), findsNWidgets(2));
      await tick(tester, 'Direct flights only');
      expect(find.text('Slow Air'), findsNothing);
      await press(tester, 'Choose');

      await tick(tester, 'Sam Taylor');
      await press(tester, 'Choose a date');
      await tester.enterText(find.descendant(of: find.byType(Dialog), matching: find.byType(TextField)), '02/03/1990');
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(DropdownButtonFormField<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('X (unspecified)').last);
      await tester.pumpAndSettle();
      await suggest(tester, field('Nationality'), 'ger', 'Germany');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      expect(find.text('Total to pay now'), findsOneWidget);
      expect(find.text('Coupon code'), findsNothing);
      await press(tester, 'Back');
      await press(tester, 'Continue');
      await tick(tester, 'I accept this price and these conditions');
      api.refusals['POST v1/checkouts/b1/payment-session'] = (422, {'code': 'passenger_gender_unsupported'});
      await press(tester, 'Continue to payment');
      expect(find.textContaining('This airline only accepts F or M'), findsOneWidget);
      expect(api.sent['POST v1/checkouts/b1/payment-session']!['passengers'], [
        {'travellerId': 't1', 'dateOfBirth': '1990-03-02', 'gender': 'X', 'nationality': 'DE'},
      ]);
      expect(api.calls.where((call) => call.endsWith('/points')), isEmpty);
    });

    /// Up to the flight's price, accepted, before the customer goes on to pay.
    Future<void> acceptFlight(WidgetTester tester, FakeApi api) async {
      api.flights = [FakeApi.flight()];
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await press(tester, 'Choose a date');
      await tester.enterText(find.descendant(of: find.byType(Dialog), matching: find.byType(TextField)), '02/03/1990');
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(DropdownButtonFormField<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Female').last);
      await tester.pumpAndSettle();
      await suggest(tester, field('Nationality'), 'ger', 'Germany');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      await tick(tester, 'I accept this price and these conditions');
      opened.clear();
    }

    testWidgets('suggests the programme that fits all flights, which can be changed or left out', (tester) async {
      Finder list(String name) => find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == name), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
      Future<void> choose(String name, String option) async {
        await tester.ensureVisible(list(name));
        await tester.pumpAndSettle();
        await tester.tap(list(name));
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      const path = 'POST v1/checkouts/b1/payment-session';
      Map<String, Object?> programme(String key, String name) => {'key': key, 'kind': 'Airline', 'name': name};
      Map<String, Object?> saved(String id, Map<String, Object?> programme, String number) => {'id': id, 'travellerId': 't1', 'programme': programme, 'isRetired': false, 'number': number};
      final [qantas, velocity, other, none] = [programme('q', 'Qantas Frequent Flyer'), programme('v', 'Velocity'), programme('k', 'KrisFlyer'), programme('n', 'Skywards')];
      final api = signedIn()
        ..memberships = [saved('m1', velocity, '22'), saved('m2', qantas, '0011'), saved('m3', none, '33')]
        ..fittingProgrammes = [for (final (programme, fit) in [(qantas, 'All'), (other, 'Some'), (velocity, 'Unknown'), (none, 'None')]) {'programme': programme, 'fit': fit, 'isSent': fit == 'All'}];
      await acceptFlight(tester, api);
      expect(find.text('Eligible on all flights'), findsOneWidget);
      expect(find.text('Will be sent to the airline'), findsOneWidget);
      api.refusals[path] = (502, {'code': 'supplier_unavailable'});
      await press(tester, 'Continue to payment');
      expect(api.sent[path]!['memberships'], [{'travellerId': 't1', 'programmeKey': 'q', 'number': '0011', 'mayBeSent': true}]);
      await choose('Sam Taylor', 'Velocity · \u206622\u2069');
      expect(find.text('Eligibility not known'), findsOneWidget);
      expect(find.text('Will not be sent to the airline'), findsOneWidget);
      await choose('Sam Taylor', 'Skywards · \u206633\u2069');
      expect(find.text('Not eligible on these flights'), findsOneWidget);
      // One that nobody has saved yet only needs a number.
      await choose('Sam Taylor', 'KrisFlyer');
      await type(tester, {'Membership number': '44'});
      await press(tester, 'Choose');
      expect(find.text('Eligible on some flights'), findsOneWidget);
      await choose('Sam Taylor', 'None');
      expect(find.textContaining('ligib'), findsNothing);
      // Leaving it out stays so, also after going back.
      await press(tester, 'Back');
      await press(tester, 'Continue');
      expect(find.text('Eligible on all flights'), findsNothing);
      await tick(tester, 'I accept this price and these conditions');
      await press(tester, 'Continue to payment');
      expect(api.sent[path]!.containsKey('memberships'), isFalse);
    });

    testWidgets('takes the number of a loyalty programme for one flight, and saves it only when asked', (tester) async {
      Finder list() => find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == 'Sam Taylor'), matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
      Future<void> choose(String option) async {
        await tester.ensureVisible(list());
        await tester.pumpAndSettle();
        await tester.tap(list());
        await tester.pumpAndSettle();
        await tester.tap(find.text(option).last);
        await tester.pumpAndSettle();
      }

      const path = 'POST v1/checkouts/b1/payment-session';
      final api = signedIn();
      await acceptFlight(tester, api);
      await choose('Another programme');
      await press(tester, 'Cancel');
      expect(find.descendant(of: list(), matching: find.text('None')), findsOneWidget);
      await choose('Another programme');
      await suggest(tester, field('Programme'), 'qan', 'Qantas Frequent Flyer');
      await type(tester, {'Membership number': '001234'});
      await press(tester, 'Choose');
      expect(api.memberships, isEmpty);
      api.refusals[path] = (502, {'code': 'supplier_unavailable'});
      await press(tester, 'Continue to payment');
      expect(api.sent[path]!['memberships'], [{'travellerId': 't1', 'programmeKey': 'qantas-frequent-flyer', 'number': '001234', 'mayBeSent': false}]);

      await choose('Another programme');
      await suggest(tester, field('Programme'), 'qan', 'Qantas Frequent Flyer');
      await type(tester, {'Membership number': '005678'});
      await tick(tester, 'Save for Sam Taylor');
      await press(tester, 'Choose');
      expect(api.memberships.single['number'], '005678');
      await choose('None');
      await press(tester, 'Continue to payment');
      expect(api.sent[path]!.containsKey('memberships'), isFalse);
    });

    testWidgets('offers extra bags before payment, and asks for the new total to be accepted', (tester) async {
      final api = signedIn()..extras = [
        FakeApi.extraBag('e1', 'First bag', amount: 50, mostInAll: 2), FakeApi.extraBag('e2', 'Heavy bag', amount: 70.25, most: 3, mostInAll: 2), FakeApi.extraBag('e3', 'Bag home', segment: 1), FakeApi.extraOnRequest('meal'), FakeApi.extraOnRequest('wifi'),
      ];
      await acceptFlight(tester, api);
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      expect(find.text('Extra bags'), findsOneWidget);
      expect(find.text('SYD – HBA'), findsOneWidget);
      // What the fare has already is apart from what costs more.
      expect(find.text('Included baggage'), findsOneWidget);
      expect(find.text('1 checked bag'), findsOneWidget);
      expect(find.text('1 checked bag (23 kg) · Up to 2 for each traveller'), findsNWidgets(2));
      expect(find.text('1 checked bag (23 kg)'), findsOneWidget);
      // Only what can be bought has a price. The airline's own code for the rest says nothing.
      expect(find.text('Meals'), findsOneWidget);
      expect(find.text('Other services'), findsOneWidget);
      expect(find.textContaining('MEAL SY'), findsNothing);

      await tick(tester, 'First bag · AUD 50.00');
      await tester.tap(find.byTooltip('More: Heavy bag · AUD 70.25'));
      await tester.pumpAndSettle();
      expect(find.text('AUD 120.25'), findsOneWidget);
      // Two are all that the airline takes.
      expect(tester.widget<IconButton>(find.ancestor(of: find.byTooltip('More: Heavy bag · AUD 70.25'), matching: find.byType(IconButton)).first).onPressed, isNull);
      await press(tester, 'Continue');
      expect(api.sent['PUT v1/checkouts/b1/extras'], {
        'revisionNumber': 1, 'extras': [{'travellerId': 't1', 'extraId': 'e1', 'quantity': 1}, {'travellerId': 't1', 'extraId': 'e2', 'quantity': 1}],
      });
      expect(opened, isEmpty);
      expect(find.text('AUD 570.75'), findsOneWidget);
      expect(find.text('First bag · SYD – HBA'), findsOneWidget);
      expect(find.textContaining('price has changed'), findsNothing);
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      await tick(tester, 'I accept this price and these conditions');
      await press(tester, 'Continue to payment');
      // They are asked only once.
      expect(opened, hasLength(1));

      await press(tester, 'Change extras');
      expect(find.text('AUD 120.25'), findsOneWidget);
      await tick(tester, 'First bag · AUD 50.00');
      api.refusals['PUT v1/checkouts/b1/extras'] = (409, {'code': 'flight_services_unavailable'});
      await press(tester, 'Continue');
      expect(find.text('This is no longer available. Choose again.'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Total to pay now'), findsOneWidget);
      expect(find.text('This is no longer available. Choose again.'), findsNothing);
    });

    testWidgets('books other dates at the same hotel, and keeps the stay until it is cancelled', (tester) async {
      final api = signedIn()..bookings.clear()..bookings.add(FakeApi.booking(status: 'Completed'));
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect(find.text('Change dates or guests'), findsNothing);
      api.stayChange['canChange'] = true;
      api.changeRooms = {
        'now': {
          'checkIn': '2027-02-11', 'checkOut': '2027-02-13', 'total': 450.5, 'currency': 'AUD',
          'cancellation': {'canCancel': true, 'isEstimate': false, 'refundAmount': 400.5, 'cancellationFee': 50, 'currency': 'AUD', 'reasonCode': null, 'pointsReturned': 0},
        },
        'offers': [FakeApi.stay(id: 'same'), FakeApi.stay(id: 'less', price: 400), FakeApi.stay(id: 'more', price: 500.75)], 'occupancies': [{'adults': 1, 'childAges': <int>[]}],
      };
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: phone);
      await press(tester, 'Change dates or guests');
      await press(tester, 'Search');
      expect(api.asked.where((uri) => uri.path.endsWith('/stay-change/rooms')), isEmpty);
      await tester.tap(find.text('Choose dates').last);
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(Icons.edit_outlined));
      await tester.pumpAndSettle();
      final boxes = find.descendant(of: find.byType(DateRangePickerDialog), matching: find.byType(TextField));
      final from = DateUtils.dateOnly(DateTime.now()).add(const Duration(days: 20));
      String written(DateTime date) => DateFormat.yMd('en_AU').format(date);
      await tester.enterText(boxes.first, written(from));
      await tester.enterText(boxes.last, written(from.add(const Duration(days: 3))));
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      await press(tester, 'Search');
      final asked = api.asked.lastWhere((uri) => uri.path.endsWith('/stay-change/rooms')).queryParameters;
      expect([asked['checkIn'], asked['adults'], asked['rooms'], asked['childAges']], [DateFormat('yyyy-MM-dd').format(from), '1', '1', '']);
      for (final text in ['Booked now', 'You would get AUD 400.50 back.', 'You pay for the new stay now. This one stays booked until you cancel it.', 'Same price as now', 'AUD 50.50 less than now', 'AUD 50.25 more than now']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      // Rooms for one person are not offered to two.
      await tester.tap(find.byTooltip('More: Adults'));
      await tester.pumpAndSettle();
      expect([find.text('Booked now'), find.text('Choose')].map((found) => found.evaluate().length), [0, 0]);
      await tester.tap(find.byTooltip('Fewer: Adults'));
      await press(tester, 'Search');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      expect(api.sent['POST v1/checkouts'], {
        'tripId': 'a', 'offerIds': ['more'], 'travellerAssignments': [{'travellerId': 't1', 'roomNumber': 1, 'isLead': true}], 'replacesComponentId': 'c1'});
    });

    testWidgets('says when two stays are booked, and leads from one to the other', (tester) async {
      final api = signedIn()..bookings.clear()..bookings.addAll([FakeApi.booking(status: 'Completed'), {...FakeApi.booking(status: 'Completed'), 'id': 'b2'}]);
      api.stayChange = {'canChange': false, 'replacedBy': {'checkoutId': 'b2', 'isBooked': true}, 'replaces': null};
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect(find.text('Both stays are booked. Cancel the one you no longer need.'), findsOneWidget);
      api.stayChange = {'canChange': true, 'replacedBy': null, 'replaces': {'checkoutId': 'b1', 'isBooked': true}};
      await press(tester, 'Show the new stay');
      expect(find.text('Show the earlier stay'), findsOneWidget);
      expect(find.text('Change dates or guests'), findsOneWidget);
      // Once the earlier one is cancelled there is nothing left to say.
      api.stayChange = {'canChange': false, 'replacedBy': null, 'replaces': {'checkoutId': 'b1', 'isBooked': false}};
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b2', size: phone);
      expect(find.textContaining('Both stays'), findsNothing);
      expect(find.text('Show the earlier stay'), findsNothing);
    });

    testWidgets('corrects the names that the hotel has, each by itself', (tester) async {
      final api = signedIn()..bookings.clear()..bookings.add(FakeApi.booking(status: 'Completed'));
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect(find.text('Names on the booking'), findsNothing);
      for (final room in [null, 1]) { api.guestNames.add({'roomNumber': room, 'givenName': 'Marlowe', 'familyName': 'Pemberton'}); }
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect([find.text('Who booked').evaluate().length, find.text('Room 1').evaluate().length], [1, 1]);
      await press(tester, 'Correct a name');
      await press(tester, 'Save');
      expect(find.text('The booking already has this name.'), findsOneWidget);
      await type(tester, {'Given names': 'R2'});
      await press(tester, 'Save');
      expect(find.text('Enter the name in letters, as in the passport.'), findsOneWidget);
      await type(tester, {'Given names': ' Marlow '});
      await press(tester, 'Save');
      expect(api.sent['POST v1/checkouts/b1/components/c1/names'], {'roomNumber': 1, 'givenName': 'Marlow', 'familyName': 'Pemberton'});
      String shown() => [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].nonNulls.join('\n');
      expect(shown(), contains('Room 1: Marlowe Pemberton → Marlow Pemberton\nRequested'));
      api.nameChanges.single['status'] = 'Sent';
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect(shown(), contains('Being passed on to the hotel'));
    });

    testWidgets('leads to the desk that changes flights, with the references alone', (tester) async {
      final api = signedIn()..bookings.clear()..bookings.add(FakeApi.booking(status: 'Completed', product: 'Flight'));
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect(find.text('Change your flights'), findsNothing);
      expect(find.text('Get help'), findsOneWidget);
      Map<String, Object?> topic(String name, {bool hasFee = false, String? call}) => {'topic': name, 'email': 'flights@desk.example', 'phone': call, 'hasFee': hasFee};
      api.serviceDesk = {
        'name': 'Nuitée flight support', 'hours': '24 hours', 'languages': 'English', 'fee': {'amount': 25, 'currency': 'EUR'}, 'bookingId': 'flight-1', 'bookingReference': 'TESTREF',
        'airlineReferences': [{'airline': 'JQ', 'reference': 'AB12CD'}],
        'topics': [topic('Dates', hasFee: true), topic('AirlineChange'), topic('Urgent', call: '+61255500100'), topic('SomethingNew')],
      };
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: phone);
      links.clear();
      String shown() => [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].nonNulls.join('\n');
      Future<void> choose(String text) async {
        final box = find.descendant(of: find.widgetWithText(Labelled, 'What do you need?'), matching: find.byType(DropdownButton<String>));
        await tester.ensureVisible(box);
        await tester.tap(box);
        await tester.pumpAndSettle();
        await tester.tap(find.text(text).last);
        await tester.pumpAndSettle();
      }

      await choose('The airline changed my flights');
      expect(shown(), isNot(contains('EUR 25.00')));
      await choose('Other dates or flights');
      expect(shown(), contains('Nuitée flight support charges EUR 25.00 for this'));
      await press(tester, 'Email flights@desk.example');
      final email = links.single;
      expect([email.scheme, email.path], ['mailto', 'flights@desk.example']);
      expect(email.queryParameters['subject'], 'Booking TESTREF: Other dates or flights');
      expect(email.queryParameters['body']!.trim().split('\r\n'), ['Booking TESTREF', 'flight-1', 'JQ AB12CD']);
      expect(shown(), contains('Contact opened on Sat 2 Jan 2027: Other dates or flights'));
      await choose('Urgent help at the airport');
      api.isDeskDown = true;
      await press(tester, 'Call +61255500100');
      expect(links.last.toString(), 'tel:+61255500100');
      expect(find.byWidgetPredicate((note) => note is ErrorNote && note.message != null), findsNothing);
    });

    testWidgets('says what cancelling a flight may cost before it asks', (tester) async {
      final api = signedIn()..bookings.clear()..bookings.add(FakeApi.booking(status: 'Completed', product: 'Flight'));
      api.quote = {...api.quote, 'isEstimate': true, 'isAirlineChange': false, 'serviceFee': {'amount': 25, 'currency': 'EUR'}};
      await open(tester, api, at: '/bookings/b1', size: phone);
      String shown() => [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].nonNulls.join('\n');
      await press(tester, 'Cancel booking');
      for (final text in ['This cancels all flights for ', 'You may get up to AUD 400.00 back.', 'Cancellation fee: AUD 50.50', 'a service fee of EUR 25.00']) { expect(shown(), contains(text)); }
      expect(shown(), isNot(contains('The airline changed your flights')));
      await press(tester, 'Keep booking');
      api.quote = {...api.quote, 'isAirlineChange': true, 'serviceFee': null};
      await press(tester, 'Cancel booking');
      expect(shown(), contains('The airline changed your flights'));
      expect(shown(), isNot(contains('a service fee of')));
      await press(tester, 'Keep booking');
      expect(api.sent.keys.where((call) => call.endsWith('/cancellation')), isEmpty);
    });

    testWidgets('shows the airlines\' references and what they changed, and emails the itinerary', (tester) async {
      Map<String, Object?> hop(String leaves, String lands) => {'flight': 'JQ613', 'origin': 'SYD', 'destination': 'AVV', 'departure': '$leaves:00+11:00', 'arrival': '$lands:00+11:00'};
      final api = signedIn()..bookings.clear()..bookings.add(FakeApi.booking(status: 'Completed', product: 'Flight'));
      await open(tester, api, at: '/bookings/b1', size: phone);
      expect(find.text('Not given yet'), findsOneWidget);
      api.flightTicket = {
        'bookingReference': 'TESTREF', 'ticketedAt': '2026-12-28T09:30:00.000Z',
        'airlineReferences': [
          {'airline': 'JQ', 'reference': 'AB12CD', 'flights': ['JQ613']}, {'airline': 'SQ', 'reference': 'ZZ99YY', 'flights': <String>[]},
        ],
        'changes': [
          {'observedAt': '2027-01-02T00:00:00.000Z', 'before': [hop('2027-02-11T21:45', '2027-02-11T23:15')], 'after': [hop('2027-02-12T07:00', '2027-02-12T08:30')]},
          {'observedAt': '2027-01-01T00:00:00.000Z', 'before': [hop('2027-02-11T21:40', '2027-02-11T23:10')], 'after': <Object>[]},
        ],
      };
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/bookings/b1', size: phone);
      final shown = [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].nonNulls.toList();
      for (final text in ['Airline reference · JQ613', 'AB12CD', 'Airline reference · SQ', 'ZZ99YY', 'TESTREF', 'Ticket issued', 'No flight']) { expect(shown, contains(text)); }
      expect(shown.where((text) => text.startsWith('Flights changed on')), hasLength(2));
      expect(shown.where((text) => text.contains('21:45 – 23:15')), hasLength(1));
      expect(shown.where((text) => text.contains('07:00 – 08:30')), hasLength(1));
      await press(tester, 'Email my itinerary');
      expect(api.asked.last.path, endsWith('/ticket/email'));
      expect(find.textContaining('Your itinerary is on its way to'), findsOneWidget);
    });

    testWidgets('leads to the airlines\' own pages, or to our help where there is none', (tester) async {
      Map<String, Object?> checkIn(String flight, String? name, String? url) => {'flight': flight, 'origin': 'SYD', 'destination': 'AVV', 'departure': '2027-02-11T21:45:00+11:00', 'airline': 'QF', 'airlineName': name, 'url': url};
      final api = signedIn()..bookings.clear()..bookings.add(FakeApi.booking(status: 'Completed', product: 'Flight'));
      api.flightTicket = {
        ...api.flightTicket,
        'airlineReferences': [
          {'airline': 'JQ', 'reference': 'AB12CD', 'flights': ['JQ613'], 'airlineName': 'Jetstar', 'manageUrl': 'https://jetstar.example/manage'},
          {'airline': 'SQ', 'reference': 'ZZ99YY', 'flights': <String>[], 'airlineName': null, 'manageUrl': null},
        ],
        'checkIns': [checkIn('JQ613', 'Qantas', 'https://qantas.example/check-in'), checkIn('JQ7', null, null), checkIn('JQ8', 'Qantas', 'https://qantas.example@evil.example/a'), checkIn('JQ9', 'Qantas', 'https://qantas.example/a?to=b')],
      };
      links.clear();
      await open(tester, api, at: '/bookings/b1', size: phone);
      final labels = [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].nonNulls.toList();
      for (final label in ['Check in for JQ613 with Qantas', 'Get help with JQ7 check-in', 'Get help with JQ8 check-in', 'Get help with JQ9 check-in', 'Manage booking with Jetstar']) { expect(labels, contains(label)); }
      expect(labels.where((label) => label.startsWith('Manage booking with')), hasLength(1));
      Future<void> tapped(String part) async {
        final button = find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains(part));
        await tester.ensureVisible(button);
        await tester.tap(button);
        await tester.pumpAndSettle();
      }

      await tapped('Check in for');
      await tapped('Manage booking with');
      // Nothing about the traveller goes along.
      expect(links.map((link) => '$link'), ['https://qantas.example/check-in', 'https://jetstar.example/manage']);
      await tapped('JQ7');
      expect(find.text('New request'), findsWidgets);
    });

    testWidgets('compares the fares of one flight and takes the chosen one', (tester) async {
      Map<String, Object?> other(String id, String name, num price, List<String?> cabins, {bool isRefundable = false, int? left, Map<String, String> perks = const {}}) => {
            'offerId': id, 'price': {'minimumTotal': price, 'returnedCurrency': 'AUD'}, 'expiresAt': '2027-01-09T00:00:00Z', 'fare': {...FakeApi.fare(isRefundable: isRefundable), 'name': name},
            'perks': [for (final MapEntry(:key, :value) in perks.entries) {'kind': key, 'status': value}], 'seatsLeft': left, 'cabins': cabins,
          };
      final found = FakeApi.flight(price: 210.1);
      for (final segment in found['segments']! as List) { (segment as Map<String, Object?>)['cabin'] = 'Economy'; }
      found.addAll({
        'perks': [{'kind': 'SeatChoice', 'status': 'Paid'}], 'seatsLeft': 2,
        'otherFares': [
          other('flex', 'Flexi', 260.4, ['Economy', 'Economy'], isRefundable: true, left: 9, perks: {'SeatChoice': 'Included', 'Lounge': 'NotOffered'}),
          other('mixed', 'Half', 700, ['Business', null]),
        ],
      });
      final api = signedIn()..flights = [found, FakeApi.flight(id: 'f2', isDirect: false)];
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      // The other flight has one fare only.
      expect(find.text('Compare 3 fares'), findsOneWidget);
      expect(find.text('2 seats left at this price'), findsOneWidget);
      await press(tester, 'Compare 3 fares');
      int shown(String text) => [for (final each in tester.widgetList<Text>(find.byType(Text))) each.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')].where((each) => each == text).length;
      for (final (text, times) in [
        // One of them is in the form.
        ('Economy', 3), ('ZZ12: Business', 1), ('ZZ12: Not known', 1), ('Seat choice: For a fee', 1), ('Seat choice: Included', 1), ('Seat choice: Not known', 1),
        ('Lounge: Not offered', 1), ('Lounge: Not known', 2), ('AUD 50.30 more', 1), ('AUD 489.90 more', 1), ('AUD 260.40', 1), ('9 seats left at this price', 0),
      ]) { expect(shown(text), times, reason: text); }

      // A dearer fare has what the cheapest lacks, and the flight stays in the list with it.
      await tick(tester, 'Refundable only');
      expect(find.text('Compare 3 fares'), findsOneWidget);
      expect(shown('AUD 50.30 less'), 1);
      await tester.tap(find.text('Choose').first);
      await tester.pumpAndSettle();
      expect(shown('Flexi'), 1);
      await tick(tester, 'Sam Taylor');
      await press(tester, 'Choose a date');
      await tester.enterText(find.descendant(of: find.byType(Dialog), matching: find.byType(TextField)), '02/03/1990');
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(DropdownButtonFormField<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Female').last);
      await tester.pumpAndSettle();
      await suggest(tester, field('Nationality'), 'ger', 'Germany');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      expect(api.sent['POST v1/checkouts']!['offerIds'], ['flex']);
    });

    testWidgets('says what is on board each flight, and what nobody knows', (tester) async {
      final handle = tester.ensureSemantics();
      Map<String, Object?> item(String kind, {bool isAvailable = true, bool? isPaid, List<String> options = const []}) => {'kind': kind, 'isAvailable': isAvailable, 'isPaid': isPaid, 'options': options};
      final found = FakeApi.flight();
      final [out as Map<String, Object?>, _] = found['segments']! as List;
      out.addAll({
        'operatedBy': 'Regional Wings',
        'onboard': {
          'aircraft': 'Airbus A320', 'seatPitchInches': 29,
          'items': [item('Wifi', isAvailable: false), item('Power', isPaid: false, options: ['AC', 'USB-A']), item('Food', options: ['LightMeal'])],
        },
      });
      final api = signedIn()..flights = [found, FakeApi.flight(id: 'f2', isDirect: false)];
      await open(tester, api, at: '/trips/a/flights', size: phone);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      // Nothing is said about the other one, so there is nothing to open.
      expect(find.text('On board · may change'), findsOneWidget);
      expect(find.textContaining('Planned aircraft'), findsNothing);
      await press(tester, 'On board · may change');
      // Without the marks that keep names in their own direction.
      final shown = [for (final text in tester.widgetList<Text>(find.byType(Text))) text.data?.replaceAll(RegExp('[\u2066-\u2069]'), '')];
      for (final text in [
        'Operated by Regional Wings', 'Planned aircraft: Airbus A320', 'Wi-Fi: None', 'Power: AC, USB-A · Free', 'Entertainment: Not known', 'Food: Light meal · Cost not known', 'Seat pitch: 74 cm (29 in)',
      ]) { expect(shown.where((each) => each == text), hasLength(1), reason: text); }
      // The flight back.
      expect(find.text('Not known'), findsOneWidget);
      await press(tester, 'On board · may change');
      expect(find.text('Wi-Fi: None'), findsNothing);
      handle.dispose();
    });

    testWidgets('marks the seats that a traveller prefers, and chooses none', (tester) async {
      final handle = tester.ensureSemantics();
      final api = signedIn()
        ..preferences = [{'travellerId': 't1', 'seat': 'Window', 'meal': null, 'room': <String>[]}]
        ..extraTravellers = [FakeApi.extraTraveller('t1'), FakeApi.extraTraveller('t2')]
        ..extras = [for (final (column, position) in [('A', 'Window'), ('B', 'Aisle')]) FakeApi.extraSeat('10$column', position: position, amount: 30)];
      await acceptFlight(tester, api);
      await press(tester, 'Continue to payment');
      expect(find.text('Preferred'), findsOneWidget);
      expect(find.bySemanticsLabel('10A · window · AUD 30.00 · Preferred'), findsOneWidget);
      expect(find.bySemanticsLabel('10B · aisle · AUD 30.00'), findsOneWidget);
      expect(find.text('Sam Taylor · –'), findsOneWidget);
      // The next traveller has none saved.
      await tester.tap(find.byType(ChoiceChip).last);
      await tester.pumpAndSettle();
      expect(find.text('Preferred'), findsNothing);
      handle.dispose();
    });

    testWidgets('offers seats on a map and in a list, each to one person', (tester) async {
      final handle = tester.ensureSemantics();
      final api = signedIn()
        ..extraTravellers = [FakeApi.extraTraveller('t1'), FakeApi.extraTraveller('t2', type: 'child', isMinor: true), FakeApi.extraTraveller('t3', type: 'infant', isMinor: true)]
        ..extras = [
          for (final (column, position) in [('A', 'Window'), ('B', 'Aisle'), ('C', 'Aisle'), ('D', 'Window')]) ...[
            FakeApi.extraSeat('10$column', position: position, amount: 52.8, type: 'ExtraLegroom'), FakeApi.extraSeat('12$column', position: position, amount: 30, type: 'ExitRow'),
          ],
          FakeApi.extraSeat('11A'), FakeApi.extraSeat('11B', isAvailable: false), FakeApi.extraSeat('11D', types: ['adult']), FakeApi.extraSeat('11D', types: ['child'], id: 'child'),
          FakeApi.extraSeat('1A', segment: 1), FakeApi.extraBag('e1', 'First bag'),
        ];
      Finder seat(String number) => find.byKey(ValueKey('seat $number')).first;
      bool isOpen(String number) => tester.widget<InkWell>(seat(number)).onTap != null;
      await acceptFlight(tester, api);
      await press(tester, 'Continue to payment');
      // From its start, wherever the step before it was scrolled to.
      expect(tester.getTopLeft(find.text('Seats')).dy, greaterThan(0));
      expect(tester.getTopLeft(find.byType(ExtrasStep)).dy, greaterThanOrEqualTo(0));
      expect(find.text('Seats'), findsOneWidget);
      expect(find.text('SYD – HBA'), findsNWidgets(2));
      // The infant sits on somebody's lap.
      expect(find.byType(ChoiceChip), findsNWidgets(3 + 1));
      expect([for (final number in ['10A', '11A', '11B', '11C', '11D', '12A']) isOpen(number)], [true, true, false, false, true, true]);
      // The aisle is between the two columns that are beside it.
      expect(tester.getTopLeft(seat('10C')).dx - tester.getTopLeft(seat('10B')).dx, greaterThan(tester.getTopLeft(seat('10B')).dx - tester.getTopLeft(seat('10A')).dx + 10));
      expect(find.bySemanticsLabel('10A · window · Extra legroom · AUD 52.80'), findsOneWidget);
      expect(find.bySemanticsLabel('11B, Not available'), findsOneWidget);
      expect(find.text('Extra legroom · AUD 52.80'), findsOneWidget);

      await tester.tap(seat('10A'));
      await tester.pumpAndSettle();
      // Now it is the next one's turn. A child may not sit beside the emergency exit, nor where somebody sits.
      expect(find.text('Sam Taylor · 10A'), findsOneWidget);
      expect([for (final number in ['10A', '12A', '11D']) isOpen(number)], [false, false, true]);
      expect(find.descendant(of: seat('10A'), matching: find.text('ST')), findsOneWidget);
      await tester.tap(seat('11D'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('First bag · AUD 50.00').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('First bag · AUD 50.00').first);
      await tester.pumpAndSettle();
      expect(find.text('AUD 102.80'), findsOneWidget);

      expect(find.text('Sam Taylor · 10A · window · Extra legroom · AUD 52.80'), findsOneWidget);
      expect(find.text('Seats · AUD 52.80'), findsOneWidget);
      await tester.ensureVisible(find.text('List').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('List').first);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.byType(DropdownButtonFormField<String>).first);
      await tester.pumpAndSettle();
      await tester.tap(find.byType(DropdownButtonFormField<String>).first);
      await tester.pumpAndSettle();
      // It is there as the other one's seat, but cannot be chosen by anybody else.
      expect(find.widgetWithText(DropdownMenuItem<String>, '11D · Free').hitTestable(), findsNothing);
      await tester.tap(find.text('11A · Free').last);
      await tester.pumpAndSettle();
      expect(find.text('AUD 50.00'), findsOneWidget);
      await press(tester, 'Continue');
      expect(api.sent['PUT v1/checkouts/b1/extras']!['extras'], unorderedEquals([
        {'travellerId': 't1', 'extraId': 'seat011A', 'quantity': 1}, {'travellerId': 't2', 'extraId': 'seat011Dchild', 'quantity': 1}, {'travellerId': 't1', 'extraId': 'e1', 'quantity': 1},
      ]));
      handle.dispose();
    });

    testWidgets('fits a wide cabin on a phone, and gives a seat back', (tester) async {
      final api = signedIn()..extras = [for (var row = 1; row < 40; row++) for (final column in 'ABCDEFGHJK'.split('')) FakeApi.extraSeat('$row$column', position: 'BCGH'.contains(column) ? 'Aisle' : 'Middle')];
      await acceptFlight(tester, api);
      tester.view.physicalSize = const Size(360, 760) * tester.view.devicePixelRatio;
      addTearDown(tester.view.resetPhysicalSize);
      await tester.pumpAndSettle();
      await press(tester, 'Continue to payment');
      expect(tester.takeException(), isNull);
      await tester.ensureVisible(find.byKey(const ValueKey('seat 2K')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('seat 2K')));
      await tester.pumpAndSettle();
      expect(find.text('Sam Taylor · 2K'), findsOneWidget);
      await press(tester, 'Remove');
      expect(find.text('Sam Taylor · –'), findsOneWidget);
      expect(find.text('Continue to payment'), findsOneWidget);
    });

    testWidgets('says what became of each seat and bag that was paid for', (tester) async {
      Map<String, Object?> sold(String name, String status, {String? seat, Object? refund}) => {
            'id': name, 'travellerId': 't1', 'category': seat == null ? 'bag' : 'seat', 'name': name, 'seat': seat, 'origin': 'SYD', 'destination': 'HBA', 'quantity': 1, 'amount': 50, 'currency': 'AUD', 'status': status, 'refund': refund,
          };
      Map<String, Object?> back(num? amount, [num? paid]) => {'amount': amount, 'currency': 'AUD', 'createdAt': '2027-01-01T00:00:00.000Z', 'paidAmount': paid, 'paidAt': paid == null ? null : '2027-01-02T00:00:00.000Z'};
      final booking = FakeApi.booking(id: 'b9', status: 'Completed', product: 'Flight');
      ((booking['components']! as List).first as Map)['extras'] = [
        sold('Seat 3A', 'Confirmed', seat: '3A'), sold('First bag', 'Waiting'), sold('Second bag', 'Failed', refund: back(50)), sold('Skis', 'Failed', refund: back(50, 50)), sold('Bike', 'Failed', refund: back(null)),
      ];
      await open(tester, signedIn()..bookings.add(booking), at: '/bookings/b9');
      for (final text in [
        '3A · SYD – HBA', 'First bag · SYD – HBA · Being confirmed', 'Second bag · SYD – HBA · Not added · Refund owed: AUD 50.00', 'Skis · SYD – HBA · Not added · Refund paid: AUD 50.00',
        'Bike · SYD – HBA · Not added · The refund amount is not known yet.',
      ]) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
    });

    testWidgets('lets the customer pay without extras', (tester) async {
      final api = signedIn()..extras = [FakeApi.extraBag('e1', 'First bag')];
      await acceptFlight(tester, api);
      await press(tester, 'Continue to payment');
      expect(opened, isEmpty);
      await press(tester, 'Continue to payment');
      expect(opened, hasLength(1));
      expect(api.sent['PUT v1/checkouts/b1/extras'], isNull);
    });

    testWidgets('goes straight to payment when nothing can be added or nobody knows', (tester) async {
      for (final prepare in <void Function(FakeApi)>[
        (api) => api.extras = [FakeApi.extraOnRequest('meal')], (api) => api.refusals['GET v1/checkouts/b1/extras'] = (502, {'code': 'supplier_unavailable'}),
      ]) {
        final api = signedIn();
        prepare(api);
        await acceptFlight(tester, api);
        await press(tester, 'Continue to payment');
        expect(opened, hasLength(1));
        expect(find.text('Change extras'), findsNothing);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('asks for a travel document only as the airline says', (tester) async {
      addTearDown(() => FakeApi.passengerRules = null);
      final api = signedIn();
      Future<void> pickDay(String button, String day) async {
        await press(tester, button);
        await tester.enterText(find.descendant(of: find.byType(Dialog), matching: find.byType(TextField)), day);
        await tester.tap(find.text('OK'));
        await tester.pumpAndSettle();
      }
      Map<String, Object?>? sent() => ((api.sent['POST v1/checkouts/b1/payment-session']?['passengers'] as List?)?.single as Map<String, Object?>?)?['document'] as Map<String, Object?>?;
      FakeApi.passengerRules = {'document': 'NotNeeded', 'documentTypes': ['passport'], 'nationalities': null};
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      await press(tester, 'Choose');
      await tick(tester, 'Sam Taylor');
      await pickDay('Choose a date', '02/03/1990');
      await tester.tap(find.byType(DropdownButtonFormField<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Female').last);
      await tester.pumpAndSettle();
      await suggest(tester, field('Nationality'), 'ger', 'Germany');
      await type(tester, {'Mobile number': '400000000'});
      await press(tester, 'Continue');
      expect(find.text('Travel documents'), findsNothing);
      await press(tester, 'Back');

      FakeApi.passengerRules = {'document': 'Optional', 'documentTypes': ['passport', 'id'], 'nationalities': null};
      await press(tester, 'Continue');
      expect(find.text('Passport number'), findsNothing);
      await tick(tester, 'Add a passport or ID (optional)');
      expect(find.text('Document'), findsOneWidget);
      await tick(tester, 'Add a passport or ID (optional)');
      await tick(tester, 'I accept this price and these conditions');
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/checkouts/b1/payment-session'], isNotNull);
      expect(sent(), isNull);

      // It takes other documents than before. The price is the same, so nothing has to be accepted again.
      api.sent.clear();
      await tick(tester, 'Add a passport or ID (optional)');
      FakeApi.passengerRules = {'document': 'Optional', 'documentTypes': ['passport'], 'nationalities': null};
      await tester.tap(find.byType(DropdownButtonFormField<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Identity card').last);
      await tester.pumpAndSettle();
      await type(tester, {'Identity card number': 'L01X00T47'});
      await suggest(tester, field('Issuing country'), 'ger', 'Germany');
      await pickDay('Choose a date', '28/04/${DateTime.now().year + 3}');
      api.refusals['POST v1/checkouts/b1/payment-session'] = (400, {'code': 'travel_document_type_not_accepted', 'checkout': api.bookings.last = FakeApi.booking(product: 'Flight', status: 'ReadyForPayment')});
      await press(tester, 'Continue to payment');
      expect(find.text('Document'), findsNothing);
      api.sent.clear();
      await press(tester, 'Continue to payment');
      // What was typed is not the number of a passport.
      expect(api.sent, isEmpty);
      await type(tester, {'Passport number': 'PZ 7654321'});
      await press(tester, 'Continue to payment');
      expect(api.sent.keys.where((call) => call.contains('accept')), isEmpty);
      expect(sent()?['type'], 'passport');
      await tick(tester, 'Add a passport or ID (optional)');

      // The airline wants one after all.
      api.sent.clear();
      FakeApi.passengerRules = {'document': 'Required', 'documentTypes': ['passport'], 'nationalities': null};
      api.refusals['POST v1/checkouts/b1/payment-session'] = (409, {'code': 'price_acceptance_required', 'checkout': api.bookings.last = FakeApi.booking(product: 'Flight', revision: 2)});
      await press(tester, 'Continue to payment');
      expect(find.text('Travel documents'), findsOneWidget);
      expect(find.text('Add a passport or ID (optional)'), findsNothing);
      expect(find.text('Document'), findsNothing);
      await tick(tester, 'I accept this price and these conditions');
      api.sent.clear();
      await press(tester, 'Continue to payment');
      expect(api.sent, isEmpty);
      await type(tester, {'Passport number': 'PZ 1234567'});
      await suggest(tester, field('Issuing country'), 'ger', 'Germany');
      final expires = DateTime.now().year + 3;
      await pickDay('Choose a date', '28/04/$expires');
      await press(tester, 'Continue to payment');
      expect(sent(), {'type': 'passport', 'number': 'PZ 1234567', 'issuingCountry': 'DE', 'expiresOn': '$expires-04-28'});
    });

    testWidgets('shows a flight as the airline has it now, for the price that was accepted', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed', product: 'Flight', itinerary: {
        'title': 'Duffel Airways, SYD – HBA', 'lines': [{'kind': 'time', 'label': 'Outbound flight', 'values': ['SYD – HBA', '9 Jan 2027 11:05 to 12:55', 'ZZ12']}],
        'flight': FakeApi.details(leaves: '11:05'),
      }));
      await open(tester, api, at: '/bookings/b1');
      expect(find.text('11:05'), findsOneWidget);
      expect(find.text('09:05'), findsNothing);
      expect(find.text('AUD 450.50'), findsOneWidget);
    });

    testWidgets('shows every flight, wait, bag and condition before paying and after', (tester) async {
      Future<void> isInFull(String stopover) async {
        for (final text in ['Duffel Airways', 'Basic', 'Outbound', 'Return', 'Total travel time 11h 15m · 1 stop', 'Total travel time 1h 50m · Direct',
          '$stopover layover', 'Baggage', '1 checked bag', '2 cabin bags', 'Conditions', 'Non-refundable', 'Changes allowed, fee up to AUD 95.00']) {
          expect(find.text(text), findsOneWidget, reason: text);
        }
        expect(find.byType(AirlineLogo), findsOneWidget);
      }

      final api = signedIn()..flights = [FakeApi.flight(carrier: 'Duffel Airways', isDirect: false)]..bookings.add(FakeApi.booking(id: 'b9', status: 'Completed', product: 'Flight'));
      await open(tester, api, at: '/bookings/b9');
      for (final text in ['Sydney Airport (SYD)', 'Melbourne Airport (MEL)', 'Hobart Airport (HBA)']) {
        expect(find.text(text), findsNWidgets(2), reason: text);
      }
      expect(find.text('ZZ12 · 1h 15m'), findsOneWidget);
      // The day is said again only when it changes.
      expect(find.text('Sun 10 Jan 2027'), findsOneWidget);
      expect(find.text('Total travel time 22h 10m · 1 stop'), findsOneWidget);
      expect(find.text('8h 30m layover'), findsOneWidget);
      expect(find.text('Sam Taylor'), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/trips/a/flights', size: desktop);
      await suggest(tester, field('From'), 'syd', 'Sydney (SYD)');
      await suggest(tester, field('To'), 'hob', 'Hobart (HBA)');
      await press(tester, 'Search');
      await press(tester, 'Choose');
      expect(find.text('Who is travelling?'), findsOneWidget);
      expect(find.text('Total'), findsOneWidget);
      expect(find.text('AUD 210.00'), findsOneWidget);
      await isInFull('8h 30m');
    });

    testWidgets('waits for the booking to be confirmed', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'BookingPending'));
      tester.view..physicalSize = phone..devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final session = Session(Api(api.client, Uri.parse('https://app.example.com/')), openPage: (_) async {}, openLink: (_) async {}, pickFiles: () async => const []);
      await tester.pumpWidget(RtgtApp(session: session, initialLocation: '/bookings/b1'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Being confirmed'), findsOneWidget);
      expect(find.textContaining('Please do not pay or book again'), findsOneWidget);
      api.bookings[0] = FakeApi.booking(status: 'Completed');
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
      expect(find.text('Booked'), findsOneWidget);
    });

    testWidgets('shows where the hotel is, how to reach it and what it offers', (tester) async {
      final api = signedIn()..hotel = FakeApi.hotelDetails()..bookings.add(FakeApi.booking(status: 'Completed'));
      await open(tester, api, at: '/bookings/b1');
      for (final text in ['1 Quay Street, Hobart 7000, Australia', 'From 14:00', 'By 10:00', 'A deposit of AUD 1 is taken on arrival.', 'By the water.', 'Facility 6']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(find.text('Email'), findsNothing);
      expect(find.text('Facility 7'), findsNothing);
      await press(tester, 'Show all 7');
      expect(find.text('Facility 7'), findsOneWidget);
      await tester.ensureVisible(find.text('+61 3 9000 0000'));
      await tester.tap(find.text('+61 3 9000 0000'));
      expect(links, [Uri.parse('tel:+61390000000')]);
    });

    testWidgets('shows a booking whose hotel details cannot be read', (tester) async {
      await open(tester, signedIn()..bookings.add(FakeApi.booking(status: 'Completed')), at: '/bookings/b1');
      expect(find.text('Booked'), findsOneWidget);
      expect(find.text('Address'), findsNothing);
      expect(find.text('Try again'), findsNothing);
    });

    testWidgets('says that a booking that was not made cost nothing', (tester) async {
      await open(tester, signedIn()..bookings.add(FakeApi.booking(status: 'Failed', product: 'Flight', payment: 'Failed')), at: '/bookings/b1');
      expect(find.text('Not booked'), findsOneWidget);
      expect(find.text('You have not been charged.'), findsOneWidget);
    });

    testWidgets('opens the payment page again for an unpaid booking', (tester) async {
      await open(tester, signedIn()..bookings.add(FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired')), at: '/trips/a');
      await tester.ensureVisible(find.text('Waiting for payment').first);
      await tester.tap(find.text('Waiting for payment').first);
      await tester.pumpAndSettle();
      opened.clear();
      await press(tester, 'Pay now');
      expect(opened, hasLength(1));
    });

    testWidgets('shows how a booking stands when it was paid somewhere else', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired'));
      Future<void> showsBooked() async {
        expect(find.text('Booked'), findsOneWidget);
        expect(find.text('Pay now'), findsNothing);
        expect(find.textContaining('Something went wrong'), findsNothing);
        expect(opened, isEmpty);
      }

      await open(tester, api, at: '/bookings/b1');
      api.bookings.last = FakeApi.booking(status: 'Completed', payment: 'Captured');
      opened.clear();
      await press(tester, 'Pay now');
      await showsBooked();

      // Paid while the page is being asked for.
      await tester.pumpWidget(const SizedBox());
      api.bookings.last = FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired');
      await open(tester, api, at: '/bookings/b1');
      final wait = api.waits[payment] = Completer<void>();
      await press(tester, 'Pay now');
      api.bookings.last = FakeApi.booking(status: 'Completed', payment: 'Captured');
      api.refusals[payment] = (409, {'code': 'checkout_not_ready_for_payment', 'checkout': api.bookings.last});
      wait.complete();
      await tester.pumpAndSettle();
      await showsBooked();

      // Any other failure is still told.
      await tester.pumpWidget(const SizedBox());
      api.waits.clear();
      api.bookings.last = FakeApi.booking(status: 'PaymentPending', payment: 'ActionRequired');
      await open(tester, api, at: '/bookings/b1');
      api.refusals[payment] = (502, {'code': 'supplier_unavailable', 'checkout': api.bookings.last});
      await press(tester, 'Pay now');
      expect(find.textContaining('did not answer'), findsOneWidget);
    });

    testWidgets('shows a cancellation that is under way, with the refund that was agreed', (tester) async {
      final api = signedIn()..isCancellingSlow = true..bookings.add(FakeApi.booking(status: 'Completed', payment: 'Captured'));
      await open(tester, api, at: '/bookings/b1');
      await press(tester, 'Cancel booking');
      await press(tester, 'Cancel booking');
      // Also when it is opened again.
      for (final _ in [1, 2]) {
        expect(find.text('Cancellation requested'), findsOneWidget);
        expect(find.text('Booked'), findsNothing);
        expect(find.text('Cancel booking'), findsNothing);
        expect(find.text('Refund agreed'), findsOneWidget);
        expect(find.text('AUD 400.00'), findsOneWidget);
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: '/bookings/b1');
      }
      for (final (cancellation, texts) in [
        (FakeApi.underWay(300, isEstimate: true, points: 1163.5), ['Estimated refund', 'AUD 300.00', 'Points back: about 1,163.5 points']),
        (FakeApi.underWay(null), ['Refund agreed', 'Amount to be confirmed', 'Points back: not known yet']),
      ]) {
        api.bookings.last = FakeApi.booking(status: 'Completed', payment: 'Captured', points: 2327, discount: 20, cancellation: cancellation);
        for (final at in ['/bookings/b1', '/trips/a']) {
          await tester.pumpWidget(const SizedBox());
          await open(tester, api, at: at);
          for (final text in ['Cancellation requested', ...texts]) {
            expect(find.text(text), findsOneWidget, reason: '$at $text');
          }
        }
      }
      expect(find.text('Trip total'), findsOneWidget);
    });

    testWidgets('cancels only at the refund that was shown', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
      await open(tester, api, at: '/bookings/b1');
      await press(tester, 'Cancel booking');
      expect(find.textContaining('You would get AUD 400.00 back.'), findsOneWidget);
      expect(find.textContaining('Cancellation fee: AUD 50.50'), findsOneWidget);
      await press(tester, 'Keep booking');
      expect(api.calls, isNot(contains('POST v1/checkouts/b1/components/c1/cancellation')));
      await press(tester, 'Cancel booking');
      await press(tester, 'Cancel booking');
      expect(api.sent['POST v1/checkouts/b1/components/c1/cancellation'], {'acceptedRefundAmount': 400});
      expect(find.text('Cancelled'), findsOneWidget);
      expect(find.text('Refund owed'), findsOneWidget);
    });

    testWidgets('asks for help with a booking and keeps the conversation', (tester) async {
      final api = signedIn()..bookings.add(FakeApi.booking(status: 'Completed'));
      await open(tester, api, at: '/bookings/b1');
      await press(tester, 'Get help');
      await tester.pumpAndSettle();
      expect(find.text('Harbour Hotel'), findsOneWidget);
      await type(tester, {'Message': 'Late arrival'});
      await press(tester, 'Send');
      expect(api.sent['POST v1/support/tickets'], {'contactName': 'Sam Taylor', 'category': 'General', 'message': 'Late arrival', 'bookingReference': 'b1'});
      expect(find.text('Harbour Hotel'), findsOneWidget);
      await type(tester, {'Message': 'After ten'});
      await press(tester, 'Send');
      expect(find.text('After ten'), findsOneWidget);
      expect(find.text('Late arrival'), findsOneWidget);
    });
  });

  group('booking details', () {
    for (final (name, size) in [('a computer', const Size(1280, 900)), ('a phone', phone)]) {
      testWidgets('read as what, when, conditions and price on $name', (tester) async {
        await open(tester, FakeApi(isSignedIn: true)..bookings.add(FakeApi.booking(status: 'Completed')), at: '/bookings/b1', size: size);
        Offset at(String text) => tester.getTopLeft(find.text(text));
        expect(find.text('Room'), findsNothing);
        expect(at('Queen room').dy, greaterThan(at('Harbour Hotel').dy));
        expect(at('Check-in').dy, greaterThan(at('Queen room').dy));
        expect(at('Check-out').dy, at('Check-in').dy);
        expect(at('Check-out').dx, greaterThan(at('Check-in').dx));
        expect(at('Cancellation').dy, greaterThan(at('Check-in').dy));
        expect(at('Total').dy, greaterThan(at('Cancellation').dy));
      });
    }
  });

  group('requests', () {
    testWidgets('lists each request with its latest message, and marks the ones we answered', (tester) async {
      final api = FakeApi(isSignedIn: true)..tickets.addAll([
        FakeApi.ticket(id: 'h1', status: 'WaitingOnCustomer', latest: 'We have moved you'), FakeApi.ticket(id: 'h2', category: 'TravellerSafety', latest: 'Please hurry'),
        FakeApi.ticket(id: 'h3', status: 'Closed', latest: 'Thank you', archivedAt: '2027-01-03T00:00:00Z'),
      ]);
      await open(tester, api, at: '/help');
      expect(find.text('We have moved you'), findsOneWidget);
      expect(find.text('Please hurry'), findsOneWidget);
      expect(tester.widget<Tag>(find.widgetWithText(Tag, 'We have replied')).fill, Brand.sun);
      expect(find.text('Thank you'), findsNothing);
      await press(tester, 'Archived (1)');
      expect(find.text('Thank you'), findsOneWidget);
      expect(find.text('Please hurry'), findsNothing);
      await press(tester, 'Current requests');
      expect(find.text('Please hurry'), findsOneWidget);
    });

    testWidgets('puts each side of a conversation on its own side, with working links', (tester) async {
      final ticket = FakeApi.ticket(latest: 'Can I check in late?');
      (ticket['messages']! as List).add({'id': 'm2', 'authorType': 'Support', 'body': 'Yes. See https://example.com/late. Not https://bank.example@evil.example/', 'createdAt': '2027-01-02T01:00:00Z'});
      await open(tester, FakeApi(isSignedIn: true)..tickets.add(ticket), at: '/help/h1');
      double left(Pattern text) => tester.getTopLeft(find.textContaining(text)).dx;
      expect(left('late?'), greaterThan(left('Yes.')));
      links.clear();
      await tester.tapOnText(find.textRange.ofSubstring('https://example.com/late'));
      expect(links, [Uri.parse('https://example.com/late')]);
      await tester.tapOnText(find.textRange.ofSubstring('evil.example'));
      expect(links, hasLength(1));
    });

    testWidgets('open at the newest message, below the booking', (tester) async {
      final ticket = FakeApi.ticket(booking: 'b1');
      for (var i = 2; i < 12; i++) {
        (ticket['messages']! as List).add({'id': 'm$i', 'authorType': 'Support', 'body': 'Message $i', 'createdAt': '2027-01-02T01:00:00Z'});
      }
      await open(tester, FakeApi(isSignedIn: true)..bookings.add(FakeApi.booking())..tickets.add(ticket), at: '/help/h1');
      expect(find.text('Harbour Hotel'), findsOneWidget);
      expect(find.text('Close request').hitTestable(), findsOneWidget);
    });

    testWidgets('read in their own direction on an Arabic page', (tester) async {
      final api = FakeApi(isSignedIn: true, locale: 'ar')..tickets.add(FakeApi.ticket(status: 'WaitingOnCustomer', latest: 'Thanks. My receipt.'));
      (api.tickets.last['messages']! as List).add({'id': 'm2', 'authorType': 'Support', 'body': 'Hello', 'createdAt': '2027-01-02T01:00:00Z'});
      await open(tester, api, at: '/help', language: Language.arabic);
      expect(find.text('\u2068Thanks. My receipt.\u2069'), findsOneWidget);
      await tester.tap(find.text('\u2068Thanks. My receipt.\u2069'));
      await tester.pumpAndSettle();
      expect(find.textContaining('\u2068Ready To Go Travel\u2069 · \u2068'), findsOneWidget);
    });

    testWidgets('can be closed, rated, put away and opened again', (tester) async {
      final api = FakeApi(isSignedIn: true)..tickets.add(FakeApi.ticket());
      await open(tester, api, at: '/help/h1');
      expect(find.text('How did we do?'), findsNothing);
      await press(tester, 'Close request');
      expect(find.text('How did we do?'), findsOneWidget);
      await tester.ensureVisible(find.byTooltip('4 stars'));
      await tester.tap(find.byTooltip('4 stars'));
      await tester.pumpAndSettle();
      expect(api.sent['PUT v1/support/tickets/h1/rating'], {'stars': 4});
      expect(find.byIcon(Icons.star), findsNWidgets(4));
      await press(tester, 'Archive');
      await press(tester, 'Restore');
      expect(api.tickets.last['archivedAt'], isNull);
      await type(tester, {'Still need help?': 'It happened again'});
      await press(tester, 'Send');
      expect(find.text('With our team'), findsOneWidget);
      expect(find.text('How did we do?'), findsNothing);
    });

    testWidgets('can only be rated and put away once locked', (tester) async {
      final api = FakeApi(isSignedIn: true)..tickets.add(FakeApi.ticket(status: 'Closed', lockedAt: '2027-01-05T00:00:00Z'));
      await open(tester, api, at: '/help');
      await tester.tap(find.text('Locked'));
      await tester.pumpAndSettle();
      expect(find.text('Locked'), findsOneWidget);
      expect(find.text('How did we do?'), findsOneWidget);
      expect(find.byType(TextFormField), findsNothing);
      expect(find.text('Send'), findsNothing);
      expect(find.text('Add files'), findsNothing);
      await press(tester, 'Archive');
      await press(tester, 'Restore');
      await press(tester, 'New request');
      expect(find.text('Send'), findsOneWidget);
    });

    testWidgets('keep what was typed when the request was locked meanwhile', (tester) async {
      final api = FakeApi(isSignedIn: true)..tickets.add(FakeApi.ticket(status: 'Closed'));
      await open(tester, api, at: '/help/h1');
      api.tickets.last['lockedAt'] = '2027-01-05T00:00:00Z';
      await type(tester, {'Still need help?': 'One more thing'});
      await press(tester, 'Send');
      expect(find.text('This request is locked. Send a new one.'), findsOneWidget);
      expect(find.text('One more thing'), findsOneWidget);
    });

    testWidgets('take files with a message, and offer them back', (tester) async {
      final api = FakeApi(isSignedIn: true)..tickets.add(FakeApi.ticket());
      await open(tester, api, at: '/help/h1');
      picked = [file('passport.pdf'), file('setup.exe')];
      await press(tester, 'Add files');
      expect(find.textContaining('passport.pdf'), findsOneWidget);
      expect(find.textContaining('setup.exe'), findsNothing);
      expect(find.text('We can take PDF, Word, text and photo files.'), findsOneWidget);
      picked = [file('huge.jpg', 10 * 1024 * 1024 + 1)];
      await press(tester, 'Add files');
      expect(find.text('Each file can be up to 10 MB.'), findsOneWidget);
      picked = [for (var i = 0; i < 5; i++) file('photo$i.jpg')];
      await press(tester, 'Add files');
      expect(find.textContaining('photo3.jpg'), findsOneWidget);
      expect(find.textContaining('photo4.jpg'), findsNothing);
      expect(find.textContaining('up to 5 files'), findsOneWidget);
      for (var i = 0; i < 4; i++) {
        await tester.ensureVisible(find.byTooltip('Remove photo$i.jpg'));
        await tester.tap(find.byTooltip('Remove photo$i.jpg'));
        await tester.pumpAndSettle();
      }
      await press(tester, 'Send');
      expect(api.calls, isNot(contains('POST v1/support/tickets/h1/messages')));
      await type(tester, {'Message': 'My passport'});
      await press(tester, 'Send');
      expect(api.calls, contains('POST v1/support/tickets/h1/messages/m2/attachments'));
      expect(find.byTooltip('Remove passport.pdf'), findsNothing);
      links.clear();
      await tester.ensureVisible(find.textContaining('passport.pdf'));
      await tester.tap(find.textContaining('passport.pdf'));
      expect(links, [Uri.parse('https://app.example.com/api/v1/support/tickets/h1/attachments/f1/download')]);
    });

    testWidgets('are sent once, even when a file has to be tried again', (tester) async {
      final api = FakeApi(isSignedIn: true)..refusedFile = 'b.pdf';
      await open(tester, api, at: '/help/new');
      picked = [file('a.pdf'), file('b.pdf'), file('c.pdf')];
      await press(tester, 'Add files');
      await type(tester, {'Message': 'Three files'});
      await press(tester, 'Send');
      expect(find.text('We can take PDF, Word, text and photo files.'), findsOneWidget);
      expect(find.byTooltip('Remove a.pdf'), findsNothing);
      expect(find.byTooltip('Remove b.pdf'), findsOneWidget);
      expect(find.textContaining('a.pdf'), findsOneWidget);
      api.refusedFile = null;
      await press(tester, 'Send');
      expect(find.byTooltip('Remove b.pdf'), findsNothing);
      expect([for (final call in api.calls) if (call == 'POST v1/support/tickets' || call.endsWith('/messages')) call], ['POST v1/support/tickets']);
      expect([for (final file in api.tickets.last['attachments']! as List) (file as Map)['originalFileName']], ['a.pdf', 'c.pdf', 'b.pdf']);
      expect(find.textContaining('a.pdf'), findsOneWidget);
    });

    testWidgets('go with the message that reopens a closed request', (tester) async {
      final api = FakeApi(isSignedIn: true)..tickets.add(FakeApi.ticket(status: 'Closed'));
      await open(tester, api, at: '/help/h1');
      picked = [file('passport.pdf')];
      await press(tester, 'Add files');
      await type(tester, {'Still need help?': 'One more thing'});
      await press(tester, 'Send');
      expect(api.calls, contains('POST v1/support/tickets/h1/messages/m2/attachments'));
      expect(find.byTooltip('Remove passport.pdf'), findsNothing);
      expect(find.textContaining('passport.pdf'), findsOneWidget);
    });

    test('link only to where they say they lead', () {
      List<String> found(String text) => [for (final part in linkParts(text)) if (part.link != null) part.text];
      expect(found('See https://example.com/a?b=1&c=2. And (http://example.com/x).'), ['https://example.com/a?b=1&c=2', 'http://example.com/x']);
      expect(found('https://bank.example@evil.example/ https://b\u0430nk.example/ javascript:alert(1) https://'), isEmpty);
      expect(linkParts('a https://example.com b').map((part) => part.text).join(), 'a https://example.com b');
    });
  });

  group('points', () {
    const read = 'GET v1/me/rewards';
    const join = 'POST v1/me/rewards/membership';
    const leave = 'DELETE v1/me/rewards/membership';
    const activity = 'GET v1/me/rewards/activity';
    FakeApi withPoints([Map<String, Object?>? rewards]) => FakeApi(isSignedIn: true)
      ..rewardsEnabled = true
      ..rewards = rewards ?? FakeApi.points();
    final member = FakeApi.points(isMember: true, available: 12000, pending: 500, value: 120);

    testWidgets('are nowhere to be seen while they are off', (tester) async {
      for (final platform in [{'registrationOpen': true, 'rewardsEnabled': false}, {'registrationOpen': true}, {'registrationOpen': true, 'rewardsEnabled': 'yes'}]) {
        for (final (path, sign) in [('/account', 'Two-step sign-in'), ('/rewards', "We can't find that page")]) {
          final api = withPoints(member)..refusals['GET v1/platform'] = (200, platform);
          await open(tester, api, at: path);
          expect(find.text(sign), findsOneWidget, reason: '$path $platform');
          expect(find.text('Points'), findsNothing, reason: '$path $platform');
          expect(api.calls, isNot(contains(read)));
          await tester.pumpWidget(const SizedBox());
        }
      }
      await open(tester, withPoints(member), at: '/account');
      expect(find.text('Points'), findsOneWidget);
    });

    testWidgets('are on the account page for members, for others with a way to join, and for those who left with some', (tester) async {
      for (final (rewards, shown, hidden) in [
        (member, ['12,000 points', 'AUD 120.00'], ['Join']),
        (FakeApi.points(isMember: true, available: 1, value: null), ['1 point'], ['Join', 'AUD 0.00']),
        (FakeApi.points(isMember: true), ['0 points', 'AUD 0.00'], ['Join']),
        (FakeApi.points(isMember: true, available: -1500), ['−1,500 points', 'AUD 0.00'], ['Join']),
        (FakeApi.points(), ['Join'], ['0 points', 'AUD 0.00']),
        (FakeApi.points(available: 2000, value: 20), ['2,000 points', 'AUD 20.00', 'Join'], <String>[]),
      ]) {
        await open(tester, withPoints(rewards), at: '/account');
        for (final text in ['Points', ...shown]) {
          expect(find.text(text), findsOneWidget, reason: '$text $rewards');
        }
        for (final text in hidden) {
          expect(find.text(text), findsNothing, reason: '$text $rewards');
        }
        await tester.ensureVisible(find.text('Points'));
        await tester.pumpAndSettle();
        await tester.tap(find.text(shown.contains('Join') ? 'Join' : 'Points'));
        await tester.pumpAndSettle();
        expect(find.text('RTGT travel points'), findsOneWidget, reason: '$rewards');
        await press(tester, 'Account');
        expect(find.text('Two-step sign-in'), findsOneWidget);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('leave the rest of the account page alone when they cannot be read', (tester) async {
      await open(tester, withPoints(member)..refusals[read] = (500, {'code': 'request_failed'}), at: '/account');
      expect(find.text('Two-step sign-in'), findsOneWidget);
      expect(find.text('Points'), findsOneWidget);
      expect(find.byType(EmptyScene), findsNothing);
      expect(find.text('Something went wrong. Try again.'), findsNothing);
      await tester.ensureVisible(find.text('Points'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Points'));
      await tester.pumpAndSettle();
      expect(find.text('12,000 points'), findsOneWidget);
      expect(find.text('RTGT travel points'), findsOneWidget);
    });

    const accept = 'I accept these terms';
    const changed = 'The terms have changed';
    const terms = 'Points are yours.\n\nThey have no cash value.';
    int count(FakeApi api, String call) => api.calls.where((made) => made == call).length;

    testWidgets('are joined under the terms on screen, once these are accepted', (tester) async {
      final api = withPoints();
      await open(tester, api, at: '/rewards');
      expect(find.text(terms), findsOneWidget);
      expect(find.text('Available'), findsNothing);
      expect(isTicked(tester), isFalse);
      expect(isEnabled(tester, 'Join'), isFalse);
      await tick(tester, accept);
      final wait = api.waits[join] = Completer<void>();
      await tester.ensureVisible(find.text('Join'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Join'));
      await tester.tap(find.text('Join'));
      await tester.pump();
      expect(isEnabled(tester, 'Join'), isFalse);
      wait.complete();
      await tester.pumpAndSettle();
      expect(count(api, join), 1);
      expect(api.sent[join], {'termsVersion': 1});
      expect(find.text('Available'), findsOneWidget);
      expect(find.text('Join'), findsNothing);
      expect(find.byType(Checkbox), findsNothing);
    });

    testWidgets('show terms that changed meanwhile, and ask again', (tester) async {
      final api = withPoints();
      await open(tester, api, at: '/rewards');
      await tick(tester, accept);
      api.rewards = FakeApi.points(terms: 'New terms.', version: 2);
      // The new terms cannot be read at first, so there is nothing new to accept yet.
      final wait = api.waits[join] = Completer<void>();
      await press(tester, 'Join');
      api.refusals[read] = (500, {'code': 'request_failed'});
      wait.complete();
      await tester.pumpAndSettle();
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      expect(find.text(terms), findsOneWidget);
      expect(isTicked(tester), isFalse);

      // Nor does a tick while the new terms are on their way.
      final reading = api.waits[read] = Completer<void>();
      await tick(tester, accept);
      await press(tester, 'Join');
      await tick(tester, accept);
      expect(isTicked(tester), isFalse);
      reading.complete();
      await tester.pumpAndSettle();
      expect(api.sent[join], {'termsVersion': 1});
      expect(api.rewards['isMember'], isFalse);
      expect(find.text('New terms.'), findsOneWidget);
      expect(find.text(terms), findsNothing);
      expect(find.text(changed), findsOneWidget);
      expect(isTicked(tester), isFalse);
      expect(isEnabled(tester, 'Join'), isFalse);
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(api.sent[join], {'termsVersion': 2});
      expect(find.text(changed), findsNothing);
      expect(find.text('Available'), findsOneWidget);
    });

    testWidgets('say why nobody can join now, without the terms', (tester) async {
      const closed = 'Points are not open to new members.';
      final api = withPoints()..isRunning = false;
      await open(tester, api, at: '/rewards');
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(find.text(closed), findsOneWidget);
      for (final gone in [terms, accept, 'Join']) {
        expect(find.text(gone), findsNothing, reason: gone);
      }
      await tester.pumpWidget(const SizedBox());
      await open(tester, withPoints(FakeApi.points(terms: null, available: 2000, value: 20)), at: '/rewards');
      expect(find.text(closed), findsOneWidget);
      expect(find.text('2,000 points'), findsOneWidget);
      expect(find.text('Join'), findsNothing);
    });

    testWidgets('keep the tick when joining failed for another reason', (tester) async {
      final api = withPoints();
      await open(tester, api, at: '/rewards');
      await tick(tester, accept);
      for (final (status, code, message) in [(500, 'request_failed', 'Something went wrong. Try again.'), (404, 'rewards_off', 'Points are not available.')]) {
        api.refusals[join] = (status, {'code': code});
        await press(tester, 'Join');
        expect(find.text(message), findsOneWidget);
        expect(isTicked(tester), isTrue);
      }
      // It was done, but the answer got lost. Asking again finds a member.
      api.lost.add(join);
      await press(tester, 'Join');
      expect(find.textContaining("We can't reach"), findsOneWidget);
      await press(tester, 'Join');
      expect(find.text('Available'), findsOneWidget);
    });

    testWidgets('say what went wrong when they cannot be read, and try again', (tester) async {
      await open(tester, withPoints(member)..refusals[read] = (404, {'code': 'rewards_off'}), at: '/rewards');
      expect(find.text('Points are not available.'), findsOneWidget);
      await press(tester, 'Try again');
      expect(find.text('12,000 points'), findsOneWidget);
    });

    testWidgets('show a member the balance, its worth and the terms', (tester) async {
      final api = withPoints(FakeApi.points(isMember: true, available: -1500, pending: 1, reserved: 0));
      await open(tester, api, at: '/rewards');
      for (final text in ['−1,500 points', 'AUD 0.00', '1 point', 'Terms', terms, 'Member since ${DateFormat('EEE d MMM y', 'en_AU').format(DateTime.utc(2027, 1, 2, 3, 4).toLocal())}', 'No activity yet']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(find.text('Reserved'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await open(tester, withPoints(FakeApi.points(isMember: true, reserved: 300, value: null, terms: null)), at: '/rewards');
      expect(find.text('Reserved'), findsOneWidget);
      expect(find.text('300 points'), findsOneWidget);
      for (final gone in ['Value', 'Terms', 'Join', 'Points are not open to new members.']) {
        expect(find.text(gone), findsNothing, reason: gone);
      }
    });

    testWidgets('show terms that changed since the member accepted them, before anything else', (tester) async {
      const changes = ['The terms have changed', 'Version 3', 'You accepted version 1'];
      await open(tester, withPoints(FakeApi.points(isMember: true, version: 3, accepted: 1)), at: '/rewards');
      for (final text in [...changes, 'Terms', terms]) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(tester.getTopLeft(find.text(changes.first)).dy, lessThan(tester.getTopLeft(find.text('Available')).dy));
      // An older API does not say.
      for (final rewards in [FakeApi.points(isMember: true, version: 3), FakeApi.points(isMember: true, version: 3)..remove('acceptedTermsVersion'), FakeApi.points(version: 3, available: 5)]) {
        await tester.pumpWidget(const SizedBox());
        await open(tester, withPoints(rewards), at: '/rewards');
        expect(find.text(terms), findsOneWidget);
        for (final gone in changes) {
          expect(find.text(gone), findsNothing, reason: gone);
        }
      }
    });

    testWidgets('list what changed them, with the way to its booking', (tester) async {
      final api = withPoints(member)
        ..trips.add({'id': 'a', 'title': 'Hobart', 'primaryDestination': null, 'startDate': null, 'endDate': null, 'status': 'Planning'})
        ..bookings.add(FakeApi.booking(status: 'Completed'))
        ..activity.addAll([
          FakeApi.entry(6, kind: 'Expired', points: -5), FakeApi.entry(5, kind: 'Adjusted', points: -1200), FakeApi.entry(4, kind: 'Adjusted', points: 1),
          FakeApi.entry(3, kind: 'Reversed', points: -300, title: 'Slow Air, SYD – HBA'), FakeApi.entry(2, kind: 'Available', points: 2000), FakeApi.entry(1, points: 2000, title: 'Harbour Hotel'),
        ]);
      await open(tester, api, at: '/rewards');
      for (final (kind, points) in [('Updated', '−5 points'), ('Adjusted', '−1,200 points'), ('Adjusted', '+1 point'), ('Reversed', '−300 points'), ('Became available', '2,000 points'), ('Pending', '+2,000 points')]) {
        expect(find.ancestor(of: find.text(points), matching: find.widgetWithText(AmountRow, kind)), findsOneWidget, reason: '$kind $points');
      }
      expect(tester.getTopLeft(find.text('−5 points')).dy, lessThan(tester.getTopLeft(find.text('+2,000 points')).dy));
      expect(find.text(DateFormat('EEE d MMM y', 'en_AU').format(DateTime.utc(2027, 1, 2, 3, 4).toLocal())), findsNWidgets(6));
      expect(find.text('Slow Air, SYD – HBA'), findsOneWidget);
      await press(tester, 'Harbour Hotel');
      expect(find.byType(BookingPage), findsOneWidget);
    });

    testWidgets('load more activity once at a time, and keep what is there when that fails', (tester) async {
      final api = withPoints(member)..activity.addAll([for (var id = 45; id > 0; id--) FakeApi.entry(id, points: 1000 + id)]);
      await open(tester, api, at: '/rewards');
      Finder entries() => find.textContaining('+1,0');
      expect(entries(), findsNWidgets(20));
      api.refusals[activity] = (500, {'code': 'request_failed'});
      await press(tester, 'Load more');
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      expect(entries(), findsNWidgets(20));

      api.calls.clear();
      final wait = api.waits[activity] = Completer<void>();
      await tester.ensureVisible(find.text('Load more'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Load more'));
      await tester.tap(find.text('Load more'));
      await tester.pump();
      expect(isEnabled(tester, 'Load more'), isFalse);
      wait.complete();
      await tester.pumpAndSettle();
      expect(count(api, activity), 1);
      expect(api.asked.last.queryParameters, {'before': '26'});
      expect(find.text('Something went wrong. Try again.'), findsNothing);
      expect(entries(), findsNWidgets(40));
      expect(Focus.of(tester.element(find.text('Load more'))).hasPrimaryFocus, isTrue);

      // An entry that is there already is not shown again.
      api.refusals[activity] = (200, {'items': [for (var id = 7; id > 0; id--) FakeApi.entry(id, points: 1000 + id)], 'next': null});
      await press(tester, 'Load more');
      expect(entries(), findsNWidgets(45));
      expect(find.text('Load more'), findsNothing);
    });

    testWidgets('show the balance when the activity cannot be read', (tester) async {
      await open(tester, withPoints(member)..activity.add(FakeApi.entry(1))..refusals[activity] = (500, {'code': 'request_failed'}), at: '/rewards');
      expect(find.text('12,000 points'), findsOneWidget);
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      await press(tester, 'Try again');
      expect(find.text('+500 points'), findsOneWidget);
    });

    testWidgets('stay with somebody who leaves, and are asked about once', (tester) async {
      final api = withPoints(FakeApi.points(isMember: true, available: 2000, pending: 500, value: 20))..activity.add(FakeApi.entry(1));
      await open(tester, api, at: '/rewards');
      Future<void> twice(Finder button) async {
        await tester.ensureVisible(button);
        await tester.pumpAndSettle();
        await tester.tap(button);
        await tester.tap(button);
        await tester.pump();
      }

      final dialog = find.byType(AlertDialog);
      Finder inDialog(String text) => find.descendant(of: dialog, matching: find.text(text));
      await twice(find.text('Leave'));
      await tester.pumpAndSettle();
      expect(dialog, findsOneWidget);
      for (final text in ['Leave RTGT travel points?', 'You keep', 'Available', '2,000 points', 'Pending', '500 points']) {
        expect(inDialog(text), findsOneWidget, reason: text);
      }
      expect(inDialog('Reserved'), findsNothing);
      await tester.tap(inDialog('Cancel'));
      await tester.pumpAndSettle();
      expect(dialog, findsNothing);
      expect(count(api, leave), 0);

      api.refusals[leave] = (500, {'code': 'request_failed'});
      await press(tester, 'Leave');
      await tester.tap(inDialog('Leave'));
      await tester.pumpAndSettle();
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      expect(find.text('Activity'), findsOneWidget);

      api.calls.clear();
      await press(tester, 'Leave');
      final wait = api.waits[leave] = Completer<void>();
      await twice(inDialog('Leave'));
      await tester.pumpAndSettle();
      expect(isEnabled(tester, 'Leave'), isFalse);
      await tester.tap(find.text('Leave'));
      wait.complete();
      await tester.pumpAndSettle();
      expect(count(api, leave), 1);
      expect(find.text('RTGT travel points'), findsOneWidget);
      expect(find.text('2,000 points'), findsOneWidget);
      expect(find.text('Activity'), findsOneWidget);
      expect(find.text('Leave'), findsNothing);
      expect(find.textContaining('Member since'), findsNothing);
      expect(isTicked(tester), isFalse);
      expect(isEnabled(tester, 'Join'), isFalse);
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(find.text('Activity'), findsOneWidget);
      expect(find.text('+500 points'), findsOneWidget);
    });

    testWidgets('are never shown to the next person, however late an answer comes', (tester) async {
      for (final (path, call, action) in [('/account', read, null), ('/rewards', read, null), ('/rewards', activity, null), ('/rewards', join, 'Join'), ('/rewards', activity, 'Load more')]) {
        final api = withPoints(action == 'Join' ? FakeApi.points(available: 12000, value: 120) : member)..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id)]);
        final wait = Completer<void>();
        final reason = '$path $call $action';
        if (action == null) api.waits[call] = wait;
        // A page that waits never settles.
        tester.view
          ..physicalSize = phone
          ..devicePixelRatio = 1;
        addTearDown(tester.view.reset);
        final session = Session(Api(api.client, Uri.parse('https://app.example.com/')), openPage: (_) async {}, openLink: (_) async {}, pickFiles: () async => const []);
        await tester.pumpWidget(RtgtApp(session: session, initialLocation: path));
        for (var i = 0; i < 10; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        if (action != null) {
          api.waits[call] = wait;
          if (action == 'Join') await tick(tester, accept);
          await press(tester, action);
        }
        expect(api.calls, contains(call), reason: reason);
        await session.signOut();
        await tester.pumpAndSettle();
        api.waits.clear();
        // Answered before the person signed out, and only now here.
        api.refusals[call] = (200, call == activity ? {'items': api.activity.sublist(20), 'next': null} : member);
        api
          ..customerId = 'c2'
          ..rewards = FakeApi.points(isMember: true, available: 7, value: null)
          ..activity.clear();
        wait.complete();
        await tester.pumpAndSettle();
        expect(find.textContaining('12,000'), findsNothing, reason: reason);
        await signIn(tester);
        await tester.tap(find.byIcon(Icons.person_outline));
        await tester.pumpAndSettle();
        expect(find.text('7 points'), findsOneWidget, reason: reason);
        await tester.ensureVisible(find.text('7 points'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('7 points'));
        await tester.pumpAndSettle();
        expect(find.text('No activity yet'), findsOneWidget, reason: reason);
        expect(find.textContaining('12,000'), findsNothing, reason: reason);
        expect(tester.takeException(), isNull, reason: reason);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('belong to the account in the menu', (tester) async {
      await open(tester, withPoints(member), at: '/rewards');
      expect(tester.widget<NavigationBar>(find.byType(NavigationBar)).selectedIndex, 3);
    });

    testWidgets('can be used with a screen reader and a finger', (tester) async {
      final semantics = tester.ensureSemantics();
      List<String> live() => [for (final node in find.semantics.byFlag(SemanticsFlag.isLiveRegion).evaluate()) node.getSemanticsData().label];
      final api = withPoints()..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id, title: 'Harbour Hotel')]);
      Future<void> check(String reason) async {
        await expectLater(tester, meetsGuideline(iOSTapTargetGuideline), reason: reason);
        await expectLater(tester, meetsGuideline(labeledTapTargetGuideline), reason: reason);
      }

      await open(tester, api, at: '/account', size: const Size(360, 6000));
      await check('panel to join');
      await press(tester, 'Join');
      await check('joining');
      expect(tester.getSemantics(find.byType(Checkbox)).label, accept);
      api.rewards = FakeApi.points(terms: 'New terms.', version: 2);
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(live(), [changed]);
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(live(), [allOf(contains('Available'), contains('0 points'))]);
      await check('member');
      for (final heading in ['Points', 'RTGT travel points', 'Activity', 'Terms']) {
        expect(tester.getSemantics(find.text(heading)).getSemanticsData().flagsCollection.isHeader, isTrue, reason: heading);
      }
      await press(tester, 'Account');
      await check('panel of a member');
      final panel = tester.getSemantics(find.text('0 points')).getSemanticsData();
      expect(panel.label, allOf(contains('Points'), contains('0 points')));
      expect(panel.flagsCollection.isButton, isTrue);
      expect(panel.hasAction(SemanticsAction.tap), isTrue);
      semantics.dispose();
    });

    testWidgets('fit the smallest phone with large text, in both directions', (tester) async {
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      tester.platformDispatcher.textScaleFactorTestValue = 2;
      final long = List.filled(60, 'Points are yours to keep until you use them.').join('\n');
      for (final language in [Language.german, Language.arabic]) {
        final leaves = language == Language.german ? 'Programm verlassen' : 'مغادرة البرنامج';
        for (final isMember in [true, false]) {
          final api = FakeApi(isSignedIn: true, locale: language.code)
            ..rewardsEnabled = true
            ..rewards = FakeApi.points(isMember: isMember, available: -123456789, pending: 987654321, reserved: 1234567, value: 1234567.89, terms: long)
            ..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id, kind: 'Available', points: 123456789, title: 'The Extraordinarily Long Harbour Hotel, Queen room')]);
          for (final path in ['/account', '/rewards']) {
            await tester.pumpWidget(const SizedBox());
            await open(tester, api, at: path, language: language, size: const Size(320, 640));
            expect(tester.takeException(), isNull, reason: '$language $path $isMember');
          }
          final written = tester.widget<Text>(find.text(long));
          expect(written.textDirection, TextDirection.ltr);
          expect(Directionality.of(tester.element(find.text(long))), language == Language.arabic ? TextDirection.rtl : TextDirection.ltr);
          if (language == Language.arabic) expect(find.text('\u2066−123,456,789\u2069 نقطة'), findsOneWidget);
          await tester.pumpWidget(const SizedBox());
          await open(tester, api, at: '/account', language: language, size: const Size(320, 640));
          final closes = language == Language.german ? 'Konto schließen' : 'إغلاق الحساب';
          await press(tester, closes);
          expect(tester.takeException(), isNull, reason: '$language close');
          final close = find.descendant(of: find.byType(AlertDialog), matching: find.text(closes));
          await tester.ensureVisible(close);
          await tester.tap(close);
          await tester.pumpAndSettle();
          expect(find.descendant(of: find.byType(AlertDialog), matching: find.textContaining('AUD')), findsOneWidget);
          expect(tester.takeException(), isNull, reason: '$language lose points');
          await tester.pumpWidget(const SizedBox());
          await open(tester, api, at: '/rewards', language: language, size: const Size(320, 640));
          if (isMember) {
            await press(tester, leaves);
            expect(tester.takeException(), isNull, reason: '$language dialog');
            expect(find.byType(AlertDialog), findsOneWidget);
          } else {
            api.isRunning = false;
            await tester.ensureVisible(find.byType(Checkbox));
            await tester.pumpAndSettle();
            await tester.tap(find.byType(Checkbox));
            await tester.pumpAndSettle();
            await tester.ensureVisible(find.byType(SunButton));
            await tester.pumpAndSettle();
            await tester.tap(find.byType(SunButton));
            await tester.pumpAndSettle();
            expect(find.byType(Checkbox), findsNothing);
            expect(tester.takeException(), isNull, reason: '$language refused');
          }
          await tester.pumpWidget(const SizedBox());
        }
      }
    });

    testWidgets('read the terms in the direction they were written', (tester) async {
      const arabic = 'النقاط ملك لك.\nلا قيمة نقدية لها.';
      await open(tester, withPoints(FakeApi.points(terms: arabic)), at: '/rewards');
      expect(tester.widget<Text>(find.text(arabic)).textDirection, TextDirection.rtl);
    });

    testWidgets('count in the customer\'s language', (tester) async {
      for (final (locale, points, text) in [('de', 12000, '12.000 Punkte'), ('de', 1, '1 Punkt'), ('ar', 5, '5 نقاط'), ('ar', 12, '12 نقطة'), ('vi', 1, '1 điểm'), ('zh-Hans', 2, '2 积分')]) {
        final api = withPoints(FakeApi.points(isMember: true, available: points))..locale = locale;
        await open(tester, api, at: '/rewards');
        expect(find.text(text), findsOneWidget, reason: text);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('are whole in the balance, and exact in the activity, in every language', (tester) async {
      const all = {
        'en-AU': ('1,025 points', '+1,025 points', '+1,025.476 points', '−0.5 points'),
        'de': ('1.025 Punkte', '+1.025 Punkte', '+1.025,476 Punkte', '−0,5 Punkte'),
        'es': ('1.025 puntos', '+1.025 puntos', '+1.025,476 puntos', '−0,5 puntos'),
        'it': ('1.025 punti', '+1.025 punti', '+1.025,476 punti', '−0,5 punti'),
        'pt-BR': ('1.025 pontos', '+1.025 pontos', '+1.025,476 pontos', '−0,5 ponto'),
        'vi': ('1.025 điểm', '+1.025 điểm', '+1.025,476 điểm', '−0,5 điểm'),
        'zh-Hans': ('1,025 积分', '+1,025 积分', '+1,025.476 积分', '−0.5 积分'),
        'ar': ('1,025 نقطة', '+1,025 نقطة', '+1,025.476 نقطة', '−0.5 نقطة'),
      };
      String plain(String text) => text.replaceAll(RegExp('[\u200e\u200f\u061c\u2066-\u2069]'), '');
      for (final MapEntry(key: locale, value: (balance, whole, exact, part)) in all.entries) {
        final api = withPoints(FakeApi.points(isMember: true, available: 1025))
          ..locale = locale
          ..activity.addAll([FakeApi.entry(3, points: 1025), FakeApi.entry(2, points: 1025.476), FakeApi.entry(1, kind: 'Reversed', points: -0.5)]);
        await open(tester, api, at: '/rewards');
        final texts = tester.widgetList<Text>(find.byType(Text)).map((text) => plain(text.data ?? text.textSpan!.toPlainText())).toList();
        for (final text in [balance, whole, exact, part]) {
          expect(texts, contains(text), reason: '$locale: $text');
        }
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('are whole in the activity of a server that sends no exact ones', (tester) async {
      final api = withPoints(member)..activity.add(FakeApi.entry(1, points: 1025.476)..remove('exactPoints'));
      await open(tester, api, at: '/rewards');
      expect(find.text('+1,025 points'), findsOneWidget);
    });

    testWidgets('used for a booking and back from it are not called a payout', (tester) async {
      final api = withPoints(member)..activity.addAll([
        FakeApi.entry(6, kind: 'Released', points: 1163.525, title: 'Harbour Hotel')..['isFromCancelledBooking'] = true, FakeApi.entry(5, kind: 'Redeemed', points: 0, title: 'Harbour Hotel'),
        FakeApi.entry(4, kind: 'Reserved', points: -2327, title: 'Harbour Hotel'), FakeApi.entry(3, kind: 'Redeemed', points: 0), FakeApi.entry(2, kind: 'Reserved', points: -6000),
        FakeApi.entry(1, kind: 'Exchanged', points: 12.5, title: 'Harbour Hotel'),
        FakeApi.entry(8, kind: 'Redeemed', points: 0, esim: 'Europe 5 GB'), FakeApi.entry(7, kind: 'Reserved', points: -50, esim: 'Europe 5 GB'),
      ]);
      await open(tester, api, at: '/rewards');
      for (final (text, times) in [
        ('Back from a cancelled booking', 1), ('+1,163.525 points', 1), ('Points used', 2), ('Held for an eSIM', 1), ('Europe 5 GB', 2), ('Held for a booking', 1), ('−2,327 points', 1),
        ('Paid out', 1), ('Held for a payout', 1), ('Updated', 1), ('+12.5 points', 1), ('Harbour Hotel', 4),
      ]) {
        expect(find.text(text), findsNWidgets(times), reason: text);
      }
    });

    testWidgets('go to nobody else when another account signs in from a second tab', (tester) async {
      Future<FakeApi> show([Map<String, Object?>? rewards]) async {
        await tester.pumpWidget(const SizedBox());
        final api = withPoints(rewards ?? member)..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id)]);
        await open(tester, api, at: '/rewards');
        return api;
      }

      void becomesTheirs(FakeApi api) => api
        ..customerId = 'c2'
        ..rewards = FakeApi.points(isMember: true, available: 7, value: null);
      final dialog = find.byType(AlertDialog);
      final sure = find.descendant(of: dialog, matching: find.text('Leave'));
      Future<void> isTheirs(FakeApi api, String call, String reason) async {
        expect(count(api, call), 0, reason: reason);
        expect(find.byType(TripsPage), findsOneWidget, reason: reason);
        expect(find.textContaining('12,000'), findsNothing, reason: reason);
        expect(dialog, findsNothing, reason: reason);
      }

      var api = await show(FakeApi.points(available: 12000, value: 120));
      await tick(tester, accept);
      becomesTheirs(api);
      await press(tester, 'Join');
      await isTheirs(api, join, 'Join');

      api = await show();
      becomesTheirs(api);
      api.calls.clear();
      await press(tester, 'Load more');
      await isTheirs(api, activity, 'Load more');

      api = await show();
      becomesTheirs(api);
      await press(tester, 'Leave');
      await isTheirs(api, leave, 'before the question');

      api = await show();
      await press(tester, 'Leave');
      expect(dialog, findsOneWidget);
      becomesTheirs(api);
      await tester.tap(sure);
      await tester.pumpAndSettle();
      await isTheirs(api, leave, 'after the question');
    });

    testWidgets('stay as they are when nobody can tell who is signed in', (tester) async {
      const me = 'GET v1/me';
      final api = withPoints(FakeApi.points(available: 12000, value: 120))..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id)]);
      await open(tester, api, at: '/rewards');
      Future<void> fails(String button, String call) async {
        api.lost.add(me);
        await press(tester, button);
        expect(count(api, call), 0, reason: button);
        expect(find.textContaining("We can't reach"), findsOneWidget, reason: button);
        expect(find.text('12,000 points'), findsOneWidget, reason: button);
      }

      api.calls.clear();
      await fails('Load more', activity);
      await press(tester, 'Load more');
      await tick(tester, accept);
      await fails('Join', join);
      await press(tester, 'Join');
      await fails('Leave', leave);
      expect(find.byType(AlertDialog), findsNothing);
    });

    testWidgets('can only be joined while the programme is open', (tester) async {
      await open(tester, withPoints(FakeApi.points(isOpen: false)), at: '/rewards');
      expect(find.text('Points are not open to new members.'), findsOneWidget);
      for (final gone in [terms, accept, 'Join']) {
        expect(find.text(gone), findsNothing, reason: gone);
      }
      await press(tester, 'Account');
      expect(find.text('Points'), findsOneWidget);
      expect(find.text('Join'), findsNothing);
      await tester.ensureVisible(find.text('Points'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Points'));
      await tester.pumpAndSettle();
      expect(find.text('RTGT travel points'), findsOneWidget);
      // A member stays one.
      await tester.pumpWidget(const SizedBox());
      await open(tester, withPoints(FakeApi.points(isMember: true, isOpen: false)), at: '/rewards');
      expect(find.text(terms), findsOneWidget);
      expect(find.text('Points are not open to new members.'), findsNothing);
      // An older API does not say.
      await tester.pumpWidget(const SizedBox());
      await open(tester, withPoints(FakeApi.points(isOpen: null)), at: '/account');
      expect(find.text('Join'), findsOneWidget);
    });

    testWidgets('list their activity for those who left, above the way to join again', (tester) async {
      await open(tester, withPoints(FakeApi.points(available: 2000, value: 20))..activity.add(FakeApi.entry(1)), at: '/rewards');
      double top(String text) => tester.getTopLeft(find.text(text)).dy;
      expect(find.text('+500 points'), findsOneWidget);
      expect([top('Available'), top('Activity'), top('+500 points'), top('Terms'), top('Join')], [...[top('Available'), top('Activity'), top('+500 points'), top('Terms'), top('Join')]..sort()]);
    });

    testWidgets('keep the tick as it was while joining', (tester) async {
      final api = withPoints();
      await open(tester, api, at: '/rewards');
      await tick(tester, accept);
      final wait = api.waits[join] = Completer<void>();
      await press(tester, 'Join');
      await tick(tester, accept);
      expect(isTicked(tester), isTrue);
      wait.complete();
      await tester.pumpAndSettle();
      expect(find.text('Available'), findsOneWidget);
    });

    testWidgets('take the question about leaving with them when their page goes', (tester) async {
      final api = withPoints(member);
      await open(tester, api, at: '/account');
      await tester.ensureVisible(find.text('Points'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Points'));
      await tester.pumpAndSettle();
      await press(tester, 'Leave');
      expect(find.byType(AlertDialog), findsOneWidget);
      await browseTo(tester, '/account');
      expect(find.text('Two-step sign-in'), findsOneWidget);
      expect(find.byType(AlertDialog), findsNothing);
      expect(count(api, leave), 0);

      // Every question goes with its page, not only this one.
      await press(tester, 'Close account');
      expect(find.byType(AlertDialog), findsOneWidget);
      await browseTo(tester, '/trips');
      expect(find.byType(AlertDialog), findsNothing);
      await browseTo(tester, '/rewards');
      await press(tester, 'Leave');
      api.isSignedIn = false;
      await comeBack(tester);
      expect(find.text('Forgot your password?'), findsOneWidget);
      expect(find.byType(AlertDialog), findsNothing);
      expect(count(api, leave), 0);
      expect(tester.takeException(), isNull);
    });

    testWidgets('are read again before somebody is asked about leaving, and after', (tester) async {
      final api = withPoints(FakeApi.points(isMember: true, available: 2000, pending: 500, reserved: 300, value: 20));
      await open(tester, api, at: '/rewards');
      final dialog = find.byType(AlertDialog);
      Finder inDialog(String text) => find.descendant(of: dialog, matching: find.text(text));
      api.refusals[read] = (500, {'code': 'request_failed'});
      await press(tester, 'Leave');
      expect(dialog, findsNothing);
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);

      api.rewards = FakeApi.points(isMember: true, available: 2500, pending: 600, reserved: 400, value: 25);
      await press(tester, 'Leave');
      for (final text in ['2,500 points', '600 points', 'Reserved', '400 points']) {
        expect(inDialog(text), findsOneWidget, reason: text);
      }
      final wait = api.waits[leave] = Completer<void>();
      await tester.tap(inDialog('Leave'));
      await tester.pumpAndSettle();
      api.rewards = FakeApi.points(isMember: true, available: 3100, value: 31);
      wait.complete();
      await tester.pumpAndSettle();
      expect(find.text('3,100 points'), findsOneWidget);
      expect(find.text('Leave'), findsNothing);
    });

    group('when the account is closed', () {
      const close = 'POST v1/me/close';
      const detail = "You will be signed out and won't be able to use this account again.";
      final dialog = find.byType(AlertDialog);
      Finder inDialog(String text) => find.descendant(of: dialog, matching: find.text(text));
      Future<void> isSure(WidgetTester tester) async {
        await tester.tap(inDialog('Close account'));
        await tester.pumpAndSettle();
      }

      const lose = 'Lose points';
      Future<void> agree(WidgetTester tester) async {
        await tester.tap(inDialog(lose));
        await tester.pumpAndSettle();
      }
      Map<String, Object?> pointsNow({int available = 0, int pending = 0, int reserved = 0, num? value = 0}) =>
          FakeApi.points(isMember: true, available: available, pending: pending, reserved: reserved, value: value);

      testWidgets('are only lost after a second question that names them', (tester) async {
        final api = withPoints(pointsNow(available: 700, pending: 100, reserved: 7));
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        expect(inDialog('Close your account?'), findsOneWidget);
        expect(inDialog(detail), findsOneWidget);
        expect(find.descendant(of: dialog, matching: find.textContaining('oints')), findsNothing);
        await isSure(tester);
        expect(api.sent[close], isEmpty);
        expect(api.isClosed, isFalse);
        expect(inDialog('You will lose 807 points (AUD 8.07)'), findsOneWidget);
        expect(tester.widget<OutlinedButton>(find.ancestor(of: inDialog(lose), matching: find.byType(OutlinedButton))).style!.foregroundColor!.resolve({}), Brand.error);

        await tester.tap(inDialog('Cancel'));
        await tester.pumpAndSettle();
        expect(dialog, findsNothing);
        expect(count(api, close), 1);
        expect(api.isClosed, isFalse);
        expect(find.text('Two-step sign-in'), findsOneWidget);

        await press(tester, 'Close account');
        await isSure(tester);
        await agree(tester);
        expect(api.sent[close], {'pointsLost': 807});
        expect(api.isClosed, isTrue);
        expect(find.text('Forgot your password?'), findsOneWidget);
      });

      testWidgets('keep it open while they are held for a booking', (tester) async {
        final api = withPoints(pointsNow(reserved: 500))..refusals[close] = (409, {'code': 'points_in_use'});
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        await isSure(tester);
        expect(find.text("This account can't be closed while points are held for a booking.").hitTestable(), findsOneWidget);
        expect(dialog, findsNothing);
        expect(find.text('Two-step sign-in'), findsOneWidget);
      });

      testWidgets('are named without a value when none is published', (tester) async {
        final api = withPoints(pointsNow(available: 1, value: null));
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        await isSure(tester);
        expect(inDialog('You will lose 1 point'), findsOneWidget);
      });

      testWidgets('are asked about again when their number changed', (tester) async {
        final api = withPoints(pointsNow(available: 807));
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        await isSure(tester);
        api.rewards = pointsNow(available: 807, pending: 500);
        await agree(tester);
        expect(api.sent[close], {'pointsLost': 807});
        expect(api.isClosed, isFalse);
        expect(inDialog('You will lose 1,307 points (AUD 13.07)'), findsOneWidget);
        expect(inDialog('You will lose 807 points (AUD 8.07)'), findsNothing);
        await agree(tester);
        expect(api.sent[close], {'pointsLost': 1307});
        expect(api.isClosed, isTrue);
      });

      testWidgets('need no second question when there are none', (tester) async {
        for (final rewards in [pointsNow(), pointsNow(available: -5), FakeApi.points()]) {
          final api = withPoints(rewards);
          await open(tester, api, at: '/account');
          await press(tester, 'Close account');
          await isSure(tester);
          expect(dialog, findsNothing, reason: '$rewards');
          expect(api.isClosed, isTrue, reason: '$rewards');
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('are named also while they are switched off', (tester) async {
        final api = withPoints(pointsNow(available: 807))..rewardsEnabled = false;
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        await isSure(tester);
        expect(inDialog('You will lose 807 points (AUD 8.07)'), findsOneWidget);
        await agree(tester);
        expect(api.isClosed, isTrue);
        expect(count(api, read), 0);
      });

      testWidgets('are not the next person\'s, and their account stays open', (tester) async {
        for (final (isEnabled, isSecond) in [(true, false), (true, true), (false, false), (false, true)]) {
          final reason = '$isEnabled $isSecond';
          final api = withPoints(pointsNow(available: 807))..rewardsEnabled = isEnabled;
          await open(tester, api, at: '/account');
          await press(tester, 'Close account');
          if (isSecond) await isSure(tester);
          // They have as many points, so the API would take the number for theirs.
          api.customerId = 'c2';
          await (isSecond ? agree(tester) : isSure(tester));
          expect(count(api, close), isSecond ? 1 : 0, reason: reason);
          expect(api.isClosed, isFalse, reason: reason);
          expect(dialog, findsNothing, reason: reason);
          expect(find.byType(TripsPage), findsOneWidget, reason: reason);
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('are lost once when the answer to it does not arrive', (tester) async {
        final api = withPoints(pointsNow(available: 807));
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        await isSure(tester);
        api.lost.add(close);
        await agree(tester);
        expect(api.isClosed, isTrue);
        expect(find.textContaining("We can't reach"), findsOneWidget);
        // Trying again finds that it is closed.
        await press(tester, 'Close account');
        await isSure(tester);
        expect(count(api, close), 2);
        expect(find.text('This account is closed.'), findsOneWidget);
        expect(tester.takeException(), isNull);
      });

      testWidgets('take their question with them when the page goes', (tester) async {
        final api = withPoints(pointsNow(available: 807));
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        await isSure(tester);
        await browseTo(tester, '/trips');
        expect(dialog, findsNothing);
        expect(api.isClosed, isFalse);
        expect(count(api, close), 1);
      });

      testWidgets('are named in every language, on a small phone', (tester) async {
        for (final language in Language.values) {
          final api = FakeApi(isSignedIn: true, locale: language.code)..rewards = pointsNow(available: 1234567);
          await open(tester, api, at: '/account', language: language, size: const Size(320, 640));
          final texts = lookupTexts(language.locale);
          await press(tester, texts.closeAccount);
          await tester.tap(inDialog(texts.closeAccount));
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull, reason: language.label);
          expect(find.descendant(of: dialog, matching: find.textContaining(RegExp(r'1[.,]234[.,]567.*AUD 12[.,]345[.,]67'))), findsOneWidget, reason: language.label);
          await tester.ensureVisible(inDialog(texts.losePointsAction));
          await tester.tap(inDialog(texts.losePointsAction));
          await tester.pumpAndSettle();
          expect(api.isClosed, isTrue, reason: language.label);
          await tester.pumpWidget(const SizedBox());
        }
      });

      testWidgets('are named in full with large text, in every language', (tester) async {
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        for (final (size, scale) in [(const Size(320, 568), 2.0), (const Size(390, 844), 3.0)]) {
          for (final language in Language.values) {
            final reason = '${language.label} $scale';
            tester.platformDispatcher.textScaleFactorTestValue = scale;
            await open(tester, FakeApi(isSignedIn: true, locale: language.code)..rewards = pointsNow(available: 1234567), at: '/account', language: language, size: size);
            final texts = lookupTexts(language.locale);
            await press(tester, texts.closeAccount);
            await tester.ensureVisible(inDialog(texts.closeAccount));
            await tester.tap(inDialog(texts.closeAccount));
            await tester.pumpAndSettle();
            expect(tester.takeException(), isNull, reason: reason);

            final number = find.descendant(of: dialog, matching: find.textContaining(RegExp(r'1[.,]234[.,]567')));
            final written = tester.renderObject<RenderParagraph>(find.descendant(of: number, matching: find.byType(RichText)));
            expect(written.size.height, written.getMaxIntrinsicHeight(written.size.width), reason: reason);
            expect(written.didExceedMaxLines, isFalse, reason: reason);
            // Each end of it can be brought between the edges of what scrolls.
            final view = find.descendant(of: dialog, matching: find.byType(Scrollable));
            final seen = tester.getRect(view);
            expect(seen.height, greaterThan(40 * scale), reason: reason);
            final position = tester.state<ScrollableState>(view).position;
            final box = tester.getRect(number);
            for (final far in [box.top - seen.top, box.bottom - seen.bottom]) {
              position.jumpTo(far.clamp(0, position.maxScrollExtent));
              await tester.pump();
              final now = tester.getRect(number);
              expect(far == box.top - seen.top ? now.top >= seen.top - 0.1 && now.top < seen.bottom : now.bottom <= seen.bottom + 0.1 && now.bottom > seen.top, isTrue, reason: '$reason $now $seen');
            }
            position.jumpTo(position.maxScrollExtent);
            await tester.pump();
            expect(inDialog(texts.losePointsAction).hitTestable(), findsOneWidget, reason: reason);
            await tester.pumpWidget(const SizedBox());
          }
        }
      });

      testWidgets('are asked about in questions that fit the smallest phone with the largest text', (tester) async {
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        for (final language in Language.values) {
          tester.platformDispatcher.textScaleFactorTestValue = 3;
          final texts = lookupTexts(language.locale);
          for (final (path, button, words) in [('/account', texts.closeAccount, texts.closeAccountDetail), ('/rewards', texts.leavePoints, texts.pointsKept)]) {
            final reason = '${language.label} $path';
            final api = FakeApi(isSignedIn: true, locale: language.code)
              ..rewardsEnabled = true
              ..rewards = pointsNow(available: 1234567, pending: 500);
            await open(tester, api, at: path, language: language, size: const Size(320, 568));
            await press(tester, button);
            expect(tester.takeException(), isNull, reason: reason);
            expect(tester.getSize(find.descendant(of: dialog, matching: find.byType(Scrollable))).height, greaterThan(400), reason: '$reason: room for the question');
            final written = tester.renderObject<RenderParagraph>(find.descendant(of: inDialog(words), matching: find.byType(RichText)));
            expect(written.size.height, written.getMaxIntrinsicHeight(written.size.width), reason: reason);
            final view = find.descendant(of: dialog, matching: find.byType(Scrollable));
            expect(view, findsOneWidget, reason: reason);
            final position = tester.state<ScrollableState>(view).position;
            position.jumpTo(position.maxScrollExtent);
            await tester.pump();
            expect(inDialog(button).hitTestable(), findsOneWidget, reason: reason);
            await tester.pumpWidget(const SizedBox());
          }
        }
      });

      testWidgets('leave it open when nobody can tell whose it is', (tester) async {
        final api = withPoints(member);
        await open(tester, api, at: '/account');
        await press(tester, 'Close account');
        api.lost.add('GET v1/me');
        await isSure(tester);
        expect(count(api, close), 0);
        expect(find.textContaining("We can't reach"), findsOneWidget);
      });
    });

    testWidgets('are kept on screen when they cannot be read after leaving', (tester) async {
      final api = withPoints(FakeApi.points(isMember: true, available: 2000, pending: 500, reserved: 300, value: 20));
      await open(tester, api, at: '/rewards');
      await press(tester, 'Leave');
      api.refusals[read] = (500, {'code': 'request_failed'});
      await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.text('Leave')));
      await tester.pumpAndSettle();
      expect(api.refusals, isEmpty);
      for (final text in ['2,000 points', 'AUD 20.00', '500 points', '300 points', terms, 'Join']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(find.text('Something went wrong. Try again.'), findsNothing);
    });

    testWidgets('move the focus on when the button that had it is gone', (tester) async {
      final semantics = tester.ensureSemantics();
      List<String> focused() => [for (final node in find.semantics.byFlag(SemanticsFlag.isFocused).evaluate()) node.getSemanticsData().label];
      final api = withPoints()..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id, points: 1000 + id)]);
      await open(tester, api, at: '/rewards');
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(focused(), ['RTGT travel points']);
      await press(tester, 'Load more');
      expect(focused(), [allOf(contains('Pending'), contains('+1,005 points'))]);
      await press(tester, 'Leave');
      await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.text('Leave')));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(focused(), ['RTGT travel points']);
      expect(find.text('You left RTGT travel points'), findsOneWidget);
      expect([for (final node in find.semantics.byFlag(SemanticsFlag.isLiveRegion).evaluate()) node.getSemanticsData().label], contains('You left RTGT travel points'));

      await tester.pumpWidget(const SizedBox());
      await open(tester, withPoints()..isRunning = false, at: '/rewards');
      await tick(tester, accept);
      await press(tester, 'Join');
      expect(focused(), ['RTGT travel points'], reason: 'refused');
      semantics.dispose();
    });

    testWidgets('show days as they are where the customer is', (tester) async {
      // Half an hour from midnight here, on the side where the day is another one in UTC.
      final isAhead = DateTime(2027, 3, 10).timeZoneOffset > Duration.zero;
      final moment = DateTime(2027, 3, 10, isAhead ? 0 : 23, isAhead ? 5 : 55).toUtc().toIso8601String();
      await open(tester, withPoints(FakeApi.points(isMember: true, joinedAt: moment))..activity.add(FakeApi.entry(1, at: moment)), at: '/rewards');
      expect(find.text('Wed 10 Mar 2027'), findsOneWidget);
      expect(find.text('Member since Wed 10 Mar 2027'), findsOneWidget);
    });

    testWidgets('are there after signing in when they were asked for first', (tester) async {
      await open(tester, withPoints(member)..isSignedIn = false, at: '/rewards');
      expect(find.text('Forgot your password?'), findsOneWidget);
      await signIn(tester);
      expect(find.text('12,000 points'), findsOneWidget);
    });

    testWidgets('list each entry once when more arrive between two pages', (tester) async {
      final api = withPoints(member)..activity.addAll([for (var id = 30; id > 0; id--) FakeApi.entry(id, points: 1000 + id)]);
      await open(tester, api, at: '/rewards');
      api.activity.insertAll(0, [for (var id = 33; id > 30; id--) FakeApi.entry(id, points: 1000 + id)]);
      await press(tester, 'Load more');
      for (var id = 30; id > 0; id--) {
        expect(find.text('+${1000 + id} points'.replaceFirst('+1', '+1,')), findsOneWidget, reason: '$id');
      }
    });

    testWidgets('read as people say them', (tester) async {
      for (final (locale, points, text) in [
        ('ar', 2, 'نقطتان'), ('ar', -2, '−نقطتان'), ('ar', 1, 'نقطة واحدة'), ('ar', -3, '\u2066−3\u2069 نقاط'),
        ('es', 2000000, '2.000.000 de puntos'), ('es', 2000001, '2.000.001 puntos'), ('it', 1000000, '1.000.000 di punti'), ('pt-BR', 1000000, '1.000.000 de pontos'),
      ]) {
        await open(tester, withPoints(FakeApi.points(isMember: true, available: points))..locale = locale, at: '/rewards');
        expect(find.text(text), findsOneWidget, reason: '$locale $points');
        await tester.pumpWidget(const SizedBox());
      }
      for (final (locale, words) in [
        ('de', ['Verfügbar geworden', 'Abgezogen', 'Programm verlassen']), ('es', ['Pasaron a disponibles']), ('it', ['Diventati disponibili']),
        ('pt-BR', ['Ficaram disponíveis', 'Condições']), ('ar', ['مخصومة']),
      ]) {
        final api = withPoints(FakeApi.points(isMember: true))..locale = locale..activity.addAll([FakeApi.entry(2, kind: 'Reversed', points: -5), FakeApi.entry(1, kind: 'Available')]);
        await open(tester, api, at: '/rewards');
        for (final word in words) {
          expect(find.text(word), findsOneWidget, reason: '$locale $word');
        }
        await tester.pumpWidget(const SizedBox());
      }
      for (final (locale, text) in [
        ('de', 'Punkte sind nicht für neue Mitglieder offen.'), ('vi', 'Chương trình điểm không nhận thành viên mới.'), ('zh-Hans', '积分计划不接受新会员。'),
      ]) {
        await open(tester, withPoints(FakeApi.points(terms: null))..locale = locale, at: '/rewards');
        expect(find.text(text), findsOneWidget, reason: locale);
        await tester.pumpWidget(const SizedBox());
      }
    });
  });

  group('payouts', () {
    const list = 'GET v1/me/rewards/payouts';
    const cancel = 'POST v1/me/rewards/payouts/p1/cancel';
    const ask = 'Get paid out';
    final dialog = find.byType(AlertDialog);
    Finder inDialog(String text) => find.descendant(of: dialog, matching: find.text(text));
    int count(FakeApi api, String call) => api.calls.where((made) => made == call).length;
    FakeApi withPayouts({List<Map<String, Object?>> payouts = const [], Map<String, Object?>? rewards}) => FakeApi(isSignedIn: true)
      ..rewardsEnabled = true
      ..rewards = rewards ?? FakeApi.points(isMember: true, available: 12000, value: 120)
      ..channels = [FakeApi.channel()]
      ..payouts.addAll(payouts);
    Future<void> show(WidgetTester tester, FakeApi api, {String at = '/rewards', Size size = phone, Language language = Language.english}) async {
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: at, size: size, language: language);
    }

    testWidgets('are offered while a channel is open and none is under way', (tester) async {
      for (final (reason, api, isOffered) in [
        ('a member', withPayouts(), true),
        ('left with points', withPayouts(rewards: FakeApi.points(available: 9000, value: 90)), true),
        ('never joined', withPayouts(rewards: FakeApi.points()), false),
        ('no channel', withPayouts()..channels = [], false),
        ('switched off', withPayouts()..payoutsEnabled = false, false),
        for (final status in ['Requested', 'Approved', 'Paying']) (status, withPayouts(payouts: [FakeApi.payout(status: status)]), false),
        for (final status in ['Paid', 'Cancelled', 'Rejected', 'Failed']) (status, withPayouts(payouts: [FakeApi.payout(status: status)]), true),
      ]) {
        await show(tester, api);
        expect(find.text('RTGT travel points'), findsOneWidget, reason: reason);
        expect(find.text(ask), isOffered ? findsOneWidget : findsNothing, reason: reason);
      }
    });

    testWidgets('are offered on the account page too, beside the way to the points', (tester) async {
      for (final (reason, api, isOffered) in [
        ('a member', withPayouts(), true),
        ('left with points', withPayouts(rewards: FakeApi.points(available: 9000, value: 90)), true),
        ('never joined', withPayouts(rewards: FakeApi.points()), false),
        ('no channel', withPayouts()..channels = [], false),
        ('switched off', withPayouts()..payoutsEnabled = false, false),
        ('one under way', withPayouts(payouts: [FakeApi.payout()]), false),
        ('one has ended', withPayouts(payouts: [FakeApi.payout(status: 'Paid')]), true),
        ('cannot be read', withPayouts()..refusals[list] = (500, {'code': 'request_failed'}), false),
      ]) {
        await show(tester, api, at: '/account');
        expect(find.text('Points'), findsOneWidget, reason: reason);
        expect(find.text(ask), isOffered ? findsOneWidget : findsNothing, reason: reason);
        expect(find.text('Something went wrong. Try again.'), findsNothing, reason: reason);
      }
      await show(tester, withPayouts(), at: '/account');
      await press(tester, ask);
      expect(find.byType(PayoutPage), findsOneWidget);
      await show(tester, withPayouts(), at: '/account');
      await tester.ensureVisible(find.text('Points'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Points'));
      await tester.pumpAndSettle();
      expect(find.text('RTGT travel points'), findsOneWidget);
    });

    testWidgets('have a button of their own for screen readers on the account page', (tester) async {
      final semantics = tester.ensureSemantics();
      await show(tester, withPayouts(), at: '/account');
      final points = tester.getSemantics(find.text('12,000 points'));
      final payout = tester.getSemantics(find.text(ask));
      expect(points.label, allOf(contains('Points'), contains('12,000 points'), isNot(contains(ask))));
      for (final node in [points, payout]) {
        expect(node.getSemanticsData().flagsCollection.isButton, isTrue, reason: node.label);
        expect(node.getSemanticsData().hasAction(SemanticsAction.tap), isTrue, reason: node.label);
      }
      expect(payout.label, ask);
      semantics.dispose();
    });

    testWidgets('are listed with the one under way first, also when they are off or the customer has left', (tester) async {
      for (final (status, label) in [
        ('Requested', 'Requested'), ('Approved', 'Approved'), ('Paying', 'Being paid'), ('Paid', 'Paid'), ('Cancelled', 'Cancelled'), ('Rejected', 'Not approved'), ('Failed', 'Not paid'),
      ]) {
        await show(tester, withPayouts(rewards: FakeApi.points(), payouts: [
          FakeApi.payout(id: 'p3', status: 'Cancelled', amount: 10), FakeApi.payout(id: 'p2', status: status, amount: 1234.5), FakeApi.payout(id: 'p1', status: 'Paid', amount: 20),
        ])..payoutsEnabled = false);
        expect(find.text('Payouts'), findsOneWidget, reason: status);
        expect(find.widgetWithText(Tag, label), findsAtLeast(1), reason: status);
        for (final text in ['AUD 1,234.50', 'AUD 10.00', 'AUD 20.00']) {
          expect(find.text(text), findsOneWidget, reason: '$status $text');
        }
        expect(find.text('S••• T•••'), findsNWidgets(3));
        expect(find.text('s•••@example.com'), findsNWidgets(3));
        expect(find.text(DateFormat('EEE d MMM y', 'en_AU').format(DateTime.utc(2027, 1, 2, 3, 4).toLocal())), findsNWidgets(3));
        double top(String text) => tester.getTopLeft(find.text(text)).dy;
        final isOpen = const {'Requested', 'Approved', 'Paying'}.contains(status);
        expect(top('AUD 1,234.50') < top('AUD 10.00'), isOpen, reason: status);
        expect(top('AUD 10.00'), lessThan(top('AUD 20.00')));
        expect(find.text('Cancel payout'), status == 'Requested' ? findsOneWidget : findsNothing, reason: status);
      }
    });

    testWidgets('name what is left of a recipient that was erased in the customer\'s language', (tester) async {
      for (final (kind, german) in [('Email', 'E-Mail'), ('Tag', 'Nutzername'), ('Mobile number', 'Handynummer')]) {
        await show(tester, withPayouts(payouts: [FakeApi.payout(status: 'Paid', name: '•••', account: kind)])..locale = 'de');
        expect(find.text(german), findsOneWidget, reason: kind);
      }
      await show(tester, withPayouts(payouts: [FakeApi.payout(status: 'Paid', name: '•••', account: 'Tag')])..locale = 'zh-Hans');
      expect(find.text('用户名'), findsOneWidget);
    });

    testWidgets('have their own words in the activity', (tester) async {
      await show(tester, withPayouts()..activity.addAll([
        FakeApi.entry(3, kind: 'Redeemed', points: 0), FakeApi.entry(2, kind: 'Released', points: 7000), FakeApi.entry(1, kind: 'Reserved', points: -6000),
      ]));
      for (final (kind, points) in [('Given back', '+7,000 points'), ('Held for a payout', '−6,000 points')]) {
        expect(find.ancestor(of: find.text(points), matching: find.widgetWithText(AmountRow, kind)), findsOneWidget, reason: kind);
      }
      expect(find.text('Paid out'), findsOneWidget);
      expect(find.text('0 points'), findsOneWidget, reason: 'only the pending ones');
    });

    testWidgets('leave the points alone when they cannot be read', (tester) async {
      await show(tester, withPayouts(payouts: [FakeApi.payout()])..refusals[list] = (500, {'code': 'request_failed'}));
      expect(find.text('12,000 points'), findsOneWidget);
      expect(find.text(ask), findsNothing);
      await press(tester, 'Try again');
      expect(find.text('AUD 58.50'), findsOneWidget);
    });

    testWidgets('are cancelled once, after a question, and the points are back', (tester) async {
      final api = withPayouts(rewards: FakeApi.points(isMember: true, available: 6000, reserved: 6000, value: 60), payouts: [FakeApi.payout()]);
      await show(tester, api);
      Future<void> twice(Finder button) async {
        await tester.ensureVisible(button);
        await tester.pumpAndSettle();
        await tester.tap(button);
        await tester.tap(button, warnIfMissed: false);
        await tester.pumpAndSettle();
      }

      await twice(find.text('Cancel payout'));
      expect(dialog, findsOneWidget);
      expect(inDialog('Cancel this payout?'), findsOneWidget);
      expect(inDialog('AUD 58.50'), findsOneWidget);
      await tester.tap(inDialog('Keep payout'));
      await tester.pumpAndSettle();
      expect(count(api, cancel), 0);

      // It was done, but the answer got lost. Asking again gets the same.
      api.lost.add(cancel);
      await press(tester, 'Cancel payout');
      await twice(inDialog('Cancel payout'));
      expect(count(api, cancel), 1);
      expect(find.textContaining("We can't reach"), findsOneWidget);
      await press(tester, 'Cancel payout');
      await tester.tap(inDialog('Cancel payout'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(count(api, cancel), 2);
      expect(find.text('Payout cancelled'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Cancelled'), findsOneWidget);
      expect(find.text('12,000 points'), findsOneWidget);
      expect(find.text('Reserved'), findsNothing);
      expect(find.text('Cancel payout'), findsNothing);
      expect(find.text(ask), findsOneWidget);
    });

    testWidgets('show how they stand when they can no longer be cancelled', (tester) async {
      final api = withPayouts(payouts: [FakeApi.payout()]);
      await show(tester, api);
      api.payouts[0] = FakeApi.payout(status: 'Approved');
      await press(tester, 'Cancel payout');
      await tester.tap(inDialog('Cancel payout'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('This payout can no longer be cancelled.'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Approved'), findsOneWidget);
      expect(find.text('Cancel payout'), findsNothing);
    });

    testWidgets('are not cancelled for somebody else', (tester) async {
      for (final isBefore in [true, false]) {
        final api = withPayouts(payouts: [FakeApi.payout()]);
        await show(tester, api);
        if (isBefore) api.customerId = 'c2';
        await press(tester, 'Cancel payout');
        expect(dialog, isBefore ? findsNothing : findsOneWidget);
        if (!isBefore) {
          api.customerId = 'c2';
          await tester.tap(inDialog('Cancel payout'));
          await tester.pumpAndSettle();
        }
        expect(count(api, cancel), 0);
        expect(find.byType(TripsPage), findsOneWidget);
      }
    });

    testWidgets('keep an account open while one is being paid', (tester) async {
      final api = withPayouts(payouts: [FakeApi.payout(status: 'Paying')])..refusals['POST v1/me/close'] = (409, {'code': 'payout_being_paid'});
      await show(tester, api, at: '/account');
      await press(tester, 'Close account');
      await tester.tap(inDialog('Close account'));
      await tester.pumpAndSettle();
      expect(find.text('This account can\'t be closed while a payout is being paid.'), findsOneWidget);
      expect(find.text('Two-step sign-in'), findsOneWidget);
    });

    const sendCode = 'POST v1/me/rewards/payouts/code';
    const request = 'POST v1/me/rewards/payouts';
    const accept = 'I accept these terms';
    const me = 'GET v1/me';
    const offline = "We can't reach Ready To Go Travel. Check your connection and try again.";
    final channels = [FakeApi.channel(), FakeApi.channel('Wise', 1000, 0), FakeApi.channel('Revolut', 200, 2.25)];
    String typed(WidgetTester tester, String label) => tester.widget<TextField>(field(label)).controller!.text;
    Future<void> choose(WidgetTester tester, String channel) async {
      final box = find.byType(DropdownButtonFormField<String>);
      await tester.ensureVisible(box);
      await tester.pumpAndSettle();
      await tester.tap(box);
      await tester.pumpAndSettle();
      await tester.tap(find.text(channel).last);
      await tester.pumpAndSettle();
    }

    Future<void> fill(WidgetTester tester, {String points = '6000', String name = 'Sam Taylor', String label = 'PayPal email', String account = 'sam@example.com'}) =>
        type(tester, {'Points': points, "Recipient's name": name, label: account});
    Future<void> toReview(WidgetTester tester, FakeApi api) async {
      await show(tester, api, at: '/rewards/payout');
      await fill(tester);
      await press(tester, 'Continue');
      expect(find.text('Check your payout'), findsOneWidget);
    }

    Future<void> toCode(WidgetTester tester, FakeApi api) async {
      await toReview(tester, api);
      await tick(tester, accept);
      await press(tester, 'Send code');
      expect(find.text('Check your email'), findsOneWidget);
    }

    const details = {'customerId': 'c1', 'channel': 'PayPal', 'points': 6000, 'termsVersion': 1, 'recipient': {'name': 'Sam Taylor', 'account': 'sam@example.com'}};

    testWidgets('are asked for in four steps, with exactly what was reviewed', (tester) async {
      final api = withPayouts();
      await show(tester, api);
      await press(tester, ask);
      for (final text in ['Available', '12,000 points', 'Smallest payout', '5,000 points', 'Fee', 'AUD 1.50']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      await press(tester, 'All');
      expect(typed(tester, 'Points'), '12000');
      await fill(tester, name: '  Sam   Taylor ', account: ' sam@example.com ');
      final memory = [for (final box in tester.widgetList<TextField>(find.byType(TextField))) box.controller!];
      await press(tester, 'Continue');
      expect(count(api, sendCode), 0);
      for (final text in ['6,000 points', 'AUD 60.00', 'AUD 1.50', 'AUD 58.50', 'PayPal', 'Sam Taylor', 'sam@example.com', 'Terms', 'Version 1', 'Points are yours.\n\nThey have no cash value.']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      expect(isTicked(tester), isFalse);
      expect(isEnabled(tester, 'Send code'), isFalse);
      await tick(tester, accept);
      await press(tester, 'Send code');
      expect(api.sent[sendCode], details);
      for (final text in ['6,000 points', 'AUD 60.00', 'AUD 1.50', 'AUD 58.50', 'PayPal', 'Sam Taylor', 'sam@example.com']) {
        expect(find.text(text), findsOneWidget, reason: text);
      }
      await type(tester, {'Code': '1234 5678'});
      await press(tester, 'Confirm payout');
      expect(api.sent[request], {...details, 'code': FakeApi.code});
      expect(find.widgetWithText(Tag, 'Requested'), findsOneWidget);
      expect(find.text('AUD 58.50'), findsOneWidget);
      // Only the masked recipient is left.
      expect([for (final box in memory) box.text], ['', '', '']);
      expect(find.text('Sam Taylor'), findsNothing);
      expect(find.text('sam@example.com'), findsNothing);
      expect(find.byType(TextField), findsNothing);
      await press(tester, 'Points');
      expect(find.text('RTGT travel points'), findsOneWidget);
      expect(find.text(ask), findsNothing);
      expect(find.text('Cancel payout'), findsOneWidget);
    });

    testWidgets('show and send the recipient as the API will read it', (tester) async {
      for (final (channel, label, entered, read) in [
        ('PayPal', 'PayPal email', ' Sam@Example.com ', 'Sam@Example.com'), ('Wise', 'Wise email or Wisetag', 'sam@example.com', 'sam@example.com'),
        ('Wise', 'Wise email or Wisetag', ' @SamT ', '@samt'), ('Revolut', 'Revtag or mobile number', '@SamT', '@samt'),
        ('Revolut', 'Revtag or mobile number', ' +61 (4) 91-570.156 ', '+61491570156'), ('Revolut', 'Revtag or mobile number', '+٦١٤٩١٥٧٠١٥٦', '+61491570156'),
      ]) {
        final api = withPayouts()..channels = channels;
        await show(tester, api, at: '/rewards/payout');
        await choose(tester, channel);
        await fill(tester, points: '٦٠٠٠', label: label, account: entered);
        await press(tester, 'Continue');
        expect(find.text(read), findsOneWidget, reason: entered);
        expect(find.text(channel), findsOneWidget, reason: entered);
        await tick(tester, accept);
        await press(tester, 'Send code');
        await type(tester, {'Code': '١٢٣٤٥٦٧٨'});
        await press(tester, 'Confirm payout');
        for (final call in [sendCode, request]) {
          expect((api.sent[call]!['recipient'] as Map)['account'], read, reason: '$call $entered');
          expect(api.sent[call]!['points'], 6000);
        }
        expect(api.sent[request]!['code'], FakeApi.code);
      }
    });

    testWidgets('say at each box what is wrong, and go to the first', (tester) async {
      final api = withPayouts()..channels = channels;
      await show(tester, api, at: '/rewards/payout');
      bool hasFocus(String label) => tester.widget<TextField>(field(label)).focusNode!.hasFocus;
      Future<void> refuses(String label, String entered, String message) async {
        await type(tester, {label: entered});
        await press(tester, 'Continue');
        expect(find.descendant(of: find.widgetWithText(Labelled, label), matching: find.text(message)), findsOneWidget, reason: '$label $entered');
        expect(find.text('Check your payout'), findsNothing);
        expect(hasFocus(label), isTrue, reason: '$label $entered');
      }

      await press(tester, 'Continue');
      expect(find.text('Fill this in'), findsNWidgets(4));
      expect(find.descendant(of: find.byType(DropdownButtonFormField<String>), matching: find.byElementPredicate((element) => element == FocusManager.instance.primaryFocus!.context)), findsOneWidget);
      await choose(tester, 'Revolut');
      await fill(tester, label: 'Revtag or mobile number', account: '@samt');
      for (final entered in ['12.5', '6,000', '-6000', '1e4', 'all', '9' * 16]) {
        await refuses('Points', entered, 'Enter a whole number, in digits only');
      }
      await refuses('Points', '199', 'Enter at least 200 points');
      await refuses('Points', '12001', 'That is more than you have available');
      await refuses('Points', '225', 'Nothing is left after the fee');
      await type(tester, {'Points': '226'});
      for (final entered in ['Sam 2', 'sam@example.com', '-Sam', 'S' * 101]) {
        await refuses("Recipient's name", entered, 'Enter a name in letters only');
      }
      await type(tester, {"Recipient's name": "Zoë O'Neil-Đặng"});
      for (final entered in ['sam@example.com', '0491570156', '+61 (0)491 570 156', '+61 0491 570 156', '+1234', '@sa', '@123456', '@no9386011117947', '@${'a' * 17}', '@sam t']) {
        await refuses('Revtag or mobile number', entered, 'Enter a Revtag that starts with @, or a mobile number that starts with + and the country code');
      }
      await choose(tester, 'Wise');
      expect(typed(tester, 'Wise email or Wisetag'), isEmpty, reason: 'an account belongs to its channel');
      await type(tester, {'Points': '1000'});
      for (final entered in ['samt', '+61491570156', '@${'a' * 31}']) {
        await refuses('Wise email or Wisetag', entered, 'Enter an email address, or a Wisetag that starts with @');
      }
      await choose(tester, 'PayPal');
      await type(tester, {'Points': '5000'});
      for (final entered in ['@samt', 'sam.@example.com']) {
        await refuses('PayPal email', entered, 'Enter an email address');
      }
      expect(count(api, sendCode), 0);
      await type(tester, {'PayPal email': 'zoe@example.com'});
      await press(tester, 'Continue');
      expect(find.text("Zoë O'Neil-Đặng"), findsOneWidget);
      expect(find.text('AUD 48.50'), findsOneWidget);
    });

    testWidgets('cannot be asked for from their address while they are off or one is under way', (tester) async {
      for (final api in [withPayouts()..payoutsEnabled = false, withPayouts()..channels = [], withPayouts(rewards: FakeApi.points(terms: null, available: 9000))]) {
        await show(tester, api, at: '/rewards/payout');
        expect(find.text('Payouts are not available.'), findsOneWidget);
        expect(find.byType(TextField), findsNothing);
      }
      await show(tester, withPayouts(payouts: [FakeApi.payout(status: 'Approved')]), at: '/rewards/payout');
      expect(find.widgetWithText(Tag, 'Approved'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      await show(tester, withPayouts()..rewardsEnabled = false, at: '/rewards/payout');
      expect(find.text("We can't find that page"), findsOneWidget);
    });

    List<String> keysOf(FakeApi api) => [for (final (call, key) in api.keys) if (call == request) key];
    Future<void> confirmWith(WidgetTester tester, [String code = FakeApi.code]) async {
      await type(tester, {'Code': code});
      await press(tester, 'Confirm payout');
    }

    bool isAtBox(WidgetTester tester, String label, String message) =>
        tester.any(find.descendant(of: find.widgetWithText(Labelled, label), matching: find.text(message))) && tester.widget<TextField>(field(label)).focusNode!.hasFocus;

    testWidgets('are asked for once, however often the buttons are pressed', (tester) async {
      final api = withPayouts();
      await show(tester, api, at: '/rewards/payout');
      Future<void> twice(String label, String call) async {
        await tester.ensureVisible(find.text(label));
        await tester.pumpAndSettle();
        api.calls.clear();
        final wait = api.waits[call] = Completer<void>();
        await tester.tap(find.text(label));
        await tester.tap(find.text(label));
        await tester.pump();
        expect(isEnabled(tester, label), isFalse, reason: label);
        if (label != 'Continue') expect(isEnabled(tester, 'Back'), isFalse, reason: label);
        wait.complete();
        await tester.pumpAndSettle();
        expect(count(api, call), 1, reason: label);
      }

      await fill(tester);
      await twice('Continue', me);
      await tick(tester, accept);
      await twice('Send code', sendCode);
      await twice('Send a new code', sendCode);
      expect(find.text('We sent a new code.'), findsOneWidget);
      await tester.pump(const Duration(seconds: 5));
      await type(tester, {'Code': FakeApi.code});
      await twice('Confirm payout', request);
      expect(api.payouts, hasLength(1));
    });

    testWidgets('are asked for again with the same key when an answer is lost, and once in all', (tester) async {
      final api = withPayouts();
      await toReview(tester, api);
      await tick(tester, accept);
      api.lost.add(sendCode);
      await press(tester, 'Send code');
      expect(find.text(offline), findsOneWidget);
      expect(find.text('Check your payout'), findsOneWidget);
      await press(tester, 'Send code');
      api.lost.add(request);
      await confirmWith(tester);
      expect(find.text(offline), findsOneWidget);
      expect(typed(tester, 'Code'), FakeApi.code);
      expect(find.text('sam@example.com'), findsOneWidget);
      await press(tester, 'Confirm payout');
      expect(find.widgetWithText(Tag, 'Requested'), findsOneWidget);
      expect(api.payouts, hasLength(1));
      expect(keysOf(api), hasLength(2));
      expect(keysOf(api).toSet(), hasLength(1));
    });

    testWidgets('keep their key until a detail changes', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      Future<void> fails() async {
        api.refusals[request] = (500, {'code': 'request_failed'});
        await confirmWith(tester);
        expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      }

      Future<void> again([Map<String, String> changes = const {}]) async {
        await press(tester, 'Back');
        expect(find.text('Check your payout'), findsOneWidget);
        await press(tester, 'Back');
        await type(tester, changes);
        await press(tester, 'Continue');
        expect(isTicked(tester), isFalse);
        await tick(tester, accept);
        await press(tester, 'Send code');
        expect(typed(tester, 'Code'), isEmpty);
      }

      await fails();
      await again();
      await fails();
      await again({'PayPal email': 'sam@example.org'});
      await fails();
      await again({'Points': '6001'});
      await confirmWith(tester);
      final keys = keysOf(api);
      expect(keys[0], keys[1]);
      expect(keys.toSet(), hasLength(3));
      expect(api.payouts, hasLength(1));
      expect(api.sent[request]!['points'], 6001);
      expect((api.sent[request]!['recipient'] as Map)['account'], 'sam@example.org');
    });

    testWidgets('show the one that is under way when the answer to it was lost for good', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      api.lost.add(request);
      await confirmWith(tester);
      await press(tester, 'Send a new code');
      expect(find.text('A payout is still under way.'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Requested'), findsOneWidget);
      expect(find.text('Sam Taylor'), findsNothing);
      expect(find.byType(TextField), findsNothing);
      expect(api.payouts, hasLength(1));
    });

    testWidgets('go back to the review when nobody knows what a new code is for', (tester) async {
      // Another code may be on its way, for an amount that this page has not seen.
      for (final (fail, message) in <(void Function(FakeApi), String)>[
        ((api) => api.lost.add(sendCode), offline), ((api) => api.refusals[sendCode] = (503, {'code': 'payout_code_not_sent'}), 'The code could not be sent. Try again.'),
      ]) {
        final api = withPayouts();
        await toCode(tester, api);
        fail(api);
        await press(tester, 'Send a new code');
        expect(find.text(message), findsOneWidget);
        expect(find.text('Check your payout'), findsOneWidget);
        expect(find.byType(TextField), findsNothing);
        await press(tester, 'Send code');
        await confirmWith(tester);
        expect(api.payouts, hasLength(1));
      }
    });

    testWidgets('keep the code step when a code is refused, or none can be sent now', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      await confirmWith(tester, '12');
      expect(isAtBox(tester, 'Code', 'That code is wrong or has expired.'), isTrue);
      expect(count(api, request), 0);
      await confirmWith(tester, '11111111');
      expect(count(api, request), 1);
      expect(isAtBox(tester, 'Code', 'That code is wrong or has expired.'), isTrue);
      expect(find.text('sam@example.com'), findsOneWidget);
      api.expireCode();
      await confirmWith(tester);
      expect(isAtBox(tester, 'Code', 'That code no longer works. Send a new one.'), isTrue);
      api.refusals[sendCode] = (429, {'code': 'request_failed'});
      await press(tester, 'Send a new code');
      expect(find.text('No more codes can be sent right now.'), findsOneWidget);
      expect(find.text('Check your email'), findsOneWidget);
      await press(tester, 'Send a new code');
      expect(find.text('That code no longer works. Send a new one.'), findsNothing);
      await confirmWith(tester);
      expect(api.payouts, hasLength(1));
    });

    testWidgets('are reviewed again with the new figures when the amount or the terms change', (tester) async {
      for (final isCodeSent in [false, true]) {
        final api = withPayouts();
        await (isCodeSent ? toCode : toReview)(tester, api);
        if (!isCodeSent) await tick(tester, accept);
        api.rewards = FakeApi.points(isMember: true, available: 12000, value: 120, terms: 'New terms.', version: 2);
        isCodeSent ? await confirmWith(tester) : await press(tester, 'Send code');
        for (final text in ['Check your payout', 'The terms have changed', 'New terms.', 'Version 2']) {
          expect(find.text(text), findsOneWidget, reason: '$text $isCodeSent');
        }
        expect(isTicked(tester), isFalse);
        await tick(tester, accept);
        await press(tester, 'Send code');
        expect(api.sent[sendCode]!['termsVersion'], 2);
        expect(find.text('The terms have changed'), findsNothing);

        // The fee went up after the code was sent.
        api.channels = [FakeApi.channel('PayPal', 5000, 3)];
        await confirmWith(tester);
        for (final text in ['Check your payout', 'The amount has changed', 'AUD 3.00', 'AUD 57.00']) {
          expect(find.text(text), findsOneWidget, reason: text);
        }
        expect(find.text('AUD 58.50'), findsNothing);
        expect(api.payouts, isEmpty);

        // And again before it: the code is for an amount that was not reviewed.
        await tick(tester, accept);
        api.channels = [FakeApi.channel('PayPal', 5000, 4)];
        await press(tester, 'Send code');
        for (final text in ['Check your email', 'The amount has changed', 'AUD 4.00', 'AUD 56.00']) {
          expect(find.text(text), findsOneWidget, reason: text);
        }
        await confirmWith(tester);
        expect(find.widgetWithText(Tag, 'Requested'), findsOneWidget);
        expect(find.text('AUD 56.00'), findsOneWidget);
      }
    });

    testWidgets('go back to the box concerned when a detail is refused', (tester) async {
      for (final isCodeSent in [false, true]) {
        for (final (change, label, message) in <(void Function(FakeApi), String, String)>[
          ((api) => api.channels = [FakeApi.channel('PayPal', 7000)], 'Points', 'Enter at least 7,000 points'),
          ((api) => api.rewards = FakeApi.points(isMember: true, available: 5500), 'Points', 'That is more than you have available'),
          ((api) => api.channels = [FakeApi.channel('PayPal', 5000, 60)], 'Points', 'Nothing is left after the fee'),
          ((api) => api.refusals[isCodeSent ? request : sendCode] = (400, {'code': 'payout_points_invalid'}), 'Points', 'Enter a whole number, in digits only'),
          ((api) => api.refusals[isCodeSent ? request : sendCode] = (400, {'code': 'payout_recipient_invalid'}), 'PayPal email', "This recipient can't be used"),
        ]) {
          final api = withPayouts();
          await (isCodeSent ? toCode : toReview)(tester, api);
          if (!isCodeSent) await tick(tester, accept);
          change(api);
          isCodeSent ? await confirmWith(tester) : await press(tester, 'Send code');
          expect(isAtBox(tester, label, message), isTrue, reason: '$message $isCodeSent');
          expect(typed(tester, "Recipient's name"), 'Sam Taylor');
          expect(typed(tester, 'PayPal email'), 'sam@example.com');
          expect(api.payouts, isEmpty);
        }
      }
    });

    testWidgets('can go on with a detail that was refused once', (tester) async {
      final api = withPayouts();
      await toReview(tester, api);
      await tick(tester, accept);
      api.refusals[sendCode] = (400, {'code': 'payout_recipient_invalid'});
      await press(tester, 'Send code');
      await type(tester, {'PayPal email': 'sam@example.org'});
      await press(tester, 'Continue');
      expect(find.text('sam@example.org'), findsOneWidget);
      expect(find.text('Check your payout'), findsOneWidget);
    });

    testWidgets('need another channel when theirs has closed', (tester) async {
      final api = withPayouts()..channels = channels;
      await show(tester, api, at: '/rewards/payout');
      await choose(tester, 'Wise');
      await fill(tester, label: 'Wise email or Wisetag', account: '@samt');
      await press(tester, 'Continue');
      await tick(tester, accept);
      api.channels = [FakeApi.channel()];
      await press(tester, 'Send code');
      expect(find.text('This payout method is not available now'), findsOneWidget);
      expect(find.text('Smallest payout'), findsNothing, reason: 'nobody chose the one that is left');
      expect(typed(tester, 'PayPal email'), isEmpty);
      expect(typed(tester, "Recipient's name"), 'Sam Taylor');
      await choose(tester, 'PayPal');
      await type(tester, {'PayPal email': 'sam@example.com'});
      await press(tester, 'Continue');
      expect(find.text('This payout method is not available now'), findsNothing);
      expect(find.text('Check your payout'), findsOneWidget);
      await tick(tester, accept);
      api.payoutsEnabled = false;
      await press(tester, 'Send code');
      expect(find.text('Payouts are not available.'), findsOneWidget);
      expect(find.byType(SunButton), findsNothing);
    });

    testWidgets('say so when the new figures cannot be read, and ask again', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      api.channels = [FakeApi.channel('PayPal', 5000, 3)];
      api.refusals['GET v1/me/rewards'] = (500, {'code': 'request_failed'});
      await confirmWith(tester);
      expect(find.text('The amount has changed'), findsOneWidget);
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      await tick(tester, accept);
      await press(tester, 'Send code');
      expect(find.text('AUD 57.00'), findsOneWidget);
      expect(find.text('The amount has changed'), findsOneWidget);
    });

    testWidgets('go to nobody else, whichever step somebody else signs in at', (tester) async {
      const secrets = ['Sam Taylor', 'sam@example.com', '6,000 points', '12,000 points'];
      for (final how in ['before it is sent', 'while it is sent', 'on return']) {
        for (final (step, button, call) in [('details', 'Continue', me), ('review', 'Send code', sendCode), ('code', 'Send a new code', sendCode), ('code', 'Confirm payout', request)]) {
          final reason = '$how: $button';
          final api = withPayouts();
          await show(tester, api, at: '/rewards/payout');
          await fill(tester);
          if (step != 'details') {
            await press(tester, 'Continue');
            await tick(tester, accept);
          }
          if (step == 'code') {
            await press(tester, 'Send code');
            await type(tester, {'Code': FakeApi.code});
          }
          api.calls.clear();
          void becomesTheirs() => api
            ..customerId = 'c2'
            ..rewards = FakeApi.points(isMember: true, available: 7, value: .07);
          if (how == 'while it is sent') {
            if (button == 'Continue') continue;
            final wait = api.waits[call] = Completer<void>();
            await press(tester, button);
            expect(count(api, call), 1, reason: reason);
            becomesTheirs();
            wait.complete();
            await tester.pumpAndSettle();
          } else {
            becomesTheirs();
            how == 'on return' ? await comeBack(tester) : await press(tester, button);
            expect(count(api, call), call == me ? greaterThan(0) : 0, reason: reason);
          }
          expect(find.byType(TripsPage), findsOneWidget, reason: reason);
          expect(api.payouts, isEmpty, reason: reason);
          await browseTo(tester, '/rewards/payout');
          for (final secret in secrets) {
            expect(find.text(secret), findsNothing, reason: '$reason $secret');
          }
          expect(find.byType(TextField), findsNWidgets(3), reason: reason);
          for (final box in tester.widgetList<TextField>(find.byType(TextField))) {
            expect(box.controller!.text, isEmpty, reason: reason);
          }
          expect(tester.takeException(), isNull, reason: reason);
        }
      }
    });

    testWidgets('are gone when somebody else signs in here, however late an answer comes', (tester) async {
      for (final call in [null, sendCode, request]) {
        final api = withPayouts();
        await tester.pumpWidget(const SizedBox());
        final session = await open(tester, api, at: '/rewards/payout');
        await fill(tester);
        final wait = Completer<void>();
        if (call != null) {
          await press(tester, 'Continue');
          await tick(tester, accept);
          if (call == sendCode) api.waits[call] = wait;
          await press(tester, 'Send code');
          if (call == request) {
            api.waits[call] = wait;
            await confirmWith(tester);
          }
          expect(count(api, call), 1);
        }
        await session.signOut();
        await tester.pumpAndSettle();
        // Answered before that, and only now here.
        if (call != null) api.refusals[call] = (200, call == request ? FakeApi.payout() : {'fee': 1.5, 'amount': 58.5});
        wait.complete();
        await tester.pumpAndSettle();
        api
          ..customerId = 'c2'
          ..rewards = FakeApi.points(isMember: true, available: 7, value: .07);
        await signIn(tester);
        await browseTo(tester, '/rewards/payout');
        for (final gone in ['Sam Taylor', 'sam@example.com', '12,000 points', 'AUD 58.50']) {
          expect(find.text(gone), findsNothing, reason: '$call $gone');
        }
        expect([for (final box in ['Points', "Recipient's name", 'PayPal email']) typed(tester, box)], everyElement(isEmpty));
        expect(tester.takeException(), isNull, reason: '$call');
      }
    });

    testWidgets('are not begun with the figures of somebody else', (tester) async {
      final api = withPayouts();
      await show(tester, api);
      api.customerId = 'c2';
      await press(tester, ask);
      expect(find.byType(TripsPage), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
    });

    testWidgets('drop what was typed when somebody else has it, also when nobody can tell who', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      await type(tester, {'Code': FakeApi.code});
      final wait = api.waits[request] = Completer<void>();
      await press(tester, 'Confirm payout');
      api
        ..customerId = 'c2'
        ..lost.add(me);
      wait.complete();
      await tester.pumpAndSettle();
      expect(find.text(offline), findsOneWidget);
      for (final gone in ['Sam Taylor', 'sam@example.com', '6,000 points', '12,000 points']) {
        expect(find.text(gone), findsNothing, reason: gone);
      }
      expect(find.byType(TextField), findsNothing);
      await press(tester, 'Try again');
      expect(find.byType(TripsPage), findsOneWidget);
    });

    testWidgets('begin afresh when the API takes the same person for another', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      api.refusals[request] = (409, {'code': 'payout_other_customer'});
      await confirmWith(tester);
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      expect([for (final box in ['Points', "Recipient's name", 'PayPal email']) typed(tester, box)], everyElement(isEmpty));
    });

    testWidgets('are not sent when nobody can tell who is signed in', (tester) async {
      final api = withPayouts();
      await show(tester, api, at: '/rewards/payout');
      await fill(tester);
      Future<void> fails(String button, String call) async {
        api.calls.clear();
        api.lost.add(me);
        await press(tester, button);
        expect(find.text(offline), findsOneWidget, reason: button);
        if (call != me) expect(count(api, call), 0, reason: button);
      }

      await fails('Continue', me);
      await press(tester, 'Continue');
      await tick(tester, accept);
      await fails('Send code', sendCode);
      await press(tester, 'Send code');
      await fails('Send a new code', sendCode);
      expect(find.text('Check your email'), findsOneWidget, reason: 'the last code still works');
      await type(tester, {'Code': FakeApi.code});
      await fails('Confirm payout', request);
      await press(tester, 'Confirm payout');
      expect(api.payouts, hasLength(1));
    });

    testWidgets('can still be gone through by keyboard after three tries without a connection', (tester) async {
      final api = withPayouts();
      await show(tester, api, at: '/rewards/payout');
      await fill(tester);
      for (var time = 1; time <= 3; time++) {
        api.lost.add(me);
        await press(tester, 'Continue');
        expect(find.text(offline), findsOneWidget, reason: 'try $time');
      }
      final reached = <FocusNode>{};
      for (var time = 1; time <= 3; time++) {
        await tester.sendKeyEvent(LogicalKeyboardKey.tab);
        await tester.pumpAndSettle();
        reached.add(FocusManager.instance.primaryFocus!);
      }
      expect(reached, hasLength(3));
      expect(reached.whereType<FocusScopeNode>(), isEmpty);
    });

    testWidgets('keep what was typed for the same person, and drop it when they leave the page', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      await comeBack(tester);
      expect(find.text('Check your email'), findsOneWidget);
      expect(find.text('sam@example.com'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Check your payout'), findsOneWidget);
      await press(tester, 'Back');
      expect([for (final box in ['Points', "Recipient's name", 'PayPal email']) typed(tester, box)], ['6000', 'Sam Taylor', 'sam@example.com']);
      for (final leave in [() => press(tester, 'Points'), () => browseTo(tester, '/rewards')]) {
        await leave();
        await press(tester, ask);
        expect([for (final box in ['Points', "Recipient's name", 'PayPal email']) typed(tester, box)], everyElement(isEmpty));
        await fill(tester);
      }
      expect(api.asked.map((address) => '$address'), everyElement(isNot(anyOf(contains('Sam'), contains('sam@')))));
    });

    test('take a mobile number without the zero that is dialled only at home', () {
      String? read(String number) => readRecipientAccount('Revolut', number);
      // Australia, Germany, Austria, Switzerland, Spain, Mexico, Portugal, Brazil, Vietnam, China, Taiwan, the Emirates, Saudi Arabia, Egypt, New Zealand, the UK, France and the US.
      for (final (country, mobile) in [
        ('61', '491570156'), ('49', '15123456789'), ('43', '664123456'), ('41', '781234567'), ('34', '612345678'), ('52', '12221234567'), ('351', '912345678'), ('55', '11961234567'), ('84', '912345678'),
        ('86', '13123456789'), ('886', '912345678'), ('971', '501234567'), ('966', '512345678'), ('20', '1001234567'), ('64', '211234567'), ('44', '7400123456'), ('33', '612345678'), ('1', '2015550123'),
      ]) {
        expect(read('+$country$mobile'), '+$country$mobile');
        expect(read('+$country 0$mobile'), isNull, reason: country);
      }
      // A zero further on belongs to the number.
      for (final number in ['+61401234567', '+16505550123', '+447012345678', '+33601020304', '+34600123456', '+4366012345678', '+5510961234567', '+971501234567', '+85250123456', '+96170123456']) {
        expect(read(number), number);
      }
      // Italy, San Marino, Ivory Coast, Burkina Faso, Benin, Gabon, the Congo and Tajikistan.
      for (final number in ['+393123456789', '+390612345678', '+37866661212', '+3780549886377', '+2250123456789', '+22607921370', '+2290195123456', '+24106031234', '+242061234567', '+992099407972', '+24165381841', '+24106763339']) {
        expect(read(number), number);
      }
      expect(read('+241 065 38 18 41'), isNull);
    });

    test('take an email address that the API takes', () {
      const longest = 254 - '@example.com'.length;
      for (final account in ['Sam@Example.com', "o'neil+points@mail.example.co.uk", 'a@b-c.example', '_sam-t@example.com', '${'a' * longest}@example.com']) {
        for (final channel in ['PayPal', 'Wise']) {
          expect(readRecipientAccount(channel, account), account);
        }
      }
      for (final account in [
        'sam.@example.com', '.sam@example.com', 'sam..t@example.com', 'sam@example', 'sam@example.c', 'sam@example.c0m', 'sam@-example.com', 'sam@exam_ple.com', 'zoë@example.com', 'sam@bücher.example', 'sam!t@example.com',
        '${'a' * (longest + 1)}@example.com',
      ]) {
        expect(readRecipientAccount('PayPal', account), isNull, reason: account);
      }
    });

    testWidgets('say why when the figures cannot be read again', (tester) async {
      for (final (code, label, message) in [
        ('payout_points_too_few', 'Points', 'That is less than the smallest payout'), ('payout_points_too_many', 'Points', 'That is more than you have available'),
        ('payout_recipient_invalid', 'PayPal email', "This recipient can't be used"),
      ]) {
        final api = withPayouts();
        await toCode(tester, api);
        api.refusals[request] = (409, {'code': code});
        api.refusals[list] = (500, {'code': 'request_failed'});
        await confirmWith(tester);
        expect(isAtBox(tester, label, message), isTrue, reason: code);
        expect(find.text('Something went wrong. Try again.'), findsOneWidget, reason: code);
      }
      final api = withPayouts();
      await toCode(tester, api);
      api.refusals[request] = (409, {'code': 'payout_open'});
      api.refusals[list] = (500, {'code': 'request_failed'});
      await confirmWith(tester);
      expect(find.text('A payout is still under way.'), findsOneWidget);
      expect(find.text('Something went wrong. Try again.'), findsNothing);
    });

    testWidgets('go back to the details when the points no longer fit the new figures', (tester) async {
      for (final code in ['payout_changed', 'rewards_terms_changed']) {
        for (final (change, label, message) in <(void Function(FakeApi), String, String)>[
          ((api) => api.channels = [FakeApi.channel('PayPal', 7000)], 'Points', 'Enter at least 7,000 points'),
          ((api) => api.rewards = FakeApi.points(isMember: true, available: 5500), 'Points', 'That is more than you have available'),
          ((api) => api.channels = [FakeApi.channel('PayPal', 5000, 60)], 'Points', 'Nothing is left after the fee'),
          ((api) => api.channels = [FakeApi.channel('PayPal', 5000, 75)], 'Points', 'Nothing is left after the fee'),
        ]) {
          final api = withPayouts();
          await toCode(tester, api);
          api.refusals[request] = (409, {'code': code});
          change(api);
          await confirmWith(tester);
          expect(isAtBox(tester, label, message), isTrue, reason: '$code $message');
          expect(find.text('Check your payout'), findsNothing);
          expect(typed(tester, 'PayPal email'), 'sam@example.com');
        }
        final api = withPayouts();
        await toCode(tester, api);
        api.refusals[request] = (409, {'code': code});
        api.channels = [FakeApi.channel('Wise')];
        await confirmWith(tester);
        expect(find.text('This payout method is not available now'), findsOneWidget);
        expect(find.text('Check your payout'), findsNothing);
        expect(find.text('sam@example.com'), findsNothing, reason: 'an account belongs to its channel');
      }
    });

    testWidgets('give way to one that is under way already, whatever was refused', (tester) async {
      for (final code in ['payout_changed', 'rewards_terms_changed', 'idempotency_conflict', 'payout_points_too_many', 'payout_open']) {
        final api = withPayouts();
        await toCode(tester, api);
        api.refusals[request] = (409, {'code': code});
        api.payouts.add(FakeApi.payout(status: 'Approved', amount: 20));
        await confirmWith(tester);
        expect(find.text('A payout is still under way.'), findsOneWidget, reason: code);
        expect(find.widgetWithText(Tag, 'Approved'), findsOneWidget, reason: code);
        expect(find.text('AUD 20.00'), findsOneWidget, reason: code);
        expect(find.byType(TextField), findsNothing, reason: code);
      }
      final api = withPayouts();
      await toCode(tester, api);
      api.refusals[request] = (409, {'code': 'idempotency_conflict'});
      await confirmWith(tester);
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      expect(find.text('Check your email'), findsOneWidget);
    });

    /// What the page keeps of the review.
    Object? reviewed(WidgetTester tester) => (tester.state(find.byWidgetPredicate((widget) => '${widget.runtimeType}' == '_Payout')) as dynamic).reviewed as Object?;

    testWidgets('are forgotten when they are asked for, and when none can be any more', (tester) async {
      final semantics = tester.ensureSemantics();
      for (final (change, heading) in <(void Function(FakeApi), String?)>[
        ((_) {}, null), ((api) => api.payoutsEnabled = false, 'Payouts are not available.'),
        ((api) => api
          ..refusals[request] = (400, {'code': 'payout_recipient_invalid'})
          ..channels = [], 'Payouts are not available.'),
      ]) {
        final api = withPayouts();
        await show(tester, api, at: '/rewards/payout');
        await fill(tester);
        final memory = [for (final box in tester.widgetList<TextField>(find.byType(TextField))) box.controller!];
        await press(tester, 'Continue');
        await tick(tester, accept);
        await press(tester, 'Send code');
        memory.add(tester.widget<TextField>(field('Code')).controller!);
        expect(reviewed(tester), isNotNull);
        change(api);
        await confirmWith(tester);
        if (heading != null) expect(find.text(heading), findsOneWidget);
        expect([for (final box in memory) box.text], everyElement(isEmpty), reason: heading);
        expect(reviewed(tester), isNull, reason: heading);
        expect([for (final node in find.semantics.byFlag(SemanticsFlag.isFocused).evaluate()) node.getSemanticsData().label], ['Payouts'], reason: heading);
      }
      semantics.dispose();
    });

    testWidgets('drop the code and what was wrong with it on the way back, and with a new code', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      final code = tester.widget<TextField>(field('Code')).controller!;
      await confirmWith(tester, '11111111');
      await press(tester, 'Back');
      expect(code.text, isEmpty);
      await press(tester, 'Send code');
      expect(find.text('That code is wrong or has expired.'), findsNothing);
      api.refusals[request] = (500, {'code': 'request_failed'});
      await confirmWith(tester);
      expect(find.text('Something went wrong. Try again.'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Something went wrong. Try again.'), findsNothing);
      await press(tester, 'Send code');
      await type(tester, {'Code': '1111'});
      await press(tester, 'Send a new code');
      expect(typed(tester, 'Code'), isEmpty);
    });

    testWidgets('name what the account is on the review', (tester) async {
      for (final (account, kind) in [('@samt', 'Tag'), ('+61491570156', 'Mobile number'), ('sam@example.com', 'Email')]) {
        final isEmail = kind == 'Email';
        await show(tester, withPayouts()..channels = channels, at: '/rewards/payout');
        await choose(tester, isEmail ? 'Wise' : 'Revolut');
        await fill(tester, label: isEmail ? 'Wise email or Wisetag' : 'Revtag or mobile number', account: account);
        await press(tester, 'Continue');
        expect(find.descendant(of: find.widgetWithText(Fact, kind), matching: find.text(account)), findsOneWidget, reason: kind);
      }
    });

    testWidgets('show what will be paid out while the points are typed, after the fee', (tester) async {
      for (final size in [phone, const Size(500, 900), desktop]) {
        await show(tester, withPayouts()..channels = channels, at: '/rewards/payout', size: size);
        final shown = find.byKey(const ValueKey('payout-amount'));
        void expectAmount(String amount) => expect(find.descendant(of: shown, matching: find.text(amount)), findsOneWidget, reason: '$amount at $size');
        expectAmount('–');
        await type(tester, {'Points': '6000'});
        await tester.pump();
        // The fee depends on the method.
        expectAmount('–');
        await choose(tester, 'PayPal');
        expectAmount('AUD 58.50');
        for (final (points, amount) in [('7000', 'AUD 68.50'), ('4999', '–'), ('12001', '–'), ('7.5', '–'), ('', '–')]) {
          await type(tester, {'Points': points});
          await tester.pump();
          expectAmount(amount);
        }
        await press(tester, 'All');
        expectAmount('AUD 118.50');
        if (size != phone) expect(tester.getRect(shown).left, greaterThan(tester.getRect(find.widgetWithText(OutlinedButton, 'All')).right), reason: '$size');
        final semantics = tester.ensureSemantics();
        expect(tester.getSemantics(shown), isSemantics(label: 'Amount\nAUD 118.50', isLiveRegion: true));
        semantics.dispose();
      }
    });

    testWidgets('offer all points only when there are any, and none without a value', (tester) async {
      for (final available in [0, -50, 1]) {
        await show(tester, withPayouts(rewards: FakeApi.points(isMember: true, available: available)), at: '/rewards/payout');
        expect(tester.widget<OutlinedButton>(find.widgetWithText(OutlinedButton, 'All')).onPressed, available < 1 ? isNull : isNotNull, reason: '$available');
      }
      await show(tester, withPayouts(rewards: FakeApi.points(isMember: true, available: 9000, value: null)), at: '/rewards/payout');
      expect(find.text('Payouts are not available.'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
    });

    testWidgets('are dated by the day it is here', (tester) async {
      final isAhead = DateTime(2027, 3, 10).timeZoneOffset > Duration.zero;
      final moment = DateTime(2027, 3, 10, isAhead ? 0 : 23, isAhead ? 5 : 55).toUtc().toIso8601String();
      await show(tester, withPayouts(payouts: [FakeApi.payout(at: moment)]));
      expect(find.text('Wed 10 Mar 2027'), findsOneWidget);
    });

    testWidgets('are not learnt by the keyboard', (tester) async {
      final api = withPayouts();
      await show(tester, api, at: '/rewards/payout');
      Iterable<bool> learns() => [for (final box in tester.widgetList<TextField>(find.byType(TextField))) box.enableIMEPersonalizedLearning];
      expect(learns(), [false, false, false]);
      await toCode(tester, api);
      expect(learns(), [false]);
    });

    testWidgets('cannot be changed while the first step is checked, and stay with the method that was reviewed', (tester) async {
      for (final code in ['rewards_terms_changed', 'payout_changed']) {
        final api = withPayouts()..channels = channels;
        await show(tester, api, at: '/rewards/payout');
        await choose(tester, 'PayPal');
        await fill(tester);
        final wait = api.waits[me] = Completer<void>();
        await press(tester, 'Continue');
        await tester.tap(find.byType(DropdownButtonFormField<String>), warnIfMissed: false);
        await tester.pumpAndSettle();
        if (tester.any(find.text('Wise'))) await tester.tap(find.text('Wise').last);
        await tester.pumpAndSettle();
        expect([for (final box in tester.widgetList<TextField>(find.byType(TextField))) box.enabled], [false, false, false]);
        expect(tester.widget<OutlinedButton>(find.widgetWithText(OutlinedButton, 'All')).onPressed, isNull);
        wait.complete();
        await tester.pumpAndSettle();
        await tick(tester, accept);
        api.refusals[sendCode] = (409, {'code': code});
        await press(tester, 'Send code');
        expect(find.text('Check your payout'), findsOneWidget, reason: code);
        expect(find.text('PayPal'), findsOneWidget, reason: code);
        expect(find.text('Wise'), findsNothing, reason: code);
        await tick(tester, accept);
        await press(tester, 'Send code');
        expect(api.sent[sendCode], details);
        await press(tester, 'Back');
        await press(tester, 'Back');
        expect(typed(tester, 'PayPal email'), 'sam@example.com');
        expect([for (final box in tester.widgetList<TextField>(find.byType(TextField))) box.enabled], [true, true, true]);
      }
    });

    testWidgets('are checked again as they were reviewed, whatever the boxes hold', (tester) async {
      for (final (fee, isLeft) in [(3, true), (70, false)]) {
        final api = withPayouts()..channels = channels;
        await show(tester, api, at: '/rewards/payout');
        await choose(tester, 'PayPal');
        await fill(tester);
        final points = tester.widget<TextField>(field('Points')).controller!;
        final change = tester.widget<ChoiceField<String>>(find.byType(ChoiceField<String>)).onChanged;
        await press(tester, 'Continue');
        await tick(tester, accept);
        points.text = '12000';
        if (isLeft) change('Wise');
        api.refusals[sendCode] = (409, {'code': 'payout_changed'});
        api.channels = [FakeApi.channel('PayPal', 5000, fee), ...channels.skip(1)];
        await press(tester, 'Send code');
        expect(find.textContaining(RegExp('[-−]')), findsNothing);
        if (isLeft) {
          for (final text in ['Check your payout', 'PayPal', '6,000 points', 'AUD 57.00']) {
            expect(find.text(text), findsOneWidget, reason: text);
          }
        } else {
          expect(find.text('Check your payout'), findsNothing);
          expect(isAtBox(tester, 'Points', 'Nothing is left after the fee'), isTrue);
        }
      }
    });

    testWidgets('need another method when theirs goes between two answers', (tester) async {
      for (final code in ['payout_points_too_few', 'payout_points_too_many', 'payout_points_invalid', 'payout_amount_too_small', 'payout_recipient_invalid', 'payout_open', 'payout_changed']) {
        for (final isCodeSent in [false, true]) {
          final reason = '$code $isCodeSent';
          final api = withPayouts();
          await (isCodeSent ? toCode : toReview)(tester, api);
          if (!isCodeSent) await tick(tester, accept);
          api
            ..refusals[isCodeSent ? request : sendCode] = (409, {'code': code})
            ..channels = [FakeApi.channel('Wise')];
          isCodeSent ? await confirmWith(tester) : await press(tester, 'Send code');
          expect(tester.takeException(), isNull, reason: reason);
          expect(find.text('This payout method is not available now'), findsOneWidget, reason: reason);
          expect(tester.widget<ChoiceField<String>>(find.byType(ChoiceField<String>)).focus!.hasFocus, isTrue, reason: reason);
          expect(typed(tester, 'PayPal email'), isEmpty, reason: reason);
          expect(typed(tester, "Recipient's name"), 'Sam Taylor', reason: reason);
          if (code == 'payout_open') expect(find.text('A payout is still under way.'), findsOneWidget);
        }
      }
    });

    testWidgets('no longer say on the way back that the amount has changed', (tester) async {
      final api = withPayouts();
      await toReview(tester, api);
      await tick(tester, accept);
      api.channels = [FakeApi.channel('PayPal', 5000, 3)];
      await press(tester, 'Send code');
      expect(find.text('The amount has changed'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Check your payout'), findsOneWidget);
      expect(find.text('AUD 57.00'), findsOneWidget);
      expect(find.text('The amount has changed'), findsNothing);
    });

    testWidgets('leave nothing behind when the page goes while one is asked for', (tester) async {
      final api = withPayouts();
      await toCode(tester, api);
      await type(tester, {'Code': FakeApi.code});
      final wait = api.waits[request] = Completer<void>();
      await press(tester, 'Confirm payout');
      await browseTo(tester, '/trips');
      wait.complete();
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      await browseTo(tester, '/rewards');
      expect(find.widgetWithText(Tag, 'Requested'), findsOneWidget);
      expect(find.text(ask), findsNothing);
    });

    testWidgets('can be used by keyboard and with a screen reader', (tester) async {
      final semantics = tester.ensureSemantics();
      List<String> withFlag(SemanticsFlag flag) => [for (final node in find.semantics.byFlag(flag).evaluate()) node.getSemanticsData().label];
      final api = withPayouts();
      await show(tester, api, at: '/rewards/payout', size: const Size(360, 3000));
      Future<void> check(String reason) async {
        await expectLater(tester, meetsGuideline(iOSTapTargetGuideline), reason: reason);
        await expectLater(tester, meetsGuideline(labeledTapTargetGuideline), reason: reason);
        await expectLater(tester, meetsGuideline(textContrastGuideline), reason: reason);
      }

      await check('details');
      expect(find.bySemanticsLabel('All, 12,000 points'), findsOneWidget);
      expect([for (final box in tester.widgetList<TextField>(find.byType(TextField))) box.autofillHints], everyElement(isNull));
      await fill(tester, account: 'sam');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(tester.getSemantics(field('PayPal email')).getSemanticsData().hint, 'Enter an email address');
      await type(tester, {'PayPal email': 'sam@example.com'});
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(withFlag(SemanticsFlag.isFocused), ['Check your payout']);
      await check('review');
      await tick(tester, accept);
      await press(tester, 'Send code');
      expect(withFlag(SemanticsFlag.isFocused), ['Check your email']);
      await check('code');
      api.channels = [FakeApi.channel('PayPal', 5000, 3)];
      await type(tester, {'Code': FakeApi.code});
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(withFlag(SemanticsFlag.isFocused), ['Check your payout']);
      expect(withFlag(SemanticsFlag.isLiveRegion), ['The amount has changed']);
      await tick(tester, accept);
      await press(tester, 'Send code');
      await confirmWith(tester);
      expect(withFlag(SemanticsFlag.isFocused), ['Payouts']);
      await check('end');
      semantics.dispose();
    });

    testWidgets('fit the smallest phone with large text, in both directions', (tester) async {
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      tester.platformDispatcher.textScaleFactorTestValue = 2;
      Future<void> tapOn(Finder button) async {
        await tester.ensureVisible(button);
        await tester.pumpAndSettle();
        await tester.tap(button);
        await tester.pumpAndSettle();
      }

      const address = 'a-rather-long-address-for-somebody@mail.example.com';
      for (final language in Language.values) {
        final api = withPayouts(rewards: FakeApi.points(isMember: true, available: 123456789, value: 1234567.89), payouts: [
          for (final status in ['Paid', 'Rejected', 'Failed']) FakeApi.payout(id: status, status: status, amount: 1234567.89, account: address),
        ])
          ..locale = language.code
          ..channels = [FakeApi.channel('PayPal', 1234567, 1234.5), ...channels.skip(1)]
          ..activity.addAll([for (final (id, kind) in ['Redeemed', 'Released', 'Reserved'].indexed) FakeApi.entry(3 - id, kind: kind, points: kind == 'Redeemed' ? 0 : 123456789)]);
        final reason = '$language';
        await show(tester, api, size: const Size(320, 640), language: language);
        expect(tester.takeException(), isNull, reason: '$reason list');
        await tapOn(find.byType(SunButton).first);
        await tapOn(find.byType(SunButton));
        expect(tester.takeException(), isNull, reason: '$reason errors');
        await tapOn(find.byType(DropdownButtonFormField<String>));
        await tester.tap(find.text('Revolut').last);
        await tester.pumpAndSettle();
        await tester.enterText(find.byType(TextField).last, '0491');
        await tapOn(find.byType(SunButton));
        final problems = find.descendant(of: find.byType(LabelledField).last, matching: find.byType(RichText));
        expect([for (final text in tester.renderObjectList<RenderParagraph>(problems)) text.didExceedMaxLines], everyElement(isFalse), reason: '$reason cut off');
        await tapOn(find.byType(DropdownButtonFormField<String>));
        await tester.tap(find.text('PayPal').last);
        await tester.pumpAndSettle();
        await tapOn(find.byType(OutlinedButton));
        for (final (index, text) in ['Maximiliane Schleswig-Holstein von und zu Hohenlohe', address].indexed) {
          await tester.enterText(find.byType(TextField).at(index + 1), text);
        }
        await tapOn(find.byType(SunButton));
        expect(tester.takeException(), isNull, reason: '$reason review');
        final isRtl = language == Language.arabic;
        expect(Directionality.of(tester.element(find.byType(Checkbox))), isRtl ? TextDirection.rtl : TextDirection.ltr);
        expect(find.text(isRtl ? '\u2068$address\u2069' : address), findsOneWidget, reason: reason);
        await tapOn(find.byType(Checkbox));
        await tapOn(find.byType(SunButton));
        expect(tester.takeException(), isNull, reason: '$reason code');
        await tester.enterText(find.byType(TextField), '1');
        await tapOn(find.byType(SunButton));
        expect(tester.takeException(), isNull, reason: '$reason wrong code');
        await tester.enterText(find.byType(TextField), FakeApi.code);
        await tapOn(find.byType(SunButton));
        expect(find.byType(PayoutView), findsOneWidget, reason: reason);
        expect(tester.takeException(), isNull, reason: '$reason end');
        await browseTo(tester, '/rewards');
        await tapOn(find.descendant(of: find.byType(Panel), matching: find.byType(OutlinedButton)));
        expect(dialog, findsOneWidget, reason: reason);
        expect(tester.takeException(), isNull, reason: '$reason question');
      }
    });
  });

  group('the person who is signed in', () {
    const me = 'GET v1/me';
    Map<String, Object?> trip(String title) => {'id': 'a', 'title': title, 'primaryDestination': null, 'startDate': null, 'endDate': null, 'status': 'Planning'};

    testWidgets('is asked for on return, and somebody else starts afresh', (tester) async {
      for (final path in ['/trips', '/trips/a', '/account']) {
        final api = FakeApi(isSignedIn: true)..trips.add(trip('Hobart'));
        await open(tester, api, at: path);
        if (path == '/account') await type(tester, {'Given names': 'Sam'});
        api
          ..customerId = 'c2'
          ..trips[0] = trip('Perth')
          ..calls.clear();
        await comeBack(tester);
        expect(find.byType(TripsPage), findsOneWidget, reason: path);
        expect(find.text('Perth'), findsOneWidget, reason: path);
        expect(find.text('Hobart'), findsNothing, reason: path);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('has to sign in again when nobody is', (tester) async {
      final api = FakeApi(isSignedIn: true);
      await open(tester, api, at: '/account');
      api.isSignedIn = false;
      await comeBack(tester);
      expect(find.text('Forgot your password?'), findsOneWidget);
    });

    testWidgets('keeps the page when it is the same one, or nobody can tell', (tester) async {
      final api = FakeApi(isSignedIn: true);
      await open(tester, api, at: '/account');
      await type(tester, {'Given names': 'Samantha'});
      for (final (setUp, reason) in [(() {}, 'the same'), (() => api.lost.add(me), 'offline'), (() => api.refusals[me] = (500, {'code': 'request_failed'}), 'broken'), (() => api.refusals[me] = (429, {'code': 'too_many'}), 'too many')]) {
        api.calls.clear();
        setUp();
        await comeBack(tester);
        expect(api.calls, [me], reason: reason);
        expect(find.text('Samantha'), findsOneWidget, reason: reason);
      }
      // Coming back twice while it is being asked is one question.
      api.calls.clear();
      final wait = api.waits[me] = Completer<void>();
      await comeBack(tester);
      await comeBack(tester);
      expect(api.calls, [me]);
      wait.complete();
      await tester.pumpAndSettle();
      expect(find.text('Samantha'), findsOneWidget);
    });

    testWidgets('is asked for again by what matters, while an earlier question is unanswered', (tester) async {
      for (final (path, button, call) in [
        ('/rewards', 'Join', 'POST v1/me/rewards/membership'), ('/rewards', 'Load more', 'GET v1/me/rewards/activity'), ('/rewards', 'Leave', null), ('/account', 'Close account', 'POST v1/me/close'),
      ]) {
        final api = FakeApi(isSignedIn: true)
          ..rewardsEnabled = true
          ..rewards = FakeApi.points(isMember: button != 'Join', available: 5)
          ..activity.addAll([for (var id = 25; id > 0; id--) FakeApi.entry(id)]);
        await open(tester, api, at: path);
        if (button == 'Join') await tick(tester, 'I accept these terms');
        final wait = api.waits[me] = Completer<void>();
        await comeBack(tester);
        api
          ..waits.clear()
          ..calls.clear();
        await press(tester, button);
        if (button == 'Close account') {
          await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.text(button)));
          await tester.pumpAndSettle();
        }
        expect(api.calls.firstOrNull, me, reason: button);
        call == null ? expect(find.byType(AlertDialog), findsOneWidget, reason: button) : expect(api.calls, contains(call), reason: button);
        wait.complete();
        await tester.pumpAndSettle();
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('is not told by an answer from before somebody signed in', (tester) async {
      const first = {'id': 'c1', 'status': 'Active', 'preferredLocale': 'en-AU', 'contact': null};
      for (final (next, late) in [('c2', (200, first)), ('c1', (200, first)), ('c2', (401, {'code': 'request_failed'}))]) {
        final reason = '$next ${late.$1}';
        final api = FakeApi(isSignedIn: true);
        final session = await open(tester, api);
        final wait = api.waits[me] = Completer<void>();
        bool? answer;
        unawaited(session.isSamePerson().then((isSame) => answer = isSame));
        await tester.pump();
        api.waits.clear();
        await session.signOut();
        api.customerId = next;
        await session.signIn(FakeApi.email, FakeApi.password);
        await tester.pumpAndSettle();
        api
          ..calls.clear()
          ..refusals[me] = late;
        wait.complete();
        await tester.pumpAndSettle();
        expect(answer, isFalse, reason: reason);
        expect((session.status, session.customerId), (SessionStatus.signedIn, next), reason: reason);
        expect(api.calls, isEmpty, reason: reason);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('is not asked for while signing in, and keeps a profile that is being started', (tester) async {
      final api = FakeApi();
      await open(tester, api);
      await type(tester, {'Email': 'half@typed'});
      api.calls.clear();
      await comeBack(tester);
      expect(api.calls, isEmpty);
      expect(find.text('half@typed'), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
      final starting = FakeApi(isSignedIn: true, hasProfile: false);
      await open(tester, starting);
      await tick(tester, 'I am 18 or older');
      await comeBack(tester);
      expect(isTicked(tester), isTrue);
      starting.hasProfile = true;
      await comeBack(tester);
      expect(find.byType(TripsPage), findsOneWidget);
    });
  });

  group('eSIMs', () {
    FakeApi shop() => FakeApi(isSignedIn: true)..esimsEnabled = true;
    Map<String, dynamic> asked(FakeApi api) => api.sent['POST v1/esims/search']!;
    final place = find.byWidgetPredicate((widget) => widget is TextField).first;
    DateTime inDays(int days) { final now = DateTime.now(); return DateTime(now.year, now.month, now.day + days); }

    Future<void> search(WidgetTester tester) async {
      await tester.ensureVisible(find.byType(SunButton).first);
      await tester.pumpAndSettle();
      await tester.tap(find.byType(SunButton).first);
      await tester.pumpAndSettle();
    }

    Future<void> choose(WidgetTester tester, String label, String option) async {
      final box = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == label).first, matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
      await tester.ensureVisible(box);
      await tester.pumpAndSettle();
      await tester.tap(box);
      await tester.pumpAndSettle();
      await tester.tap(find.text(option).last);
      await tester.pumpAndSettle();
    }

    Future<void> planDays(WidgetTester tester, String days) async {
      await choose(tester, 'Trip length', 'Number of days');
      await type(tester, {'Number of days': days});
    }

    Future<void> pickDates(WidgetTester tester, String button, DateTime from, DateTime to) async {
      await tester.ensureVisible(find.text(button).last);
      await tester.pumpAndSettle();
      await tester.tap(find.text(button).last);
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(Icons.edit_outlined));
      await tester.pumpAndSettle();
      final boxes = find.descendant(of: find.byType(DateRangePickerDialog), matching: find.byType(TextField));
      String written(DateTime date) => DateFormat.yMd('en_AU').format(date);
      await tester.enterText(boxes.first, written(from));
      await tester.enterText(boxes.last, written(to));
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
    }

    testWidgets('are an address like any other that does not exist while the shop is closed', (tester) async {
      await open(tester, FakeApi(isSignedIn: true), at: '/esims');
      expect(find.text("We can't find that page"), findsOneWidget);
      await press(tester, 'Go to your trips');
      expect(find.text('eSIMs'), findsNothing);
    });

    testWidgets('are found by country, without a trip', (tester) async {
      final api = shop();
      await open(tester, api);
      await tester.tap(find.text('eSIMs'));
      await tester.pumpAndSettle();
      await press(tester, 'Countries');
      expect(find.text('From AUD 12.50'), findsNWidgets(6));
      // All pictures come with the app.
      expect(find.byType(SvgPicture), findsNWidgets(6));
      expect(find.text('Sweden'), findsNothing);
      await type(tester, {'Find a country': 'swe'});
      await tester.pumpAndSettle();
      expect(find.text('Not available'), findsOneWidget);
      await type(tester, {'Find a country': 'curacao'});
      await tester.pumpAndSettle();
      expect(find.text('Curaçao'), findsOneWidget);
      await type(tester, {'Find a country': 'zzz'});
      await tester.pumpAndSettle();
      expect(find.text("We can't find that country"), findsOneWidget);
      await type(tester, {'Find a country': 'FR'});
      await tester.pumpAndSettle();
      await tester.tap(find.text('France'));
      await tester.pumpAndSettle();
      expect(api.asked.last.queryParameters, {'currency': 'AUD', 'place': 'FR', 'page': '1'});
      expect(find.text('France 5 GB'), findsOneWidget);
      await press(tester, 'Unlimited');
      expect(api.asked.last.queryParameters['data'], 'unlimited');
      expect(find.text('France 5 GB'), findsNothing);
      expect(find.text('Unlimited data · 30 days'), findsOneWidget);
      expect(find.text('1 GB a day at full speed, then 512 kbps'), findsOneWidget);
      await press(tester, 'Details');
      expect(find.text('Works in 2 countries'), findsOneWidget);
      expect(find.text('Orange · 4G/5G'), findsOneWidget);
      expect(find.text('SFR · possibly'), findsOneWidget);
      expect(find.text('Network not stated'), findsOneWidget);
      expect(find.text('Roaming'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('Europe endless'), findsOneWidget);
    });

    testWidgets('promise only what the supplier has confirmed', (tester) async {
      final api = shop()..esimPlans = [
        FakeApi.esimPlan(name: 'Silent', megabytes: null, days: null, activation: null),
        FakeApi.esimPlan(id: 'p2', name: 'Plain', megabytes: 500, hotspot: false, technologies: ['4G'], activation: 'OnInstall'),
        FakeApi.esimPlan(id: 'p3', name: 'Full', megabytes: null, hotspot: true, technologies: ['4G', '5G'], inAll: 50000, kbps: 2000, activation: 'OnAssignment'),
      ];
      await open(tester, api, at: '/esims/country/FR', size: desktop);
      expect(find.text('Unlimited data · Length not stated'), findsOneWidget);
      expect(find.text('Full-speed amount not stated'), findsOneWidget);
      expect(find.text('Start not stated'), findsOneWidget);
      expect(find.text('500 MB · 30 days'), findsOneWidget);
      expect(find.text('50 GB at full speed for the whole plan, then 2 Mbps'), findsOneWidget);
      expect(find.text('Starts when bought'), findsOneWidget);
      expect(find.widgetWithText(Tag, '5G'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Hotspot'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'No hotspot'), findsOneWidget);
      await press(tester, 'Details');
      expect(api.asked.last.path, endsWith('/p3'));
      expect(find.text('Allowed'), findsOneWidget);
    });

    testWidgets('are found by region, a page at a time', (tester) async {
      final api = shop()..esimPlans = [for (var index = 0; index < 31; index++) FakeApi.esimPlan(id: 'p$index', name: 'Plan $index', places: index == 0 ? ['NO', 'SE'] : ['NO'])];
      await open(tester, api, at: '/esims/regions');
      expect(find.text('Global'), findsOneWidget, reason: 'only the way in');
      await tester.tap(find.text('Nordic countries'));
      await tester.pumpAndSettle();
      expect(find.text('Covers 2 of 2 countries'), findsOneWidget);
      expect(find.text('Covers 1 of 2 countries'), findsNWidgets(29));
      await press(tester, 'Load more');
      expect(find.text('Plan 30'), findsOneWidget);
      expect(find.text('Load more'), findsNothing);
      await press(tester, 'Regions');
      await press(tester, 'Global');
      expect(api.asked.last.queryParameters['region'], 'global');
    });

    testWidgets('keep the pages of a list when an earlier one arrives late', (tester) async {
      final api = shop()..esimPlans = [for (var at = 1; at <= 31; at++) FakeApi.esimPlan(id: 'p$at', name: 'Plan $at', megabytes: null)];
      const call = 'GET v1/esims/plans';
      await open(tester, api, at: '/esims/countries');
      final late = api.waits[call] = Completer<void>();
      await tester.tap(find.text('France'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      api.waits.remove(call);
      // At once, as waiting for the page to rest would outlast the request.
      await tester.tap(find.text('Unlimited'));
      await tester.pumpAndSettle();
      await press(tester, 'Load more');
      expect(find.text('Plan 31'), findsOneWidget);
      late.complete();
      await tester.pumpAndSettle();
      // Anything that draws the list again.
      tester.element(find.byWidgetPredicate((widget) => '${widget.runtimeType}' == '_PlanList')).markNeedsBuild();
      await tester.pumpAndSettle();
      expect(find.text('Plan 31'), findsOneWidget);
      expect(find.text('Load more'), findsNothing);
    });

    testWidgets('are planned for several countries, dates and devices', (tester) async {
      final api = shop();
      api.esimMatches = (asked) => {'travellers': [
        FakeApi.esimMatch(count: 2, [
          FakeApi.esimOption(count: 2, amount: 12.5, installations: 2, bundles: [{'planId': 'p1', 'firstDay': 1, 'lastDay': 3, 'places': ['FR']}, {'planId': 'p2', 'firstDay': 4, 'lastDay': 7, 'places': ['IT']}]),
          FakeApi.esimOption(count: 2, amount: 30, bundles: [{'planId': 'p2', 'firstDay': 1, 'lastDay': 7, 'places': ['FR', 'IT']}]),
        ], data: {'megabytes': 1500, 'isUnlimited': false}, fewest: [1, 0], isComplete: false),
        FakeApi.esimMatch([], data: {'megabytes': null, 'isUnlimited': true}, gaps: [{'place': 'FR', 'firstDay': 1, 'lastDay': 7, 'reason': 'not_unlimited'}, {'place': 'IT', 'firstDay': 1, 'lastDay': 7, 'reason': 'not_unlimited'}]),
      ]};
      await open(tester, api, at: '/esims');
      await search(tester);
      expect(find.text('Choose one from the list'), findsOneWidget);
      expect(find.text('Choose the dates'), findsOneWidget);
      await suggest(tester, place, 'fra', 'France');
      // The box is ready for the next one.
      expect(tester.widget<TextField>(place).controller!.text, isEmpty);
      await suggest(tester, place, 'ita', 'Italy');
      await tester.enterText(place, 'ital');
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(ListTile, 'Italy'));
      await tester.pumpAndSettle();
      expect(find.byType(InputChip), findsNWidgets(2));
      await planDays(tester, '400');
      await tester.ensureVisible(find.byTooltip('More: Devices'));
      await tester.tap(find.byTooltip('More: Devices'));
      await choose(tester, 'Data', 'Fixed amount');
      await type(tester, {'GB for the trip': '1,5x'});
      await press(tester, 'Add a device with other needs');
      await search(tester);
      expect(find.text('Enter 1 to 365 days'), findsOneWidget);
      expect(find.text('Enter an amount such as 5 or 1.5'), findsOneWidget);
      await type(tester, {'Number of days': '7', 'GB for the trip': '1,5'});
      await tick(tester, 'Must allow hotspot');
      await search(tester);
      expect(asked(api), {
        'currency': 'AUD', 'stops': [{'place': 'FR'}, {'place': 'IT'}], 'days': 7, 'travellers': [{'count': 2, 'data': {'megabytes': 1500}}, {'count': 1}], 'hotspot': true,
      });
      expect(find.text('2 devices · 1.5 GB'), findsOneWidget);
      expect(find.text('AUD 12.50'), findsOneWidget);
      expect(find.text('AUD 25.00 in total'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'Covers 2 of 2 countries'), findsNWidgets(2));
      expect(find.widgetWithText(Tag, '2 eSIMs to install'), findsOneWidget);
      expect(find.text('Days 4 to 7 · Italy'), findsOneWidget);
      expect(find.text('There may be cheaper combinations'), findsOneWidget);
      expect(find.text('1 device · Unlimited data'), findsOneWidget);
      expect(find.text('No plans found'), findsOneWidget);
      expect(find.text('France, Italy'), findsNWidgets(2));
      expect(find.text('Days 1 to 7 · No unlimited plan'), findsOneWidget);
      double top(String text) => tester.getTopLeft(find.text(text).first).dy;
      expect(top('AUD 12.50'), lessThan(top('AUD 30.00')));
      await choose(tester, 'Sort by', 'Fewest eSIMs');
      expect(top('AUD 30.00'), lessThan(top('AUD 12.50')));
      // A plan opens, and the results are still there after it.
      await press(tester, 'Details');
      expect(find.text('Orange · 4G/5G'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.text('2 devices · 1.5 GB'), findsOneWidget);
    });

    testWidgets('say how much data there is where the customer goes', (tester) async {
      Map<String, Object?> plan(String name, List<String> places, List<String> roaming) =>
          {...FakeApi.esimPlan(id: name, name: name, megabytes: null, places: places), 'roamingData': {'megabytes': 500, 'isUnlimited': false}, 'roamingPlaces': roaming};
      await open(tester, shop()..esimPlans = [plan('Roams there', ['FR'], ['FR']), plan('Home there', ['FR'], []), plan('Both', ['FR', 'IT'], ['IT'])], at: '/esims/country/FR');
      List<String> shown(String name) => [
            for (final text in tester.widgetList<Text>(find.descendant(of: find.ancestor(of: find.text(name), matching: find.byType(Panel)).first, matching: find.byType(Text)))) text.data ?? '',
          ];
      expect(shown('Roams there'), contains('500 MB · 30 days'));
      expect(shown('Home there'), contains('Unlimited data · 30 days'));
      expect(shown('Both'), containsAllInOrder(['Unlimited data · 30 days', 'Data while roaming: 500 MB']));
      expect([for (final name in ['Roams there', 'Home there']) ...shown(name)].where((text) => text.contains('roaming')), isEmpty);
    });

    testWidgets('keep the form open while it is changed after a search', (tester) async {
      await open(tester, shop(), at: '/esims');
      await suggest(tester, place, 'fra', 'France');
      await planDays(tester, '7');
      await search(tester);
      expect(find.byIcon(Icons.expand_more).hitTestable(), findsOneWidget);
      await tester.tap(find.byIcon(Icons.expand_more).hitTestable());
      await tester.pumpAndSettle();
      await tick(tester, 'Must allow hotspot');
      await suggest(tester, place, 'ita', 'Italy');
      expect(find.byIcon(Icons.expand_less), findsOneWidget);
      expect(place, findsOneWidget);
    });

    testWidgets('can leave a stopover out, and give each stop its days', (tester) async {
      final api = shop();
      final gap = {'place': 'GB', 'firstDay': 2, 'lastDay': 3, 'reason': 'no_plan'};
      api.esimMatches = (asked) => {'travellers': [FakeApi.esimMatch([(asked['stops'] as List).length > 1 ? FakeApi.esimOption(amount: 20, gaps: [gap]) : FakeApi.esimOption()])]};
      await open(tester, api, at: '/esims', size: desktop);
      await suggest(tester, place, 'france', 'France');
      await suggest(tester, place, 'uk', 'United Kingdom');
      await pickDates(tester, 'Choose dates', inDays(10), inDays(16));
      await tester.tap(find.text('United Kingdom'));
      await tester.pumpAndSettle();
      await pickDates(tester, 'Whole trip', inDays(11), inDays(12));
      await tick(tester, 'Optional stopover');
      await press(tester, 'Save');
      await search(tester);
      final [all, direct] = api.esimSearches;
      expect(all['stops'], [{'place': 'FR'}, {'place': 'GB', 'from': dayOf(inDays(11)), 'to': dayOf(inDays(12))}]);
      expect(direct['stops'], [{'place': 'FR'}]);
      expect((direct['from'], direct['to']), (dayOf(inDays(10)), dayOf(inDays(16))));
      final locale = DateFormat('d MMM', 'en_AU');
      expect(find.widgetWithText(Tag, 'Covers 1 of 2 countries'), findsOneWidget);
      expect(find.text('${locale.format(inDays(11))} – ${locale.format(inDays(12))} · No plan for sale'), findsOneWidget);
      await press(tester, 'Without them');
      expect(find.widgetWithText(Tag, 'Covers the whole trip'), findsOneWidget);
      // Other dates for the trip, and that stop has none of its own any more.
      final day = DateFormat('EEE d MMM', 'en_AU');
      await pickDates(tester, '${day.format(inDays(10))} – ${day.format(inDays(16))}', inDays(12), inDays(14));
      expect(find.text('United Kingdom · Optional stopover'), findsOneWidget);
    });

    testWidgets('can be for some of the countries of a region', (tester) async {
      final api = shop();
      await open(tester, api, at: '/esims');
      await suggest(tester, place, 'eur', 'Europe');
      await tick(tester, 'Italy');
      await press(tester, 'Choose 4');
      expect(find.textContaining('Europe · 4 countries'), findsOneWidget);
      await tester.tap(find.byTooltip('Choose countries'));
      await tester.pumpAndSettle();
      await tick(tester, 'Australia');
      await press(tester, 'Choose 1');
      await suggest(tester, place, 'curacao', 'Curaçao');
      await tester.tap(find.byTooltip('Remove Curaçao').first);
      await tester.pumpAndSettle();
      expect(find.byType(InputChip), findsNWidgets(2));
      await planDays(tester, '7');
      await search(tester);
      expect([for (final stop in asked(api)['stops'] as List) (stop as Map)['place']], ['FR', 'NO', 'SE', 'GB', 'AU']);
    });

    testWidgets('are for the ports of a cruise, each by itself', (tester) async {
      final api = shop()..esimMatches = (_) => {'travellers': [
        FakeApi.esimMatch([FakeApi.esimOption(gaps: [{'place': 'CW', 'firstDay': 5, 'lastDay': 5, 'reason': 'no_plan'}])]),
      ]};
      await open(tester, api, at: '/esims/cruises');
      await type(tester, {'Cruise line': 'Northern Star', 'Ship': 'Aurora'});
      final box = field('Port or country');
      await suggest(tester, box, 'rom', 'Civitavecchia');
      await suggest(tester, box, 'mars', 'Marseille');
      // A ship can call twice. A port that is not in the list is at least in a country.
      await suggest(tester, box, 'mars', 'Marseille');
      await suggest(tester, box, 'willem', 'Willemstad');
      await suggest(tester, box, 'norw', 'Norway');
      expect(find.byType(InputChip), findsNWidgets(5));
      expect(find.byTooltip('Choose countries'), findsNothing);
      await pickDates(tester, 'Choose dates', inDays(10), inDays(16));
      for (final (index, day) in [10, 11, 13, 14, 16].indexed) {
        await tester.ensureVisible(find.byType(InputChip).at(index));
        await tester.pumpAndSettle();
        await tester.tap(find.byType(InputChip).at(index));
        await tester.pumpAndSettle();
        await pickDates(tester, 'Whole trip', inDays(day), inDays(day));
        await press(tester, 'Save');
      }
      await search(tester);
      String on(int day) => dayOf(inDays(day));
      expect(asked(api)['stops'], [
        {'port': 'civitavecchia', 'from': on(10), 'to': on(10)}, {'port': 'marseille', 'from': on(11), 'to': on(11)}, {'port': 'marseille', 'from': on(13), 'to': on(13)},
        {'port': 'willemstad', 'from': on(14), 'to': on(14)}, {'place': 'NO', 'from': on(16), 'to': on(16)}]);
      expect(asked(api), isNot(contains('ship')));
      expect(find.text('2 days at sea'), findsOneWidget);
      expect(find.text('At sea'), findsNothing);
      expect(find.widgetWithText(Tag, 'In port only — no service at sea'), findsOneWidget);
      final written = DateFormat('d MMM', 'en_AU');
      expect(find.text('Civitavecchia, Italy · ${written.format(inDays(10))}'), findsOneWidget);
      expect(find.text('Marseille, France · ${written.format(inDays(13))}'), findsOneWidget);
      expect(find.text('Willemstad, Curaçao · ${written.format(inDays(14))} · No plan for sale'), findsOneWidget);
      await press(tester, 'Buy');
      expect(api.sent['POST v1/esims/quotes']!['cruise'], {
        'service': 'InPort', 'line': 'Northern Star', 'ship': 'Aurora', 'from': on(10), 'to': on(16),
        'calls': asked(api)['stops'],
      });
      expect(find.text('Aurora · Northern Star'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'In port only — no service at sea'), findsOneWidget);
      expect(find.text('Marseille, France · ${written.format(inDays(13))}'), findsOneWidget);
      await tick(tester, 'These devices can use eSIMs and are not locked to a provider');
      await press(tester, 'Continue to payment');
      expect(find.text('Waiting for payment'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'In port only — no service at sea'), findsOneWidget);
    });

    testWidgets('are not there while eSIMs for cruises are not offered', (tester) async {
      await open(tester, shop()..esimCruisesEnabled = false, at: '/esims');
      expect(find.text('Countries'), findsOneWidget);
      expect(find.text('Cruises'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await open(tester, shop()..esimCruisesEnabled = false, at: '/esims/cruises');
      expect(find.text("We can't find that page"), findsOneWidget);
    });

    testWidgets('work at sea only where that is confirmed for the ship', (tester) async {
      Map<String, Object?> atSea = {'status': 'DetailsNeeded', 'plans': const <Object>[]};
      final api = shop()..esimMatches = (_) => {'atSea': atSea, 'travellers': [FakeApi.esimMatch([FakeApi.esimOption()])]};
      await open(tester, api, at: '/esims/cruises', size: desktop);
      await choose(tester, 'Where you need data', 'At sea and in port');
      await suggest(tester, field('Port or country'), 'mars', 'Marseille');
      await pickDates(tester, 'Choose dates', inDays(10), inDays(16));
      await search(tester);
      expect(asked(api)['ship'], {'line': '', 'name': ''});
      expect(find.widgetWithText(Tag, 'Add the cruise line, ship and dates to check service at sea'), findsOneWidget);
      await type(tester, {'Cruise line': 'Northern Star', 'Ship': 'Aurora'});
      atSea = {'status': 'NotConfirmed', 'plans': const <Object>[]};
      await search(tester);
      expect(asked(api)['ship'], {'line': 'Northern Star', 'name': 'Aurora'});
      expect(find.widgetWithText(Tag, 'No confirmed service at sea for this ship'), findsOneWidget);
      // What works in port is still there.
      expect(find.text('Buy'), findsOneWidget);
      final plan = FakeApi.esimPlan(id: 'sea', name: 'Ocean 1 GB', amount: 40, places: []);
      atSea = {'status': 'Confirmed', 'plans': [{'service': 'Combined', 'provider': 'Seaborne Mobile', 'plan': plan}]};
      api.esimPlans = [...api.esimPlans, plan];
      await search(tester);
      expect(find.text('Seaborne Mobile · Aurora'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'In port only — no service at sea'), findsOneWidget);
      await tester.ensureVisible(find.text('Buy').first);
      await tester.tap(find.text('Buy').first);
      await tester.pumpAndSettle();
      expect(api.sent['POST v1/esims/quotes']!['devices'], [{'count': 1, 'plans': [{'planId': 'sea', 'versionId': 1, 'from': dayOf(inDays(10)), 'to': dayOf(inDays(16))}]}]);
      expect((api.sent['POST v1/esims/quotes']!['cruise'] as Map)['service'], 'Combined');
      expect(find.text('Ocean 1 GB'), findsOneWidget);
      expect(find.widgetWithText(Tag, 'In port only — no service at sea'), findsNothing);
    });

    testWidgets('estimate the data from figures that can be changed', (tester) async {
      await open(tester, shop(), at: '/esims');
      await choose(tester, 'Data', 'Fixed amount');
      await press(tester, 'Estimate');
      expect(find.text('1.54 GB'), findsOneWidget);
      await type(tester, {'Number of days': '10', 'Hours a day': '2'});
      await tester.pumpAndSettle();
      expect(find.text('2.3 GB'), findsOneWidget);
      await type(tester, {'MB an hour': 'x'});
      await tester.pumpAndSettle();
      await press(tester, 'Use this amount');
      expect(find.text('Enter a number'), findsOneWidget);
      await type(tester, {'MB an hour': '20'});
      await tester.pumpAndSettle();
      await press(tester, 'Use this amount');
      expect(tester.widget<TextField>(field('GB for the trip')).controller!.text, '2.5');
    });

    testWidgets('are shown in a currency that there is something in', (tester) async {
      final api = shop()..esimCurrencies = ['EUR', 'JPY'];
      await open(tester, api, at: '/esims/countries');
      expect(find.text('From EUR 12.50'), findsNWidgets(6));
      await choose(tester, 'Currency', 'JPY');
      expect(find.text('From JPY 13'), findsNWidgets(6));
      await press(tester, 'Find my plan');
      await suggest(tester, place, 'fra', 'France');
      await planDays(tester, '7');
      await search(tester);
      expect(asked(api)['currency'], 'JPY');
      await choose(tester, 'Currency', 'EUR');
      expect(asked(api)['currency'], 'EUR');
      expect(find.text('EUR 12.50'), findsOneWidget);
    });

    testWidgets('follow a currency that is chosen during a search', (tester) async {
      final api = shop()..esimCurrencies = ['EUR', 'JPY'];
      await open(tester, api, at: '/esims');
      await suggest(tester, place, 'fra', 'France');
      await planDays(tester, '7');
      const call = 'POST v1/esims/search';
      final box = find.descendant(of: find.byWidgetPredicate((widget) => widget is Labelled && widget.label == 'Currency').first, matching: find.byWidgetPredicate((widget) => widget is DropdownButton));
      for (final (currency, price) in [('JPY', 'JPY 13'), ('EUR', 'EUR 12.50')]) {
        final wait = api.waits[call] = Completer<void>();
        // The form folds after the first search.
        final more = find.byIcon(Icons.expand_more).hitTestable();
        if (more.evaluate().isNotEmpty) await tester.tap(more);
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.byType(SunButton).first);
        await tester.pumpAndSettle();
        await tester.tap(find.byType(SunButton).first);
        await tester.pump();
        (tester.widget(box) as dynamic).onChanged(currency);
        await tester.pump();
        api.waits.remove(call);
        wait.complete();
        await tester.pumpAndSettle();
        expect(asked(api)['currency'], currency);
        expect(find.text(price), findsOneWidget);
        expect(api.esimSearches, hasLength(currency == 'JPY' ? 2 : 4), reason: 'asked once more, and no more');
      }
    });

    testWidgets('say when there is nothing, and when a plan has gone', (tester) async {
      await open(tester, shop()..esimCurrencies = [], at: '/esims/countries');
      expect(find.text('No plans found'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await open(tester, shop()..esimPlans = [], at: '/esims/country/FR');
      expect(find.text('No plans found'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await open(tester, shop(), at: '/esims/plans/gone');
      expect(find.text('This plan is no longer available.'), findsOneWidget);
      await press(tester, 'Back');
      expect(find.byType(EsimPlanner), findsOneWidget);
    });

    testWidgets('are bought and paid for on our own page', (tester) async {
      opened.clear();
      final api = shop();
      await open(tester, api, at: '/esims/plans/p1');
      await tester.ensureVisible(find.byTooltip('More: Devices'));
      await tester.tap(find.byTooltip('More: Devices'));
      await press(tester, 'Buy');
      expect(api.sent['POST v1/esims/quotes'], {'currency': 'AUD', 'devices': [{'count': 2, 'plans': [{'planId': 'p1', 'versionId': 1}]}]});
      expect(find.text('2 devices'), findsOneWidget);
      expect(find.text('AUD 12.50 per device'), findsOneWidget);
      expect(find.text('AUD 25.00'), findsOneWidget);
      expect(find.text('Sold by Ready To Go Travel'), findsOneWidget);
      // Without points nothing is said about them.
      expect(find.text('Use points'), findsNothing);
      await press(tester, 'Continue to payment');
      expect(api.calls, isNot(contains('POST v1/esims/orders')));
      await tick(tester, 'These devices can use eSIMs and are not locked to a provider');
      // The order is made, and its payment is not.
      api.esimRefusals['POST v1/esims/orders/o1/payment'] = (409, 'payment_unavailable');
      await press(tester, 'Continue to payment');
      expect(find.text("We can't take payments just now. Try again shortly."), findsOneWidget);
      expect(opened, isEmpty);
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/esims/orders'], {'quoteId': 'q1', 'total': 25.0, 'devicesAreReady': true});
      expect(api.sent['POST v1/esims/orders/o1/payment'], {'returnTo': 'app'});
      expect(opened, [Uri.parse('https://pay.example/pay/esims/t1')]);
      expect(find.text('Waiting for payment'), findsOneWidget);
      expect(find.text('RTGE-7K2M-9QXA'), findsOneWidget);
      // The bank takes its time. The page finds out by itself.
      api.orderBecomes('AwaitingPayment', isProcessing: true);
      await tester.pump(const Duration(seconds: 5));
      await tester.pump();
      await tester.pump();
      expect(find.text('Your bank has not confirmed it yet. Please do not pay again.'), findsOneWidget);
      expect(find.text('Pay now'), findsNothing);
      expect(find.text('Cancel order'), findsNothing);
      api.orderBecomes('Paid');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.text('Paid'), findsOneWidget);
      final asked = api.calls.length;
      await tester.pump(const Duration(seconds: 10));
      expect(api.calls.length, asked);
    });

    testWidgets('keep the data for roaming apart when no destination was chosen', (tester) async {
      await open(tester, shop()..esimPlans = [{...FakeApi.esimPlan(megabytes: 10000), 'roamingData': {'megabytes': 1000, 'isUnlimited': false}}], at: '/esims/plans/p1');
      await press(tester, 'Buy');
      expect(find.text('10 GB · 30 days'), findsOneWidget);
      expect(find.text('Data while roaming: 1 GB'), findsOneWidget);
    });

    testWidgets('are paid with points, in part or in full', (tester) async {
      opened.clear();
      final api = shop()..pointsAtCheckoutEnabled = true..esimBalance = 5000;
      await open(tester, api, at: '/esims/plans/p1');
      await press(tester, 'Buy');
      expect(find.text('5,000 points'), findsOneWidget);
      await press(tester, 'Use points');
      await type(tester, {'Points': '1251'});
      await press(tester, 'Apply');
      expect(find.text('Enter at most 1,250 points'), findsOneWidget);
      await type(tester, {'Points': '1,230'});
      await press(tester, 'Apply');
      expect(find.text('That leaves too little to charge. Use fewer points, or enough for the whole price.'), findsOneWidget);
      await type(tester, {'Points': '500'});
      await press(tester, 'Apply');
      expect(find.text('−AUD 5.00'), findsOneWidget);
      expect(find.text('AUD 7.50'), findsOneWidget);
      await press(tester, 'Change');
      await press(tester, 'Use all');
      await press(tester, 'Apply');
      expect(find.text('AUD 0.00'), findsOneWidget);
      await tick(tester, 'These devices can use eSIMs and are not locked to a provider');
      await press(tester, 'Place order');
      expect(api.sent['POST v1/esims/orders'], {'quoteId': 'q1', 'total': 12.5, 'devicesAreReady': true, 'points': 1250, 'toPay': 0.0});
      expect(find.text('Paid'), findsOneWidget);
      expect([opened, api.calls.where((call) => call.endsWith('/payment'))], [isEmpty, isEmpty]);
    });

    testWidgets('start again when the prices are gone, and find an order that was made', (tester) async {
      final api = shop();
      await open(tester, api, at: '/esims/plans/p1');
      api.esimRefusals['POST v1/esims/quotes'] = (409, 'plan_changed');
      await press(tester, 'Buy');
      expect(find.text('A plan or its price has changed. Choose your plans again.'), findsOneWidget);
      await press(tester, 'Buy');
      await tick(tester, 'These devices can use eSIMs and are not locked to a provider');
      api.esimRefusals['POST v1/esims/orders'] = (409, 'supply_unavailable');
      await press(tester, 'Continue to payment');
      expect(find.text("We can't sell eSIMs just now. Try again later."), findsOneWidget);
      api.esimRefusals['POST v1/esims/orders'] = (409, 'quote_expired');
      await press(tester, 'Continue to payment');
      expect(find.text('These prices have expired. Choose your plans again.'), findsOneWidget);
      expect(find.text('Continue to payment'), findsNothing);
      await press(tester, 'Choose plans again');
      expect(find.byType(EsimPlanner), findsOneWidget);
      // Another window has ordered from the quote.
      await api.client.post(Uri.parse('https://app.example.com/api/v1/esims/orders'), body: '{}');
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/esims/quotes/q1');
      expect(find.text('RTGE-7K2M-9QXA'), findsOneWidget);
    });

    testWidgets('can be given up until they are paid', (tester) async {
      opened.clear();
      final api = shop();
      await open(tester, api, at: '/esims/plans/p1');
      await press(tester, 'Buy');
      await tick(tester, 'These devices can use eSIMs and are not locked to a provider');
      await press(tester, 'Continue to payment');
      opened.clear();
      api.esimRefusals['POST v1/esims/orders/o1/cancellation'] = (409, 'payment_in_progress');
      await press(tester, 'Cancel order');
      await press(tester, 'Keep order');
      expect(api.calls.where((call) => call.endsWith('cancellation')), isEmpty);
      await press(tester, 'Cancel order');
      await press(tester, 'Cancel order');
      expect(find.text('Your payment is still being checked. Try again shortly.'), findsOneWidget);
      await press(tester, 'Cancel order');
      await press(tester, 'Cancel order');
      expect(find.text('Cancelled'), findsOneWidget);
      expect(find.text('You have not been charged.'), findsOneWidget);
      expect(find.text('Pay now'), findsNothing);
      // It ended while the page was open: that is shown, and no error.
      api.orderBecomes('AwaitingPayment');
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/esims/orders/o1');
      api.orderBecomes('Expired');
      await press(tester, 'Pay now');
      expect(find.text('Order expired'), findsOneWidget);
      expect(find.text('This order can no longer be paid.'), findsNothing);
      expect(opened, isEmpty);
    });

    testWidgets('show what was not delivered, and the money and points that go back', (tester) async {
      final api = shop();
      final plan = {for (final MapEntry(:key, :value) in FakeApi.esimPlan().entries) if (key != 'id' && key != 'placeCount') key: value};
      Map<String, Object?> unit(int device, {String delivery = 'Ready', Map<String, Object?>? refund}) =>
          {...plan, 'planId': 'p1', 'device': device, 'number': device, 'places': const <String>[], 'from': null, 'to': null, 'delivery': delivery, 'refund': refund};
      final order = {
        'id': 'o1', 'reference': 'RTGE-7K2M-9QXA', 'status': 'Paid', 'createdAt': '2027-01-02T03:04:00Z', 'payUntil': '2027-01-02T03:34:00Z', 'currency': 'AUD', 'total': 37.5, 'toPay': 27.5, 'points': 1000,
        'isPaymentProcessing': false, 'checkoutId': null,
      };
      api.esimOrder = {...order, 'units': [unit(1), unit(2, delivery: 'Failed', refund: {'money': 9.17, 'points': 333, 'isComplete': false}), unit(3, refund: {'money': 0, 'points': 50, 'isComplete': true})]};
      await open(tester, api, at: '/esims/orders/o1');
      expect(find.text('1 device'), findsNWidgets(3));
      expect(find.text('Not delivered'), findsOneWidget);
      expect(find.text('Refund on its way'), findsOneWidget);
      expect(find.textContaining('9.17'), findsOneWidget);
      expect(find.text('Points returned'), findsNWidgets(2));
      expect(find.text('Refund paid'), findsNothing);
      api.esimOrder = {...order, 'units': [for (final device in [1, 2]) unit(device, delivery: 'Failed', refund: {'money': 9.17, 'points': 0, 'isComplete': true})]};
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/esims/orders/o1');
      expect(find.text('2 devices'), findsOneWidget);
      expect(find.text('Refund paid'), findsOneWidget);
      expect(find.text('Refund on its way'), findsNothing);
      expect(find.text('Points returned'), findsNothing);
    });

    testWidgets('are planned from a booked trip, where everything can be changed and nothing is bought by itself', (tester) async {
      final api = shop();
      String day(int days) => '${inDays(days)}'.substring(0, 10);
      Map<String, Object?> stop(String place, int from, int to, {bool isOptional = false}) => {'place': place, 'from': day(from), 'to': day(to), 'isOptional': isOptional};
      api.trips.add({'id': 'trip-9', 'title': 'London', 'primaryDestination': null, 'startDate': day(10), 'endDate': day(20), 'status': 'Planning'});
      api.esimTripPlans['trip-9'] = {
        'tripId': 'trip-9', 'from': day(10), 'to': day(20), 'travellers': 2, 'stops': [stop('NO', 10, 10, isOptional: true), stop('GB', 11, 20)],
        'unplaced': ['London Inn'],
      };
      await open(tester, api, at: '/trips/trip-9');
      await press(tester, 'Find eSIMs');
      expect(find.text('Add the country of London Inn'), findsOneWidget);
      expect(find.textContaining('Norway'), findsOneWidget);
      expect(find.textContaining('Optional stopover'), findsOneWidget);
      expect(find.text('Already bought'), findsNothing);
      // Nothing is looked for before the customer asks.
      expect(api.esimSearches, isEmpty);
      await search(tester);
      expect(api.esimSearches, hasLength(2));
      expect(api.esimSearches.first, {
        'currency': 'AUD', 'from': day(10), 'to': day(20), 'hotspot': false, 'travellers': [{'count': 2}],
        'stops': [{'place': 'NO', 'from': day(10), 'to': day(10)}, {'place': 'GB', 'from': day(11), 'to': day(20)}],
      });
      // The same without the stopover.
      expect(api.esimSearches.last['stops'], [{'place': 'GB', 'from': day(11), 'to': day(20)}]);
      // On a phone the form has folded away.
      await tester.ensureVisible(find.byIcon(Icons.expand_more).first);
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(Icons.expand_more).first);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.byTooltip('Remove Norway'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Remove Norway'));
      await tester.pumpAndSettle();
      await search(tester);
      expect(api.esimSearches, hasLength(3));
      expect(api.calls.where((call) => call.startsWith('POST') && !call.endsWith('search')), isEmpty);

      await press(tester, 'Buy');
      expect(api.sent['POST v1/esims/quotes']!['tripId'], 'trip-9');
      await tick(tester, 'These devices can use eSIMs and are not locked to a provider');
      await press(tester, 'Continue to payment');
      api.orderBecomes('Paid');
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/trips/trip-9');
      expect(find.text('France 5 GB'), findsOneWidget);
      expect(find.textContaining('Paid'), findsOneWidget);
      await press(tester, 'Find eSIMs');
      expect(find.text('Already bought'), findsOneWidget);
      await tester.tap(find.text('France 5 GB'));
      await tester.pumpAndSettle();
      expect(find.text('RTGE-7K2M-9QXA'), findsOneWidget);
    });

    testWidgets('of a trip are left out while the shop is closed, and when the trip is over or not theirs', (tester) async {
      String day(int days) => '${inDays(days)}'.substring(0, 10);
      final api = FakeApi(isSignedIn: true);
      api.trips.add({'id': 'trip-9', 'title': 'London', 'primaryDestination': null, 'startDate': day(-20), 'endDate': day(-10), 'status': 'Planning'});
      await open(tester, api, at: '/trips/trip-9');
      expect(find.text('Find eSIMs'), findsNothing);
      expect(api.calls.where((call) => call.contains('esims')), isEmpty);
      api.esimsEnabled = true;
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/trips/trip-9');
      expect(find.text('Find eSIMs'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/trips/trip-8/esims');
      expect(find.byType(EsimPlanner), findsNothing);
    });

    testWidgets('are listed once bought, each with how it stands', (tester) async {
      final api = shop();
      await open(tester, api, at: '/esims/mine');
      expect(find.text('No eSIMs yet'), findsOneWidget);
      const states = {
        'Preparing': 'Getting ready', 'Failed': 'Not delivered', 'Refunded': 'Refunded', 'Ready': 'Ready to install', 'Installed': 'Installed', 'Active': 'In use', 'Used': 'All data used',
        'Expired': 'Expired', 'Unusable': 'No longer works',
      };
      api.myEsims = {for (final (index, state) in states.keys.indexed) 'u$index': FakeApi.myEsim('u$index', device: index + 1, state: state)};
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/esims/mine');
      for (final label in states.values) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.textContaining('Device 9'), findsOneWidget);
      // Only one that can be installed offers it, or can be sent on.
      for (final (index, state) in states.keys.indexed) {
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: '/esims/mine/u$index');
        expect(find.text('How to install'), state == 'Ready' ? findsOneWidget : findsNothing);
        expect(find.text('Send to another traveller'), state == 'Ready' ? findsOneWidget : findsNothing);
      }
      await press(tester, 'View order');
      expect(api.calls.last, 'GET v1/esims/orders/o1');
    });

    testWidgets('show what is left and when it ends, and send reminders only when asked', (tester) async {
      Map<String, Object?> usage({num? total = 5000, num? left = 900.7, bool? isUnlimited = false, String? end = '2027-02-12T04:30:00Z'}) =>
          {'totalMegabytes': total, 'leftMegabytes': left, 'isUnlimited': isUnlimited, 'startsAt': null, 'endsAt': end};
      final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1', state: 'Active')};
      Future<void> look() async {
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: '/esims/mine/u1');
      }

      bool isOn(String label) => tester.widget<CheckboxListTile>(find.widgetWithText(CheckboxListTile, label)).value!;
      await look();
      expect(find.text('Not known yet'), findsOneWidget);
      expect(find.byType(LinearProgressIndicator), findsNothing);
      expect([isOn('When data is running low'), isOn('Before the plan ends')], [false, false]);
      api.myEsims['u1']!['usage'] = usage();
      await look();
      expect(find.text('900 MB of 5 GB'), findsOneWidget);
      expect(find.text('Ends'), findsOneWidget);
      await tick(tester, 'When data is running low');
      expect(api.sent['PUT v1/esims/mine/u1/alerts'], {'lowData': true, 'ending': false});
      expect([isOn('When data is running low'), isOn('Before the plan ends')], [true, false]);
      // Without a limit there is nothing to run low.
      api.myEsims['u1']!['usage'] = usage(total: null, left: null, isUnlimited: true, end: null);
      await look();
      expect(find.text('Unlimited data'), findsOneWidget);
      expect(find.text('When data is running low'), findsNothing);
      await tick(tester, 'Before the plan ends');
      expect(api.sent['PUT v1/esims/mine/u1/alerts'], {'lowData': true, 'ending': true});
      api.myEsims['u1']!.addAll({'state': 'Used', 'usage': usage(left: 0)});
      await look();
      expect(find.text('0 MB of 5 GB'), findsOneWidget);
      // The plan has still to end, and a reminder of that must be possible to stop.
      expect(find.text('When data is running low'), findsNothing);
      await tick(tester, 'Before the plan ends');
      expect(api.sent['PUT v1/esims/mine/u1/alerts'], {'lowData': true, 'ending': false});
      api.myEsims['u1']!['state'] = 'Expired';
      await look();
      expect(find.text('Email reminders'), findsNothing);
    });

    testWidgets('can be topped up with plans from later pages too', (tester) async {
      Map<String, Object?> plan(int number) => FakeApi.esimPlan(id: 'p$number', name: 'Plan $number');
      final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1', state: 'Active')}..topUpPages = [const [], [plan(1)], const [], [plan(2)]];
      await open(tester, api, at: '/esims/mine/u1/top-ups');
      expect([find.text('Plan 1'), find.text('Plan 2')], [findsOneWidget, findsNothing]);
      await press(tester, 'Load more');
      expect([find.text('Plan 1'), find.text('Plan 2')], everyElement(findsOneWidget));
      expect(find.text('Load more'), findsNothing);
    });

    testWidgets('are topped up, as an order of its own', (tester) async {
      final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1', state: 'Active')}..esimPlans = [FakeApi.esimPlan(amount: 12)];
      await open(tester, api, at: '/esims/mine/u1');
      expect(find.text('Top-ups'), findsNothing);
      await press(tester, 'Top up');
      expect(find.text('AUD 12.00'), findsOneWidget);
      api.esimRefusals['POST v1/esims/quotes'] = (409, 'top_up_incompatible');
      await press(tester, 'Buy');
      expect(find.textContaining("can't be added to this eSIM"), findsOneWidget);
      expect(api.calls, isNot(contains('POST v1/esims/orders')));
      await press(tester, 'Buy');
      expect(api.sent['POST v1/esims/quotes'], containsPair('topUpOf', 'u1'));
      // The phone has the eSIM already.
      expect(find.byType(CheckboxListTile), findsNothing);
      await press(tester, 'Continue to payment');
      expect(api.sent['POST v1/esims/orders'], isNot(contains('devicesAreReady')));
      api.orderBecomes('Paid');
      await comeBack(tester);
      api.myEsims['u1']!['topUps'] = [{...FakeApi.myEsim('u2', state: 'Preparing')}];
      await press(tester, 'My eSIMs');
      expect(find.text('Top-ups'), findsOneWidget);
      expect(find.text('Getting ready'), findsOneWidget);
      api.esimNews = {'u1': {'topUps': [{...FakeApi.myEsim('u2')}]}};
      await comeBack(tester);
      expect(find.text('Added'), findsOneWidget);
      // Nothing is sold while the shop is closed, and what there is stays.
      await tester.pumpWidget(const SizedBox());
      api.esimsEnabled = false;
      await open(tester, api, at: '/esims/mine/u1');
      expect(find.text('Added'), findsOneWidget);
      expect(find.text('Top up'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      api
        ..esimsEnabled = true
        ..esimTopUpsEnabled = false;
      await open(tester, api, at: '/esims/mine/u1');
      expect(find.text('Top up'), findsNothing);
    });

    testWidgets('are installed on this phone, by scanning or by hand, and stay on the page without a connection', (tester) async {
      final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1')};
      for (final (platform, link) in [(TargetPlatform.android, 'androidUrl'), (TargetPlatform.iOS, 'appleUrl'), (TargetPlatform.macOS, null)]) {
        debugDefaultTargetPlatformOverride = platform;
        links.clear();
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: '/esims/mine/u1');
        expect(find.text('MATCH-1'), findsNothing);
        await press(tester, 'How to install');
        expect(find.textContaining('installs once, on one phone'), findsOneWidget);
        expect(find.byType(QrImageView), findsOneWidget);
        expect(find.text('MATCH-1'), platform == TargetPlatform.android ? findsNothing : findsOneWidget);
        expect(find.text(FakeApi.esimInstallation['qr']!), platform == TargetPlatform.iOS ? findsNothing : findsOneWidget);
        if (link == null) {
          expect(find.text('Install on this phone'), findsNothing);
        } else {
          await press(tester, 'Install on this phone');
          expect(links, [Uri.parse(FakeApi.esimInstallation[link]!)]);
        }
        debugDefaultTargetPlatformOverride = null;
      }
      api.esimRefusals['GET v1/esims/mine/u1'] = (503, 'unavailable');
      await comeBack(tester);
      expect(find.byType(QrImageView), findsOneWidget);
      api.esimNews = {'u1': {'state': 'Installed', 'isInstalled': true, 'checkedAt': '2027-01-02T03:04:00Z'}};
      await comeBack(tester);
      expect(find.text('Installed'), findsOneWidget);
      expect(find.textContaining('Checked '), findsOneWidget);
      expect(find.byType(QrImageView), findsNothing);
    });

    testWidgets('keep the newest news when the language changes without a connection', (tester) async {
      final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1')};
      final session = await open(tester, api, at: '/esims/mine/u1');
      await press(tester, 'How to install');
      api.esimNews = {'u1': {'state': 'Installed', 'isInstalled': true, 'checkedAt': '2027-01-02T03:04:00Z'}};
      await comeBack(tester);
      expect(find.byType(QrImageView), findsNothing);
      api.esimRefusals['GET v1/esims/mine/u1'] = (503, 'unavailable');
      await session.setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(api.esimRefusals, isEmpty);
      expect(find.byType(QrImageView), findsNothing);
      expect(find.byType(SunButton), findsNothing);
    });

    testWidgets('are sent to another traveller, and taken back', (tester) async {
      final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1')};
      await open(tester, api, at: '/esims/mine/u1');
      await press(tester, 'Send');
      await type(tester, {'Email': 'kim'});
      await press(tester, 'Send');
      expect(api.calls, isNot(contains('POST v1/esims/mine/u1/claim')));
      await type(tester, {'Email': 'kim@example.com'});
      api.esimRefusals['POST v1/esims/mine/u1/claim'] = (409, 'esim_opened');
      await press(tester, 'Send');
      expect(find.textContaining('it can only be sent to them'), findsOneWidget);
      await press(tester, 'Send');
      expect(api.sent['POST v1/esims/mine/u1/claim'], {'email': 'kim@example.com'});
      expect(find.text('Sent to kim@example.com'), findsOneWidget);
      expect(find.textContaining('The link works until'), findsOneWidget);
      await press(tester, 'Take back');
      expect(find.text('The link will stop working.'), findsOneWidget);
      await press(tester, 'Cancel');
      (api.myEsims['u1']!['claim'] as Map)['isOpened'] = true;
      await comeBack(tester);
      expect(find.text('They have seen how to install it'), findsOneWidget);
      await press(tester, 'Take back');
      expect(find.textContaining('may still do so'), findsOneWidget);
      await press(tester, 'Take back');
      expect(find.text('Send to another traveller'), findsOneWidget);
    });

    testWidgets('open from a link without an account, once the code is typed', (tester) async {
      final api = FakeApi()..myEsims = {'u1': FakeApi.myEsim('u1')};
      await open(tester, api, at: '$claimPath#${FakeApi.esimLink}');
      expect(find.text('We will send a code to k•••@example.com.'), findsOneWidget);
      await press(tester, 'Send code');
      // A phone may load the page again while its owner looks for the code.
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '$claimPath#${FakeApi.esimLink}');
      await type(tester, {'Code': '12345678'});
      await press(tester, 'Show my eSIM');
      expect(find.text('That code is wrong or has expired.'), findsOneWidget);
      // The code is used up, and the eSIM did not come.
      await type(tester, {'Code': '4821 3907'});
      api.esimRefusals['POST v1/esims/claims/installation'] = (503, 'unavailable');
      await press(tester, 'Show my eSIM');
      expect(find.byType(QrImageView), findsNothing);
      await press(tester, 'Show my eSIM');
      expect(api.calls.where((call) => call.endsWith('confirmation')), hasLength(2));
      expect(find.byType(QrImageView), findsOneWidget);
      expect(find.text('Ready to install'), findsOneWidget);
      expect(find.textContaining('AUD'), findsNothing);
      // It stays after the hour, but not after it was taken back.
      api.esimRefusals['POST v1/esims/claims/installation'] = (400, 'code_expired');
      await comeBack(tester);
      expect(find.byType(QrImageView), findsOneWidget);
      api.esimRefusals['POST v1/esims/claims/installation'] = (404, 'claim_invalid');
      await comeBack(tester);
      expect(find.byType(QrImageView), findsNothing);
      expect(find.textContaining('This link no longer works.'), findsOneWidget);
      for (final at in [claimPath, '$claimPath#old']) {
        await tester.pumpWidget(const SizedBox());
        await open(tester, api, at: at);
        expect(find.textContaining('This link no longer works.'), findsOneWidget);
        expect(find.text('Try again'), findsNothing);
      }
    });

    testWidgets('say what data there is where they were bought for, also behind a link', (tester) async {
      final esim = FakeApi.myEsim('u1');
      (esim['unit'] as Map<String, dynamic>).addAll({'places': ['FR'], 'roamingPlaces': ['FR'], 'data': {'megabytes': 20000}, 'roamingData': {'megabytes': 3000}});
      final api = shop()..myEsims = {'u1': esim};
      await open(tester, api, at: '/esims/mine/u1');
      expect(find.textContaining('3 GB'), findsOneWidget);
      expect(find.textContaining('20 GB'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '$claimPath#${FakeApi.esimLink}');
      await press(tester, 'Send code');
      await type(tester, {'Code': '48213907'});
      await press(tester, 'Show my eSIM');
      expect(find.textContaining('3 GB'), findsOneWidget);
      expect(find.textContaining('20 GB'), findsNothing);
    });

    testWidgets('can still be reached while the shop is closed', (tester) async {
      final api = FakeApi()..isSignedIn = true;
      await open(tester, api, at: '/account');
      expect(find.text('My eSIMs'), findsNothing);
      api.myEsims = {'u1': FakeApi.myEsim('u1')};
      await tester.pumpWidget(const SizedBox());
      await open(tester, api, at: '/account');
      await tester.ensureVisible(find.text('My eSIMs'));
      await tester.tap(find.text('My eSIMs'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Ready to install'));
      await tester.pumpAndSettle();
      expect(find.text('How to install'), findsOneWidget);
      expect(find.text('View order'), findsNothing);
    });

    testWidgets('of their own fit the narrowest phone in every language with large text', (tester) async {
      for (final language in Language.values) {
        final api = shop()..myEsims = {'u1': FakeApi.myEsim('u1', claim: {'email': 'a.very.long.address@travellers.example.com', 'expiresAt': '2027-01-01T00:00:00Z', 'isOpened': false})};
        api.language = language.code;
        tester.platformDispatcher.textScaleFactorTestValue = 2;
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        await open(tester, api, at: '/esims/mine/u1', size: const Size(320, 640), language: language);
        await tester.ensureVisible(find.byType(SunButton).first);
        await tester.pumpAndSettle();
        await tester.tap(find.byType(SunButton).first);
        await tester.pumpAndSettle();
        expect(find.byType(QrImageView), findsOneWidget);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('say before buying when it is more than one order takes', (tester) async {
      final api = shop();
      api.esimMatches = (asked) => {'from': '2027-03-30', 'travellers': [
        FakeApi.esimMatch(count: 20, [
          FakeApi.esimOption(count: 20, installations: 3, bundles: [for (final (plan, day) in [('p1', 1), ('p2', 3), ('p1', 5)]) {'planId': plan, 'firstDay': day, 'lastDay': day + 1, 'places': ['FR']}]),
        ]),
      ]};
      await open(tester, api, at: '/esims', size: desktop);
      await suggest(tester, place, 'fra', 'France');
      await planDays(tester, '7');
      await search(tester);
      expect(find.text('You can buy up to 50 eSIMs at a time. This is 60.'), findsOneWidget);
      await press(tester, 'Buy');
      expect(api.calls, isNot(contains('POST v1/esims/quotes')));
    });

    testWidgets('are bought together for devices with different needs', (tester) async {
      final api = shop();
      api.esimMatches = (asked) => {'from': '2027-03-30', 'travellers': [
        FakeApi.esimMatch(count: 2, [
          FakeApi.esimOption(count: 2, installations: 2, bundles: [{'planId': 'p1', 'firstDay': 1, 'lastDay': 3, 'places': ['FR']}, {'planId': 'p2', 'firstDay': 4, 'lastDay': 7, 'places': ['IT']}]),
        ]),
        FakeApi.esimMatch([FakeApi.esimOption(amount: 30, bundles: [{'planId': 'p2', 'firstDay': 1, 'lastDay': 7, 'places': ['FR', 'IT']}])]),
      ]};
      await open(tester, api, at: '/esims', size: desktop);
      await suggest(tester, place, 'fra', 'France');
      await planDays(tester, '7');
      await search(tester);
      expect(find.text('Buy'), findsNothing);
      await tester.ensureVisible(find.text('Choose').first);
      await tester.tap(find.text('Choose').first);
      await tester.pumpAndSettle();
      expect(find.text('2 devices · AUD 25.00'), findsOneWidget);
      await tester.ensureVisible(find.text('Choose').last);
      await tester.tap(find.text('Choose').last);
      await tester.pumpAndSettle();
      expect(find.text('3 devices · AUD 55.00'), findsOneWidget);
      await press(tester, 'Buy');
      expect(api.sent['POST v1/esims/quotes']!['devices'], [
        {'count': 2, 'plans': [{'planId': 'p1', 'versionId': 1, 'places': ['FR'], 'from': '2027-03-30', 'to': '2027-04-01'}, {'planId': 'p2', 'versionId': 1, 'places': ['IT'], 'from': '2027-04-02', 'to': '2027-04-05'}]},
        {'count': 1, 'plans': [{'planId': 'p2', 'versionId': 1, 'places': ['FR', 'IT'], 'from': '2027-03-30', 'to': '2027-04-05'}]},
      ]);
      expect(find.text('2 devices'), findsOneWidget);
      expect(find.text('1 device'), findsOneWidget);
      expect(find.textContaining('Italy'), findsNWidgets(2));
      // The results are still there.
      await press(tester, 'Back');
      expect(find.text('3 devices · AUD 55.00'), findsOneWidget);
    });

    testWidgets('fit a small phone in every language', (tester) async {
      for (final language in Language.values) {
        FakeApi api() => FakeApi(isSignedIn: true, locale: language.code)
          ..esimsEnabled = true
          ..esimCurrencies = ['AUD', 'EUR']
          ..esimPlans = [FakeApi.esimPlan(id: 'p2', name: 'Unlimited Lite, 30 Days, Europe, Unthrottled', megabytes: null, inAll: 50000, kbps: 1250, places: ['FR', 'IT'], hotspot: true, technologies: ['5G']), FakeApi.esimPlan(megabytes: null, days: null, hotspot: false)]
          ..esimMatches = (_) => {'travellers': [
            FakeApi.esimMatch(count: 2, [
              FakeApi.esimOption(count: 2, amount: 1234.5, installations: 2, bundles: [{'planId': 'p1', 'firstDay': 1, 'lastDay': 3, 'places': ['FR']}, {'planId': 'p2', 'firstDay': 4, 'lastDay': 7, 'places': ['IT']}], gaps: [{'place': 'GB', 'firstDay': 2, 'lastDay': 3, 'reason': 'dates_needed'}]),
              FakeApi.esimOption(),
            ], data: {'megabytes': null, 'isUnlimited': true}, isComplete: false),
          ]};
        for (final path in ['/esims/countries', '/esims/regions', '/esims/global', '/esims/country/FR', '/esims/region/europe', '/esims/plans/p2', '/esims', '/esims/cruises']) {
          await open(tester, api(), at: path, language: language, size: const Size(320, 640));
          expect(tester.takeException(), isNull, reason: '$language $path');
          expect(find.byType(EmptyScene), findsNothing, reason: '$language $path');
          if (path == '/esims/cruises') {
            final texts = tester.element(find.byType(EsimPlanner)).texts;
            await choose(tester, texts.whereData, texts.atSeaAndInPort);
            await suggest(tester, field(texts.portOrCountry), 'mars', 'Marseille');
            await choose(tester, texts.tripLength, texts.numberOfDays);
            await search(tester);
            expect(find.widgetWithText(Tag, texts.inPortOnly), findsWidgets, reason: '$language');
            expect(find.widgetWithText(Tag, texts.seaDetails), findsOneWidget, reason: '$language');
            expect(tester.takeException(), isNull, reason: '$language cruise');
          }
          if (path == '/esims') {
            await suggest(tester, place, 'eur', 'Europe');
            expect(tester.takeException(), isNull, reason: '$language checklist');
            await tester.tap(find.byType(SunButton).last);
            await tester.pumpAndSettle();
            final planner = tester.element(find.byType(EsimPlanner));
            await choose(tester, planner.texts.tripLength, planner.texts.numberOfDays);
            await choose(tester, planner.texts.data, planner.texts.fixedData);
            await press(tester, planner.texts.estimate);
            expect(tester.takeException(), isNull, reason: '$language estimator');
            await tester.ensureVisible(find.byType(SunButton).last);
            await tester.pumpAndSettle();
            await tester.tap(find.byType(SunButton).last);
            await tester.pumpAndSettle();
            await press(tester, planner.texts.addDevice);
            await search(tester);
            expect(find.byType(Tag), findsWidgets, reason: '$language');
            expect(tester.takeException(), isNull, reason: '$language results');
          }
          await tester.pumpWidget(const SizedBox());
        }
        final sale = api()..pointsAtCheckoutEnabled = true..esimBalance = 1000;
        await open(tester, sale, at: '/esims/plans/p2', language: language, size: const Size(320, 640));
        final texts = tester.element(find.byType(EsimPlanPage)).texts;
        Future<void> goOn(String label) async {
          await press(tester, label);
          expect(tester.takeException(), isNull, reason: '$language $label');
        }
        await goOn(texts.buy);
        await goOn(texts.usePoints);
        await type(tester, {texts.points: '500'});
        await goOn(texts.apply);
        await tick(tester, texts.devicesReady);
        await goOn(texts.continueToPayment);
        expect(find.text(texts.statusUnpaid), findsOneWidget, reason: '$language');
        await tester.pumpWidget(const SizedBox());
      }
    });
  });

  group('languages', () {
    testWidgets('switches before signing in, and remembers the choice', (tester) async {
      final saved = <Language>[];
      final api = FakeApi();
      await open(tester, api, saved: saved);
      await press(tester, 'English');
      await tester.tap(find.text('العربية'));
      await tester.pumpAndSettle();
      expect(find.text('هل نسيت كلمة المرور؟'), findsOneWidget);
      expect(Directionality.of(tester.element(find.text('هل نسيت كلمة المرور؟'))), TextDirection.rtl);
      expect(saved, [Language.arabic]);
      await press(tester, 'تسجيل الدخول');
      await type(tester, {'البريد الإلكتروني': 'a@b.co', 'كلمة المرور': 'x'});
      await press(tester, 'تسجيل الدخول');
      expect(api.language, 'ar');
    });

    testWidgets('follows the account, and saves a change to it', (tester) async {
      final api = FakeApi(isSignedIn: true, locale: 'vi');
      final session = await open(tester, api, at: '/account');
      expect(find.text('Đăng xuất'), findsOneWidget);
      await session.setLanguage(Language.german);
      await tester.pumpAndSettle();
      expect(find.text('Abmelden'), findsOneWidget);
      expect(api.locale, 'de');
    });

    testWidgets('gives the licence of everything that ships with the app', (tester) async {
      await open(tester, FakeApi(isSignedIn: true), at: '/account', size: desktop);
      await press(tester, 'Open source licences');
      expect(find.byType(LicensePage), findsOneWidget);
      final entries = await tester.runAsync(() => bundledLicences().toList());
      String text(String name) => entries!.singleWhere((entry) => entry.packages.single == name).paragraphs.map((paragraph) => paragraph.text).join(' ');
      expect(text('Soaring Symbols'), allOf(contains('Copyright (c) 2024 Anh Thang'), contains('trademarks')));
      expect(text('Airline logos'), contains('is a trademark'));
      expect(text('Country flags'), contains('catamphetamine'));
      expect(text('Maps of regions'), contains('Natural Earth'));
      expect(text('Gabarito'), contains('SIL OPEN FONT LICENSE'));
      expect(text('Baloo Bhaijaan 2'), contains('SIL OPEN FONT LICENSE'));
      expect(text('Material Icons'), contains('Attribution 4.0 International'));
      expect(text('Roboto'), contains('Apache License'));
    });

    testWidgets('fits every page on a small phone in every language', (tester) async {
      final ticket = FakeApi.ticket(category: 'SupplierCancellationOrRelocation', status: 'Closed', latest: 'See https://example.com/a-rather-long-address-that-has-to-wrap-somewhere', booking: 'b1');
      for (final language in Language.values) {
        final trip = {'id': 'a', 'title': 'Hobart', 'primaryDestination': 'Tasmania', 'startDate': dayOf(DateTime.now().add(const Duration(days: 20))), 'endDate': dayOf(DateTime.now().add(const Duration(days: 23))), 'status': 'Planning'};
        for (final (path, isSignedIn) in [('/sign-in', false), ('/register', false), ('/reset-password', false), ('/trips', true), ('/trips/a', true),
          ('/travellers', true), ('/account', true), ('/rewards', true), ('/trips/a/stays', true), ('/trips/a/flights', true), ('/bookings/b1', true), ('/bookings/b2', true), ('/help', true), ('/help/new', true),
          ('/help/h1', true)]) {
          await open(tester, FakeApi(isSignedIn: isSignedIn, locale: language.code)..trips.add(trip)..bookings.addAll([FakeApi.booking(status: 'Completed'), FakeApi.booking(id: 'b2', status: 'Completed', product: 'Flight')])..tickets.add(ticket)..coupons.add(FakeApi.coupon(code: 'RTGT-${'W' * 35}', kind: 'percentage', value: 12.5, maximum: 1500, minimum: 1200))..rewardsEnabled = true..rewards = FakeApi.points(isMember: true, available: 12000, pending: 500, reserved: 300, value: 120)..activity.add(FakeApi.entry(1, title: 'Harbour Hotel')), at: path, language: language, size: const Size(320, 640));
          expect(tester.takeException(), isNull, reason: '$language $path');
          if (path == '/trips/a/flights') {
            for (final (index, city) in ['Sydney (SYD)', 'Hobart (HBA)'].indexed) {
              await suggest(tester, find.byType(TextField).at(index), city.substring(0, 3), city);
            }
            await tester.ensureVisible(find.byType(SunButton).first);
            await tester.pumpAndSettle();
            await tester.tap(find.byType(SunButton).first);
            await tester.pumpAndSettle();
            expect(find.textContaining('9:05'), findsOneWidget, reason: '$language');
            expect(tester.takeException(), isNull, reason: '$language flight results');
            await tester.ensureVisible(find.byType(SunButton).at(1));
            await tester.pumpAndSettle();
            await tester.tap(find.byType(SunButton).at(1));
            await tester.pumpAndSettle();
            expect(find.byType(FlightView), findsOneWidget, reason: '$language');
            expect(tester.takeException(), isNull, reason: '$language flight checkout');
          }
          if (path == '/trips/a/stays') {
            // On to the results, a hotel and the checkout.
            for (final (step, index) in [('results', 0), ('hotel', 1), ('checkout', 0)]) {
              final button = find.byType(SunButton).at(index);
              await tester.ensureVisible(button);
              await tester.pumpAndSettle();
              await tester.tap(button);
              await tester.pumpAndSettle();
              expect(tester.takeException(), isNull, reason: '$language $step');
            }
            expect(find.byType(CheckoutPage), findsOneWidget);
          }
          await tester.pumpWidget(const SizedBox());
        }
      }
    });

    testWidgets('write stays, dates and amounts in the customer\'s language', (tester) async {
      final start = DateTime.now().add(const Duration(days: 20));
      final trip = {'id': 'a', 'title': 'Hobart', 'primaryDestination': 'Hobart', 'startDate': dayOf(start), 'endDate': dayOf(start.add(const Duration(days: 3))), 'status': 'Planning'};
      await open(tester, FakeApi(isSignedIn: true, locale: 'ar')..trips.add(trip), at: '/trips/a/stays', language: Language.arabic);
      expect(find.textContaining(DateFormat('EEE d MMM', 'ar').format(start)), findsOneWidget);
      await press(tester, 'بحث');
      expect(find.text('\u2066Queen room\u2069'), findsWidgets);
      expect(find.widgetWithText(Tag, 'يشمل الإفطار'), findsWidgets);
      expect(find.text('من AUD 450.50'), findsWidgets);
      expect(find.text('\u20661 Quay Street\u2069'), findsWidgets);
    });

    test('are all fully translated', () {
      Set<String> keys(String name) => {
            for (final key in (jsonDecode(File('lib/l10n/app_$name.arb').readAsStringSync()) as Map<String, dynamic>).keys)
              if (!key.startsWith('@')) key,
          };
      final all = keys('en');
      for (final language in Language.values.where((language) => language != Language.english)) {
        expect(keys(language.locale.languageCode), all, reason: language.label);
      }
    });

    test('start from what the device asks for', () {
      expect(Language.forDevice(const [Locale('fr'), Locale('it', 'CH')]), Language.italian);
      expect(Language.forDevice(const [Locale('zh', 'TW'), Locale('es')]), Language.spanish);
      expect(Language.forDevice(const [Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hans', countryCode: 'HK')]), Language.chinese);
      expect(Language.forDevice(const [Locale('fr')]), Language.english);
    });
  });
}
