import 'package:flutter/foundation.dart' show LicenseRegistry;
import 'package:flutter_web_plugins/url_strategy.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import 'api.dart';
import 'app.dart';
import 'files.dart';
import 'language.dart';
import 'licences.dart';
import 'session.dart';
import 'widgets.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // With what comes after #, which holds the key of a link to an eSIM.
  setUrlStrategy(PathUrlStrategy(BrowserPlatformLocation(), true));
  alwaysDescribe();
  LicenseRegistry.addLicense(bundledLicences);
  final saved = await SharedPreferences.getInstance();
  runApp(RtgtApp(
    session: Session(
      Api(http.Client(), Uri.base),
      language: Language.of(saved.getString('language')) ?? Language.forDevice(WidgetsBinding.instance.platformDispatcher.locales),
      openPage: (page) => launchUrl(page, webOnlyWindowName: '_self'),
      openLink: (link) => launchUrl(link, mode: LaunchMode.externalApplication, webOnlyWindowName: '_blank'),
      pickFiles: pickFiles,
      saveLanguage: (language) => saved.setString('language', language.code),
    ),
  ));
}
