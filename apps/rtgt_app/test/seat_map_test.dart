import 'package:flutter_test/flutter_test.dart';
import 'package:rtgt_app/extras.dart';
import 'package:rtgt_app/seat_map.dart';

import 'fake_api.dart';

SeatPlan plan(Map<String, String?> positions, {List<int> rows = const [1, 2], Set<String> missing = const {}}) => SeatPlan([
      for (final row in rows)
        for (final MapEntry(key: column, value: position) in positions.entries)
          if (!missing.contains('$row$column')) OfferedExtra.fromJson(FakeApi.extraSeat('$row$column', position: position)),
    ]);
List<String> aisles(SeatPlan plan) => [for (final (index, column) in plan.columns.indexed) if (plan.hasAisleBefore(index)) column];

void main() {
  test('finds the aisles where the airline says they are', () {
    const w = 'Window', m = 'Middle', a = 'Aisle';
    expect(aisles(plan({'A': w, 'B': m, 'C': a, 'D': a, 'E': m, 'F': w})), ['D']);
    expect(aisles(plan({'A': w, 'B': a, 'C': a, 'D': m, 'E': m, 'F': a, 'G': a, 'H': w})), ['C', 'G']);
    // One odd seat does not move the aisle.
    final seats = [for (final (number, position) in [('1B', m), ('2B', a), ('3B', a), ('1C', a), ('2C', a)]) OfferedExtra.fromJson(FakeApi.extraSeat(number, position: position))];
    expect(aisles(SeatPlan(seats)), ['C']);
  });

  test('draws the aisle in the middle when nothing says where it is', () {
    expect(aisles(plan({'A': null, 'B': null, 'C': null, 'D': null})), ['C']);
    expect(aisles(plan({'A': null})), isEmpty);
  });

  test('has only the rows and seats that are listed', () {
    final irregular = plan({'A': null, 'B': null, 'C': null}, rows: [12, 2, 14], missing: {'2B', '14A', '14C'});
    expect(irregular.rows, [2, 12, 14]);
    expect([for (final row in irregular.rows) [for (final column in irregular.columns) irregular.at(row, column) != null]], [[true, false, true], [true, true, true], [false, true, false]]);
  });

  test('shortens names', () => expect(['Sam Taylor', 'Ana Maria da Silva', 'Cher', ''].map(initialsOf), ['ST', 'AS', 'C', '']));
}
