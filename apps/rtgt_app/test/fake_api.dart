import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// Stands in for the API, with one account and the answers the real one gives.
class FakeApi {
  FakeApi({this.isSignedIn = false, this.hasProfile = true, this.registrationOpen = true, this.locale = 'en-AU'});

  static const email = 'traveller@example.com';
  static const password = 'a long enough password';
  static const code = '12345678';

  bool isSignedIn;
  bool hasProfile;
  bool registrationOpen;
  bool isOffline = false;
  bool isClosed = false;
  bool isVerified = true;
  bool hasTwoStep = false;
  String locale;
  final trips = <Map<String, Object?>>[];
  final travellers = <Map<String, Object?>>[];
  final calls = <String>[];

  late final http.Client client = MockClient((request) async {
    if (isOffline) throw http.ClientException('offline');
    final call = '${request.method} ${request.url.path.substring('/api/'.length)}';
    calls.add(call);
    final body = request.body.isEmpty ? const <String, dynamic>{} : jsonDecode(request.body) as Map<String, dynamic>;
    final (status, answer) = _answer(call, body);
    return http.Response.bytes(answer == null && status == 204 ? const [] : utf8.encode(jsonEncode(answer)), status);
  });

  (int, Object?) _answer(String call, Map<String, dynamic> body) {
    (int, Object?) refused(int status, String code) => (status, {'code': code});
    if (call.contains(' v1/') && !call.endsWith('v1/platform') && !isSignedIn) return refused(401, 'request_failed');
    switch (call) {
      case 'GET v1/platform':
        return (200, {'registrationOpen': registrationOpen});
      case 'GET auth/get-session':
        return (200, isSignedIn ? {'user': {'email': email, 'twoFactorEnabled': hasTwoStep}} : null);
      case 'POST auth/sign-in/email':
        if (body['password'] != password) return refused(401, 'INVALID_EMAIL_OR_PASSWORD');
        if (!isVerified) return refused(403, 'EMAIL_NOT_VERIFIED');
        if (hasTwoStep) return (200, {'twoFactorRedirect': true});
        isSignedIn = true;
        return (200, {'user': {'email': email}});
      case 'POST auth/two-factor/verify-totp' || 'POST auth/two-factor/verify-backup-code':
        if (body['code'] != code) return refused(401, 'INVALID_CODE');
        isSignedIn = hasTwoStep = true;
        return (200, const {});
      case 'POST auth/two-factor/enable':
        if (body['password'] != password) return refused(400, 'INVALID_PASSWORD');
        return (200, {'totpURI': 'otpauth://totp/Ready:$email?secret=SETUPKEY&issuer=Ready', 'backupCodes': ['one-1', 'two-2']});
      case 'POST auth/sign-up/email':
        isVerified = hasProfile = false;
        return (200, const {});
      case 'POST auth/email-otp/verify-email':
        if (body['otp'] != code) return refused(400, 'INVALID_OTP');
        isVerified = true;
        return (200, const {});
      case 'POST auth/email-otp/send-verification-otp' || 'POST auth/email-otp/request-password-reset':
        return (200, const {});
      case 'POST auth/email-otp/reset-password':
        return body['otp'] == code ? (200, const {}) : refused(400, 'INVALID_OTP');
      case 'POST auth/sign-out':
        isSignedIn = false;
        return (200, const {});
      case 'GET v1/me':
        return hasProfile ? (200, {'status': isClosed ? 'Closed' : 'Active', 'preferredLocale': locale}) : refused(404, 'profile_not_found');
      case 'PUT v1/me':
        hasProfile = true;
        locale = body['preferredLocale'] as String;
        return (200, {'status': 'Active', 'preferredLocale': locale});
      case 'GET v1/trips':
        return (200, trips);
      case 'POST v1/trips':
        trips.add({...body, 'id': 'trip-${trips.length + 1}', 'status': 'Planning'});
        return (201, trips.last);
      case 'GET v1/travellers':
        return (200, travellers);
      case 'POST v1/travellers':
        travellers.add({...body, 'id': 'traveller-${travellers.length + 1}'});
        return (201, travellers.last);
    }
    if (call.startsWith('GET v1/trips/')) {
      final found = trips.where((trip) => call.endsWith('/${trip['id']}')).firstOrNull;
      return found == null ? refused(404, 'trip_not_found') : (200, found);
    }
    return refused(404, 'route_not_found');
  }
}
