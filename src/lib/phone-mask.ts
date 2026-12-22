// A run of digits with the separators a phone number is written with, the `+` and the area code's
// parenthesis included.
const PHONE_LIKE = /\+?\(?\d[\d\s().-]*\d/;
const ISO_DATE =
  /(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![-.]?\d)/;
// An error code as the channel writes it.
const CHANNEL_CODE = /\(#\d{1,7}\)/;
// A date and a code are taken first and on their own, so a number written right after is still read.
const KEPT_OR_PHONE = new RegExp(
  `(${ISO_DATE.source}|${CHANNEL_CODE.source})|${PHONE_LIKE.source}`,
  "g",
);
const MIN_DIGITS = 8;

// Free text with the phone numbers in it reduced to their last four digits. It errs on the side of
// masking: any run of eight digits or more counts, except a date. An error code
// is shorter than that and stays.
export function maskPhones(text: string): string {
  return text.replace(KEPT_OR_PHONE, (run, kept?: string) => {
    const digits = run.replace(/\D/g, "");
    if (kept || digits.length < MIN_DIGITS) return run;
    return `••••${digits.slice(-4)}`;
  });
}
