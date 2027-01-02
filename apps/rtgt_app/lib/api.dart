import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

/// The API refused a request, or could not be reached.
class ApiFailure implements Exception {
  const ApiFailure(this.status, this.code, [this.details = const {}]);
  const ApiFailure.offline() : this(0, 'OFFLINE');

  final int status;
  final String code;

  /// The rest of the API's answer.
  final Map<String, dynamic> details;

  @override
  String toString() => 'ApiFailure($status, $code)';
}

/// Calls the API at one address. On the web the browser attaches the session cookie, which this code never sees.
/// Mobile will pass a client that adds a token.
class Api {
  Api(this._client, this.base);

  final http.Client _client;
  final Uri base;

  /// The language that emails are written in when nobody is signed in yet.
  String? language;

  /// Called when the API no longer knows who is asking.
  void Function()? onSignedOut;

  /// Counts the sign-ins, sign-outs and profile loads. An answer to a question from before the last one says nothing about who is here now.
  int era = 0;

  Future<dynamic> get(String path) => _send('GET', path);
  Future<dynamic> post(String path, [Object? body]) => _send('POST', path, body ?? const <String, Object?>{});

  /// For requests that must take effect only once, however often the network repeats them.
  /// With a [key] of its own, a request can be sent again after its answer was lost.
  Future<dynamic> postOnce(String path, [Object? body, String? key]) => _send('POST', path, body ?? const <String, Object?>{}, key ?? newKey());
  Future<dynamic> put(String path, Object body) => _send('PUT', path, body);
  Future<dynamic> putOnce(String path, Object body, [String? key]) => _send('PUT', path, body, key ?? newKey());
  Future<dynamic> delete(String path) => _send('DELETE', path);

  /// Sends a file as it is. Big ones take a while on a phone.
  Future<dynamic> upload(String path, String name, Uint8List bytes) {
    final request = http.Request('POST', base.resolve('/api/$path'))
      ..headers['content-type'] = 'application/octet-stream'
      ..headers['x-file-name'] = Uri.encodeComponent(name)
      ..bodyBytes = bytes;
    return _answer(request, path, const Duration(minutes: 5));
  }

  static String newKey() {
    final random = Random.secure();
    return [for (var i = 0; i < 16; i++) random.nextInt(256).toRadixString(16).padLeft(2, '0')].join();
  }

  Future<dynamic> _send(String method, String path, [Object? body, String? key]) async {
    final request = http.Request(method, base.resolve('/api/$path'));
    if (language case final language?) request.headers['accept-language'] = language;
    if (key != null) request.headers['idempotency-key'] = key;
    if (body != null) {
      request
        ..headers['content-type'] = 'application/json'
        ..bodyBytes = utf8.encode(jsonEncode(body));
    }
    return _answer(request, path, const Duration(seconds: 60));
  }

  Future<dynamic> _answer(http.Request request, String path, Duration patience) async {
    final asked = era;
    final http.Response response;
    try {
      response = await http.Response.fromStream(await _client.send(request).timeout(patience));
    } on Exception {
      throw const ApiFailure.offline();
    }
    final dynamic answer;
    try {
      answer = response.bodyBytes.isEmpty ? null : jsonDecode(utf8.decode(response.bodyBytes));
    } on FormatException {
      throw ApiFailure(response.statusCode, 'UNREADABLE');
    }
    if (response.statusCode < 400) return answer;
    if (response.statusCode == 401 && path.startsWith('v1/') && era == asked) onSignedOut?.call();
    final code = answer is Map ? answer['code'] : null;
    throw ApiFailure(response.statusCode, code is String ? code : 'UNKNOWN', answer is Map<String, dynamic> ? answer : const {});
  }
}

DateTime? _date(dynamic value) => value == null ? null : DateTime.parse(value as String);

/// Days on the calendar from one date to the next. When the clocks change, one of them lasts 23 or 25 hours.
int daysBetween(DateTime from, DateTime to) =>
    DateTime.utc(to.year, to.month, to.day).difference(DateTime.utc(from.year, from.month, from.day)).inDays;

/// A calendar day as the API writes it.
String dayOf(DateTime date) =>
    '${date.year.toString().padLeft(4, '0')}-${date.month.toString().padLeft(2, '0')}-${date.day.toString().padLeft(2, '0')}';

