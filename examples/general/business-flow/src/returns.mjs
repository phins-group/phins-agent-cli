// Return request states, as implemented in the order service.
export const transitions = {
  submitted: ["approved", "rejected", "waiting_customer"],
  waiting_customer: ["submitted"],          // customer adds missing photos
  approved: ["received"],
  received: ["inspected_ok", "inspected_failed"],
  inspected_ok: ["refunded"],
  inspected_failed: ["closed"],
  refunded: ["closed"],
  rejected: ["closed"],
}

// Emails are sent on these transitions only.
export const notify = { approved: "return-label", rejected: "return-rejected", closed: "return-closed" }
