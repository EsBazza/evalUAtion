'use server';

import { EducationLevel, Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getCurrentUser, requireAdmin, requireProfessorAccess, requireStaff, scopeDepartmentId, scopeEvaluationWhere } from '@/lib/authz';
import { readSystemSettings } from '@/lib/settings';
import { getOrComputeScoreCache } from '@/lib/scoring';
import { normalizeScore } from '@/lib/score-normalize';

/** The signed-in admin/sub admin for the admin console (safe fields only, no password hash). */
export async function getAdminSessionUser() {
  const user = await getCurrentUser();
  if (!user || (user.role !== 'ADMIN' && user.role !== 'SUB_ADMIN')) return null;

  const department = user.departmentId
    ? await prisma.department.findUnique({ where: { id: user.departmentId } })
    : null;

  return {
    email: user.email,
    name: user.name,
    role: user.role,
    departmentId: user.departmentId,
    department,
  };
}

export async function getDepartments() {
  const user = await requireStaff();
  return prisma.department.findMany({
    // Sub admins only ever see their own department
    where: user.role === 'SUB_ADMIN' ? { id: user.departmentId! } : undefined,
    include: {
      sections: true,
      subjects: true,
      professors: true,
    },
  });
}

export async function createDepartment(name: string, level: EducationLevel) {
  await requireAdmin();
  if (!name?.trim()) throw new Error("Department name cannot be empty");
  return prisma.department.create({
    data: { name: name.trim(), level },
  });
}

export async function getTemplates() {
  await requireAdmin();
  return prisma.template.findMany({
    include: {
      department: true,
      subjects: { select: { id: true } },
      clusters: {
        include: {
          criteria: { orderBy: { order: 'asc' } },
        },
        orderBy: { order: 'asc' },
      },
    },
  });
}

export async function createTemplate(title: string, level: EducationLevel, departmentId?: string) {
  await requireAdmin();
  if (!title?.trim()) throw new Error("Template title is required");
  return prisma.template.create({
    data: {
      title: title.trim(),
      level,
      departmentId: departmentId || null,
    },
  });
}

