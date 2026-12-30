import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../session.dart';
import '../widgets.dart';
import 'sign_in.dart';

/// Kept in memory between registering and confirming the address, so the customer types the password once.
typedef NewAccount = ({String email, String password});

class RegisterPage extends StatefulWidget {
  const RegisterPage({super.key});

  @override
  State<RegisterPage> createState() => _RegisterPageState();
}

class _RegisterPageState extends State<RegisterPage> with Sending {
  final _name = TextEditingController();
  final _email = TextEditingController();
  final _password = TextEditingController();

  @override
  void dispose() {
    for (final field in [_name, _email, _password]) {
      field.dispose();
    }
    super.dispose();
  }

  Future<void> _register() async {
    final account = (email: _email.text.trim(), password: _password.text);
    if (await send(() => context.session.register(_name.text.trim(), account.email, account.password)) && mounted) {
      TextInput.finishAutofillContext();
      context.go('/confirm-email', extra: account);
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return EntryPage(scene: 'packing', title: texts.createAccount, children: [
      ErrorNote(error),
      Form(
        key: form,
        child: AutofillGroup(
          child: Column(children: [
            LabelledField(label: texts.yourName, controller: _name, validator: notBlank, autofill: const [AutofillHints.name], capitalise: true, maxLength: 100),
            const SizedBox(height: 18),
            LabelledField(
              label: texts.email, controller: _email, keyboard: TextInputType.emailAddress, validator: validEmail, autofill: const [AutofillHints.email]),
            const SizedBox(height: 18),
            PasswordField(label: texts.password, controller: _password, isNew: true, onSubmitted: _register),
          ]),
        ),
      ),
      const SizedBox(height: 24),
      SendButton(label: texts.createAccount, onPressed: _register, isBusy: isBusy),
      const SizedBox(height: 12),
      TextButton(onPressed: () => context.go('/sign-in'), child: Text(texts.haveAccount)),
    ]);
  }
}

class ConfirmEmailPage extends StatefulWidget {
  const ConfirmEmailPage({super.key, required this.account});

  final NewAccount account;

  @override
  State<ConfirmEmailPage> createState() => _ConfirmEmailPageState();
}

class _ConfirmEmailPageState extends State<ConfirmEmailPage> with Sending {
  final _code = TextEditingController();
  bool _isConfirmed = false;

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  Future<void> _confirm() async {
    final session = context.session;
    final (:email, :password) = widget.account;
    var step = SignInStep.done;
    final isDone = await send(() async {
      // A code works once, so a failed sign-in must not ask for it again.
      if (!_isConfirmed) await session.confirmEmail(email, _code.text.trim());
      _isConfirmed = true;
      step = await session.signIn(email, password);
    });
    if (isDone && step != SignInStep.done && mounted) context.go('/sign-in');
  }

  Future<void> _sendAgain() async {
    if (await send(() => context.session.sendEmailCode(widget.account.email), checksForm: false) && mounted) context.say(context.texts.newCodeSent);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return EntryPage(scene: 'packing', title: texts.checkEmail, children: [
      Text(texts.codeSent(widget.account.email)), const SizedBox(height: 24),
      ErrorNote(error),
      Form(
        key: form,
        child: LabelledField(
          label: texts.code, controller: _code, isCode: true, autofocus: true, keyboard: TextInputType.number,
          autofill: const [AutofillHints.oneTimeCode], validator: notBlank, onSubmitted: _confirm,
        ),
      ),
      const SizedBox(height: 24),
      SendButton(label: texts.confirmEmail, onPressed: _confirm, isBusy: isBusy),
      const SizedBox(height: 12),
      TextButton(onPressed: isBusy ? null : _sendAgain, child: Text(texts.sendAgain)),
      TextButton(onPressed: () => context.go('/sign-in'), child: Text(texts.backToSignIn)),
    ]);
  }
}

/// The first page after a new customer signs in.
class WelcomePage extends StatefulWidget {
  const WelcomePage({super.key});

  @override
  State<WelcomePage> createState() => _WelcomePageState();
}

class _WelcomePageState extends State<WelcomePage> with Sending {
  bool _isAdult = false;

  Future<void> _start() async {
    if (!_isAdult) return setState(() => error = context.texts.errorAdult);
    await send(context.session.createProfile);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return EntryPage(scene: 'trip', title: texts.welcome, children: [
      ErrorNote(error),
      TickRow(label: texts.adultConfirm, value: _isAdult, onChanged: (value) => setState(() => _isAdult = value)),
      const SizedBox(height: 24),
      SendButton(label: texts.getStarted, onPressed: _start, isBusy: isBusy),
      const SizedBox(height: 12),
      TextButton(onPressed: () => send(context.session.signOut, checksForm: false), child: Text(texts.signOut)),
    ]);
  }
}
