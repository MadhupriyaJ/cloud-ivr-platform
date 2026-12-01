/**
 * Telling family members apart when several patients share one mobile number.
 *
 * Tamil names often share a word inside a family (father's name, initial), so
 * "any word in common" is not enough: "Lakshmi Ramesh" must not match
 * "Karthik Ramesh". A spoken name matches a registered one when EVERY word the
 * caller said is in the registered name ("Lakshmi" -> "Lakshmi Ramesh"), allowing
 * one-letter transcription slips in longer words and words run together
 * ("Sampathkumar" = "Sampath Kumar"). Initials and titles are ignored.
 */

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'master', 'baby', 'smt', 'shri', 'sri', 'thiru', 'tmt', 'selvi', 'selvan', 'kumari']);

export function nameWords(value: string | null | undefined): string[] {
  return String(value ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && !TITLES.has(word));
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

const sameWord = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 5 && editDistance(a, b) <= 1);

const covers = (said: string[], onFile: string[]) => said.length > 0 && said.every((word) => onFile.some((other) => sameWord(word, other)));

/** Is the name the caller said this registered patient? */
export function isNamedPatient(spoken: string, registered: string): boolean {
  const said = nameWords(spoken);
  const onFile = nameWords(registered);
  if (!said.length || !onFile.length) return false;
  if (sameWord(said.join(''), onFile.join(''))) return true;
  // Caller gave every registered word plus more ("Lakshmi Ramesh Kumar" for a
  // two-word "Lakshmi Ramesh"); a one-word record is too weak for this.
  return covers(said, onFile) || (onFile.length >= 2 && covers(onFile, said));
}

/** Two records with these names belong to the same person (used for duplicate rows on one mobile). */
export function samePersonName(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = String(a ?? '');
  const y = String(b ?? '');
  if (!nameWords(x).length || !nameWords(y).length) return !nameWords(x).length && !nameWords(y).length;
  return isNamedPatient(x, y) || isNamedPatient(y, x);
}

/**
 * Which of the patients on one mobile did the caller name?
 * `ambiguous`: more than one fits ("Ramesh" when two share it) — ask the full name.
 */
export function pickPatientByName<T extends { fullName: string }>(
  patients: T[],
  spoken: string,
): { match?: T; ambiguous?: boolean } {
  const hits = patients.filter((patient) => isNamedPatient(spoken, patient.fullName));
  if (hits.length === 1) return { match: hits[0] };
  if (hits.length > 1) {
    const exact = hits.filter((patient) => nameWords(patient.fullName).join(' ') === nameWords(spoken).join(' '));
    return exact.length === 1 ? { match: exact[0] } : { ambiguous: true };
  }
  return {};
}
