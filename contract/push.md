# Order alerts (push)

The server sends **data-only** messages (FCM, high priority on Android), so the app decides how to show them and in which language.

| data key | value |
|---|---|
| type | \`ring\`: show the loud full-screen alert. \`notice\`: one ordinary notification. \`stop\`: that alert was answered, silence it. \`test\`: setup check, show as ring. |
| eventId | the partner event (same id for the repeats and the stop) |
| kind | new_order, stock_check, order_changed, order_cancelled, change_request, booking, payment_received, payout |
| partId | the order part to open, may be empty |
| orderNumber | may be empty |
| title, body | English fallback text |
| answerBy | ISO time, may be empty |

All values are strings.

- A \`ring\` repeats every \`ring_repeat_seconds\` (30) until answered. new_order is answered by accept or reject, stock_check by confirm-stock, the others by \`events/{id}/ack\`.
- When the shop is closed (paused, holiday, outside its hours) a \`notice\` goes at once and ringing starts at opening time. The time to answer counts from opening.
- After \`ring_escalate_after_seconds\` (600) without an answer the office gets an exception and phones the shop. Ringing stops at \`answerBy\` or after two hours.
- \`delivery\` in the device calls is \`simulated\` until a Firebase service account is configured (\`PUSH_PROVIDER=fcm\`): nothing reaches phones, so keep the in-app alert working from \`ringing\` and \`sync\`.
