import 'package:flutter/widgets.dart';

import 'api.dart';
import 'files.dart';
import 'language.dart';
import 'rewards.dart';

enum SessionStatus { loading, unavailable, signedOut, needsProfile, signedIn }

/// What signing in led to.
enum SignInStep { done, needsCode, needsEmailConfirmed }

/// Setting up an authenticator app.
class TwoStepSetup {
  const TwoStepSetup(this.address, this.backupCodes);

  /// What the QR code holds.
  final String address;
  final List<String> backupCodes;

  String get key => Uri.parse(address).queryParameters['secret'] ?? '';
}

/// Who is signed in. The router follows it.
class Session extends ChangeNotifier {
  Session(this.api, {this.language = Language.english, this.saveLanguage, required this.openPage, required this.openLink, required this.pickFiles}) {
    api
      ..onSignedOut = _ended
      ..language = language.code;
  }

  final Api api;

  /// Leaves the app for a page of ours, such as the payment page.
  final Future<void> Function(Uri page) openPage;

  /// Opens someone else's page, and leaves the app where it is.
  final Future<void> Function(Uri link) openLink;

  /// Asks the person to choose files on their device.
  final Future<List<PickedFile>> Function() pickFiles;

  /// Remembers the choice on this device.
  final void Function(Language language)? saveLanguage;

  Language language;

  SessionStatus status = SessionStatus.loading;
  /// Whose pages these are. Null until they have a profile.
  String? customerId;
  String email = '';
  String name = '';
  bool hasTwoStep = false;

  /// Kept in the account, to fill in the next booking.
  Contact contact = const Contact();
  bool registrationOpen = false;
  bool couponsEnabled = false;
  bool rewardsEnabled = false;
  bool pointsAtCheckoutEnabled = false;
  bool esimsEnabled = false;
  bool esimCruisesEnabled = false;
  bool esimTopUpsEnabled = false;
  bool hotelsEnabled = true;
  bool flightsEnabled = true;
  bool flightDatesEnabled = false;
  bool activitiesEnabled = false;

  /// What eSIMs are shown in, for as long as the app is open.
  String shopCurrency = 'AUD';

  /// Set when the person chose to leave, or somebody else took their place, so whoever is next starts afresh.
  bool hasSignedOut = false;

  /// Set when the person signed in to an account that they had closed.
  bool isClosed = false;

  Future<void> start() async {
    status = SessionStatus.loading;
    notifyListeners();
    try {
      final platform = await api.get('v1/platform') as Map<String, dynamic>;
      registrationOpen = platform['registrationOpen'] == true;
      couponsEnabled = platform['couponsEnabled'] == true;
      rewardsEnabled = platform['rewardsEnabled'] == true;
      pointsAtCheckoutEnabled = platform['pointsAtCheckoutEnabled'] == true;
      esimsEnabled = platform['esimsEnabled'] == true;
      esimCruisesEnabled = platform['esimCruisesEnabled'] == true;
      esimTopUpsEnabled = platform['esimTopUpsEnabled'] == true;
      hotelsEnabled = platform['hotelsEnabled'] != false;
      flightsEnabled = platform['flightsEnabled'] != false;
      flightDatesEnabled = platform['flightDatesEnabled'] == true;
      activitiesEnabled = platform['experiencesEnabled'] == true;
      await _load();
    } on ApiFailure {
      status = SessionStatus.unavailable;
      notifyListeners();
    }
  }

  void _useLanguage(Language chosen) {
    if (chosen == language) return;
    language = chosen;
    api.language = chosen.code;
    saveLanguage?.call(chosen);
  }

  Future<void> setLanguage(Language chosen) async {
    _useLanguage(chosen);
    notifyListeners();
    if (status != SessionStatus.signedIn) return;
    try {
      await _saveProfile();
    } on ApiFailure {
      // The page is already in the new language, and this device remembers it.
    }
  }

  Future<void> _saveProfile() => api.put('v1/me', {'preferredLocale': language.code, 'adultConfirmed': true});

  Future<void> _load() async {
    api.era++;
    final found = await api.get('auth/get-session') as Map<String, dynamic>?;
    if (found == null) return _ended();
    final user = found['user'] as Map<String, dynamic>;
    email = user['email'] as String;
    name = user['name'] as String? ?? '';
    hasTwoStep = user['twoFactorEnabled'] == true;
    isClosed = false;
    hasSignedOut = false;
    try {
      final profile = await api.get('v1/me') as Map<String, dynamic>;
      customerId = profile['id'] as String;
      if (profile['status'] != 'Active') {
        isClosed = true;
        return await signOut();
      }
      contact = Contact.fromJson(profile['contact'] as Map<String, dynamic>?);
      status = SessionStatus.signedIn;
      // The account's language wins, so it follows the customer between devices.
      final chosen = Language.of(profile['preferredLocale'] as String?);
      if (chosen != null) _useLanguage(chosen);
    } on ApiFailure catch (failure) {
      if (failure.code != 'profile_not_found') rethrow;
      customerId = null;
      status = SessionStatus.needsProfile;
    }
    notifyListeners();
  }

