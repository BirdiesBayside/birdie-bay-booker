export function giftDeliveryPlan(card: {
  delivery_method?: string; scheduled_for?: string | null;
  sender_sent_at?: string | null; sent_at?: string | null;
}, today: string, senderOnly = false) {
  const method = card.delivery_method || "email_recipient";
  const recipientDue = !card.scheduled_for || card.scheduled_for <= today;
  return {
    sendSender: (method === "both" || method === "print_to_sender") && !card.sender_sent_at,
    sendRecipient: !senderOnly && recipientDue && method !== "print_to_sender" && !card.sent_at,
    preserveSchedule: method !== "print_to_sender" && (!recipientDue || senderOnly),
  };
}