export async function getFacultyRankings(academicYear?: string, semester?: string, departmentId?: string) {
  const user = await requireStaff();
  departmentId = scopeDepartmentId(user, departmentId);

  let termYear = academicYear;
  let termSem = semester;

  if (!termYear || !termSem) {
    const settings = await readSystemSettings();
    termYear = settings.academicYear;
    termSem = settings.semester;
  }

  // A sub admin also sees "visiting" faculty: teachers from other departments with class
  // assignments in the sub admin's sections (e.g. NSTP facilitators). Admins are unchanged.
  const visitingDeptId = user.role === 'SUB_ADMIN' ? departmentId : undefined;
  const professorWhere: Prisma.ProfessorWhereInput | undefined = visitingDeptId
    ? {
        OR: [
          { departmentId: visitingDeptId },
          { teachingAssignments: { some: { section: { departmentId: visitingDeptId } } } },
        ],
      }
    : departmentId
      ? { departmentId }
      : undefined;

  // Fetch professors and score caches in one shot
  const [professors, scoreCaches] = await Promise.all([
    prisma.professor.findMany({
      where: professorWhere,
      include: {
        department: true,
        sections: true,
        teachingAssignments: {
          include: {
            subject: true,
            section: true,
          }
        }
      },
    }),
    prisma.scoreCache.findMany({
      where: {
        academicYear: termYear,
        semester: termSem,
      },
    }),
  ]);

  // Build a quick lookup map: professorId -> cache
  const cacheMap = new Map(scoreCaches.map(c => [c.professorId, c]));

  // Visiting faculty are never shown their whole-term composite: their score is the scale
  // score from this department's evaluations only, computed in one query for all of them.
  const isVisiting = (prof: { departmentId: string }) =>
    visitingDeptId !== undefined && prof.departmentId !== visitingDeptId;
  const visitingIds = professors.filter(isVisiting).map(p => p.id);
  const visitingScores = new Map<string, number>();
  if (visitingDeptId && visitingIds.length > 0) {
    const answers = await prisma.answer.findMany({
      where: {
        evaluation: {
          departmentId: visitingDeptId,
          academicYear: termYear,
          semester: termSem,
          professorId: { in: visitingIds },
        },
        criterion: { type: { in: ['SCALE_1_TO_5', 'SCALE_0_TO_4'] } },
      },
      select: {
        score: true,
        criterion: { select: { type: true } },
        evaluation: { select: { professorId: true } },
      },
    });
    const totals = new Map<string, { total: number; count: number }>();
    for (const ans of answers) {
      if (ans.score === null || ans.score === undefined) continue; // N/A and unanswered
      const n = normalizeScore(ans.criterion.type, ans.score);
      if (n === null) continue;
      const t = totals.get(ans.evaluation.professorId) ?? { total: 0, count: 0 };
      t.total += n;
      t.count++;
      totals.set(ans.evaluation.professorId, t);
    }
    for (const [profId, t] of totals) {
      visitingScores.set(profId, Number((t.total / t.count).toFixed(2)));
    }
  }

  const rankings = professors.map(prof => {
    const visiting = isVisiting(prof);
    // Visiting rows only reveal sections and assignments in the viewer's department
    const sections = visiting ? prof.sections.filter(s => s.departmentId === visitingDeptId) : prof.sections;
    const assignments = visiting
      ? prof.teachingAssignments.filter(ta => ta.section.departmentId === visitingDeptId)
      : prof.teachingAssignments;
    return {
      id: prof.id,
      name: prof.name,
      email: prof.email,
      department: prof.department.name,
      level: prof.department.level,
      visiting,
      sections: sections.map(s => s.name).join(', '),
      averageScore: visiting
        ? visitingScores.get(prof.id) ?? null
        : cacheMap.get(prof.id)?.compositeScore ?? null,
      teachingAssignments: assignments.map(ta => ({
        subjectId: ta.subjectId,
        subjectName: ta.subject.name,
        subjectCode: ta.subject.code,
        sectionId: ta.sectionId,
        sectionName: ta.section.name,
      }))
    };
  });

  return rankings;
}

export async function recalculateStaleScoreCaches(academicYear?: string, semester?: string) {
  const user = await requireStaff();
  const departmentId = scopeDepartmentId(user);

  let termYear = academicYear;
  let termSem = semester;

  if (!termYear || !termSem) {
    const settings = await readSystemSettings();
    termYear = settings.academicYear;
    termSem = settings.semester;
  }

  const [professors, scoreCaches] = await Promise.all([
    prisma.professor.findMany({ where: departmentId ? { departmentId } : undefined }),
    prisma.scoreCache.findMany({
      where: {
        academicYear: termYear,
        semester: termSem,
      },
    }),
  ]);

  const cacheMap = new Map(scoreCaches.map(c => [c.professorId, c]));

  const staleProfIds = professors
    .filter(prof => {
      const cache = cacheMap.get(prof.id);
      return !cache || cache.isStale;
    })
    .map(p => p.id);

  let updatedCount = 0;
  const BATCH_SIZE = 3;

  for (let i = 0; i < staleProfIds.length; i += BATCH_SIZE) {
    const batch = staleProfIds.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (profId) => {
        try {
          const hasAnswers = await prisma.answer.count({
            where: {
              evaluation: {
                professorId: profId,
                academicYear: termYear,
                semester: termSem,
              },
            },
          });
          if (hasAnswers === 0) return;

          await getOrComputeScoreCache(profId, termYear, termSem);
          updatedCount++;
        } catch (err) {
          console.error(`Error computing score cache for professor ${profId}:`, err);
        }
      })
    );
  }

  return { updatedCount, totalStaleChecked: staleProfIds.length };
}


