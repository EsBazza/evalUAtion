'use server';

import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import {
  requireDepartmentAccess,
  requireRole,
  requireStaff,
  requireUser,
  scopeDepartmentId,
} from '@/lib/authz';
import { readSystemSettings } from '@/lib/settings';
import { writeAuditLog } from '@/lib/audit';
import { describeScheduleAiError } from '@/lib/gemini';
import { isAiConfigured } from '@/lib/ai';
import { extractSchedule } from '@/lib/schedule-extraction';
import { matchEntries, type AssignmentCandidate, type ScheduleEntry } from '@/lib/schedule-matching';

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_REQUESTS_PER_TERM = 3;
const MAX_ANALYSES_PER_HOUR = 6;
const MAX_ITEMS = 30;

const ASSIGNMENT_INCLUDE = {
  subject: { select: { id: true, code: true, name: true } },
  section: { select: { id: true, name: true, departmentId: true, department: { select: { name: true, level: true } } } },
  professor: { select: { id: true, name: true } },
} satisfies Prisma.TeachingAssignmentInclude;

type AssignmentRow = Prisma.TeachingAssignmentGetPayload<{ include: typeof ASSIGNMENT_INCLUDE }>;

export interface AssignmentOption {
  id: string;
  professorId: string;
  professorName: string;
  subjectId: string;
  subjectCode: string;
  subjectName: string;
  sectionId: string;
  sectionName: string;
  departmentId: string;
  departmentName: string;
  level: string;
}

function toOption(a: AssignmentRow): AssignmentOption {
  return {
    id: a.id,
    professorId: a.professor.id,
    professorName: a.professor.name,
    subjectId: a.subject.id,
    subjectCode: a.subject.code,
    subjectName: a.subject.name,
    sectionId: a.section.id,
    sectionName: a.section.name,
    departmentId: a.section.departmentId,
    departmentName: a.section.department.name,
    level: a.section.department.level,
  };
}

/** Accepts only real JPEG, PNG or WEBP bytes, whatever the browser claims. */
function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function readImage(formData: FormData): Promise<{ bytes: Buffer; mime: string } | { error: string }> {
  const file = formData.get('image');
  if (!(file instanceof File) || file.size === 0) return { error: 'Please attach a photo or screenshot of your schedule.' };
  if (file.size > MAX_IMAGE_BYTES) return { error: 'The image is too large (max 3MB).' };
  const bytes = Buffer.from(await file.arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!mime) return { error: 'Please upload a JPG, PNG or WEBP image.' };
  return { bytes, mime };
}

// Best-effort per-instance throttle so one student can't burn the schedule AI quota.
const analysisLog = new Map<string, number[]>();
function allowAnalysis(email: string): boolean {
  const now = Date.now();
  const recent = (analysisLog.get(email) ?? []).filter(t => now - t < 60 * 60 * 1000);
  if (recent.length >= MAX_ANALYSES_PER_HOUR) {
    analysisLog.set(email, recent);
    return false;
  }
  recent.push(now);
  analysisLog.set(email, recent);
  return true;
}

// ---------------------------------------------------------------------------
// Student
// ---------------------------------------------------------------------------

export async function getIrregularDepartments() {
  await requireRole('STUDENT');
  return prisma.department.findMany({ select: { id: true, name: true, level: true }, orderBy: { name: 'asc' } });
}

/** Search classes by subject code/name, professor or section (manual add and reviewer corrections). */
export async function searchTeachingAssignments(query: string): Promise<AssignmentOption[]> {
  await requireUser();
  const q = String(query ?? '').trim().slice(0, 60);
  if (q.length < 2) return [];
  const rows = await prisma.teachingAssignment.findMany({
    where: {
      OR: [
        { subject: { code: { contains: q, mode: 'insensitive' } } },
        { subject: { name: { contains: q, mode: 'insensitive' } } },
        { professor: { name: { contains: q, mode: 'insensitive' } } },
        { section: { name: { contains: q, mode: 'insensitive' } } },
      ],
    },
    include: ASSIGNMENT_INCLUDE,
    take: 25,
  });
  return rows.map(toOption);
}

/**
 * Reads the uploaded schedule with the schedule-only Gemini key and matches it to
 * classes. Saves nothing. If the AI is unavailable the student picks manually.
 */
