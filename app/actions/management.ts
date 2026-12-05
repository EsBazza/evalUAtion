'use server';

import { prisma } from '@/lib/prisma';
import { EducationLevel } from '@prisma/client';
import { writeAuditLog } from '@/lib/audit';
import { requireAdmin, requireProfessorAccess, AuthorizationError, scopeEvaluationWhere } from '@/lib/authz';
import { clusterAxes } from '@/lib/cluster-axes';
import { normalizeScore } from '@/lib/score-normalize';
import { readSystemSettings, newSectionCode } from '@/lib/settings';
import { getOrComputeScoreCache, subjectHasEvaluationsOutsideDepartment } from '@/lib/scoring';


export async function getDepartmentDetails(departmentId: string) {
  await requireAdmin();
  return prisma.department.findUnique({
    where: { id: departmentId },
    include: {
      sections: {
        orderBy: { name: 'asc' },
      },
      subjects: {
        orderBy: { name: 'asc' },
      },
      professors: {
        include: {
          sections: true,
          teachingAssignments: {
            include: {
              section: true,
              subject: true,
            }
          }
        },
        orderBy: { name: 'asc' },
      },
    },
  });
}

// Sections and subjects of one department, for giving a faculty member a teaching assignment
// there (e.g. a home-department facilitator teaching an NSTP section)
export async function getDepartmentAssignables(departmentId: string): Promise<{
  sections: { id: string; name: string }[];
  subjects: { id: string; name: string; code: string }[];
}> {
  await requireAdmin();
  const [sections, subjects] = await Promise.all([
    prisma.section.findMany({ where: { departmentId }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    prisma.subject.findMany({ where: { departmentId }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
  ]);
  return { sections, subjects };
}

export async function createSection(name: string, departmentId: string) {
  await requireAdmin();
  name = name.trim();
  if (!name.trim()) throw new Error("Section name cannot be empty");

  const dept = await prisma.department.findUnique({
    where: { id: departmentId }
  });
  if (!dept) throw new Error("Department not found");

  const { academicYear, semester } = await readSystemSettings();
  const formattedCode = await newSectionCode(dept.level, dept.name, academicYear, semester);

  return prisma.section.create({
    data: {
      name,
      code: formattedCode,
      departmentId,
    },
  });
}

export async function createProfessor(
  name: string,
  email: string,
  departmentId: string,
  teachingAssignments?: { sectionId: string; subjectId: string }[]
) {
  await requireAdmin();
  name = name.trim();
  email = email.trim().toLowerCase();
  const dept = await prisma.department.findUnique({ where: { id: departmentId }, select: { id: true } });
  if (!dept) throw new Error("Department not found");
  if (!name.trim() || !email.trim()) throw new Error("Name and Email are required");
  
  // Verify email domain constraint
  if (!email.endsWith('@ua.edu.ph')) {
    throw new Error("Faculty email must use the university domain @ua.edu.ph");
  }

  // Check if professor already exists
  const existing = await prisma.professor.findUnique({ where: { email } });
  if (existing) throw new Error("A professor with this email is already registered");

  const prof = await prisma.professor.create({
    data: {
      name,
      email,
      departmentId,
      sections: teachingAssignments && teachingAssignments.length > 0 ? {
        connect: Array.from(new Set(teachingAssignments.map(a => a.sectionId))).map(id => ({ id })),
      } : undefined,
      teachingAssignments: teachingAssignments && teachingAssignments.length > 0 ? {
        createMany: {
          data: teachingAssignments.map(a => ({
            sectionId: a.sectionId,
            subjectId: a.subjectId,
          }))
        }
      } : undefined,
    },
  });

  await writeAuditLog('FACULTY_CREATED', { desc: `Created professor ${name} (${email})` });

  return prof;
}

export async function updateProfessor(
  id: string,
  name: string,
  email: string,
  teachingAssignments: { sectionId: string; subjectId: string }[]
) {
  await requireAdmin();
  name = name.trim();
  email = email.trim().toLowerCase();
  if (!name.trim() || !email.trim()) throw new Error("Name and Email are required");

  if (!email.endsWith('@ua.edu.ph')) {
    throw new Error("Faculty email must use the university domain @ua.edu.ph");
  }

  // Check if email belongs to another professor
  const existing = await prisma.professor.findUnique({ where: { email } });
  if (existing && existing.id !== id) {
    throw new Error("Email is already in use by another professor");
  }

  const prof = await prisma.$transaction(async (tx) => {
    // Delete existing teaching assignments
    await tx.teachingAssignment.deleteMany({
      where: { professorId: id }
    });

    return tx.professor.update({
      where: { id },
      data: {
        name,
        email,
        sections: {
          set: Array.from(new Set(teachingAssignments.map(a => a.sectionId))).map(secId => ({ id: secId })),
        },
        teachingAssignments: {
          createMany: {
            data: teachingAssignments.map(a => ({
              sectionId: a.sectionId,
              subjectId: a.subjectId,
            }))
          }
        }
      },
    });
  });

  await writeAuditLog('FACULTY_UPDATED', { desc: `Updated professor ${name} (${email})` });

  return prof;
}


export async function getFacultyProfileData(
  professorId: string,
  academicYear?: string,
  semester?: string,
  subjectId?: string
) {
  const { user, scope } = await requireProfessorAccess(professorId);
  // A visiting sub admin sees only evaluations from their own department's sections
  const scoped = scope.kind === 'department';
  if (user.role === 'FACULTY') {
    const settings = await readSystemSettings();
    if (!settings.isFacultyPageEnabled) throw new AuthorizationError('The faculty results page is currently disabled.');
  }

  let termYear = academicYear;
  let termSem = semester;

  if (!termYear || !termSem) {
    const settings = await readSystemSettings();
    termYear = settings.academicYear;
    termSem = settings.semester;
  }

  // 1. Fetch Professor details
  const professor = await prisma.professor.findUnique({
    where: { id: professorId },
    include: {
      department: true,
      sections: true,
      teachingAssignments: {
        include: {
          section: true,
          subject: true,
        }
      }
    },
  });

  if (!professor) {
    throw new Error("Professor not found");
  }

  // Extract unique subjects taught by this professor (only the viewer's department's when scoped)
  const subjects = Array.from(
    new Map(
      (professor.teachingAssignments || [])
        .filter(a => !scoped || a.subject.departmentId === scope.departmentId)
        .map(a => [a.subject.id, a.subject])
    ).values()
  );

  // A scoped viewer may not open a subject outside their department: use their first subject instead
  let effectiveSubjectId = subjectId && subjectId !== 'all' ? subjectId : 'all';
  if (scoped && effectiveSubjectId !== 'all' && !subjects.some(s => s.id === effectiveSubjectId)) {
    effectiveSubjectId = subjects[0]?.id ?? 'all';
  }

  // 2. Fetch or compute the score cache (whole-term composite, never shown to a scoped viewer)
  const scoreCache = scoped ? null : await getOrComputeScoreCache(professorId, termYear, termSem);

  // 3. Fetch evaluations for cluster and section scores (optionally filtered by subjectId)
  const evaluationsWhere: any = {
    professorId,
    academicYear: termYear,
    semester: termSem,
    ...scopeEvaluationWhere(scope),
  };

  if (effectiveSubjectId !== 'all') {
    evaluationsWhere.subjectId = effectiveSubjectId;
  }

  const evaluations = await prisma.evaluation.findMany({
    where: evaluationsWhere,
    // Random ids, so this order reveals nothing about who submitted when
    orderBy: { id: 'asc' },
    include: {
      section: true,
      answers: {
        include: {
          criterion: {
            include: {
              cluster: true,
            },
          },
        },
      },
    },
  });

  // Calculate cluster-wise averages (Radar Chart)
  const ratedClusters: { title: string; order: number }[] = [];
  const clusterMap = new Map<string, { total: number; count: number }>();
  // Calculate section-wise averages (Bar Chart)
  const sectionMap = new Map<string, { total: number; count: number }>();

  let totalScaleScore = 0;
  let scaleCount = 0;

  evaluations.forEach((evaluation) => {
    const sectionName = evaluation.section.name;
    
    evaluation.answers.forEach((ans) => {
      const clusterTitle = ans.criterion.cluster.title;
      const type = ans.criterion.type;
      // Every rating cluster on the forms students answered is an axis, even if all answers were N/A
      if (type === 'SCALE_0_TO_4' || type === 'SCALE_1_TO_5') {
        ratedClusters.push({ title: clusterTitle, order: ans.criterion.cluster.order });
      }
      if (ans.score === null || ans.score === undefined) return;

      const normalized = normalizeScore(type, ans.score);
      if (normalized === null) return; // Skip non-scale answers for mathematical scoring

      totalScaleScore += normalized;
      scaleCount++;

      // Populate cluster map
      const clusterVal = clusterMap.get(clusterTitle) || { total: 0, count: 0 };
      clusterVal.total += normalized;
      clusterVal.count += 1;
      clusterMap.set(clusterTitle, clusterVal);

      // Populate section map
      const sectionVal = sectionMap.get(sectionName) || { total: 0, count: 0 };
      sectionVal.total += normalized;
      sectionVal.count += 1;
      sectionMap.set(sectionName, sectionVal);
    });
  });

  // Dynamically calculate scores
  const dynamicScaleScore = scaleCount > 0 ? Number((totalScaleScore / scaleCount).toFixed(1)) : null;
  const dynamicAiScore = scoreCache?.aiQualityScore || null;
  let dynamicCompositeScore = null;

  if (dynamicScaleScore !== null && !scoped) {
    if (dynamicAiScore !== null) {
      dynamicCompositeScore = Number((dynamicScaleScore * 0.7 + dynamicAiScore * 0.3).toFixed(1));
    } else {
      dynamicCompositeScore = dynamicScaleScore;
    }
  }

  // Radar axes come from the clusters that were rated; with no ratings yet, fall back to the
  // active template for this professor's department/level
  let axisTitles = clusterAxes(ratedClusters);

  if (axisTitles.length === 0) {
    let activeTemplate = await prisma.template.findFirst({
      where: {
        level: professor.department.level,
        isActive: true,
        departmentId: professor.departmentId,
        subjects: { none: {} },
      },
      include: {
        clusters: {
          orderBy: { order: 'asc' }
        }
      }
    });

    if (!activeTemplate) {
      activeTemplate = await prisma.template.findFirst({
        where: {
          level: professor.department.level,
          isActive: true,
          departmentId: null,
          subjects: { none: {} },
        },
        include: {
          clusters: {
            orderBy: { order: 'asc' }
          }
        }
      });
    }

    axisTitles = clusterAxes(activeTemplate?.clusters || []);
  }

  const clusterScores = axisTitles.map((title) => {
    const val = clusterMap.get(title);
    return {
      title,
      subject: title.replace(/^Cluster \d+:\s*/, ''), // Clean standard prefixes
      score: val && val.count > 0 ? Number((val.total / val.count).toFixed(1)) : null,
      fullMark: 100,
    };
  });

  const sectionScores = Array.from(sectionMap.entries()).map(([name, val]) => ({
    name,
    score: Number((val.total / val.count).toFixed(1)),
  }));

  // 4. Fetch historical scores (Line Chart): whole-term composites, so none for a scoped viewer
  const historicalCaches = scoped ? [] : await prisma.scoreCache.findMany({
    where: { professorId },
    orderBy: [
      { academicYear: 'asc' },
      { semester: 'asc' },
    ],
  });

  const historicalScores = historicalCaches.map(c => ({
    term: `${c.academicYear} ${c.semester}`,
    score: c.compositeScore,
  }));

  // 5. Fetch AI Narrative Summary
  // The "all subjects" summary covers every department's evaluations, so a scoped viewer never gets it
  // A per-subject summary mixes every section's evaluations, so it is withheld too when the
  // subject also has evaluations from another department's sections
  const summarySubjectId = effectiveSubjectId;
  const aiSummaryBlocked = scoped && summarySubjectId !== 'all'
    && await subjectHasEvaluationsOutsideDepartment(professorId, termYear, termSem, summarySubjectId, scope.departmentId);
  const aiSummary = (scoped && summarySubjectId === 'all') || aiSummaryBlocked ? null : await prisma.aiSummary.findUnique({
    where: {
      professorId_academicYear_semester_subjectId: {
        professorId,
        academicYear: termYear,
        semester: termSem,
        subjectId: summarySubjectId,
      },
    },
  });

  // 6. Extract student comments from answers
  const comments: string[] = [];
  evaluations.forEach((evaluation) => {
    evaluation.answers.forEach((ans) => {
      // Only written feedback; multiple-choice answers (e.g. "Meets expectations") also use textVal
      if (ans.criterion.type === 'TEXT_LONG' && ans.textVal && ans.textVal.trim()) {
        comments.push(ans.textVal.trim());
      }
    });
  });

  // 7. Fetch raw evaluation log (anonymized)
  const evaluationLog = evaluations.map(e => ({
    id: e.id,
    sectionName: e.section.name,
    createdAt: e.createdAt,
  }));

  return {
    professor: {
      id: professor.id,
      name: professor.name,
      email: professor.email,
      department: professor.department.name,
      level: professor.department.level,
      sections: professor.sections
        .filter(s => !scoped || s.departmentId === scope.departmentId)
        .map(s => s.name).join(', '),
      subjects, // Return professor's subject options
    },
    scope: scope.kind,
    scopeDepartment: scoped
      ? (await prisma.department.findUnique({ where: { id: scope.departmentId }, select: { name: true } }))?.name ?? null
      : null,
    subjectId: effectiveSubjectId,
    scoreCache: {
      scaleScore: dynamicScaleScore,
      aiQualityScore: scoped ? null : dynamicAiScore,
      compositeScore: scoped ? null : dynamicCompositeScore,
      isStale: scoreCache?.isStale || false,
      lastComputedAt: scoreCache?.lastComputedAt || null,
    },
    clusterScores,
    sectionScores,
    historicalScores,
    aiSummaryBlocked,
    aiSummary: aiSummary ? {
      summaryText: aiSummary.summaryText,
      ratingScore: aiSummary.ratingScore,
    } : null,
    comments,
    evaluationLog,
  };
}

export async function deleteSection(sectionId: string) {
  await requireAdmin();
  const section = await prisma.section.findUnique({
    where: { id: sectionId },
    include: { department: true }
  });
  if (!section) throw new Error("Section not found");

  await prisma.$transaction([
    prisma.evaluationReceipt.deleteMany({
      where: { sectionId },
    }),
    prisma.evaluation.deleteMany({
      where: { sectionId },
    }),
    prisma.section.delete({
      where: { id: sectionId },
    }),
  ]);

  await writeAuditLog('SECTION_DELETED', { desc: `Deleted section ${section.name} under department ${section.department.name}` });
  
  return { success: true };
}

export async function deleteFaculty(professorId: string) {
  await requireAdmin();
  const prof = await prisma.professor.findUnique({
    where: { id: professorId },
    include: { department: true }
  });
  if (!prof) throw new Error("Faculty not found");

  await prisma.$transaction([
    prisma.evaluationReceipt.deleteMany({
      where: { professorId }
    }),
    prisma.evaluation.deleteMany({
      where: { professorId }
    }),
    prisma.professor.delete({
      where: { id: professorId }
    })
  ]);

  // Clean up associated User record if their role was FACULTY
  try {
    const assocUser = await prisma.user.findUnique({ where: { email: prof.email } });
    if (assocUser && assocUser.role === 'FACULTY') {
      await prisma.user.delete({ where: { email: prof.email } });
    }
  } catch (err) {
    console.error("Non-blocking error deleting associated faculty user record:", err);
  }

  await writeAuditLog('FACULTY_DELETED', { desc: `Deleted faculty ${prof.name} under department ${prof.department.name}` });

  return { success: true };
}

export async function createSubject(name: string, code: string, departmentId: string) {
  await requireAdmin();
  if (!name.trim()) throw new Error("Subject name cannot be empty");
  if (!code.trim()) throw new Error("Subject code cannot be empty");

  const dept = await prisma.department.findUnique({
    where: { id: departmentId }
  });
  if (!dept) throw new Error("Department not found");

  const subject = await prisma.subject.create({
    data: {
      name,
      code,
      departmentId,
    },
  });

  await writeAuditLog('SUBJECT_CREATED', { desc: `Created subject ${name} (${code}) under department ${dept.name}` });

  return subject;
}

export async function deleteSubject(subjectId: string) {
  await requireAdmin();
  const subject = await prisma.subject.findUnique({
    where: { id: subjectId },
    include: { department: true }
  });
  if (!subject) throw new Error("Subject not found");

  await prisma.subject.delete({
    where: { id: subjectId },
  });

  await writeAuditLog('SUBJECT_DELETED', { desc: `Deleted subject ${subject.name} under department ${subject.department.name}` });

  return { success: true };
}

export async function updateSection(sectionId: string, name: string) {
  await requireAdmin();
  if (!name.trim()) throw new Error("Section name cannot be empty");

  const section = await prisma.section.update({
    where: { id: sectionId },
    data: { name: name.trim() },
    include: { department: true },
  });

  await writeAuditLog('SECTION_UPDATED', { desc: `Updated section ${section.name} under department ${section.department.name}` });

  return section;
}

export async function updateSubject(subjectId: string, name: string, code: string) {
  await requireAdmin();
  if (!name.trim()) throw new Error("Subject name cannot be empty");
  if (!code.trim()) throw new Error("Subject code cannot be empty");

  const subject = await prisma.subject.update({
    where: { id: subjectId },
    data: { name: name.trim(), code: code.trim() },
    include: { department: true },
  });

  await writeAuditLog('SUBJECT_UPDATED', { desc: `Updated subject ${subject.name} (${subject.code}) under department ${subject.department.name}` });

  return subject;
}

export async function updateDepartment(departmentId: string, name: string, level: EducationLevel) {
  await requireAdmin();
  if (!name.trim()) throw new Error("Department name cannot be empty");

  const dept = await prisma.department.findUnique({
    where: { id: departmentId },
  });
  if (!dept) throw new Error("Department not found");

  if ((dept.level === 'JHS' || dept.level === 'SHS') && (level !== dept.level)) {
    throw new Error("Cannot change education level of core school divisions (JHS/SHS).");
  }

  const updated = await prisma.department.update({
    where: { id: departmentId },
    data: {
      name: name.trim(),
      level,
    },
  });

  await writeAuditLog('DEPARTMENT_UPDATED', { desc: `Updated department ${updated.name} (${updated.level})` });

  return updated;
}

export async function deleteDepartment(departmentId: string) {
  await requireAdmin();
  const dept = await prisma.department.findUnique({
    where: { id: departmentId },
  });
  if (!dept) throw new Error("Department not found");

  await prisma.$transaction(async (tx) => {
    // Evaluations and receipts reference the department's sections/faculty without
    // cascading, so remove them first or the delete fails on a foreign key.
    const sectionIds = (await tx.section.findMany({ where: { departmentId }, select: { id: true } })).map(s => s.id);
    await tx.evaluation.deleteMany({ where: { OR: [{ departmentId }, { sectionId: { in: sectionIds } }] } }); // answers cascade
    await tx.evaluationReceipt.deleteMany({ where: { sectionId: { in: sectionIds } } });

    // Keep templates and accounts, just unlink them (a sub admin left without a department gets no access)
    await tx.template.updateMany({ where: { departmentId }, data: { departmentId: null } });
    await tx.user.updateMany({ where: { departmentId }, data: { departmentId: null } });

    await tx.department.delete({ where: { id: departmentId } }); // cascades sections, subjects, faculty
  }, { timeout: 30000 });

  await writeAuditLog('DEPARTMENT_DELETED', { desc: `Deleted department ${dept.name} (${dept.level})` });

  return { success: true };
}


