import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import 'l10n/app_localizations.dart';
import 'booking.dart';
import 'screens/account.dart';
import 'screens/activities.dart';
import 'screens/bookings.dart';
import 'screens/checkout.dart';
import 'screens/esim_checkout.dart';
import 'screens/esims.dart';
import 'screens/my_esims.dart';
import 'screens/help.dart';
import 'screens/payout.dart';
import 'screens/register.dart';
import 'screens/reset_password.dart';
import 'screens/rewards.dart';
import 'screens/hotel.dart';
import 'screens/search.dart';
import 'screens/sign_in.dart';
import 'screens/travellers.dart';
import 'screens/trip_esims.dart';
import 'screens/trips.dart';
import 'session.dart';
import 'stay_change.dart';
import 'theme.dart';
import 'widgets.dart';

class RtgtApp extends StatefulWidget {
  const RtgtApp({super.key, required this.session, this.initialLocation});

  final Session session;
  final String? initialLocation;

  @override
  State<RtgtApp> createState() => _RtgtAppState();
}

class _RtgtAppState extends State<RtgtApp> {
  late final GoRouter _router = _createRouter(widget.session, widget.initialLocation);

  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(onResume: () => unawaited(widget.session.cameBack()));
    useOneKindOfDigits();
    unawaited(widget.session.start());
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _router.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => SessionScope(
        session: widget.session,
        child: ListenableBuilder(listenable: widget.session, builder: (context, _) => MaterialApp.router(
          onGenerateTitle: (context) => context.texts.brand,
          debugShowCheckedModeBanner: false,
          theme: brandTheme(widget.session.language),
          routerConfig: _router,
          locale: widget.session.language.locale,
          localizationsDelegates: const [Texts.delegate, ...GlobalMaterialLocalizations.delegates],
          supportedLocales: Texts.supportedLocales,
        )),
      );
}

const _entryPaths = {'/sign-in', '/register', '/confirm-email', '/reset-password'};

