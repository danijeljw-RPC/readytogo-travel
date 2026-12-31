import 'api.dart';
import 'booking.dart';

/// The points programme as it stands for this customer.
class Rewards {
  Rewards.fromJson(Json json) : this._(json, json['balance'] as Json, json['terms'] as Json?);
  Rewards._(Json json, Json balance, Json? terms)
      : isOpen = json['isOpen'] != false, joinedAt = json['isMember'] == true ? DateTime.parse(json['joinedAt'] as String) : null,
        terms = terms == null ? null : (version: terms['version'] as int, body: terms['body'] as String),
        available = balance['available'] as int, pending = balance['pending'] as int, reserved = balance['reserved'] as int,
        worth = json['value'] == null ? null : Money('AUD', (json['value'] as num).toDouble());

  /// Leaving changes nothing else: the points stay.
  Rewards.left(Rewards before)
      : isOpen = before.isOpen, joinedAt = null, terms = before.terms, available = before.available, pending = before.pending, reserved = before.reserved, worth = before.worth;

  /// Whether somebody could join now. An older API does not say, and refuses instead.
  final bool isOpen;

  /// Null when not a member now.
  final DateTime? joinedAt;

  /// Null when none are published.
  final ({int version, String body})? terms;

  /// Below zero when a trip was cancelled after its points became available.
  final int available;
  final int pending;
  final int reserved;

  /// Of the available points. Null when no value is published.
  final Money? worth;

  bool get isMember => joinedAt != null;

  bool get canJoin => !isMember && isOpen && terms != null;

  bool get hasPoints => available != 0 || pending != 0 || reserved != 0;

  /// Members see their balance whatever it is. Others may have points left from before.
  bool get showsBalance => isMember || hasPoints;
}

/// Something that changed the points.
class PointsEntry {
  PointsEntry.fromJson(Json json)
      : id = json['id'] as int, kind = json['kind'] as String, points = json['points'] as int, at = DateTime.parse(json['createdAt'] as String),
        booking = switch (json['booking']) {
          {'checkoutId': final String id, 'title': final String title} => (id: id, title: title),
          _ => null,
        };

  final int id;

  /// Later versions of the API may send kinds that this app does not know.
  final String kind;
  final int points;
  final DateTime at;
  final ({String id, String title})? booking;
}

/// Some of the entries, newest first. The next page starts at [next], if there is one.
typedef PointsPage = ({List<PointsEntry> entries, int? next});

extension RewardsApi on Api {
  Future<Rewards> rewards() async => Rewards.fromJson(await get('v1/me/rewards') as Json);
  Future<Rewards> joinRewards(int termsVersion) async => Rewards.fromJson(await post('v1/me/rewards/membership', {'termsVersion': termsVersion}) as Json);
  Future<void> leaveRewards() => delete('v1/me/rewards/membership');

  Future<PointsPage> pointsActivity([int? before]) async {
    final page = await get('v1/me/rewards/activity${before == null ? '' : '?before=$before'}') as Json;
    return (entries: [for (final entry in page['items'] as List) PointsEntry.fromJson(entry as Json)], next: page['next'] as int?);
  }
}
