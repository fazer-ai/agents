// A run of digits with the separators a phone number is written with, the `+` and the area code's
// parenthesis included.
const PHONE_LIKE = /\+?\(?\d[\d\s().-]*\d/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?!\d)/;
const MIN_DIGITS = 8;

// Free text with the phone numbers in it reduced to their last four digits. It errs on the side of
// masking: any run of eight digits or more counts, except one that starts with a date. An error code
// is shorter than that and stays.
export function maskPhones(text: string): string {
  return text.replace(PHONE_LIKE, (run) => {
    const digits = run.replace(/\D/g, "");
    if (digits.length < MIN_DIGITS || ISO_DATE.test(run)) return run;
    return `••••${digits.slice(-4)}`;
  });
}
