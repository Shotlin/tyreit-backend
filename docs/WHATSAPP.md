# Turning on real WhatsApp alerts

Today `WHATSAPP_PROVIDER=simulated`: nothing leaves this computer. The live path follows Meta's WhatsApp Cloud API and **has never been run against Meta**.

Steps that only the account owner can do:

1. Create a Meta Business account and add WhatsApp to it, with a phone number that is not already on WhatsApp.
2. Create three message templates, category *Utility*, language English, with these exact names and texts:
   - `tyreit_new_order`: New order {{1}} on Tyre It. Please open the app and answer by {{2}}.
   - `tyreit_answer_now`: Order {{1}} on Tyre It is still waiting for your answer. Please open the app now.
   - `tyreit_test`: This is a test message from Tyre It. Your WhatsApp alerts are on.
3. Wait for Meta to approve them.
4. Put these in the server's environment (never in git): `WHATSAPP_PROVIDER=cloud`, `WHATSAPP_TOKEN` (a permanent system-user token), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION` (the current one shown in Meta's dashboard, such as `v99.0`).

Meta charges per message. A dealer gets messages only after turning them on in the app, which is their consent; delivery receipts and replies are not read.
