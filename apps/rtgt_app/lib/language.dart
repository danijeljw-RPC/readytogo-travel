import 'package:flutter/widgets.dart';

/// The languages the app is written in, each named in itself. The API knows them by [code].
enum Language {
  english('en-AU', Locale('en', 'AU'), 'English'),
  chinese('zh-Hans', Locale('zh'), '简体中文'),
  arabic('ar', Locale('ar'), 'العربية'),
  vietnamese('vi', Locale('vi'), 'Tiếng Việt'),
  spanish('es', Locale('es'), 'Español'),
  portuguese('pt-BR', Locale('pt'), 'Português'),
  italian('it', Locale('it'), 'Italiano'),
  german('de', Locale('de'), 'Deutsch');

  const Language(this.code, this.locale, this.label);

  final String code;
  final Locale locale;
  final String label;

  static Language? of(String? code) => values.where((language) => language.code == code).firstOrNull;

  /// The first of the device's languages that the app has, or English.
  static Language forDevice(Iterable<Locale> wanted) {
    for (final locale in wanted) {
      // The Chinese here is Simplified, so Traditional readers get their next choice.
      if (locale.scriptCode == 'Hant' || (locale.scriptCode == null && const {'TW', 'HK', 'MO'}.contains(locale.countryCode))) continue;
      final match = values.where((language) => language.locale.languageCode == locale.languageCode).firstOrNull;
      if (match != null) return match;
    }
    return english;
  }
}
