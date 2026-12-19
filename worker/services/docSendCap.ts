// #69 (Gabriel ruled Dec 19, 2026): daily cap on DISTINCT outside email
// addresses a Pro can send branded documents to — 50 different addresses
// per UTC day, on top of the 20/minute send limiter. A repeat send to an
// address already sent to today does not count again. In-app customers
// are not outside addresses and never touch this cap. One row per
// (pro, address, day) in doc_send_recipients (migration 0115).

export const DOC_SEND_DAILY_DISTINCT_CAP = 50

/** True when this send may go ahead: address already counted today, or the day's distinct count is under the cap. */
export async function docSendRecipientAllowed(
  db: D1Database, proId: string, recipientEmailNorm: string, day: string,
): Promise<boolean> {
  const seen = await db.prepare(
    'SELECT 1 AS x FROM doc_send_recipients WHERE pro_id = ? AND recipient_email = ? AND day = ?',
  ).bind(proId, recipientEmailNorm, day).first<{ x: number }>()
  if (seen) return true
  const row = await db.prepare(
    'SELECT COUNT(*) AS n FROM doc_send_recipients WHERE pro_id = ? AND day = ?',
  ).bind(proId, day).first<{ n: number }>()
  return Number(row?.n ?? 0) < DOC_SEND_DAILY_DISTINCT_CAP
}

/** Remember that this Pro sent a branded document to this outside address on this day. */
export async function recordDocSendRecipient(
  db: D1Database, proId: string, recipientEmailNorm: string, day: string,
): Promise<void> {
  await db.prepare(
    'INSERT OR IGNORE INTO doc_send_recipients (pro_id, recipient_email, day) VALUES (?, ?, ?)',
  ).bind(proId, recipientEmailNorm, day).run()
}
