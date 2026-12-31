# GST on dealers' bills: what the app does, and what a CA must confirm

The vendor app can make a dealer's tax invoice for their part of an order. **No chartered accountant has checked any of this.** Do not use it for real sales until one has.

## Where the rates came from (checked 2026-12-31)

- New pneumatic tyres (HSN 4011): 18%, down from 28%. Tractor tyres and tractor tubes: 5%. Both from 22 September 2025, from the [GST Council's 56th meeting release](https://gstcouncil.gov.in/sites/default/files/2025-09/press_release_press_information_bureau.pdf). That release states the recommendations; the legal text is the rate notification (9/2025-Central Tax (Rate)), which was not read.
- Retreaded tractor tyres 5% from 1 November 2026 (notification 02/2026-Central Tax (Rate)), other retreaded and used tyres 18%: **secondary websites only**. Read the notification.
- Tubes other than tractor tubes at 18%, and all HSN sub-headings below 4011/4012/4013: **not checked against an official source**.

## Rates and HSN codes

Stored in the setting `gst_codes`, so they change without a new release. A bill already issued never changes.

| Product | Two-wheeler | Three-wheeler | Car | Light and heavy commercial | Tractor | Off-road |
|---|---|---|---|---|---|---|
| New tyre | 401140, 18% | 401190, 18% | 401110, 18% | 401120, 18% | 401170, 5% | 401180, 18% |
| Retread | 401219, 18% | 401219, 18% | 401211, 18% | 401212, 18% | 401219, 5% | 401219, 18% |
| Used or refurbished | 401220, 18% | 401220, 18% | 401220, 18% | 401220, 18% | 401220, 18% | 401220, 18% |
| Tube | 401390, 18% | 401390, 18% | 401310, 18% | 401310, 18% | 401390, 5% | 401390, 18% |

## What the bill does

- Prices shown to customers include GST; the bill works the tax back out of the price. CGST and SGST are equal halves; IGST when tyres are delivered into another state.
- Place of supply: the delivery PIN for delivered orders, otherwise the dealer's state.
- Number: the dealer's letters (1 to 4), financial year, running number, such as `CT/26-27/0001`. At most 16 characters, no gaps, one series per GSTIN and letters.
- Prints seller, GSTIN, buyer, HSN, quantity, taxable value, rate and tax, total in words, "Reverse charge: No", signature or stamp picture.
- Refuses: composition dealers; a business buyer when the dealer says e-invoicing applies to them; ₹50,000 or more with no buyer address.

## To confirm with the CA

1. Every rate and code in the table.
2. **Marketplace duties are not built.** An e-commerce operator collects GST TCS (section 52, with GSTR-8) and may have to deduct income-tax TDS from sellers (section 194-O). Payouts deduct neither today.
3. When Tyre It gives a discount code, the dealer's bill shows the full price and Tyre It pays the difference. Is that the right value of supply?
4. **Credit notes are not made.** After a return, exchange or cancellation of a billed order, the dealer must raise one themselves.
5. A picture of a signature or stamp is acceptable as the signature.
6. Only "Original for recipient" is printed. Goods invoices also need a copy for the transporter and one for the seller.
7. E-invoicing: the app asks the dealer whether it applies to them and does not create an IRN.
8. The GSTIN is checked for its shape and check digit only, not against the GST portal.
9. The fitting and service invoice from Tyre It or the workshop has no PDF yet.
