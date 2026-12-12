// Accepts 9876543210, 09876543210, 919876543210, +91 98765-43210. Returns "09876543210" or null.
export function normalizeIndianMobile(input) {
  const d = String(input ?? '').replace(/[\s\-()]/g, '').replace(/^\+/, '');
  const m = d.match(/^(?:91|0)?([6-9]\d{9})$/);
  return m ? '0' + m[1] : null;
}