export async function getFacultyFeedback(professorId: string, academicYear?: string, semester?: string) {
  const { scope } = await requireProfessorAccess(professorId);

  let termYear = academicYear;
  let termSem = semester;

  if (!termYear || !termSem) {
    const settings = await prisma.systemSetting.findUnique({ where: { id: 'active' } });
    termYear = settings?.academicYear || "2026-2027";
    termSem = settings?.semester || "1st";
  }

  const answers = await prisma.answer.findMany({
    where: {
      evaluation: {
        professorId,
        academicYear: termYear,
        semester: termSem,
        ...scopeEvaluationWhere(scope),
      },
      textVal: {
        not: null,
      },
      criterion: {
        type: 'TEXT_LONG',
      },
    },
    include: {
      criterion: true,
      evaluation: {
        include: {
          section: true,
        },
      },
    },
    orderBy: {
      evaluation: {
        createdAt: 'desc',
      },
    },
  });

  return answers.map(a => ({
    id: a.id,
    question: a.criterion.question,
    feedback: a.textVal || '',
    section: a.evaluation.section.name,
    date: a.evaluation.createdAt.toISOString(),
  }));
}



export interface AttendanceLogFilters {
  search?: string;
  departments?: string[];
  sections?: string[];
  academicYears?: string[];
  semesters?: string[];
  page: number;
  pageSize: number;
}

/** Attendance filters as SQL over the `lr` (latest completed receipt) row. */
function attendanceWhere(filters: Omit<AttendanceLogFilters, 'page' | 'pageSize'>): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];

  if (filters.search?.trim()) {
    const searchPattern = `%${filters.search.trim()}%`;
    conditions.push(Prisma.sql`(lr."studentEmail" ILIKE ${searchPattern} OR u."name" ILIKE ${searchPattern})`);
  }
  if (filters.departments && filters.departments.length > 0) {
    conditions.push(Prisma.sql`d.id IN (${Prisma.join(filters.departments)})`);
  }
  if (filters.sections && filters.sections.length > 0) {
    conditions.push(Prisma.sql`lr."sectionId" IN (${Prisma.join(filters.sections)})`);
  }
  if (filters.academicYears && filters.academicYears.length > 0) {
    conditions.push(Prisma.sql`lr."academicYear" IN (${Prisma.join(filters.academicYears)})`);
  }
  if (filters.semesters && filters.semesters.length > 0) {
    conditions.push(Prisma.sql`lr."semester" IN (${Prisma.join(filters.semesters)})`);
  }

  return conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
}

/**
 * Each student's most recent receipt from a COMPLETED set of evaluations:
 * - regular students: every class in that section evaluated for the term;
 * - approved irregular students: every class on their approved schedule evaluated.
 * `irregularDepartmentId` is set for irregular students.
 */
const LATEST_COMPLETED_RECEIPTS = Prisma.sql`
  latest_receipts AS (
    SELECT DISTINCT ON (er."studentEmail")
      er.id,
      er."studentEmail",
      er."sectionId",
      er."academicYear",
      er."semester",
      er."createdAt" AS "mostRecentSubmitted",
      ir."departmentId" AS "irregularDepartmentId"
    FROM "EvaluationReceipt" er
    LEFT JOIN "IrregularRequest" ir
      ON ir."studentEmail" = er."studentEmail"
      AND ir."academicYear" = er."academicYear"
      AND ir."semester" = er."semester"
      AND ir."status" = 'APPROVED'
    WHERE
      (
        ir.id IS NULL
        AND (
          SELECT COUNT(*)
          FROM "EvaluationReceipt" er2
          WHERE er2."studentEmail" = er."studentEmail"
            AND er2."sectionId" = er."sectionId"
            AND er2."academicYear" = er."academicYear"
            AND er2."semester" = er."semester"
        ) = (
          SELECT COUNT(*)
          FROM "TeachingAssignment" ta
          WHERE ta."sectionId" = er."sectionId"
        )
        AND (
          SELECT COUNT(*)
          FROM "TeachingAssignment" ta
          WHERE ta."sectionId" = er."sectionId"
        ) > 0
      )
      OR (
        ir.id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "IrregularRequestItem" iri
          JOIN "TeachingAssignment" ta ON ta.id = iri."teachingAssignmentId"
          WHERE iri."requestId" = ir.id
            AND NOT EXISTS (
              SELECT 1 FROM "EvaluationReceipt" r
              WHERE r."studentEmail" = er."studentEmail"
                AND r."academicYear" = er."academicYear"
                AND r."semester" = er."semester"
                AND r."professorId" = ta."professorId"
                AND r."sectionId" = ta."sectionId"
                AND r."subjectId" = ta."subjectId"
            )
        )
      )
    ORDER BY er."studentEmail", er."createdAt" DESC, er.id DESC
  )`;

