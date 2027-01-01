import 'booking.dart';
import 'extras.dart';

typedef CostItem = ({BookedExtra item, Money amount});

/// What a booking costs, as the API works it out for everybody.
class Costs {
  Costs.fromJson(Json json) : this._(json, json['currency'] as String);
  Costs._(Json json, String currency)
      : price = _money(currency, json['price'])!, base = _money(currency, json['base']), taxes = _money(currency, json['taxes']), fees = _money(currency, json['fees']),
        extras = [for (final each in (json['extras'] as List).cast<Json>()) _item(each, currency)],
        later = [for (final each in (json['later'] as List).cast<Json>()) _item(each, each['currency'] as String)],
        dueNow = _money(currency, json['dueNow']), paid = _sums(json['paid']), refunded = _sums(json['refunded']), refundOwed = _sums(json['refundOwed']),
        isRefundUnknown = json['isRefundUnknown'] as bool;

  static Money? _money(String currency, dynamic amount) => amount == null ? null : Money(currency, (amount as num).toDouble());
  static List<Money> _sums(dynamic sums) => [for (final each in (sums as List).cast<Json>()) Money(each['currency'] as String, (each['amount'] as num).toDouble())];
  static CostItem _item(Json json, String currency) => (item: BookedExtra.fromJson(json), amount: _money(currency, json['amount'])!);

  /// The fare or the stay, without [extras].
  final Money price;

  /// What the price is made of. All three are null when the supplier does not say.
  final Money? base;
  final Money? taxes;
  final Money? fees;

  /// In the total.
  final List<CostItem> extras;

  /// Each in a payment of its own, and not in the total.
  final List<CostItem> later;

  /// Null while nobody knows whether a payment was taken.
  final Money? dueNow;
  final List<Money> paid;
  final List<Money> refunded;
  final List<Money> refundOwed;

  /// More may come back than [refundOwed] says.
  final bool isRefundUnknown;
}

/// One sum for each currency, without those that are nothing.
List<Money> sumOf(Iterable<Money> amounts) {
  final cents = <String, int>{};
  for (final Money(:currency, :amount) in amounts) {
    cents[currency] = (cents[currency] ?? 0) + (amount * 100).round();
  }
  return [for (final MapEntry(:key, :value) in cents.entries) if (value != 0) Money(key, value / 100)];
}
