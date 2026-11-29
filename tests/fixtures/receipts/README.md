# Receipt fixtures

**These files are synthetic.** They were written by hand to follow the receipt layouts described by open-source
receipt parsers (Telebirr's HTML receipt page; CBE's receipt JSON). The names, numbers and amounts are invented.

When a real receipt is available (run `node scripts/check-payment.js ... --save file`), replace or add a fixture
with the personal details changed, and keep the structure exactly as received. If Telebirr or CBE change their
layout, add the new layout here as a new fixture and make the tests pass for both.
