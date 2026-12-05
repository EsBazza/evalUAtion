'use server';

import { prisma } from '@/lib/prisma';
import { EducationLevel, QuestionType } from '@prisma/client';
import { writeAuditLog } from '@/lib/audit';
import { requireAdmin } from '@/lib/authz';


export async function getTemplateDetails(templateId: string) {
  await requireAdmin();
  return prisma.template.findUnique({
    where: { id: templateId },
    include: {
      department: true,
      subjects: { select: { id: true } },
      clusters: {
        include: {
          criteria: { orderBy: { order: 'asc' } },
        },
        orderBy: {
          order: 'asc',
        },
      },
    },
  });
}

export async function createTemplateAction(
  title: string,
  level: EducationLevel,
  departmentId?: string | null
) {
  await requireAdmin();
  if (!title.trim()) throw new Error("Template title is required");

  let depId: string | null = null;
  if (level === 'JHS') {
    let dep = await prisma.department.findFirst({ where: { level: 'JHS' } });
    if (!dep) {
      dep = await prisma.department.create({
        data: { name: 'Junior High School Department', level: 'JHS' }
      });
    }
    depId = dep.id;
  } else if (level === 'SHS') {
    let dep = await prisma.department.findFirst({ where: { level: 'SHS' } });
    if (!dep) {
      dep = await prisma.department.create({
        data: { name: 'Senior High School Department', level: 'SHS' }
      });
    }
    depId = dep.id;
  } else {
    depId = departmentId || null;
  }

  const template = await prisma.template.create({
    data: {
      title,
      level,
      scaleType: (level === 'JHS' || level === 'SHS') ? '1_TO_5' : '0_TO_4',
      departmentId: depId,
    },
  });

  await writeAuditLog('TEMPLATE_CREATED', { desc: `Created template "${title}" for ${level}` });

  return template;
}

export async function updateTemplateMetadata(
  templateId: string,
  data: {
    title: string;
    level: EducationLevel;
    scaleType?: string;
    departmentId?: string | null;
    allowNotApplicable?: boolean;
  }
) {
  await requireAdmin();
  if (!data.title.trim()) throw new Error("Template title is required");

  let depId: string | null = null;
  if (data.level === 'JHS') {
    let dep = await prisma.department.findFirst({ where: { level: 'JHS' } });
    if (!dep) {
      dep = await prisma.department.create({
        data: { name: 'Junior High School Department', level: 'JHS' }
      });
    }
    depId = dep.id;
  } else if (data.level === 'SHS') {
    let dep = await prisma.department.findFirst({ where: { level: 'SHS' } });
    if (!dep) {
      dep = await prisma.department.create({
        data: { name: 'Senior High School Department', level: 'SHS' }
      });
    }
    depId = dep.id;
  } else {
    depId = data.departmentId || null;
  }

  const template = await prisma.template.update({
    where: { id: templateId },
    data: {
      title: data.title,
      level: data.level,
      scaleType: data.scaleType || undefined,
      departmentId: depId,
      allowNotApplicable: data.allowNotApplicable,
    }
  });

  await writeAuditLog('TEMPLATE_METADATA_UPDATED', { desc: `Updated metadata of template "${data.title}"` });

  return template;
}

export async function deleteTemplateAction(templateId: string) {
  await requireAdmin();
  const target = await prisma.template.findUnique({
    where: { id: templateId },
    select: { title: true }
  });

  const res = await prisma.template.delete({
    where: { id: templateId },
  });

  await writeAuditLog('TEMPLATE_DELETED', { desc: `Deleted template "${target?.title || templateId}"` });

  return res;
}

