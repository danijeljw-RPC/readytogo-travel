import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart' show FontLoader, rootBundle;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rtgt_app/api.dart';
import 'package:rtgt_app/app.dart';
import 'package:rtgt_app/language.dart';
import 'package:rtgt_app/session.dart';

import 'fake_api.dart';

void main() {
  setUpAll(() async {
    for (final (family, file) in [('Gabarito', 'gabarito/Gabarito'), ('Baloo Bhaijaan 2', 'baloo/BalooBhaijaan2')]) {
      await (FontLoader(family)..addFont(rootBundle.load('assets/fonts/$file.ttf'))).load();
    }
  });

  const phone = Size(360, 740);
  const desktop = Size(1280, 800);

  Future<Session> open(WidgetTester tester, FakeApi api, {String at = '/', Size size = phone, Language language = Language.english, List<Language>? saved}) async {
    tester.view
      ..physicalSize = size
      ..devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final session = Session(Api(api.client, Uri.parse('https://app.example.com/')), language: language, saveLanguage: saved?.add);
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

  group('languages', () {
    testWidgets('switches before signing in, and remembers the choice', (tester) async {
      final saved = <Language>[];
      await open(tester, FakeApi(), saved: saved);
      await press(tester, 'English');
      await tester.tap(find.text('العربية'));
      await tester.pumpAndSettle();
      expect(find.text('هل نسيت كلمة المرور؟'), findsOneWidget);
      expect(Directionality.of(tester.element(find.text('هل نسيت كلمة المرور؟'))), TextDirection.rtl);
      expect(saved, [Language.arabic]);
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

    testWidgets('fits every page on a small phone in every language', (tester) async {
      for (final language in Language.values) {
        final trip = {'id': 'a', 'title': 'Hobart', 'primaryDestination': 'Tasmania', 'startDate': '2027-01-09', 'endDate': '2027-01-12', 'status': 'Planning'};
        for (final (path, isSignedIn) in [('/sign-in', false), ('/register', false), ('/reset-password', false), ('/trips', true), ('/trips/a', true),
          ('/travellers', true), ('/account', true)]) {
          await open(tester, FakeApi(isSignedIn: isSignedIn, locale: language.code)..trips.add(trip), at: path, language: language, size: const Size(320, 640));
          expect(tester.takeException(), isNull, reason: '$language $path');
          await tester.pumpWidget(const SizedBox());
        }
      }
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