export async function analyzeSchedule(formData: FormData): Promise<
  | { ok: true; aiAvailable: true; matched: AssignmentOption[]; unmatched: ScheduleEntry[]; extracted: ScheduleEntry[] }
  | { ok: true; aiAvailable: false; message: string }
  | { ok: false; error: string }
> {
  const student = await requireRole('STUDENT');
  const image = await readImage(formData);
  if ('error' in image) return { ok: false, error: image.error };

  if (!isAiConfigured('schedule')) {
    return { ok: true, aiAvailable: false, message: 'Automatic reading is not available. Please choose your subjects manually.' };
  }
  if (!allowAnalysis(student.email)) {
    return { ok: true, aiAvailable: false, message: 'You have reached the limit for automatic reading. Please choose your subjects manually.' };
  }

  try {
    const extracted = await extractSchedule(image.bytes.toString('base64'), image.mime);
    const rows = await prisma.teachingAssignment.findMany({ include: ASSIGNMENT_INCLUDE });
    const byId = new Map(rows.map(r => [r.id, r]));
    const candidates: AssignmentCandidate[] = rows.map(r => ({
      id: r.id,
      subjectCode: r.subject.code,
      subjectName: r.subject.name,
      sectionName: r.section.name,
      professorName: r.professor.name,
    }));
    const { matched, unmatched } = matchEntries(extracted, candidates);
    return {
      ok: true,
      aiAvailable: true,
      matched: matched.map(m => toOption(byId.get(m.id)!)),
      unmatched,
      extracted,
    };
  } catch (e) {
    return { ok: true, aiAvailable: false, message: describeScheduleAiError(e) };
  }
}

const entrySchema = z.object({
  subjectCode: z.string().max(120).optional().nullable(),
  subjectName: z.string().max(120).optional().nullable(),
  section: z.string().max(120).optional().nullable(),
  professorName: z.string().max(120).optional().nullable(),
});

const submitSchema = z.object({
  departmentId: z.string().min(1).max(64),
  teachingAssignmentIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_ITEMS),
  aiExtracted: z.array(entrySchema).max(MAX_ITEMS).nullable(),
});

/** FormData fields: image (File), departmentId, teachingAssignmentIds (JSON array), aiExtracted (JSON array or empty). */
export async function submitIrregularRequest(formData: FormData): Promise<{ success: true } | { success: false; error: string }> {
  let student;
  try {
    student = await requireRole('STUDENT');
  } catch {
    return { success: false, error: 'Only signed-in students can submit a schedule.' };
  }

  const image = await readImage(formData);
  if ('error' in image) return { success: false, error: image.error };

  let parsed;
  try {
    const rawExtracted = formData.get('aiExtracted');
    parsed = submitSchema.safeParse({
      departmentId: formData.get('departmentId'),
      teachingAssignmentIds: JSON.parse(String(formData.get('teachingAssignmentIds') ?? '[]')),
      aiExtracted: rawExtracted ? JSON.parse(String(rawExtracted)) : null,
    });
  } catch {
    return { success: false, error: 'Your request was invalid. Please try again.' };
  }
  if (!parsed.success) return { success: false, error: 'Please choose your department and at least one subject.' };
  const { departmentId, aiExtracted } = parsed.data;
  const ids = [...new Set(parsed.data.teachingAssignmentIds)];

  const { academicYear, semester } = await readSystemSettings();
  const term = { studentEmail: student.email, academicYear, semester };

  const [dept, found, existing] = await Promise.all([
    prisma.department.findUnique({ where: { id: departmentId }, select: { id: true } }),
    prisma.teachingAssignment.count({ where: { id: { in: ids } } }),
    prisma.irregularRequest.findMany({ where: term, select: { status: true, revokedAt: true } }),
  ]);
  if (!dept) return { success: false, error: 'Please choose a valid department.' };
  if (found !== ids.length) return { success: false, error: 'Some of the selected subjects no longer exist. Please review your list.' };
  if (existing.some(r => r.status === 'PENDING')) return { success: false, error: 'You already have a request waiting for review.' };
  if (existing.some(r => r.status === 'APPROVED')) return { success: false, error: 'Your schedule is already approved for this term.' };
  // A revoked approval was the reviewer's decision, so it doesn't use up one of the student's uploads
  if (existing.filter(r => !r.revokedAt).length >= MAX_REQUESTS_PER_TERM) {
    return { success: false, error: 'You have reached the request limit for this term. Please contact your department office.' };
  }

  await prisma.irregularRequest.create({
    data: {
      ...term,
      departmentId,
      image: new Uint8Array(image.bytes),
      imageMime: image.mime,
      aiExtracted: aiExtracted ?? undefined,
      aiUsed: !!aiExtracted,
      items: { create: ids.map(teachingAssignmentId => ({ teachingAssignmentId })) },
    },
  });
  return { success: true };
}