export async function saveEvaluationTemplate(templateId: string, data: {
  title: string;
  instructions?: string | null;
  scaleType?: string;
  level: EducationLevel;
  allowNotApplicable?: boolean;
  clusters: {
    id?: string;
    title: string;
    order: number;
    criteria: {
      id?: string;
      question: string;
      type: QuestionType;
      options?: any;
      order: number;
    }[];
  }[];
}) {
  await requireAdmin();
  // 1. Fetch current database state for diffing
  const existingTemplate = await prisma.template.findUnique({
    where: { id: templateId },
    include: {
      clusters: {
        include: { criteria: true }
      }
    }
  });

  if (!existingTemplate) throw new Error("Template not found");

  const existingClusterIds = existingTemplate.clusters.map(c => c.id);
  const existingCriteriaIds = existingTemplate.clusters.flatMap(c => c.criteria.map(q => q.id));

  // 2. Identify incoming IDs
  const incomingClusterIds = data.clusters.map(c => c.id).filter(Boolean) as string[];
  const incomingCriteriaIds = data.clusters
    .flatMap(c => c.criteria.map(q => q.id))
    .filter(Boolean) as string[];

  // Existing ids must belong to THIS template, so a crafted request can't edit another template's questions
  if (incomingClusterIds.some(id => !existingClusterIds.includes(id)) ||
      incomingCriteriaIds.some(id => !existingCriteriaIds.includes(id))) {
    throw new Error("Template data does not match this template. Please reload the page and try again.");
  }

  // 3. Find IDs to delete
  const clusterIdsToDelete = existingClusterIds.filter(id => !incomingClusterIds.includes(id));
  const criteriaIdsToDelete = existingCriteriaIds.filter(id => !incomingCriteriaIds.includes(id));

  // 4. Perform deletions
  if (criteriaIdsToDelete.length > 0) {
    const answeredCount = await prisma.answer.count({
      where: {
        criterionId: { in: criteriaIdsToDelete }
      }
    });
    if (answeredCount > 0) {
      throw new Error(
        "Cannot delete questions that already have student responses. " +
        "Please deactivate this template, duplicate it, and make changes on the copy instead."
      );
    }
    await prisma.criterion.deleteMany({
      where: { id: { in: criteriaIdsToDelete } }
    });
  }
  if (clusterIdsToDelete.length > 0) {
    await prisma.cluster.deleteMany({
      where: { id: { in: clusterIdsToDelete } }
    });
  }

  // 5. Update main Template info
  await prisma.template.update({
    where: { id: templateId },
    data: {
      title: data.title,
      instructions: data.instructions || null,
      scaleType: data.scaleType || undefined,
      level: data.level,
      allowNotApplicable: data.allowNotApplicable,
    }
  });

  // 6. Upsert Clusters and Criteria
  for (const clusterData of data.clusters) {
    let clusterId = clusterData.id;

    if (clusterId) {
      // Update existing cluster
      await prisma.cluster.update({
        where: { id: clusterId },
        data: {
          title: clusterData.title,
          order: clusterData.order,
        }
      });
    } else {
      // Create new cluster
      const newCluster = await prisma.cluster.create({
        data: {
          templateId,
          title: clusterData.title,
          order: clusterData.order,
        }
      });
      clusterId = newCluster.id;
    }

    // Now upsert criteria inside this cluster
    for (const critData of clusterData.criteria) {
      if (critData.id) {
        // Update existing criterion
        await prisma.criterion.update({
          where: { id: critData.id },
          data: {
            clusterId: clusterId!,
            question: critData.question,
            type: critData.type,
            options: critData.options || null,
            order: critData.order,
          }
        });
      } else {
        // Create new criterion
        await prisma.criterion.create({
          data: {
            clusterId: clusterId!,
            question: critData.question,
            type: critData.type,
            options: critData.options || null,
            order: critData.order,
          }
        });
      }
    }
  }

  await writeAuditLog('TEMPLATE_SAVED', { desc: `Saved questions and configuration of template "${data.title}"` });

  return { success: true };
}

