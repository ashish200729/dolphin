import assert from "node:assert/strict";
import { it } from "node:test";

import { holdsSecret } from "./secrets.ts";

it("tells a secret from a text about one", () => {
  for (const text of [
    "My card number is 4111 1111 1111 1111",
    "Visa 4111-1111-1111-1111",
    "My ATM PIN is 4821",
    "atm pin It is 4821",
    "1234 is my ATM pin",
    "OTP 493021",
    "cvv: 123",
    "My bank password is Tiger@123",
    "mera password Tiger@123 hai",
    "मेरा ओटीपी 4821 है",
  ]) {
    assert.ok(holdsSecret(text), text);
  }
  for (const text of [
    "Change my bank password by 5pm",
    "Change password every 90days",
    "Pin up 100 posters",
    "Reset the password for the wifi tomorrow",
    "Ask about the password of ria@example.com",
    "My PIN code is 411001",
    "मेरा पिन कोड 411001 है",
    "Call the plumber on +91 98765 43210",
    "Order 1234 5678 9012 3456 arrives on Monday",
    "Pinned the map on 14 March 2027",
  ]) {
    assert.ok(!holdsSecret(text), text);
  }
});
