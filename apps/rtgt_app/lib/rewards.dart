import 'api.dart';
import 'booking.dart';

/// The points programme as it stands for this customer.
class Rewards {
  Rewards.fromJson(Json json) : this._(json, json['balance'] as Json, json['terms'] as Json?);
  Rewards._(Json json, Json balance, Json? terms)
      : isOpen = json['isOpen'] != false, joinedAt = json['isMember'] == true ? DateTime.parse(json['joinedAt'] as String) : null,
        terms = terms == null ? null : (version: terms['version'] as int, body: terms['body'] as String),
        acceptedTerms = json['acceptedTermsVersion'] as int?,
        available = balance['available'] as int, pending = balance['pending'] as int, reserved = balance['reserved'] as int,
        pointsPerAud = json['pointsPerAud'] as int?, worth = json['value'] == null ? null : Money('AUD', (json['value'] as num).toDouble());

  /// Leaving changes nothing else: the points stay.
  Rewards.left(Rewards before)
      : isOpen = before.isOpen, joinedAt = null, acceptedTerms = null, terms = before.terms, available = before.available, pending = before.pending, reserved = before.reserved,
        pointsPerAud = before.pointsPerAud, worth = before.worth;

  /// Whether somebody could join now. An older API does not say, and refuses instead.
  final bool isOpen;

  /// Null when not a member now.
  final DateTime? joinedAt;

  /// Null when none are published.
  final ({int version, String body})? terms;

  /// The version that a member accepted. Null when not a member, and from an older API.
  final int? acceptedTerms;

  /// Below zero when a trip was cancelled after its points became available.
  final int available;
  final int pending;
  final int reserved;

  /// Null when no value is published.
  final int? pointsPerAud;

  /// Of the available points. Null when no value is published.
  final Money? worth;

  bool get isMember => joinedAt != null;

  /// Since the member accepted them.
  bool get haveTermsChanged => switch ((acceptedTerms, terms)) { (final accepted?, final terms?) => accepted < terms.version, _ => false };

  bool get canJoin => !isMember && isOpen && terms != null;

  bool get hasPoints => available != 0 || pending != 0 || reserved != 0;

  /// Members see their balance whatever it is. Others may have points left from before.
  bool get showsBalance => isMember || hasPoints;
}

/// What closing the account takes. The value is null when none is published.
typedef LostPoints = ({int points, Money? value});
LostPoints lostPoints(Json json) => (points: json['points'] as int, value: json['value'] == null ? null : _aud(json['value']));

/// Something that changed the points.
class PointsEntry {
  PointsEntry.fromJson(Json json)
      : id = json['id'] as int, kind = json['kind'] as String, points = (json['exactPoints'] ?? json['points']) as num, isFromCancelledBooking = json['isFromCancelledBooking'] == true, at = DateTime.parse(json['createdAt'] as String),
        booking = switch (json['booking']) {
          {'checkoutId': final String id, 'title': final String title} => (id: id, title: title),
          _ => null,
        },
        esim = (json['esim'] as Json?)?['name'] as String?;

  final int id;

  /// Later versions of the API may send kinds that this app does not know.
  final String kind;

  /// To three decimals, or whole from an older server. The balance has only whole ones.
  final num points;

  /// Given back because the booking that used them was cancelled.
  final bool isFromCancelledBooking;
  final DateTime at;
  final ({String id, String title})? booking;

  /// The name of the eSIM that they were for.
  final String? esim;
}

/// Some of the entries, newest first. The next page starts at [next], if there is one.
typedef PointsPage = ({List<PointsEntry> entries, int? next});

/// Points that somebody asked for as money. The recipient has most characters hidden.
class Payout {
  Payout.fromJson(Json json) : this._(json, json['recipient'] as Json);
  Payout._(Json json, Json recipient)
      : id = json['id'] as String, status = json['status'] as String, channel = json['channel'] as String, amount = _aud(json['amount']),
        name = recipient['name'] as String, account = recipient['account'] as String,
        requestedAt = DateTime.parse(json['requestedAt'] as String), hasEnded = json['endedAt'] != null;

  final String id;
  final String status;
  final String channel;
  final Money amount;
  final String name;

  /// Some time after the end only what kind it was: `Email`, `Tag` or `Mobile number`.
  final String account;
  final DateTime requestedAt;
  final bool hasEnded;