export async function setActiveTemplateAction(
  templateId: string,
  activationType: 'GLOBAL' | 'OVERRIDE',
  targetDepartmentId?: string
) {
  await requireAdmin();
  const target = await prisma.template.findUnique({
    where: { id: templateId },
    include: {
      subjects: { select: { id: true } },
      clusters: {
        include: {
          criteria: true
        }
      }
    }
  });

  if (!target) throw new Error("Template not found");
  // A subject-linked form is used only for its subjects; activating it level-wide would mix the two roles
  if (target.subjects.length > 0) {
    throw new Error("This form is linked to subjects; unlink them first.");
  }

  await prisma.$transaction(async (tx) => {
    if (activationType === 'GLOBAL') {
      // Deactivate all active templates for this level that are GLOBAL (departmentId is null)
      await tx.template.updateMany({
        where: {
          level: target.level,
          departmentId: null,
          isActive: true
        },
        data: { isActive: false }
      });

      // Update target template to be active and global
      await tx.template.update({
        where: { id: templateId },
        data: {
          isActive: true,
          departmentId: null
        }
      });
    } else {
      // OVERRIDE Activation: clone template and assign strictly to targetDepartmentId
      if (!targetDepartmentId) {
        throw new Error("Target department must be specified for department override.");
      }

      // Deactivate any currently active templates for this level assigned strictly to targetDepartmentId
      await tx.template.updateMany({
        where: {
          level: target.level,
          departmentId: targetDepartmentId,
          isActive: true
        },
        data: { isActive: false }
      });

      const dept = await tx.department.findUnique({
        where: { id: targetDepartmentId }
      });
      const suffix = dept ? ` (${dept.name})` : ' (Override)';

      // Create deep clone template header
      const cloned = await tx.template.create({
        data: {
          title: `${target.title}${suffix}`,
          instructions: target.instructions,
          scaleType: target.scaleType,
          allowNotApplicable: target.allowNotApplicable,
          level: target.level,
          departmentId: targetDepartmentId,
          isActive: true
        }
      });

      // Create cloned clusters and criteria
      for (const cluster of target.clusters) {
        const clonedCluster = await tx.cluster.create({
          data: {
            templateId: cloned.id,
            title: cluster.title,
            order: cluster.order
          }
        });

        for (const criterion of cluster.criteria) {
          await tx.criterion.create({
            data: {
              clusterId: clonedCluster.id,
              question: criterion.question,
              type: criterion.type,
              options: criterion.options || undefined,
              order: criterion.order
            }
          });
        }
      }
    }
  });

  // Only audit after the transaction fully committed — not before
  await writeAuditLog('TEMPLATE_ACTIVATE', { desc: `Activated template "${target?.title || ''}" (Scope: ${activationType})` });
}

export async function deactivateTemplateAction(templateId: string) {
  await requireAdmin();
  const target = await prisma.template.findUnique({
    where: { id: templateId },
    select: { title: true }
  });

  const res = await prisma.template.update({
    where: { id: templateId },
    data: { isActive: false }
  });

  await writeAuditLog('TEMPLATE_DEACTIVATE', { desc: `Deactivated template "${target?.title || templateId}"` });

  return res;
}


export async function getLinkableSubjects() {
  await requireAdmin();
  const subjects = await prisma.subject.findMany({
    select: {
      id: true,
      name: true,
      code: true,
      templateId: true,
      department: { select: { name: true } },
    },
    orderBy: [{ department: { name: 'asc' } }, { code: 'asc' }],
  });
  return subjects.map(s => ({
    id: s.id,
    name: s.name,
    code: s.code,
    departmentName: s.department.name,
    templateId: s.templateId,
  }));
}

export async function setTemplateSubjects(templateId: string, subjectIds: string[]) {
  await requireAdmin();
  const ids = [...new Set(subjectIds)];

  const template = await prisma.$transaction(async (tx) => {
    const target = await tx.template.findUnique({
      where: { id: templateId },
      select: { title: true, isActive: true, subjects: { select: { id: true } } },
    });
    if (!target) throw new Error("Template not found");
    // Nothing to change: skip the writes and the audit entry
    const current = new Set(target.subjects.map(s => s.id));
    if (current.size === ids.length && ids.every(id => current.has(id))) return null;
    // An active level-wide form would silently turn subject-only (and drop out of the level fallback)
    if (ids.length > 0 && target.isActive) {
      throw new Error("Deactivate this form before linking it to subjects.");
    }
    // Students of a linked subject would get a form with nothing to answer
    if (ids.length > 0) {
      const questions = await tx.criterion.count({ where: { cluster: { templateId } } });
      if (questions === 0) throw new Error("Add questions to this form before linking it to subjects.");
    }

    if (ids.length > 0) {
      const found = await tx.subject.count({ where: { id: { in: ids } } });
      if (found !== ids.length) throw new Error("One or more selected subjects no longer exist. Please reload and try again.");
    }

    await tx.subject.updateMany({
      where: { templateId, id: { notIn: ids } },
      data: { templateId: null },
    });
    if (ids.length > 0) {
      // Subjects linked to another form move to this one
      await tx.subject.updateMany({
        where: { id: { in: ids } },
        data: { templateId },
      });
    }
    return target;
  });
  if (!template) return { success: true as const };

  await writeAuditLog('TEMPLATE_SUBJECTS_LINKED', {
    desc: `Linked template "${template.title}" to ${ids.length} subject(s)`,
  });

  return { success: true as const };
}