GoRouter _createRouter(Session session, String? initialLocation) {
  String withFrom(String path, GoRouterState state) {
    final at = state.uri;
    final keepsPage = at.path.length > 1 && (path == '/loading' || !_entryPaths.contains(at.path));
    final from = at.queryParameters['from'] ?? (keepsPage ? at.toString() : null);
    return from == null ? path : Uri(path: path, queryParameters: {'from': from}).toString();
  }

  return GoRouter(
    initialLocation: initialLocation,
    refreshListenable: session,
    redirect: (context, state) {
      final path = state.uri.path;
      // For people without an account, and the same for those who have one.
      if (path == claimPath) return null;
      switch (session.status) {
        case SessionStatus.loading || SessionStatus.unavailable:
          return path == '/loading' ? null : session.hasSignedOut ? '/loading' : withFrom('/loading', state);
        case SessionStatus.signedOut:
          if (path == '/register' && !session.registrationOpen) return '/sign-in';
          if (_entryPaths.contains(path)) return null;
          // A page asked for before the session was known, such as a link to register.
          final from = state.uri.queryParameters['from'];
          if (path == '/loading' && _entryPaths.contains(Uri.tryParse(from ?? '')?.path)) return from;
          return session.hasSignedOut ? '/sign-in' : withFrom('/sign-in', state);
        case SessionStatus.needsProfile:
          return path == '/welcome' ? null : withFrom('/welcome', state);
        case SessionStatus.signedIn:
          if (!_entryPaths.contains(path) && !const {'/', '/loading', '/welcome'}.contains(path)) return null;
          final from = Uri.tryParse(state.uri.queryParameters['from'] ?? '');
          // Only ever a page of this app.
          final isOurs = from != null && !from.hasScheme && !from.hasAuthority && from.path.startsWith('/') &&
              !_entryPaths.contains(from.path) && !const {'/', '/loading', '/welcome'}.contains(from.path);
          return isOurs ? from.toString() : '/trips';
      }
    },
    errorBuilder: (context, state) => Scaffold(
      body: Center(
        child: EmptyScene(scene: 'error', message: context.texts.pageNotFound,
            action: SunButton(label: context.texts.goToTrips, onPressed: () => context.go('/trips'))),
      ),
    ),
    routes: [
      GoRoute(path: '/', builder: (_, _) => const LoadingPage()),
      // Without a transition, so that the page before is gone once this one shows, and can open again right after.
      GoRoute(path: '/loading', pageBuilder: (_, state) => NoTransitionPage(key: state.pageKey, child: const LoadingPage())),
      GoRoute(path: '/sign-in', builder: (_, state) => SignInPage(passwordChanged: state.uri.queryParameters.containsKey('changed'))),
      GoRoute(path: '/register', builder: (_, _) => const RegisterPage()),
      GoRoute(path: '/confirm-email', builder: (_, state) => _OpenedWith<NewAccount>(
          state.extra, builder: (account) => account == null ? const SignInPage() : ConfirmEmailPage(account: account))),
      GoRoute(path: claimPath, builder: (_, state) => ClaimPage(state.uri.fragment, key: ValueKey(state.uri.fragment))),
      GoRoute(path: '/reset-password', builder: (_, _) => const ResetPasswordPage()),
      GoRoute(path: '/welcome', builder: (_, _) => const WelcomePage()),
      ShellRoute(
        pageBuilder: (context, state, child) => NoTransitionPage(key: state.pageKey, child: AppFrame(path: state.uri.path, child: child)),
        routes: [
          for (final (path, page) in [('/trips', const TripsPage()), ('/travellers', const TravellersPage()), ('/account', const AccountPage()),
              ('/help', const HelpPage()), (myEsimsPath, const MyEsimsPage())])
            GoRoute(path: path, pageBuilder: (_, state) => NoTransitionPage(key: state.pageKey, child: PageBody(page))),
          for (final (path, page) in [('/rewards', const RewardsPage()), ('/rewards/payout', const PayoutPage())])
            GoRoute(
              path: path,
              // While the programme is off this is an address like any that does not exist.
              redirect: (_, _) => session.rewardsEnabled ? null : throw GoException('points are off'),
              pageBuilder: (_, state) => NoTransitionPage(key: state.pageKey, child: PageBody(page))),
          for (final (path, page) in <(String, Widget Function(GoRouterState))>[
            for (final section in EsimSection.values) (section.address, (_) => EsimsPage(section)),
            ('/esims/country/:code', (state) => EsimCountryPage(state.pathParameters['code']!)), ('/esims/region/:key', (state) => EsimRegionPage(state.pathParameters['key']!)),
            ('/esims/plans/:id', (state) => EsimPlanPage(state.pathParameters['id']!)), ('/esims/quotes/:id', (state) => EsimCheckoutPage(state.pathParameters['id']!)),
            ('$myEsimsPath/:id/top-ups', (state) => TopUpsPage(state.pathParameters['id']!)),
            ('/trips/:id/esims', (state) => TripEsimsPage(state.pathParameters['id']!)), ('/esims/orders/:id', (state) => EsimOrderPage(state.pathParameters['id']!)),
          ])
            GoRoute(
              path: path,
              redirect: (_, _) {
                final isOpen = session.esimsEnabled && (path != EsimSection.cruises.address || session.esimCruisesEnabled) && (!path.endsWith('/top-ups') || session.esimTopUpsEnabled);
                return isOpen ? null : throw GoException('this part of the eSIM shop is closed');
              },
              pageBuilder: (_, state) => NoTransitionPage(key: state.pageKey, child: PageBody(key: _addressOf(state), page(state)))),
          GoRoute(path: '/trips/:id', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(key: _addressOf(state), TripPage(id: state.pathParameters['id']!)))),
          GoRoute(path: '$myEsimsPath/:id', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(key: _addressOf(state), MyEsimPage(state.pathParameters['id']!)))),
          for (final (path, isFlight) in [('stays', false), ('flights', true)])
            GoRoute(
              path: '/trips/:id/$path',
              // While they are not sold there is nothing to look for.
              redirect: (_, state) => (isFlight ? session.flightsEnabled : session.hotelsEnabled) ? null : '/trips/${state.pathParameters['id']}',
              pageBuilder: (_, state) => NoTransitionPage(
                key: state.pageKey, child: PageBody(SearchPage(key: state.pageKey, tripId: state.pathParameters['id']!, isFlight: isFlight, isBoth: session.flightsEnabled && state.uri.queryParameters.containsKey(bothParameter))))),
          for (final (path, page) in <(String, Widget Function(GoRouterState))>[
            ('activities', (state) => ActivitySearchPage(key: state.pageKey, tripId: state.pathParameters['id']!)),
            ('activities/:activity', (state) => ActivityPage(
                key: state.pageKey, tripId: state.pathParameters['id']!, id: state.pathParameters['activity']!, from: DateTime.tryParse(state.uri.queryParameters['day'] ?? ''))),
          ])
            GoRoute(
              path: '/trips/:id/$path', redirect: (_, state) => session.activitiesEnabled ? null : '/trips/${state.pathParameters['id']}',
              pageBuilder: (_, state) => NoTransitionPage(key: state.pageKey, child: PageBody(page(state)))),
          GoRoute(path: '/trips/:id/stays/:offer', redirect: (_, state) => session.hotelsEnabled ? null : '/trips/${state.pathParameters['id']}', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(HotelPage(key: state.pageKey, tripId: state.pathParameters['id']!, offerId: state.pathParameters['offer']!, isBoth: session.flightsEnabled && state.uri.queryParameters.containsKey(bothParameter))))),
          GoRoute(
            path: '/trips/:id/checkout',
            // Prices are held for minutes, so there is nothing to come back to after a reload.
            redirect: (_, state) => state.extra is Choice ? null : '/trips/${state.pathParameters['id']}',
            pageBuilder: (_, state) => NoTransitionPage(
                key: state.pageKey, child: PageBody(_OpenedWith<Choice>(state.extra, builder: (choice) => choice == null
                    ? TripPage(id: state.pathParameters['id']!) : CheckoutPage(tripId: state.pathParameters['id']!, choice: choice))))),
          GoRoute(path: '/bookings/:id/change', redirect: (_, state) => session.hotelsEnabled ? null : '/bookings/${state.pathParameters['id']}', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(key: _addressOf(state), StayChangePage(state.pathParameters['id']!)))),
          GoRoute(path: '/bookings/:id', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(key: _addressOf(state), BookingPage(id: state.pathParameters['id']!)))),
          GoRoute(path: '/help/new', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(NewRequestPage(bookingId: state.uri.queryParameters['booking'])))),
          GoRoute(path: '/help/:id', pageBuilder: (_, state) => NoTransitionPage(
              key: state.pageKey, child: PageBody(key: _addressOf(state), RequestPage(id: state.pathParameters['id']!)))),
        ],
      ),
    ],
  );
}

