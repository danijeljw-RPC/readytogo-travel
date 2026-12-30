import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' show rootBundle;

/// The licences of what ships in assets/. Flutter adds those of the packages itself, but not of its own two fonts.
const _files = {
  'Soaring Symbols': 'assets/airlines/LICENSE.txt',
  'Airline logos': 'assets/airlines/DISCLAIMER.txt',
  'Gabarito': 'assets/fonts/gabarito/OFL.txt',
  'Baloo Bhaijaan 2': 'assets/fonts/baloo/OFL.txt',
  'Material Icons': 'assets/fonts/flutter/MaterialIcons_LICENSE.txt',
  'Roboto': 'assets/fonts/flutter/Roboto_LICENSE.txt',
};

Stream<LicenseEntry> bundledLicences() async* {
  for (final MapEntry(key: name, value: file) in _files.entries) {
    yield LicenseEntryWithLineBreaks([name], await rootBundle.loadString(file));
  }
}
