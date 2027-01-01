/// Writes bom.cdx.json: everything that ships in the web and mobile apps, with its licence, as a CycloneDX bill of materials.
/// Usage, from apps/rtgt_app: dart run tool/bom.dart           Write it
///                            dart run tool/bom.dart --check   Fail if it is out of date
library;

import 'dart:convert';
import 'dart:io';

import 'package:rtgt_app/airline_logos.dart';

typedef Json = Map<String, dynamic>;

/// The SPDX name of a licence, from its text.
String licenceOf(String package, String text) {
  final plain = text.replaceAll(RegExp(r'\s+'), ' ');
  if (plain.contains('Apache License') && plain.contains('Version 2.0')) return 'Apache-2.0';
  if (plain.contains('Permission is hereby granted, free of charge')) return 'MIT';
  if (plain.contains('Redistribution and use in source and binary forms')) {
    return RegExp('Neither the name|name of .{1,80} may not be used|names of .{1,80} may be used').hasMatch(plain) ? 'BSD-3-Clause' : 'BSD-2-Clause';
  }
  throw StateError('Read the licence of $package and add it to licenceOf.');
}

List<Json> spdx(String id) => [{'license': {'id': id}}];

void main(List<String> arguments) {
  Json read(String command, List<String> arguments) {
    final result = Process.runSync(command, arguments, runInShell: true);
    if (result.exitCode != 0) throw StateError('$command failed: ${result.stderr}');
    final text = result.stdout as String;
    return jsonDecode(text.substring(text.indexOf('{'))) as Json;
  }

  final packages = {for (final package in (read('flutter', ['pub', 'deps', '--json'])['packages'] as List).cast<Json>()) package['name'] as String: package};
  final folders = {
    for (final package in ((jsonDecode(File('.dart_tool/package_config.json').readAsStringSync()) as Json)['packages'] as List).cast<Json>())
      package['name'] as String: File('.dart_tool/package_config.json').absolute.uri.resolve('${package['rootUri']}/'),
  };
  final hashes = {
    for (final match in RegExp(r'^  (\w+):\n    dependency: .+\n    description:\n      name: .+\n      sha256: "?(\w+)"?$', multiLine: true).allMatches(File('pubspec.lock').readAsStringSync()))
      match[1]!: match[2]!,
  };

  // What the app uses, and what that uses in turn. Tools for building and testing do not ship.
  final root = packages.values.singleWhere((package) => package['kind'] == 'root');
  final shipped = <String>{};
  void add(String name) {
    if (shipped.add(name)) (packages[name]!['dependencies'] as List).cast<String>().forEach(add);
  }

  (root['directDependencies'] as List).cast<String>().forEach(add);

  final flutter = read('flutter', ['--version', '--machine']);
  final components = <Json>[
    {
      'type': 'framework', 'bom-ref': 'flutter', 'name': 'Flutter', 'version': flutter['frameworkVersion'], 'licenses': spdx('BSD-3-Clause'),
      'purl': 'pkg:github/flutter/flutter@${flutter['frameworkVersion']}',
    },
    for (final name in shipped.toList()..sort())
      if (packages[name]!['source'] == 'hosted')
        {
          'type': 'library', 'bom-ref': 'pkg:pub/$name@${packages[name]!['version']}', 'name': name, 'version': packages[name]!['version'],
          'hashes': [{'alg': 'SHA-256', 'content': hashes[name]!}],
          'licenses': spdx(licenceOf(name, File.fromUri(folders[name]!.resolve('LICENSE')).readAsStringSync())),
          'purl': 'pkg:pub/$name@${packages[name]!['version']}',
        },
    {
      'type': 'library', 'bom-ref': 'soaring-symbols', 'name': 'soaring-symbols', 'version': soaringSymbolsVersion,
      'description': 'Airline codes and logos, in assets/airlines and lib/airline_logos.dart', 'licenses': spdx('MIT'),
      'copyright': 'Copyright (c) 2024 Anh Thang', 'purl': 'pkg:npm/soaring-symbols@$soaringSymbolsVersion',
      'externalReferences': [{'type': 'vcs', 'url': 'https://github.com/soaring-symbols/soaring-symbols'}],
      'components': [
        {
          'type': 'data', 'bom-ref': 'airline-logos', 'name': 'Airline logos', 'version': soaringSymbolsVersion,
          'description': '${airlineLogos.values.toSet().length} logos that identify the airlines they belong to',
          'licenses': [{'license': {'name': 'Trademarks of their airlines, not covered by the MIT licence', 'url': 'https://github.com/soaring-symbols/soaring-symbols/blob/v$soaringSymbolsVersion/DISCLAIMER.md'}}],
        },
      ],
    },
    for (final MapEntry(key: name, value: source) in ((jsonDecode(File('../rtgt_artwork/manifest.json').readAsStringSync()) as Json)['sources'] as Json).entries.where((source) => source.key != 'own'))
      {
        'type': 'data', 'bom-ref': 'artwork-$name', 'name': name, 'version': source['version'], 'description': 'Flags and maps, in apps/rtgt_artwork',
        'licenses': source['licence'] == 'MIT' ? spdx('MIT') : [{'license': {'name': source['licence']}}], 'copyright': source['attribution'],
        'externalReferences': [{'type': 'website', 'url': source['url']}],
      },
    for (final (name, licence, copyright, address) in [
      ('Gabarito', 'OFL-1.1', 'Copyright 2023 The Gabarito Project Authors', 'https://github.com/naipefoundry/gabarito'),
      ('Baloo Bhaijaan 2', 'OFL-1.1', 'Copyright 2019 The Baloo 2 Project Authors', 'https://github.com/EkType/Baloo2'),
      // Flutter puts these two in itself, Roboto only on the web.
      ('Material Icons', 'CC-BY-4.0', 'Google', 'https://github.com/google/material-design-icons'),
      ('Roboto', 'Apache-2.0', 'Google', 'https://github.com/googlefonts/roboto'),
    ])
      {
        'type': 'data', 'bom-ref': 'font-${name.toLowerCase().replaceAll(' ', '-')}', 'name': name, 'description': 'Font', 'licenses': spdx(licence),
        'copyright': copyright, 'externalReferences': [{'type': 'vcs', 'url': address}],
      },
  ];

  final bom = '${const JsonEncoder.withIndent('  ').convert({
    r'$schema': 'http://cyclonedx.org/schema/bom-1.6.schema.json', 'bomFormat': 'CycloneDX', 'specVersion': '1.6', 'version': 1,
    'metadata': {'component': {'type': 'application', 'bom-ref': 'rtgt_app', 'name': 'rtgt_app', 'description': 'The Ready To Go Travel customer app, for the web, iOS and Android'}},
    'components': components,
  })}\n';
  final file = File('bom.cdx.json');
  if (!arguments.contains('--check')) {
    file.writeAsStringSync(bom);
    stdout.writeln('${components.length} components');
  } else if (!file.existsSync() || file.readAsStringSync() != bom) {
    stderr.writeln('bom.cdx.json is out of date. Run: dart run tool/bom.dart');
    exitCode = 1;
  }
}