/// Holds what a page was opened with, for as long as the page is open. The router forgets it whenever the session changes, and leaves
/// nothing of it in the browser's history, where the next person would find it.
class _OpenedWith<T extends Object> extends StatefulWidget {
  const _OpenedWith(this.given, {required this.builder});

  final Object? given;

  /// Without it after a reload, or the browser's back and forward buttons.
  final Widget Function(T? given) builder;

  @override
  State<_OpenedWith<T>> createState() => _OpenedWithState<T>();
}

class _OpenedWithState<T extends Object> extends State<_OpenedWith<T>> {
  T? _given;

  @override
  void initState() {
    super.initState();
    _take();
  }

  @override
  void didUpdateWidget(_OpenedWith<T> old) {
    super.didUpdateWidget(old);
    _take();
  }

  void _take() {
    if (widget.given case final T given) _given = given;
  }

  @override
  Widget build(BuildContext context) => widget.builder(_given);
}

/// A route keeps its page key whatever the ID, so without this a page opened from another of its kind would still show the first.
Key _addressOf(GoRouterState state) => ValueKey(state.uri.path);

class LoadingPage extends StatelessWidget {
  const LoadingPage({super.key});

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    return Scaffold(
      body: Center(
        child: session.status == SessionStatus.unavailable
            ? EmptyScene(scene: 'error', message: context.texts.errorOffline,
                action: SunButton(label: context.texts.retry, onPressed: session.start))
            : const CircularProgressIndicator(),
      ),
    );
  }
}

