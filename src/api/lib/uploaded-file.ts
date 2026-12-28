const UNKNOWN = "application/octet-stream";

// The type of a file that came in a multipart body, read from its name first. Bun 1.5 hands over the
// type the client declared, where earlier versions read the name, and clients declare the same file in
// ways the code behind an upload does not compare: `image/jpg`, `application/ogg` for a voice note,
// `audio/webm;codecs=opus` for a browser recording. A name with no known extension keeps the declared
// type, and "" stands for no type at all.
function uploadedType(file: File): string {
  const extension = file.name.match(/\.[a-z0-9]+$/i)?.[0];
  // Only the extension: a whole name is the client's text, and `Bun.file` refuses some (a null byte).
  const named = extension ? Bun.file(`file${extension}`).type : UNKNOWN;
  if (named !== UNKNOWN) return named;
  const declared = file.type.toLowerCase().split(";")[0]?.trim() ?? "";
  return declared === UNKNOWN ? "" : declared;
}

// Every route with a `t.File` field passes the file through here before a service reads its `type`.
export function uploadedFile(file: File): File {
  return new File([file], file.name, { type: uploadedType(file) });
}
