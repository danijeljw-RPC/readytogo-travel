import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../session.dart';
import '../theme.dart';
import '../widgets.dart';

/// The pages before signing in: a drawing beside the form, or above it on a phone.
class EntryPage extends StatelessWidget {
  const EntryPage({super.key, required this.scene, required this.title, required this.children});

  final String scene;
  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final links = TextButton.styleFrom(padding: EdgeInsets.zero).merge(Theme.of(context).textButtonTheme.style);
    final form = TextButtonTheme(data: TextButtonThemeData(style: links), child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
      Heading(title, style: context.isWide ? context.type.displaySmall : context.type.headlineMedium), const SizedBox(height: 24),
      ...children,
    ]));
    if (!context.isWide) {
      return Scaffold(
        body: PageScroll(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Container(
            decoration: const BoxDecoration(color: Brand.skyLight, border: Border(bottom: Brand.border)),
            padding: EdgeInsets.fromLTRB(20, 16 + MediaQuery.paddingOf(context).top, 20, 0),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              const _EntryBar(), const SizedBox(height: 8), Center(child: Scene(scene, height: 170)),
            ]),
          ),
          Padding(padding: EdgeInsets.fromLTRB(20, 28, 20, 40 + MediaQuery.paddingOf(context).bottom), child: form),
        ])),
      );
    }
    return Scaffold(
      body: Row(children: [
        Expanded(
          child: Container(
            decoration: const BoxDecoration(color: Brand.skyLight, border: BorderDirectional(end: Brand.border)),
            padding: const EdgeInsets.all(32),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              const _EntryBar(), Expanded(child: Center(child: Scene(scene))),
            ]),
          ),
        ),
        Expanded(
          child: Center(
            child: PageScroll(
              padding: const EdgeInsets.all(40),
              child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 420), child: form),
            ),
          ),
        ),
      ]),
    );
  }
}

class _EntryBar extends StatelessWidget {
  const _EntryBar();

  @override
  Widget build(BuildContext context) => const SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 12, runSpacing: 10,
            children: [BrandName(), LanguageMenu()]),
      );
}

/// The full-width button that finishes a page's form.
class SendButton extends StatelessWidget {
  const SendButton({super.key, required this.label, required this.onPressed, required this.isBusy});

  final String label;
  final VoidCallback onPressed;
  final bool isBusy;

  @override
  Widget build(BuildContext context) => SizedBox(width: double.infinity, child: SunButton(label: label, onPressed: onPressed, isBusy: isBusy));
}

class SignInPage extends StatefulWidget {
  const SignInPage({super.key, this.passwordChanged = false});

  final bool passwordChanged;

  @override
  State<SignInPage> createState() => _SignInPageState();
}

class _SignInPageState extends State<SignInPage> with Sending {
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _code = TextEditingController();
  bool _needsCode = false;
  bool _isBackup = false;

  @override
  void dispose() {
    for (final field in [_email, _password, _code]) {
      field.dispose();
    }
    super.dispose();
  }

  Future<void> _signIn() async {
    final session = context.session;
    final email = _email.text.trim();
    var step = SignInStep.done;
    if (!await send(() async => step = await session.signIn(email, _password.text)) || !mounted) return;
    if (step == SignInStep.needsCode) setState(() => _needsCode = true);
    if (step == SignInStep.needsEmailConfirmed) {
      if (await send(() => session.sendEmailCode(email), checksForm: false) && mounted) {
        context.go('/confirm-email', extra: (email: email, password: _password.text));
      }
    }
    if (step == SignInStep.done) TextInput.finishAutofillContext();
  }

  Future<void> _enterCode() => send(() => context.session.enterTwoStepCode(_code.text.replaceAll(' ', ''), isBackup: _isBackup));

  void _startAgain() => setState(() { _needsCode = false; _isBackup = false; error = null; _code.clear(); _password.clear(); });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final session = context.session;
    if (_needsCode) {
      return EntryPage(scene: 'flight', title: texts.twoStepCode, children: [
        ErrorNote(error),
        Form(
          key: form,
          child: LabelledField(
            key: ValueKey(_isBackup), label: _isBackup ? texts.backupCode : texts.authenticatorCode, controller: _code, isCode: true, autofocus: true,
            keyboard: _isBackup ? null : TextInputType.number, autofill: _isBackup ? null : const [AutofillHints.oneTimeCode],
            validator: notBlank, onSubmitted: _enterCode,
          ),
        ),
        const SizedBox(height: 24),
        SendButton(label: texts.signIn, onPressed: _enterCode, isBusy: isBusy),
        const SizedBox(height: 12),
        TextButton(
          onPressed: () => setState(() { _isBackup = !_isBackup; error = null; _code.clear(); }),
          child: Text(_isBackup ? texts.useAuthenticator : texts.useBackupCode),
        ),
        TextButton(onPressed: _startAgain, child: Text(texts.backToSignIn)),
      ]);
    }
    return EntryPage(scene: 'flight', title: texts.signIn, children: [
      if (widget.passwordChanged && error == null) OkNote(texts.passwordChanged),
      ErrorNote(error ?? (session.isClosed ? texts.errorAccountClosed : null)),
      Form(
        key: form,
        child: AutofillGroup(
          child: Column(children: [
            LabelledField(
              label: texts.email, controller: _email, keyboard: TextInputType.emailAddress, validator: validEmail,
              autofill: const [AutofillHints.username, AutofillHints.email],
            ),
            const SizedBox(height: 18),
            PasswordField(label: texts.password, controller: _password, onSubmitted: _signIn),
          ]),
        ),
      ),
      const SizedBox(height: 24),
      SendButton(label: texts.signIn, onPressed: _signIn, isBusy: isBusy),
      const SizedBox(height: 12),
      TextButton(onPressed: () => context.go('/reset-password'), child: Text(texts.forgotPassword)),
      if (session.registrationOpen) TextButton(onPressed: () => context.go('/register'), child: Text(texts.createAccount)),
    ]);
  }
}
