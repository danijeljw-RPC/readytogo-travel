import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../widgets.dart';
import 'sign_in.dart';

class ResetPasswordPage extends StatefulWidget {
  const ResetPasswordPage({super.key});

  @override
  State<ResetPasswordPage> createState() => _ResetPasswordPageState();
}

class _ResetPasswordPageState extends State<ResetPasswordPage> with Sending {
  final _email = TextEditingController();
  final _code = TextEditingController();
  final _password = TextEditingController();
  bool _isSent = false;

  @override
  void dispose() {
    for (final field in [_email, _code, _password]) {
      field.dispose();
    }
    super.dispose();
  }

  Future<bool> _sendCode() => send(() => context.session.sendPasswordCode(_email.text.trim()), checksForm: !_isSent);

  Future<void> _change() async {
    if (await send(() => context.session.resetPassword(_email.text.trim(), _code.text.trim(), _password.text)) && mounted) {
      context.go('/sign-in?changed=1');
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    Future<void> first() async {
      if (await _sendCode() && mounted) setState(() => _isSent = true);
    }

    return EntryPage(scene: 'support', title: _isSent ? texts.checkEmail : texts.resetPassword, children: [
      if (_isSent) ...[Text(texts.codeSent(_email.text.trim())), const SizedBox(height: 24)],
      ErrorNote(error),
      Form(
        key: form,
        child: _isSent
            ? Column(key: const ValueKey('code'), children: [
                LabelledField(label: texts.code, controller: _code, isCode: true, autofocus: true, keyboard: TextInputType.number,
                    autofill: const [AutofillHints.oneTimeCode], validator: notBlank),
                const SizedBox(height: 18),
                PasswordField(label: texts.newPassword, controller: _password, isNew: true, onSubmitted: _change),
              ])
            : LabelledField(key: const ValueKey('email'), label: texts.email, controller: _email, keyboard: TextInputType.emailAddress,
                validator: validEmail, autofill: const [AutofillHints.email], onSubmitted: first),
      ),
      const SizedBox(height: 24),
      SendButton(label: _isSent ? texts.changePassword : texts.sendCode, onPressed: _isSent ? _change : first, isBusy: isBusy),
      const SizedBox(height: 12),
      if (_isSent)
        TextButton(
          onPressed: isBusy ? null : () async { if (await _sendCode() && context.mounted) context.say(texts.newCodeSent); },
          child: Text(texts.sendAgain),
        ),
      TextButton(onPressed: () => context.go('/sign-in'), child: Text(texts.backToSignIn)),
    ]);
  }
}
