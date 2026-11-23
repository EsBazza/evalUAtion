// Pure matching of schedule rows (read from a student's uploaded schedule)
// to teaching assignments. No database access, so it is unit tested.

export interface ScheduleEntry {
  subjectCode?: string | null;
  subjectName?: string | null;
  section?: string | null;
  professorName?: string | null;
}

export interface AssignmentCandidate {
  id: string; // TeachingAssignment id
  subjectCode: string;
  subjectName: string;
  sectionName: string;
  professorName: string;
}

export interface MatchResult {
  matched: AssignmentCandidate[];
  unmatched: ScheduleEntry[];
}

/** Uppercase letters and digits only, so "IT 312", "it-312" and "IT312" compare equal. */
export function normalizeKey(value: string | null | undefined): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function nameTokens(value: string | null | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .toUpperCase()
      .split(/[^A-Z]+/)
      .filter(t => t.length > 2)
  );
}

function sharesNameToken(a: string | null | undefined, b: string): boolean {
  const ta = nameTokens(a);
  for (const t of nameTokens(b)) if (ta.has(t)) return true;
  return false;
}

/** Narrows candidates to one using section, then professor name. Null if still ambiguous. */
function pickOne(candidates: AssignmentCandidate[], entry: ScheduleEntry): AssignmentCandidate | null {
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) return null;

  let pool = candidates;
  const section = normalizeKey(entry.section);
  if (section) {
    const bySection = pool.filter(c => normalizeKey(c.sectionName) === section);
    if (bySection.length > 0) pool = bySection;
  }
  if (pool.length === 1) return pool[0];

  if (entry.professorName) {
    const byProf = pool.filter(c => sharesNameToken(entry.professorName, c.professorName));
    if (byProf.length > 0) pool = byProf;
  }
  return pool.length === 1 ? pool[0] : null;
}

/**
 * Matches each schedule row by subject code first, falling back to the exact
 * subject name. Ambiguous or unknown rows are returned as unmatched so the
 * student or reviewer can pick manually. Each assignment is matched at most once.
 */
export function matchEntries(entries: ScheduleEntry[], candidates: AssignmentCandidate[]): MatchResult {
  const matched: AssignmentCandidate[] = [];
  const unmatched: ScheduleEntry[] = [];
  const used = new Set<string>();

  for (const entry of entries) {
    const available = candidates.filter(c => !used.has(c.id));
    const code = normalizeKey(entry.subjectCode);
    let pool = code ? available.filter(c => normalizeKey(c.subjectCode) === code) : [];
    if (pool.length === 0 && entry.subjectName) {
      const name = normalizeKey(entry.subjectName);
      pool = available.filter(c => normalizeKey(c.subjectName) === name);
    }

    const hit = pickOne(pool, entry);
    if (hit) {
      used.add(hit.id);
      matched.push(hit);
    } else {
      unmatched.push(entry);
    }
  }
  return { matched, unmatched };
}