  bool get canCancel => status == 'Requested';
}

Money _aud(dynamic amount) => Money('AUD', (amount as num).toDouble());

/// A way to be paid that is open now.
typedef PayoutChannel = ({String name, int minimum, Money fee});

/// The payouts of this customer, newest first, and the channels they can ask for one through.
class Payouts {
  Payouts.fromJson(Json json)
      : channels = [
          for (final channel in (json['channels'] as List).cast<Json>()) (name: channel['channel'] as String, minimum: channel['minimumPoints'] as int, fee: _aud(channel['fee'])),
        ],
        all = [for (final payout in json['payouts'] as List) Payout.fromJson(payout as Json)];

  /// Empty when no payout can be asked for.
  final List<PayoutChannel> channels;
  final List<Payout> all;

  /// The one that has not ended. There is never more than one.
  Payout? get open => all.where((payout) => !payout.hasEnded).firstOrNull;
}

/// What a customer asks for. The recipient is written as the API reads it, so what is shown is what is sent.
typedef PayoutDetails = ({String customerId, String channel, int points, int termsVersion, String name, String account});

/// What a payout comes to.
class PayoutSums {
  PayoutSums.fromJson(Json json) : fee = _aud(json['fee']), amount = _aud(json['amount']);

  /// The worth in whole cents, rounded down, less the fee.
  PayoutSums.of(int points, int pointsPerAud, this.fee) : amount = Money('AUD', (points * 100 ~/ pointsPerAud - _cents(fee)) / 100);

  final Money fee;
  final Money amount;

  /// Of the points, before the fee.
  Money get value => Money('AUD', (_cents(amount) + _cents(fee)) / 100);

  static int _cents(Money money) => (money.amount * 100).round();

  bool isSame(PayoutSums other) => _cents(fee) == _cents(other.fee) && _cents(amount) == _cents(other.amount);
}

/// What a member can use for one booking: any multiple of [step] from [smallest] to [largest].
class UsablePoints {
  const UsablePoints._(this.balance, this.value, this.pointsPerAud, this.smallest, this.largest, this.step);

  /// Null when none can be used.
  static UsablePoints? read(dynamic json) => switch (json) {
        {
          'canUse': true, 'balance': final int balance, 'value': final num value, 'pointsPerAud': final int pointsPerAud,
          'smallest': final int smallest, 'largest': final int largest, 'step': final int step,
        } when pointsPerAud > 0 && step > 0 && smallest <= largest => UsablePoints._(balance, _aud(value), pointsPerAud, smallest, largest, step),
        _ => null,
      };

  final int balance;

  /// Of the balance.
  final Money value;
  final int pointsPerAud;
  final int smallest;
  final int largest;
  final int step;

  /// In whole cents, rounded down.
  Money worthOf(int points) => Money('AUD', (points * 100 ~/ pointsPerAud) / 100);
}

/// Arabic and Persian keyboards have digits of their own.
String _latinDigits(String text) => text.replaceAllMapped(RegExp('[\u0660-\u0669\u06f0-\u06f9]'), (digit) => '${digit[0]!.codeUnitAt(0) & 0xf}');

/// The same number without what stands between its thousands: spaces, or [separator].
String withoutSeparators(String text, String separator) {
  // The marks around a number that was copied from right-to-left text.
  final number = _latinDigits(text.replaceAll(RegExp('[\u200e\u200f\u061c\u2066-\u2069]'), '').trim());
  final mark = '[\\s\u066c${RegExp.escape(separator)}]';
  return RegExp('^\\d{1,3}($mark)\\d{3}(?:\\1\\d{3})*\$').hasMatch(number) ? number.replaceAll(RegExp(mark), '') : number;
}

/// A whole number of points, or null when it is anything else.
int? readPoints(String text) => switch (_latinDigits(text.trim())) {
      // More digits than this are not exact on the web.
      final digits when RegExp(r'^\d{1,15}$').hasMatch(digits) => int.parse(digits),
      _ => null,
    };

/// The code from the email, or null when it cannot be one.
String? readPayoutCode(String text) => switch (_latinDigits(text.replaceAll(RegExp(r'\s'), ''))) {
      final code when RegExp(r'^\d{6,8}$').hasMatch(code) => code,
      _ => null,
    };

