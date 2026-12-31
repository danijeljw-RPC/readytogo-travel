import 'package:material_ui/material_ui.dart';

import 'language.dart';

/// Colours, shape and type from `design/tokens.css`.
abstract final class Brand {
  static const ink = Color(0xff071a35);
  static const outline = Color(0xff0a1f38);
  static const muted = Color(0xff405873);
  static const blue = Color(0xff0f62c4);
  static const skyLight = Color(0xffc7edff);
  static const skyPale = Color(0xffeef9ff);
  static const sun = Color(0xffffbd32);
  static const sunLight = Color(0xffffcb5c);
  static const sunShade = Color(0xffef9c14);
  static const white = Color(0xffffffff);
  static const whiteShade = Color(0xffd3e6f5);
  static const ok = Color(0xff0b6b43);
  static const okPale = Color(0xffdff5e9);
  static const caution = Color(0xff7a4400);
  static const cautionPale = Color(0xffffefcf);
  static const error = Color(0xffa92336);

  static const line = 3.0;
  static const border = BorderSide(color: outline, width: line);

  /// Below this width the app uses its phone layout.
  static const wide = 860.0;

  static TextStyle font(Language language, double size, {int weight = 450, double height = 1.45, Color color = ink, double spacing = 0}) {
    final isRounded = language == Language.arabic || language == Language.vietnamese;
    final isLatin = !isRounded && language != Language.chinese;
    final heaviest = isRounded ? 800 : 900;
    final shown = weight > heaviest ? heaviest : weight;
    return TextStyle(
      fontFamily: isRounded ? 'Baloo Bhaijaan 2' : 'Gabarito', fontFamilyFallback: const ['Gabarito', 'Baloo Bhaijaan 2'], fontSize: size, color: color,
      // Marks above and below the letters need room, and Arabic letters must touch.
      height: isLatin || height > 1.25 ? height : 1.25, letterSpacing: isLatin ? spacing : 0,
      fontWeight: FontWeight.values[(shown / 100).round() - 1], fontVariations: [FontVariation.weight(shown.toDouble())],
    );
  }
}

ThemeData brandTheme(Language language) {
  TextStyle text(double size, {int weight = 450, double height = 1.45, Color color = Brand.ink, double spacing = 0}) =>
      Brand.font(language, size, weight: weight, height: height, color: color, spacing: spacing);
  final body = text(17);
  final strong = text(17, weight: 750);
  OutlineInputBorder field(Color color) =>
      OutlineInputBorder(borderRadius: BorderRadius.circular(14), borderSide: BorderSide(color: color, width: Brand.line));
  RoundedRectangleBorder shape(double radius) => RoundedRectangleBorder(borderRadius: BorderRadius.circular(radius), side: Brand.border);
  return ThemeData(
    scaffoldBackgroundColor: Brand.white,
    splashFactory: NoSplash.splashFactory,
    focusColor: Brand.skyLight,
    hoverColor: Brand.skyPale,
    colorScheme: const ColorScheme.light(
      primary: Brand.blue, onPrimary: Brand.white, secondary: Brand.sun, onSecondary: Brand.ink,
      secondaryContainer: Brand.skyLight, onSecondaryContainer: Brand.ink,
      surface: Brand.white, onSurface: Brand.ink, onSurfaceVariant: Brand.muted, error: Brand.error, outline: Brand.outline,
      surfaceTint: Colors.transparent, primaryContainer: Brand.skyLight, onPrimaryContainer: Brand.ink,
    ),
    textTheme: TextTheme(
      displaySmall: text(44, weight: 900, height: 1, spacing: -1),
      headlineMedium: text(34, weight: 900, height: 1.05, spacing: -.6),
      headlineSmall: text(26, weight: 850, height: 1.1, spacing: -.4),
      titleLarge: text(22, weight: 800, height: 1.15), titleMedium: text(19, weight: 750, height: 1.25), titleSmall: strong,
      bodyLarge: body, bodyMedium: body, bodySmall: text(15, color: Brand.muted), labelLarge: strong,
      labelMedium: text(15, weight: 700), labelSmall: text(13, weight: 650),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true, fillColor: Brand.white, hoverColor: Colors.transparent, focusColor: Brand.white,
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 15),
      enabledBorder: field(Brand.outline), focusedBorder: field(Brand.blue), errorBorder: field(Brand.error),
      focusedErrorBorder: field(Brand.error), disabledBorder: field(Brand.whiteShade),
      errorStyle: text(15, weight: 650, color: Brand.error), errorMaxLines: 10, helperStyle: text(15, color: Brand.muted), helperMaxLines: 2,
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: Brand.ink, backgroundColor: Brand.white, side: Brand.border, minimumSize: const Size(48, 48), padding: const EdgeInsets.symmetric(horizontal: 20),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)), textStyle: text(17, weight: 800),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(foregroundColor: Brand.blue, minimumSize: const Size(48, 48), textStyle: strong),
    ),
    dialogTheme: DialogThemeData(backgroundColor: Brand.white, shape: shape(24), titleTextStyle: text(26, weight: 850, height: 1.1), contentTextStyle: body),
    datePickerTheme: DatePickerThemeData(
      backgroundColor: Brand.white, shape: shape(24), rangePickerBackgroundColor: Brand.white, headerHeadlineStyle: text(26, weight: 850, height: 1.1),
      headerHelpStyle: strong, weekdayStyle: strong, dayStyle: body, yearStyle: body, rangeSelectionBackgroundColor: Brand.skyLight,
      rangePickerHeaderHeadlineStyle: text(26, weight: 850, height: 1.1), rangePickerHeaderHelpStyle: strong,
    ),
    snackBarTheme: SnackBarThemeData(
      backgroundColor: Brand.ink, contentTextStyle: text(17, weight: 650, color: Brand.white), behavior: SnackBarBehavior.floating,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: Brand.white, indicatorColor: Brand.sun, labelTextStyle: WidgetStatePropertyAll(text(14, weight: 700)),
      iconTheme: const WidgetStatePropertyAll(IconThemeData(color: Brand.ink)),
    ),
    checkboxTheme: CheckboxThemeData(
      side: const BorderSide(color: Brand.outline, width: 2.5), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6)),
    ),
    progressIndicatorTheme: const ProgressIndicatorThemeData(color: Brand.blue),
    dividerTheme: const DividerThemeData(color: Brand.whiteShade, thickness: 2, space: 2),
  );
}
