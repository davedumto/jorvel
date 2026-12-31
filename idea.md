# Jorvel: Arc payments for automation tools in plain terms

Dec 30, 2026 · @david

Jorvel is a small add-on that lets a business say “when someone pays me in digital dollars on Arc, do this automatically”, with no programming.

## The problem

Arc is Circle’s payment network for digital dollars, known as USDC. Money moves on it in under a second, but nothing else happens by itself when it arrives.

A business that gets paid on Arc still has to notice the payment, check the amount, send the product, update its records and write a receipt. Today that means doing it by hand or hiring a programmer.

Many small businesses already use automation tools that connect their apps and run routine steps for them. One of them is called n8n. These tools cannot yet see a payment on Arc.

## What it does

Jorvel gives n8n three new abilities. The business owner switches them on by filling in a form.

1. **Notice a payment.** The owner enters their Arc address. When digital dollars or digital euros arrive there, the automation starts by itself.
2. **Charge before doing the work.** The owner puts a price on an automation. A customer, or a piece of software acting for one, pays first and the automation runs once the payment is confirmed.
3. **Pay someone.** An automation can send digital dollars or euros on Arc as one of its steps, for a refund, a commission or a reward.

The money is always the business’s own. A payment sent from a wallet lands straight in the business’s wallet. A sale where the customer pays per run first collects in the business’s balance with Circle’s payment service, and the business moves it to its wallet when it likes. The add-on never holds the money.

## Two examples

**A designer selling templates.** Ada sells a design template for 5 digital dollars. A customer enters their email on her order form and is shown her Arc address and an exact amount, such as 5.004217, which belongs to that order only. Within seconds of that amount arriving, her automation emails the file, adds the sale to her spreadsheet and sends a receipt. Ada only hears about it if a payment matches no order.

**A service used by AI assistants.** Tunde runs an automation that translates documents. He prices each run at one cent. An AI assistant that needs a translation pays the cent, the automation runs, and the result goes back to the assistant. No account, card or invoice is involved.

## Who it is for and how it earns

It is for people who already automate their work and want to be paid in digital dollars:

- Small online businesses and freelancers who sell files, services or access.
- Builders of AI assistants, whose software needs to pay for small tasks without a person approving each one.

The add-on is free, with no fee on payments. Later, Jorvel plans to charge a subscription for extra services it runs itself, such as a payment dashboard, receipts and alerts.

## Why it is built on Arc

- **Payments are final almost at once.** Arc confirms a payment in under a second and it cannot be reversed afterwards, so the automation can safely start straight away.
- **One kind of money.** The network fee on Arc is paid in the same digital dollars, so a customer needs nothing else in their wallet. Arc’s target cost is about a tenth of a cent per transfer.
- **Very small prices work.** Circle’s payment tools on Arc handle amounts far below one cent, which makes charging per use practical.
- **Dollars and euros.** Arc carries both digital dollars (USDC) and digital euros (EURC).

The technical design is in the companion doc, [Jorvel: Arc payments for n8n, technical design](https://claude.ai/artifact/3NQi3g1bP5wK96p4AtTU4K).
