const DIGITS = /\d(?:[ -]?\d){12,18}/g;
/** With the code itself. A PIN code in India is where someone lives. */
const CODES = [
  /\b(?:otp|cvv|cvc|one[- ]time (?:password|code)|security code)\b[^\d\n]{0,25}\b\d{3,8}\b/i,
  /\b(?:my|atm|upi|sim|card|bank|phone|locker)\s+pin\b(?!\s*code)[^\d\n]{0,25}\b\d{3,8}\b/i,
  /\bpin(?:\s+(?:number|no\.?))?\s*(?:is|hai|[:=])\s*\d{3,8}\b/i,
  /\b\d{3,8}\s+(?:is|hai)\s+(?:my|the|mera)\s+(?:\w+\s+)?(?:pin|otp|cvv)\b(?!\s*code)/i,
  /(?:पिन(?!\s*कोड)|ओटीपी)[^\d\n]{0,25}(?<!\d)\d{3,8}(?!\d)/u,
];
/** With something that looks like one after it, and not an address or "90days". */
const PASSWORD =
  /(?:\b(?:password|passcode|passphrase)\b|पासवर्ड).{0,25}?[\s:=]["'“]?(?!\S+@\S+\.\w)(?!\d+\p{L}+(?:\s|$))(?=\S*\p{L})(?=\S*[\d@#$%^&*!])\S{6,}/iu;

/** Whether a text gives away a password, a code or a card number. "Change my password" does not. */
export function holdsSecret(text: string): boolean {
  const cards = text.match(DIGITS) ?? [];
  return cards.some((digits) => isCardNumber(digits.replace(/\D/g, ""))) || CODES.some((code) => code.test(text)) || PASSWORD.test(text);
}

/** The check digit that every card number has, so that a phone or an order number is not taken for one. */
function isCardNumber(digits: string): boolean {
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 1 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}