  void _ended() {
    status = SessionStatus.signedOut;
    _forget();
    notifyListeners();
  }

  void _forget() {
    api.era++;
    email = '';
    contact = const Contact();
    hasTwoStep = false;
  }

  /// Asks whether the person these pages belong to is still the one who is signed in. Browser tabs share the session, so
  /// another tab can change that. When it is somebody else, or nobody, this starts afresh and answers false.
  /// Fails, and changes nothing, when the API cannot tell. Each call asks anew, because an earlier answer may already be out of date.
  Future<bool> isSamePerson() async {
    if (status != SessionStatus.signedIn && status != SessionStatus.needsProfile) return false;
    final asked = api.era;
    String? found;
    try {
      final profile = await api.get('v1/me') as Map<String, dynamic>;
      found = profile['status'] == 'Active' ? profile['id'] as String : null;
    } on ApiFailure catch (failure) {
      // The API has already said that nobody is, and the session has ended.
      if (failure.status == 401) return false;
      if (failure.code != 'profile_not_found') rethrow;
    }
    if (api.era != asked) return false;
    if (found == customerId) return true;
    _forget();
    hasSignedOut = true;
    status = SessionStatus.loading;
    notifyListeners();
    // The router only leaves the page with a frame, and has to be gone before the next person is known.
    await WidgetsBinding.instance.endOfFrame;
    await start();
    return false;
  }

  Future<bool>? _asking;

  /// The app or its tab is in front again. Coming back twice is one question.
  Future<void> cameBack() async {
    if (status != SessionStatus.signedIn && status != SessionStatus.needsProfile) return;
    try {
      await (_asking ??= isSamePerson().whenComplete(() => _asking = null));
    } on ApiFailure {
      // Nobody can tell, so the page stays. What matters asks again before it is sent.
    }
  }

  /// The page that saves is the only one showing it, and telling the router would reload a checkout.
  Future<void> saveContact(Contact next) async {
    final answer = await api.put('v1/me/contact', {for (final MapEntry(:key, :value) in next.toJson().entries) key: value == '' ? null : value});
    contact = Contact.fromJson(answer as Map<String, dynamic>);
  }

  Future<SignInStep> signIn(String email, String password) async {
    isClosed = false;
    try {
      final answer = await api.post('auth/sign-in/email', {'email': email, 'password': password}) as Map<String, dynamic>;
      if (answer['twoFactorRedirect'] == true) return SignInStep.needsCode;
    } on ApiFailure catch (failure) {
      if (failure.code == 'EMAIL_NOT_VERIFIED') return SignInStep.needsEmailConfirmed;
      rethrow;
    }
    await _load();
    return SignInStep.done;
  }

  Future<void> enterTwoStepCode(String code, {required bool isBackup}) async {
    await api.post(isBackup ? 'auth/two-factor/verify-backup-code' : 'auth/two-factor/verify-totp', {'code': code});
    await _load();
  }

  Future<void> register(String name, String email, String password) =>
      api.post('auth/sign-up/email', {'name': name, 'email': email, 'password': password});
  Future<void> sendEmailCode(String email) =>
      api.post('auth/email-otp/send-verification-otp', {'email': email, 'type': 'email-verification'});
  Future<void> confirmEmail(String email, String code) => api.post('auth/email-otp/verify-email', {'email': email, 'otp': code});

  Future<void> sendPasswordCode(String email) => api.post('auth/email-otp/request-password-reset', {'email': email});
  Future<void> resetPassword(String email, String code, String password) =>
      api.post('auth/email-otp/reset-password', {'email': email, 'otp': code, 'password': password});

  Future<void> createProfile() async {
    await _saveProfile();
    await _load();
  }

  Future<TwoStepSetup> startTwoStep(String password) async {
    final answer = await api.post('auth/two-factor/enable', {'password': password, 'method': 'totp'}) as Map<String, dynamic>;
    return TwoStepSetup(answer['totpURI'] as String, (answer['backupCodes'] as List).cast<String>());
  }

  Future<void> finishTwoStep(String code) async {
    await api.post('auth/two-factor/verify-totp', {'code': code});
    hasTwoStep = true;
    notifyListeners();
  }

  Future<void> stopTwoStep(String password) async {
    await api.post('auth/two-factor/disable', {'password': password});
    hasTwoStep = false;
    notifyListeners();
  }

  Future<void> signOut() async {
    await api.post('auth/sign-out');
    hasSignedOut = true;
    _ended();
  }

  /// Returns the points that would be lost, when there are any and [pointsLost] is not their number. The account is open then.
  Future<LostPoints?> closeAccount({int? pointsLost}) async {
    try {
      await api.post('v1/me/close', {'pointsLost': ?pointsLost});
    } on ApiFailure catch (failure) {
      if (failure.code != 'points_would_be_lost') rethrow;
      return lostPoints(failure.details);
    }
    await signOut();
    return null;
  }
}
