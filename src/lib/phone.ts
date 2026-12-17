// Zero code points of the digit sets seen in Indian input (Arabic-Indic, Devanagari, Bengali, Gurmukhi, Gujarati, Tamil, Telugu, Kannada, Malayalam, full-width).
const ZEROS = [0x660, 0x966, 0x9e6, 0xa66, 0xae6, 0xbe6, 0xc66, 0xce6, 0xd66, 0xff10];

// shortcut: Indian mobiles only, because that is all we dial today; widen when a non-India market is added.
export function normalizePhone(input: string): string | null {
  if (typeof input !== 'string') return null;
  const ascii = input.replace(/\p{Nd}/gu, (c) => {
    const cp = c.codePointAt(0)!;
    const zero = ZEROS.find((z) => cp >= z && cp < z + 10);
    return zero === undefined ? c : String(cp - zero);
  });
  const m = ascii.replace(/[\s\-().]/g, '').replace(/^\+/, '').match(/^(?:0?91|0)?([6-9]\d{9})$/);
  return m ? `+91${m[1]}` : null;
}
