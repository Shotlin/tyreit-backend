# Roles (contract v1)

The exact roles allowed on each endpoint are in `openapi.json` under `x-roles`. The server enforces them; hiding a button is not enough.

| Role | App (`audience`) | Signs in with |
|---|---|---|
| guest | user app | nothing (catalogue, vehicles, localities, slots) |
| `customer` | user app (`customer`) | phone + OTP |
| `dealer` | vendor app (`partner`) | phone + OTP, only a phone the owner or ops invited |
| `owner` | dashboard (`staff`) | phone + password + authenticator code |
| `ops` | dashboard (`staff`) | same |
| `accounts` | dashboard (`staff`) | same |
| `driver` | dashboard, phone layout (`staff`) | phone + OTP |
| `technician` | dashboard, phone layout (`staff`) | phone + OTP; sees and updates own workshop jobs only |

A token works only for the app it was issued to.

| Capability | owner | ops | accounts | dealer | driver |
|---|---|---|---|---|---|
| All partners' stock and net prices | yes | read | read | own | no |
| Retail pricing (rules, override) | yes | propose rules | no | no (only "sell at MRP" on own stock) | no |
| Discount codes, ledger adjustments, import approval | yes | no | no | no | no |
| Partner onboarding and brand assignment | yes | yes (not locked brands, not approval) | no | no | no |
| Order override, reassign, cancel | yes | yes | no | no | no |
| Accept, ready, dispatch | no | no | no | own | own task only |
| Customer personal details | yes | as needed | as needed | name, phone, address for own assigned order only | own task only |
| Refunds | yes, any amount | up to limit | prepare up to limit | no | no |
| Settlements and ledger | yes | no | yes | own settlements | no |
| Staff, settings, audit log | yes | no | no | no | no |

Privacy rules that every app must keep:

- Customer responses never contain a partner's business name, net price or commission. Partners appear as **"Service partner"** with locality, address and phone.
- Partner responses never contain other partners' data or platform commission.
