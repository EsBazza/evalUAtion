'use server';

import { prisma } from '@/lib/prisma';
import { AuthorizationError, requireDepartmentAccess, requireProfessorAccess, requireRole, type EvaluationScope } from '@/lib/authz';
import { readSystemSettings } from '@/lib/settings';
import { computeFacultySummary, subjectHasEvaluationsOutsideDepartment } from '@/lib/scoring';
import { describeAiError, generateAi } from '@/lib/ai';

/** The signed-in faculty member's own professor record id. */
export async function getFacultyProfessorId() {
  const user = await requireRole('FACULTY', 'ADMIN', 'SUB_ADMIN');
  const prof = await prisma.professor.findUnique({ where: { email: user.email }, select: { id: true } });
  return prof?.id || null;
}

/**
 * A visiting sub admin may only work with per-subject summaries of their own department's
 * subjects: the "all subjects" summary covers the professor's other departments too.
 */
async function assertSummaryInScope(
  scope: EvaluationScope,
  professorId: string,
  academicYear: string | undefined,
  semester: string | undefined,
  subjectId?: string
) {
  if (scope.kind !== 'department') return;
  if (!subjectId || subjectId === 'all') {
    throw new AuthorizationError("Choose one of your department's subjects to see its summary.");
  }
  const subject = await prisma.subject.findUnique({ where: { id: subjectId }, select: { departmentId: true } });
  if (!subject || subject.departmentId !== scope.departmentId) throw new AuthorizationError();
  // The subject summary covers every section's evaluations, so refuse if any are outside the scope
  if (await subjectHasEvaluationsOutsideDepartment(professorId, academicYear, semester, subjectId, scope.departmentId)) {
    throw new AuthorizationError('AI summary unavailable: this subject also has evaluations from other departments.');
  }
}

/**
 * Regenerates the AI summary for one professor (admins, their sub admin, or the professor),
 * optionally for a single subject ("all" or omitted = every subject).
 */
export async function processFacultyEvaluationSummary(professorId: string, academicYear?: string, semester?: string, subjectId?: string) {
  const { scope } = await requireProfessorAccess(professorId);
  await assertSummaryInScope(scope, professorId, academicYear, semester, subjectId);
  return computeFacultySummary(professorId, academicYear, semester, subjectId);
}

export async function getFacultySummary(professorId: string, academicYear?: string, semester?: string, subjectId?: string) {
  const { scope } = await requireProfessorAccess(professorId);
  await assertSummaryInScope(scope, professorId, academicYear, semester, subjectId);
  const targetSubjectId = subjectId && subjectId !== 'all' ? subjectId : 'all';

  let termYear = academicYear;
  let termSem = semester;
  if (!termYear || !termSem) {
    const settings = await readSystemSettings();
    termYear = settings.academicYear;
    termSem = settings.semester;
  }

  return prisma.aiSummary.findUnique({
    where: { professorId_academicYear_semester_subjectId: { professorId, academicYear: termYear, semester: termSem, subjectId: targetSubjectId } },
  });
}

export async function getDepartmentAiSummary(departmentId: string, academicYear?: string, semester?: string) {
  await requireDepartmentAccess(departmentId);

  let termYear = academicYear;
  let termSem = semester;
  if (!termYear || !termSem) {
    const settings = await readSystemSettings();
    termYear = settings.academicYear;
    termSem = settings.semester;
  }

  const dept = await prisma.department.findUnique({ where: { id: departmentId } });
  if (!dept) return { success: false, summary: 'Department not found.' };

  const professors = await prisma.professor.findMany({
    where: { departmentId },
    include: { scoreCaches: { where: { academicYear: termYear, semester: termSem } } },
  });

  if (professors.length === 0) {
    return { success: true, summary: 'No faculty members found in this department to summarize.' };
  }

  const facultyData = professors.map(p => {
    const score = p.scoreCaches[0]?.compositeScore;
    const scoreText = score !== undefined && score !== null ? `${score}%` : 'No score';
    return `- ${p.name}: ${scoreText}`;
  }).join('\n');

  try {
    const response = await generateAi({
      purpose: 'general',
      prompt: `You are an academic dean and performance evaluator. Provide a concise department-level performance analysis summary for the department "${dept.name}" for the academic term ${termYear} (${termSem} Semester) based on the overall faculty scores.

Overall Faculty Scores:
${facultyData}

Guidelines for the summary:
- Be concise (approx. 4-5 sentences).
- Start by summarizing the overall department strength and average standing.
- Highlight general performance patterns or positive achievements.
- Mention areas where the department could focus training or support to improve.
- Add 1-2 actionable steps for the department head/administrators to help their faculty.
- Maintain a highly professional, constructive, and encouraging tone.`,
    });

    return { success: true, summary: response.text || 'No summary text was generated.' };
  } catch (e) {
    return { success: false, summary: describeAiError(e) };
  }
}
