import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { addressesIn, addressesInHeader, isNamedIn, strangersAmong } from "./addresses.ts";
import { plainTextOf } from "./plain-text.ts";

describe("addresses", () => {
  it("finds them in what people write", () => {
    assert.deepEqual(addressesIn("Mail Priya.Rao+work@Example.co.in, and <raj@example.com>."), ["priya.rao+work@example.co.in", "raj@example.com"]);
    assert.deepEqual(addressesIn("nobody @here or a@b"), []);
  });

  it("goes by the brackets in a header, because the name is free to say anything", () => {
    assert.deepEqual(addressesInHeader('"boss@example.com" <thief@evil.example>, raj@example.com'), ["thief@evil.example", "raj@example.com"]);
    assert.deepEqual(addressesInHeader('"Rao, Priya" <priya@example.com>'), ["priya@example.com"]);
    assert.deepEqual(addressesInHeader("boss@example.com <thief@evil.example>"), ["thief@evil.example"]);
    assert.deepEqual(addressesInHeader(""), []);
  });

  it("never makes another address out of one with an apostrophe", () => {
    assert.deepEqual(addressesInHeader("Sean O'Brien <sean.o'brien@example.com>"), ["sean.o'brien@example.com"]);
    assert.deepEqual(addressesIn("Mail sean.o'brien@example.com or 'raj@example.com'"), ["sean.o'brien@example.com", "raj@example.com"]);
    assert.deepEqual(addressesInHeader("Odd <not an address>"), []);
  });

  it("knows whom the user speaks of", () => {
    assert.equal(isNamedIn("Tell Ravi yes", "Ravi Kumar <rk@example.com>"), true);
    assert.equal(isNamedIn("write to priya.rao", "priya.rao@example.com"), true);
    assert.equal(isNamedIn("रवि को हाँ बोलो", "रवि कुमार <rk@example.com>"), true);
    assert.equal(isNamedIn("What is new?", "Account Team <help@evil.example>"), false);
  });

  it("knows who the user has not named", () => {
    assert.deepEqual(strangersAmong(["Raj@Example.com", "x@example.com"], ["raj@example.com"]), ["x@example.com"]);
  });
});

describe("the text of a mail", () => {
  it("leaves out markup, styles and what is hidden in the preview", () => {
    const mail = "<html><head><title>T</title></head><body><style>a{}</style><p>Hi&nbsp;Asha,</p><p>&#8377;500 &amp; more\u200c\u200c</p><!-- x --></body></html>";
    assert.equal(plainTextOf(mail), "Hi Asha,\n₹500 & more");
  });

  it("leaves plain text as it is", () => {
    assert.equal(plainTextOf("1 < 2 and Raj <raj@example.com>\r\n\r\n\r\nBye"), "1 < 2 and Raj <raj@example.com>\n\nBye");
  });
});
