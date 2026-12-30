/// Copies the airline logos from a checkout of https://github.com/soaring-symbols/soaring-symbols, and lists them by airline code.
/// Usage, from apps/rtgt_app: dart run tool/airline_logos.dart PATH_TO_CHECKOUT && dart run tool/bom.dart
library;

import 'dart:convert';
import 'dart:io';

/// Codes that two airlines share. The logo shown is that of the airline the code belongs to.
const owners = {'AS': 'alaska-airlines'};

void main(List<String> arguments) {
  final source = arguments.single;
  final target = Directory('assets/airlines');
  if (target.existsSync()) target.deleteSync(recursive: true);
  target.createSync(recursive: true);

  final airlines = (jsonDecode(File('$source/airlines.json').readAsStringSync()) as List).cast<Map<String, dynamic>>();
  final logos = <String, String>{};
  for (final airline in airlines) {
    final {'slug': String slug} = airline;
    final code = airline['iata'] as String?;
    if (code == null || airline['ceased'] != null || airline['defunct'] != null || airline['cargo'] == true || airline['iata_duplicate'] == true) continue;
    if (owners[code] case final owner? when owner != slug) continue;
    // Some airlines fly under the marks of another.
    final folder = airline['marks'] as String? ?? slug;
    final file = [for (final name in ['icon', 'logo-stacked', 'logo']) File('$source/airlines/$folder/$name.svg')].where((file) => file.existsSync()).firstOrNull;
    if (file == null) continue;
    if (logos[code] case final other? when other != folder) throw StateError('$code is both $other and $folder. Add its owner.');
    logos[code] = folder;
    file.copySync('${target.path}/$folder.svg');
  }
  File('$source/LICENSE').copySync('${target.path}/LICENSE.txt');
  File('$source/DISCLAIMER.md').copySync('${target.path}/DISCLAIMER.txt');

  final version = (jsonDecode(File('$source/package.json').readAsStringSync()) as Map)['version'];
  File('lib/airline_logos.dart').writeAsStringSync([
    '// Made by tool/airline_logos.dart. Do not edit.',
    '',
    "const soaringSymbolsVersion = '$version';",
    '',
    '/// The file in assets/airlines for each IATA airline code.',
    'const airlineLogos = {',
    for (final code in logos.keys.toList()..sort()) "  '$code': '${logos[code]}',",
    '};',
    '',
  ].join('\n'));
  stdout.writeln('${logos.length} airlines, ${logos.values.toSet().length} logos, version $version');
}