/** The signed-in student's irregular request for the current term, if any. */
export async function getMyIrregularStatus() {
  const student = await requireRole('STUDENT');
  const { academicYear, semester } = await readSystemSettings();

  const request = await prisma.irregularRequest.findFirst({
    where: { studentEmail: student.email, academicYear, semester },
    orderBy: { createdAt: 'desc' },
    include: { items: { include: { teachingAssignment: { include: ASSIGNMENT_INCLUDE } } } },
  });
  const requestCount = await prisma.irregularRequest.count({
    where: { studentEmail: student.email, academicYear, semester, revokedAt: null },
  });
  if (!request) return { status: 'NONE' as const, requestsLeft: MAX_REQUESTS_PER_TERM };

  const receipts = await prisma.evaluationReceipt.findMany({
    where: { studentEmail: student.email, academicYear, semester },
    select: { professorId: true, sectionId: true, subjectId: true },
  });
  const done = new Set(receipts.map(r => `${r.professorId}|${r.sectionId}|${r.subjectId}`));

  return {
    status: request.status,
    rejectReason: request.rejectReason,
    revoked: !!request.revokedAt,
    requestsLeft: Math.max(0, MAX_REQUESTS_PER_TERM - requestCount),
    assignments: request.items.map(i => {
      const opt = toOption(i.teachingAssignment);
      return { ...opt, completed: done.has(`${opt.professorId}|${opt.sectionId}|${opt.subjectId}`) };
    }),
  };
}

// ---------------------------------------------------------------------------
// Reviewers (department sub admin or admin)
// ---------------------------------------------------------------------------

export async function listIrregularRequests(status: 'PENDING' | 'APPROVED' | 'REJECTED' = 'PENDING') {
  const user = await requireStaff();
  if (!['PENDING', 'APPROVED', 'REJECTED'].includes(status)) throw new Error('Invalid status');
  const departmentId = scopeDepartmentId(user);

  const rows = await prisma.irregularRequest.findMany({
    where: { status, ...(departmentId ? { departmentId } : {}) },
    orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' },
    take: 200,
    select: {
      id: true,
      studentEmail: true,
      academicYear: true,
      semester: true,
      status: true,
      aiUsed: true,
      aiExtracted: true,
      rejectReason: true,
      revokedAt: true,
      reviewedBy: true,
      reviewedAt: true,
      createdAt: true,
      imageMime: true,
      department: { select: { id: true, name: true } },
      items: { include: { teachingAssignment: { include: ASSIGNMENT_INCLUDE } } },
    },
  });

  const names = await prisma.user.findMany({
    where: { email: { in: [...new Set(rows.map(r => r.studentEmail))] } },
    select: { email: true, name: true },
  });
  const nameOf = new Map(names.map(n => [n.email, n.name]));

  return rows.map(r => ({
    id: r.id,
    studentEmail: r.studentEmail,
    studentName: nameOf.get(r.studentEmail) ?? null,
    term: `${r.academicYear} ${r.semester}`,
    status: r.status,
    aiUsed: r.aiUsed,
    aiExtracted: (r.aiExtracted as ScheduleEntry[] | null) ?? null,
    rejectReason: r.rejectReason,
    revokedAt: r.revokedAt?.toISOString() ?? null,
    reviewedBy: r.reviewedBy,
    reviewedAt: r.reviewedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    hasImage: !!r.imageMime,
    departmentId: r.department.id,
    departmentName: r.department.name,
    assignments: r.items.map(i => toOption(i.teachingAssignment)),
  }));
}

