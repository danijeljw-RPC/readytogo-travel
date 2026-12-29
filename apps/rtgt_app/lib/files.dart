import 'dart:typed_data';

import 'package:file_selector/file_selector.dart';

/// A file someone chose, not read yet.
class PickedFile {
  const PickedFile(this.name, this.size, this.read);

  final String name;
  final int size;
  final Future<Uint8List> Function() read;
}

const maximumFileSize = 10 * 1024 * 1024;
const maximumFiles = 5;
const fileKinds = ['pdf', 'jpg', 'jpeg', 'png', 'heic', 'webp', 'doc', 'docx', 'txt'];

bool isAcceptedFile(String name) => fileKinds.contains(name.split('.').last.toLowerCase()) && name.contains('.');

Future<List<PickedFile>> pickFiles() async {
  const kinds = XTypeGroup(
    extensions: fileKinds,
    uniformTypeIdentifiers: [
      'com.adobe.pdf', 'public.jpeg', 'public.png', 'public.heic', 'org.webmproject.webp', 'com.microsoft.word.doc', 'org.openxmlformats.wordprocessingml.document', 'public.plain-text',
    ],
  );
  return [for (final file in await openFiles(acceptedTypeGroups: const [kinds])) PickedFile(file.name, await file.length(), file.readAsBytes)];
}
