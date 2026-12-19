// #71 (Gabriel's Dec 18 ruling): the 18+ promise must be sent
// explicitly by app + site signups — a missing promise means no
// account. Both clients send it as the combined "I am 18+ and
// accept…" checkbox (accept_terms); age_18 is the same promise as
// its own field. Either form counts as sent. An explicit
// age_18:false is always refused, even when accept_terms rides
// along — before #71 only /register checked that veto, so a signup
// through a social door could carry a false promise untouched.

export function agePromiseError(body: any): string | null {
  if (body?.age_18 === false) return 'You must be 18 or older to use WorkinPros.'
  if (body?.age_18 === true || body?.accept_terms === true) return null
  return 'You must confirm you are 18 or older to sign up.'
}
