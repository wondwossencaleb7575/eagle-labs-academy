# Payment receipt checker (Telebirr and CBE)

Students pay the academy's own Telebirr or CBE account and give us the transaction ID or the receipt link from their
SMS / app. The checker opens the **official receipt** published by Ethio Telecom or CBE and compares it with what we
expect: the right receiver, the right amount, ETB, a completed transaction, a date after the application was
approved, and the same transaction ID. It never approves anything by itself; a person (or, later, the payment
workflow) decides.

## How it reads receipts (and why it can break)

| Provider | What the student gives | What the checker reads |
|---|---|---|
| Telebirr | Transaction ID (`CK12AB34CD`) or link `https://transactioninfo.ethiotelecom.et/receipt/...` | The public HTML receipt page |
| CBE (current) | Receipt link `https://mbreciept.cbe.com.et/...` or its Receipt ID | The public JSON behind CBE's receipt page (`mb.cbe.com.et`) |
| CBE (older) | `FT...` reference | Nothing automatic: CBE's old PDF service is reported unreachable since July 2026. The checker builds the official link (`apps.cbe.com.et:100/?id=FT...` + last 8 digits of our account) for a person to open |

These are **not official APIs**. They are the same pages anyone sees when opening a receipt link, and the providers
can change them without notice. The layouts were taken from three independent open-source receipt readers and have
**not yet been tried on a real receipt from this environment** (see "Status" below).

* **Telebirr receipt pages only answer Ethiopian networks** and refuse cloud servers. Run the checker on a computer
  in Ethiopia. The website on Vercel (servers abroad) cannot read them directly; the planned relay (below) solves that.
* CBE's JSON needs the identifiers that CBE's own receipt page sends (`X-App-ID`, `X-App-Version`). They are in
  `src/services/receipt-check/cbe.js` and can be overridden in `.env` if CBE changes them.

When a page changes, the result is **UNREADABLE** (never a false "verified"), and payments fall back to manual review.

## Using the script

Put the academy's receiving details in `.env` once:

```
TELEBIRR_RECEIVER_NAME="Name on the academy Telebirr account"
TELEBIRR_RECEIVER_ACCOUNT=09XXXXXXXX
CBE_RECEIVER_NAME="Account holder name"
CBE_RECEIVER_ACCOUNT=1000XXXXXXXXX
```

Then:

```bash
npm run check-payment -- telebirr CK12AB34CD --amount 1000 --after 2026-11-20
```

```bash
npm run check-payment -- cbe https://mbreciept.cbe.com.et/<receipt-id> --amount 1500 --after 2026-11-20
```

`--after` is the day the application was approved: a receipt from before that day is refused (stops an old receipt
being reused). Results and exit codes:

| Result | Meaning | Exit |
|---|---|---|
| VERIFIED | Official receipt matches: approve | 0 |
| MISMATCH | Wrong receiver, amount too low, wrong currency, failed/reversed, too old, other transaction: do **not** approve | 1 |
| INCOMPLETE | Read, but something could not be confirmed (e.g. receiver not shown): check by hand | 2 |
| NOT_FOUND | The provider says the receipt does not exist | 2 |
| UNREADABLE | The provider's page changed: run again with `--save receipt.html` and send the file to the developer | 2 |
| UNREACHABLE | Provider not reachable (not in Ethiopia, network or provider down): try later or open the link | 2 |
| MANUAL | Older CBE FT reference: open the printed official link and compare by hand | 2 |

Other options: `--name` / `--account` (instead of `.env`), `--max-age DAYS` (default 45), `--json`,
`--from-file FILE` (check a saved answer without the network).

## Fixing it when a provider changes its layout

1. Run the failing check with `--save new-receipt.html` (or `.json`) on a computer in Ethiopia.
2. Replace personal details in the saved file and add it to `tests/fixtures/receipts/`.
3. Adjust `telebirr.js` or `cbe.js` until `node --test tests/receipt-check.test.js` passes for old and new layouts.

## Safety rules built in

* Only `https://transactioninfo.ethiotelecom.et` and `https://mb.cbe.com.et` are ever contacted, with a 15-second
  timeout, a 1 MB limit and no redirects. A pasted link is reduced to its ID; any other host or path is refused.
* Money is compared in integer cents; a receipt for less than the price fails, more is noted.
* `transactionId` (Telebirr transaction number, CBE FT number) is what the payment system will store under a unique
  constraint, so one transfer can never pay for two students, even through two different CBE share links.

## On the website: the relay

Each Telebirr/CBE payment a student reports is queued for a check. `scripts/receipt-relay.js`, running on a computer in
Ethiopia (`ACADEMY_URL=... RECEIPT_RELAY_TOKEN=... npm run receipt-relay`), claims queued checks from the website over
HTTPS, fetches the official receipt (only the two official hosts, whatever the website asks), and sends the raw answer
back. The website parses and compares it with this same code and shows the result on the payment page, next to the
approve and reject buttons. The relay needs no incoming connection and no bank login. `RECEIPT_CHECK_MODE=direct`
makes the website fetch receipts itself (only useful if it is hosted in Ethiopia); `off` disables checks.

## Status

* Built and tested offline: 10 automated tests on **synthetic** receipts (`tests/fixtures/receipts`, clearly marked)
  covering matches, wrong receiver, short amount, wrong currency, old/early dates, failed status, another transaction,
  not found, changed layout, unreachable provider, redirects, malicious references and the command-line tool.
* **Not yet run against a real receipt**: this development environment cannot reach either provider. First real use
  on a computer in Ethiopia should be with one known Telebirr and one known CBE payment; if anything is not read
  correctly, use `--save` and we adjust.
