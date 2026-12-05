'use server';

import { randomUUID } from 'crypto';
import { EducationLevel, Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { requireRole, requireUser } from '@/lib/authz';
import { readSystemSettings } from '@/lib/settings';
import {
  anonymizedEvaluationDate,
  submissionSchema,
  validateAnswers,
  type CriterionRule,
} from '@/lib/evaluation-validation';

const TEMPLATE_INCLUDE = {
  clusters: {
    include: { criteria: { orderBy: { order: 'asc' } } },
    orderBy: { order: 'asc' },
  },
} satisfies Prisma.TemplateInclude;

/** Department override first, then the level-wide (global) template. */
async function findActiveTemplate(level: EducationLevel, departmentId?: string | null) {
  if (departmentId) {
    const override = await prisma.template.findFirst({
      where: { level, isActive: true, departmentId, subjects: { none: {} } },
      include: TEMPLATE_INCLUDE,
    });
    if (override) return override;
  }
  return prisma.template.findFirst({
    where: { level, isActive: true, departmentId: null, subjects: { none: {} } },
    include: TEMPLATE_INCLUDE,
  });
}

/** The form for a subject: its linked form (even if inactive), else the department/level form. */
async function resolveTemplate(sectionId: string, subjectId: string) {
  const [section, subject] = await Promise.all([
    prisma.section.findUnique({ where: { id: sectionId }, include: { department: true } }),
    prisma.subject.findUnique({ where: { id: subjectId }, select: { templateId: true } }),
  ]);
  if (!section) return null;
  if (subject?.templateId) {
    const linked = await prisma.template.findUnique({
      where: { id: subject.templateId },
      include: TEMPLATE_INCLUDE,
    });
    if (linked) return linked;
  }
  return findActiveTemplate(section.department.level, section.departmentId);
}

export async function getEvaluationTemplateFor(sectionId: string, subjectId: string) {
  await requireUser();
  const assignment = await prisma.teachingAssignment.findFirst({
    where: { sectionId, subjectId },
    select: { id: true },
  });
  if (!assignment) return null;
  return resolveTemplate(sectionId, subjectId);
}

export async function getDepartments(level: EducationLevel) {
  await requireUser();
  return prisma.department.findMany({ where: { level } });
}

export async function getSections(departmentId: string) {
  await requireUser();
  return prisma.section.findMany({
    where: { departmentId },
    // Never send access codes in a list: they are what lets a student into a section
    select: { id: true, name: true, departmentId: true },
  });
}

export async function getProfessorsBySection(sectionId: string) {
  await requireUser();
  return prisma.professor.findMany({
    where: { sections: { some: { id: sectionId } } },
    // Subjects each professor teaches in this section (students evaluate per subject)
    include: {
      teachingAssignments: {
        where: { sectionId },
        include: { subject: true },
      },
    },
  });
}

export async function getEvaluationTemplate(level: EducationLevel, departmentId?: string) {
  await requireUser();
  return findActiveTemplate(level, departmentId);
}

/** "professorId-subjectId" pairs the signed-in student has already evaluated in this section this term. */
export async function getCompletedEvaluations(sectionId: string) {
  const student = await requireRole('STUDENT');
  const { academicYear, semester } = await readSystemSettings();

  const receipts = await prisma.evaluationReceipt.findMany({
    where: { studentEmail: student.email, sectionId, academicYear, semester },
    select: { professorId: true, subjectId: true },
  });
  return receipts.map(r => `${r.professorId}-${r.subjectId}`);
}

export async function submitProfessorEvaluation(input: unknown) {
  let student;
  try {
    student = await requireRole('STUDENT');
  } catch {
    return { success: false, error: 'Only signed-in students can submit evaluations.' };
  }

  const parsed = submissionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: 'Your submission was incomplete or invalid. Please review your answers.' };
  }
  const { sectionId, professorId, subjectId, answers } = parsed.data;

  try {
    const { academicYear, semester } = await readSystemSettings();

    // The professor must actually teach this subject to this section
    const assignment = await prisma.teachingAssignment.findUnique({
      where: { professorId_sectionId_subjectId: { professorId, sectionId, subjectId } },
      include: { section: { include: { department: true } } },
    });
    if (!assignment) {
      return { success: false, error: 'This professor is not assigned to teach that subject in your section.' };
    }
    const section = assignment.section;

    // Irregular students: an approved schedule limits them to its classes, and a
    // revoked approval blocks evaluating until a new schedule is approved
    const latestIrregular = await prisma.irregularRequest.findFirst({
      where: { studentEmail: student.email, academicYear, semester, OR: [{ status: 'APPROVED' }, { revokedAt: { not: null } }] },
      orderBy: { createdAt: 'desc' },
      select: { status: true, items: { where: { teachingAssignmentId: assignment.id }, select: { id: true } } },
    });
    if (latestIrregular?.status === 'APPROVED' && latestIrregular.items.length === 0) {
      return { success: false, error: 'This class is not on your approved irregular schedule.' };
    }
    if (latestIrregular && latestIrregular.status !== 'APPROVED') {
      return { success: false, error: 'Your approved schedule was revoked. Please upload a new schedule for review.' };
    }

    // The server picks the template; the client can't choose a different one
    const template = await resolveTemplate(sectionId, subjectId);
    if (!template) {
      return { success: false, error: 'There is no active evaluation form for your department.' };
    }

    const criteria: CriterionRule[] = template.clusters.flatMap(c =>
      c.criteria.map(q => ({ id: q.id, type: q.type, options: q.options }))
    );
    const checked = validateAnswers(criteria, answers, { allowNotApplicable: template.allowNotApplicable });
    if (!checked.ok) return { success: false, error: checked.error };

    await prisma.$transaction(async (tx) => {
      // Keep the student's display name for the attendance log
      await tx.user.upsert({
        where: { email: student.email },
        update: student.name ? { name: student.name } : {},
        create: { email: student.email, name: student.name, role: 'STUDENT' },
      });

      // Attendance receipt (who submitted). The unique constraint blocks duplicates, even under races.
      await tx.evaluationReceipt.create({
        data: { studentEmail: student.email, professorId, sectionId, subjectId, academicYear, semester },
      });

      await tx.scoreCache.upsert({
        where: { professorId_academicYear_semester: { professorId, academicYear, semester } },
        update: { isStale: true },
        create: { professorId, academicYear, semester, isStale: true },
      });

      // The anonymous evaluation (what was said). Random ids and a day-only date mean it
      // can't be matched back to the receipt above by id order or timestamp.
      await tx.evaluation.create({
        data: {
          id: randomUUID(),
          createdAt: anonymizedEvaluationDate(),
          sectionId,
          professorId,
          subjectId,
          departmentId: section.departmentId,
          templateId: template.id,
          academicYear,
          semester,
          answers: {
            create: checked.answers.map(ans => ({
              id: randomUUID(),
              criterionId: ans.criterionId,
              score: ans.score,
              notApplicable: ans.notApplicable ?? false,
              textVal: ans.textVal,
              jsonVal: ans.jsonVal,
            })),
          },
        },
      });
    });

    return { success: true };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return { success: false, error: 'You have already evaluated this professor for this subject in the current term.' };
    }
    console.error('Error submitting evaluation:', error);
    return { success: false, error: 'Failed to submit evaluation due to an internal error. Please try again.' };
  }
}

export async function getSectionByCode(code: string) {
  await requireUser();
  const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!cleanCode || cleanCode.length > 64) return null;

  return prisma.section.findFirst({
    where: { code: { equals: cleanCode, mode: 'insensitive' } },
    include: { department: true },
  });
}