/// A signed-in page: centred, and scrolling by itself. It starts anew for another person.
class PageBody extends StatelessWidget {
  const PageBody(this.child, {super.key});

  final Widget child;

  @override
  Widget build(BuildContext context) => PageScroll(
        key: ValueKey(context.session.customerId),
        padding: EdgeInsets.symmetric(horizontal: context.isWide ? 32 : 18, vertical: context.isWide ? 40 : 24),
        child: Center(child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 1120), child: SizedBox(width: double.infinity, child: child))),
      );
}

/// The header, and the way around: links along the top, or a bar at the bottom of a phone.
class AppFrame extends StatelessWidget {
  const AppFrame({super.key, required this.path, required this.child});

  final String path;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final places = [
      ('/trips', texts.trips, Icons.luggage_outlined), if (context.session.esimsEnabled) ('/esims', texts.esims, Icons.sim_card_outlined), ('/travellers', texts.travellers, Icons.group_outlined),
      ('/help', texts.help, Icons.help_outline), ('/account', texts.account, Icons.person_outline),
    ];
    final place = path.startsWith('/bookings') ? '/trips' : path.startsWith('/rewards') || (path.startsWith(myEsimsPath) && !context.session.esimsEnabled) ? '/account' : path;
    final selected = places.indexWhere((shown) => place.startsWith(shown.$1));
    return Scaffold(
      body: Column(children: [
        Container(
          decoration: const BoxDecoration(color: Brand.white, border: Border(bottom: Brand.border)),
          padding: EdgeInsets.fromLTRB(context.isWide ? 32 : 18, 12 + MediaQuery.paddingOf(context).top, context.isWide ? 32 : 18, 12),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 1120, minHeight: 48),
              child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                Flexible(
                  child: Semantics(
                    link: true,
                    child: InkWell(
                      onTap: () => context.go('/trips'), borderRadius: BorderRadius.circular(13),
                      child: const Padding(padding: EdgeInsets.all(3), child: BrandName()),
                    ),
                  ),
                ),
                if (context.isWide)
                  Row(children: [
                    for (final (index, (path, label, _)) in places.indexed)
                      Semantics(
                        selected: index == selected,
                        child: TextButton(
                          onPressed: () => context.go(path),
                          style: TextButton.styleFrom(foregroundColor: Brand.ink, padding: const EdgeInsets.symmetric(horizontal: 16)),
                          child: Container(
                            padding: const EdgeInsets.symmetric(vertical: 4),
                            decoration: BoxDecoration(
                              border: Border(bottom: BorderSide(color: index == selected ? Brand.sunShade : Colors.transparent, width: 4))),
                            child: Text(label),
                          ),
                        ),
                      ),
                  ]),
              ]),
            ),
          ),
        ),
        Expanded(child: child),
      ]),
      bottomNavigationBar: context.isWide
          ? null
          : DecoratedBox(
              decoration: const BoxDecoration(border: Border(top: Brand.border)),
              child: NavigationBar(
                height: 68, selectedIndex: selected < 0 ? 0 : selected, onDestinationSelected: (index) => context.go(places[index].$1),
                destinations: [for (final (_, label, icon) in places) NavigationDestination(icon: Icon(icon), label: label)],
              ),
            ),
    );
  }
}