export async function getPendingIrregularCount() {
  const user = await requireStaff();
  const departmentId = scopeDepartmentId(user);
  return prisma.irregularRequest.count({ where: { status: 'PENDING', ...(departmentId ? { departmentId } : {}) } });
}

export async function getIrregularRequestImage(id: string): Promise<string | null> {
  await requireStaff();
  const req = await prisma.irregularRequest.findUnique({
    where: { id: String(id) },
    select: { departmentId: true, image: true, imageMime: true },
  });
  if (!req) return null;
  await requireDepartmentAccess(req.departmentId);
  if (!req.image || !req.imageMime) return null;
  return `data:${req.imageMime};base64,${Buffer.from(req.image).toString('base64')}`;
}

const reviewSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('APPROVE'), teachingAssignmentIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_ITEMS) }),
  z.object({ decision: z.literal('REJECT'), reason: z.string().trim().min(1).max(500) }),
]);

/** Approve (optionally correcting the class list) or reject. Either way the image is deleted. */
export async function reviewIrregularRequest(id: string, input: unknown) {
  const parsed = reviewSchema.safeParse(input);
  if (!parsed.success) throw new Error('Approve needs at least one class; reject needs a reason.');

  const reviewer = await requireStaff();
  const req = await prisma.irregularRequest.findUnique({
    where: { id: String(id) },
    select: { id: true, status: true, departmentId: true, studentEmail: true },
  });
  if (!req) throw new Error('Request not found.');
  await requireDepartmentAccess(req.departmentId);
  if (req.status !== 'PENDING') throw new Error('This request has already been reviewed.');

  const reviewed = { reviewedBy: reviewer.email, reviewedAt: new Date(), image: null, imageMime: null };

  if (parsed.data.decision === 'APPROVE') {
    const ids = [...new Set(parsed.data.teachingAssignmentIds)];
    const found = await prisma.teachingAssignment.count({ where: { id: { in: ids } } });
    if (found !== ids.length) throw new Error('Some selected classes no longer exist.');

    await prisma.$transaction([
      prisma.irregularRequestItem.deleteMany({ where: { requestId: req.id } }),
      prisma.irregularRequest.update({
        where: { id: req.id },
        data: {
          ...reviewed,
          status: 'APPROVED',
          items: { create: ids.map(teachingAssignmentId => ({ teachingAssignmentId })) },
        },
      }),
    ]);
    await writeAuditLog('IRREGULAR_APPROVED', { desc: `Approved irregular schedule of ${req.studentEmail} (${ids.length} classes)` });
  } else {
    await prisma.irregularRequest.update({
      where: { id: req.id },
      data: { ...reviewed, status: 'REJECTED', rejectReason: parsed.data.reason },
    });
    await writeAuditLog('IRREGULAR_REJECTED', { desc: `Rejected irregular schedule of ${req.studentEmail}` });
  }
  return { success: true };
}

const revokeSchema = z.object({ reason: z.string().trim().min(1).max(500) });

/**
 * Revokes an approved request: it becomes REJECTED with the reason, so the student
 * can no longer evaluate the classes they haven't done yet. Evaluations already
 * submitted stay (they are anonymous). The student gets an extra upload.
 */
export async function revokeIrregularApproval(id: string, input: unknown) {
  const parsed = revokeSchema.safeParse(input);
  if (!parsed.success) throw new Error('Please give a reason for revoking the approval.');

  const reviewer = await requireStaff();
  const req = await prisma.irregularRequest.findUnique({
    where: { id: String(id) },
    select: { id: true, status: true, departmentId: true, studentEmail: true },
  });
  if (!req) throw new Error('Request not found.');
  await requireDepartmentAccess(req.departmentId);
  if (req.status !== 'APPROVED') throw new Error('Only approved requests can be revoked.');

  const now = new Date();
  // Conditional update, so two reviewers revoking at once can't both succeed
  const { count } = await prisma.irregularRequest.updateMany({
    where: { id: req.id, status: 'APPROVED' },
    data: { status: 'REJECTED', rejectReason: parsed.data.reason, revokedAt: now, reviewedBy: reviewer.email, reviewedAt: now },
  });
  if (count === 0) throw new Error('This request has already changed. Please refresh.');

  await writeAuditLog('IRREGULAR_REVOKED', { desc: `Revoked approved irregular schedule of ${req.studentEmail}` });
  return { success: true };
}
