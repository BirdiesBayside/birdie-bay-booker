// Shared by gift checkout and the public purchase form.
export const normalizeGiftEmail = (email: string): string => email.trim().toLowerCase();
export const isValidGiftEmail = (email: string): boolean =>
  email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

export function resolveGiftRecipientEmail(recipient: string, sender: string, method: string): string {
  const normalized = normalizeGiftEmail(recipient);
  return method === "print_to_sender" && !normalized ? normalizeGiftEmail(sender) : normalized;
}
