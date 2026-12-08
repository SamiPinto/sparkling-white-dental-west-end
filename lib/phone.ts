// Australian mobiles (04) and landlines (02, 03, 07, 08), entered either
// nationally or with +61 / 0061. Returns the number in national format, or
// null if it is not a valid Australian number.
export function normaliseAuPhone(input: string): string | null {
  const raw = input.trim();
  if (!/^[\d\s()+.-]+$/.test(raw)) return null;

  let digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+")) {
    if (!digits.startsWith("61")) return null;
    digits = digits.slice(2);
  } else if (digits.startsWith("0061")) {
    digits = digits.slice(4);
  } else if (digits.startsWith("61") && digits.length === 11) {
    digits = digits.slice(2);
  }
  // "+61 (0)4..." leaves a redundant trunk 0 behind.
  if (digits.length === 10 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[23478]\d{8}$/.test(digits)) return null;

  const n = `0${digits}`;
  return n.startsWith("04")
    ? `${n.slice(0, 4)} ${n.slice(4, 7)} ${n.slice(7)}`
    : `(${n.slice(0, 2)}) ${n.slice(2, 6)} ${n.slice(6)}`;
}
