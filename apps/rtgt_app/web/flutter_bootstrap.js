{{flutter_js}}
{{flutter_build_config}}

_flutter.loader.load({
  config: {
    // Letters outside the brand font come through this site, never straight from Google.
    fontFallbackBaseUrl: "/fallback-fonts/",
    // With a second thread for painting, text gets wrong letter widths and the page can freeze.
    // Flutter 3.50.1 fixes that, so this can go then: https://github.com/flutter/flutter/issues/196818
    forceSingleThreadedSkwasm: true,
  },
});