/// Who to reach about bookings. Any part may be missing.
class Contact {
  const Contact({this.givenName = '', this.familyName = '', this.dialCode = '', this.phone = ''});

  /// As typed: spaces, a plus sign and the zero dialled first at home are fine.
  factory Contact.typed({required String givenName, required String familyName, required String dialCode, required String phone}) {
    String digits(String text) => text.replaceAll(RegExp(r'\D'), '');
    final code = digits(dialCode);
    final number = digits(phone);
    // Gabon's numbers of before have eight digits with their zero. With nine, the zero is dialled only at home.
    final keeps = keepsZero.contains(code) && !(code == '241' && number.length == 9);
    return Contact(
      givenName: givenName.trim(), familyName: familyName.trim(), dialCode: code,
      phone: keeps ? number : number.replaceFirst(RegExp('^0'), ''));
  }

  /// Italy, San Marino, Ivory Coast, Burkina Faso, Benin, Gabon, the Congo and Tajikistan, where the first zero can be part of the number from abroad too.
  /// The API has the same countries in `homeZero`, in `server/src/rewards/payout-recipient.ts`.
  static const keepsZero = {'39', '378', '225', '226', '229', '241', '242', '992'};

  Contact.fromJson(Map<String, dynamic>? json)
      : givenName = json?['givenName'] as String? ?? '', familyName = json?['familyName'] as String? ?? '',
        dialCode = json?['phoneCountryCode'] as String? ?? '', phone = json?['phoneNumber'] as String? ?? '';

  final String givenName;
  final String familyName;
  final String dialCode;
  final String phone;

  bool get hasName => givenName.isNotEmpty && familyName.isNotEmpty;
  bool get hasPhone => dialCode.isNotEmpty && phone.isNotEmpty;
  bool get isEmpty => givenName.isEmpty && familyName.isEmpty && dialCode.isEmpty && phone.isEmpty;

  Map<String, Object?> toJson() => {'givenName': givenName, 'familyName': familyName, 'phoneCountryCode': dialCode, 'phoneNumber': phone};
}

class Trip {
  Trip.fromJson(Map<String, dynamic> json)
      : id = json['id'] as String,
        title = json['title'] as String,
        destination = json['primaryDestination'] as String?,
        start = _date(json['startDate']),
        end = _date(json['endDate']),
        isArchived = json['status'] == 'Archived';

  final String id;
  final String title;
  final String? destination;
  final DateTime? start;
  final DateTime? end;
  final bool isArchived;
}

class Traveller {
  Traveller.fromJson(Map<String, dynamic> json)
      : id = json['id'] as String,
        givenName = json['givenName'] as String,
        familyName = json['familyName'] as String,
        relationship = json['relationshipLabel'] as String?,
        isMinor = json['isMinor'] as bool;

  final String id;
  final String givenName;
  final String familyName;
  final String? relationship;
  final bool isMinor;

  String get name => '$givenName $familyName';
}

extension CustomerApi on Api {
  Future<List<Trip>> trips() async =>
      [for (final trip in await get('v1/trips') as List) Trip.fromJson(trip as Map<String, dynamic>)];
  Future<Trip> trip(String id) async => Trip.fromJson(await get('v1/trips/$id') as Map<String, dynamic>);
  Future<Trip> createTrip({required String title, String? destination, DateTime? start, DateTime? end}) async => Trip.fromJson(await post('v1/trips', {
        'title': title, 'primaryDestination': destination,
        'startDate': start == null ? null : dayOf(start), 'endDate': end == null ? null : dayOf(end),
      }) as Map<String, dynamic>);
  Future<void> archiveTrip(String id) => post('v1/trips/$id/archive');

  Future<List<Traveller>> travellers() async =>
      [for (final traveller in await get('v1/travellers') as List) Traveller.fromJson(traveller as Map<String, dynamic>)];
  Future<void> addTraveller({
    required String givenName, required String familyName, String? relationship, required bool isMinor, required bool isGuardian,
  }) => post('v1/travellers', {
        'givenName': givenName, 'familyName': familyName, 'relationshipLabel': relationship, 'isMinor': isMinor,
        'guardianAuthorityConfirmed': isGuardian,
      });
  Future<void> removeTraveller(String id) => delete('v1/travellers/$id');
}