// These three follow `server/src/rewards/payout-recipient.ts`, which has the last word.
final _names = RegExp(r"^['‘’＇`´]?\p{L}(?:[\p{L}\p{M} .,'‘’＇`´\-‐‑·・/]|(?<=[\p{L}\p{M}])[\u200c\u200d](?=\p{L}))*$", unicode: true);

/// The name of a recipient as the API reads it, or null when it is not one.
String? readRecipientName(String text) {
  final name = text.trim().replaceAll(RegExp(r'\s+'), ' ');
  return name.length <= 100 && _names.hasMatch(name) ? name : null;
}

final _emails = RegExp(r"^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$");

// A country code and then the zero that is dialled only at home. In Gabon only numbers of nine digits have one.
final _homeZero = RegExp(
    '^\\+(?:2410\\d{8}\$|(?!${Contact.keepsZero.join('|')})'
    r'(?:1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|(?:2[1-689]|3[578]|42|5[09]|6[7-9]|8[035789]|9[679])\d)0)');

/// Where a recipient is paid as the API reads it, or null when this channel cannot pay there.
String? readRecipientAccount(String channel, String text) {
  final account = text.trim();
  String? email() => account.length <= 254 && _emails.hasMatch(account) ? account : null;
  // At least one letter and not like an IBAN, so that no card or account number passes for a tag.
  String? tag(int longest) =>
      RegExp('^@(?=.*[a-z])(?![a-z]{2}\\d{2}[a-z0-9]{11})[a-z0-9]{3,$longest}\$', caseSensitive: false).hasMatch(account) ? account.toLowerCase() : null;
  String? mobile() {
    final number = _latinDigits(account);
    // As in "+44 (0)20": a zero that is not dialled from abroad.
    if (RegExp(r'\(\s*0').hasMatch(number)) return null;
    final digits = number.replaceAll(RegExp(r'[\s().-]'), '');
    return RegExp(r'^\+[1-9]\d{7,14}$').hasMatch(digits) && !_homeZero.hasMatch(digits) ? digits : null;
  }

  return switch (channel) { 'PayPal' => email(), 'Wise' => email() ?? tag(30), 'Revolut' => tag(16) ?? mobile(), _ => null };
}

Json _bodyOf(PayoutDetails details) => {
      'customerId': details.customerId, 'channel': details.channel, 'points': details.points, 'termsVersion': details.termsVersion,
      'recipient': {'name': details.name, 'account': details.account},
    };

extension RewardsApi on Api {
  Future<UsablePoints?> usablePoints(Booking booking) async => UsablePoints.read(await get('v1/checkouts/${booking.id}/points'));

  /// Takes them off when [points] is null. Asking again with the same [key] gets the same answer.
  Future<Booking> changePoints(Booking booking, int? points, String key) async =>
      Booking.fromJson(await putOnce('v1/checkouts/${booking.id}/points', {'points': points}, key) as Json);

  Future<Rewards> rewards() async => Rewards.fromJson(await get('v1/me/rewards') as Json);
  Future<Rewards> joinRewards(int termsVersion) async => Rewards.fromJson(await post('v1/me/rewards/membership', {'termsVersion': termsVersion}) as Json);
  Future<void> leaveRewards() => delete('v1/me/rewards/membership');

  Future<Payouts> payouts() async => Payouts.fromJson(await get('v1/me/rewards/payouts') as Json);

  /// Emails the customer a code for exactly these details. The one before it stops working.
  Future<PayoutSums> sendPayoutCode(PayoutDetails details) async => PayoutSums.fromJson(await post('v1/me/rewards/payouts/code', _bodyOf(details)) as Json);

  /// Asking again with the same [key] gets the payout that is there already.
  Future<Payout> requestPayout(PayoutDetails details, String code, String key) async =>
      Payout.fromJson(await postOnce('v1/me/rewards/payouts', {..._bodyOf(details), 'code': code}, key) as Json);
  Future<void> cancelPayout(String id) => post('v1/me/rewards/payouts/$id/cancel');

  Future<PointsPage> pointsActivity([int? before]) async {
    final page = await get('v1/me/rewards/activity${before == null ? '' : '?before=$before'}') as Json;
    return (entries: [for (final entry in page['items'] as List) PointsEntry.fromJson(entry as Json)], next: page['next'] as int?);
  }
}