const ATTENDANCE_JOINS = Prisma.sql`
  LEFT JOIN "User" u ON lr."studentEmail" = u.email
  LEFT JOIN "Section" s ON lr."sectionId" = s.id
  LEFT JOIN "Department" d ON d.id = COALESCE(lr."irregularDepartmentId", s."departmentId")`;

function attendanceRowsQuery(whereClause: Prisma.Sql, page?: { limit: number; offset: number }) {
  return Prisma.sql`
    WITH first_submissions AS (
      SELECT "studentEmail", MIN("createdAt") AS "firstSubmitted"
      FROM "EvaluationReceipt"
      GROUP BY "studentEmail"
    ),
    ${LATEST_COMPLETED_RECEIPTS}
    SELECT
      lr.id,
      lr."studentEmail",
      lr."sectionId",
      lr."academicYear",
      lr."semester",
      lr."mostRecentSubmitted",
      fs."firstSubmitted",
      u.name AS "studentName",
      CASE WHEN lr."irregularDepartmentId" IS NOT NULL THEN 'Irregular' ELSE s.name END AS "sectionName",
      d.name AS "departmentName",
      d.level AS "level"
    FROM latest_receipts lr
    JOIN first_submissions fs ON lr."studentEmail" = fs."studentEmail"
    ${ATTENDANCE_JOINS}
    ${whereClause}
    ORDER BY lr."mostRecentSubmitted" DESC, lr.id DESC
    ${page ? Prisma.sql`LIMIT ${page.limit} OFFSET ${page.offset}` : Prisma.empty};
  `;
}

export async function getEvaluationAttendanceLogs(filters: AttendanceLogFilters) {
  await requireAdmin();
  filters = { ...filters, page: Math.max(1, Math.floor(filters.page) || 1), pageSize: Math.min(500, Math.max(1, Math.floor(filters.pageSize) || 25)) };
  const offset = (filters.page - 1) * filters.pageSize;
  const whereClause = attendanceWhere(filters);

  const logs = await prisma.$queryRaw<any[]>(attendanceRowsQuery(whereClause, { limit: filters.pageSize, offset }));

  const countQuery = await prisma.$queryRaw<any[]>`
    WITH ${LATEST_COMPLETED_RECEIPTS}
    SELECT COUNT(*)::integer AS count
    FROM latest_receipts lr
    ${ATTENDANCE_JOINS}
    ${whereClause};
  `;

  const totalCount = countQuery[0]?.count || 0;

  return {
    logs,
    totalCount,
    totalPages: Math.ceil(totalCount / filters.pageSize)
  };
}

export async function getEvaluationAttendanceLogsForExport(filters: Omit<AttendanceLogFilters, 'page' | 'pageSize'>) {
  await requireAdmin();
  return prisma.$queryRaw<any[]>(attendanceRowsQuery(attendanceWhere(filters)));
}

export async function getEvaluationReceiptFilters() {
  await requireAdmin();
  const years = await prisma.evaluationReceipt.findMany({
    select: { academicYear: true },
    distinct: ['academicYear']
  });
  
  const semesters = await prisma.evaluationReceipt.findMany({
    select: { semester: true },
    distinct: ['semester']
  });

  return {
    academicYears: years.map(y => y.academicYear).filter(Boolean),
    semesters: semesters.map(s => s.semester).filter(Boolean)
  };
}

