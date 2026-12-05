// One-time: create the seven NSTP facilitator evaluation forms (inactive) and link
// them to their subjects. Safe to re-run: forms that already exist are not created again, but
// their subjects are still linked (only subjects not linked to any form).
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  NSTP_FORMS, OVERALL_TITLE, OVERALL_ITEMS, FEEDBACK_ITEMS, INSTRUCTIONS,
} from './nstp-forms-data.mjs';

if (typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(); } catch { /* no .env file */ }
}

const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('Set DATABASE_URL_UNPOOLED (or DIRECT_URL) or DATABASE_URL');
const pool = new pg.Pool({ connectionString });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const scale = (question, order) => ({ question, type: 'SCALE_1_TO_5', order });
const text = (question, order) => ({ question, type: 'TEXT_LONG', order });

async function main() {
  const dept = await prisma.department.findUnique({ where: { name: 'NSTP' } });

  for (const form of NSTP_FORMS) {
    const title = `NSTP Facilitator Evaluation — ${form.sectionTitle}`;

    const existing = await prisma.template.findFirst({ where: { title }, select: { id: true } });
    // An existing form is not created again, but its subjects are still linked below
    const template = existing ?? await createForm(title, form, dept);
    console.log(existing ? `exists, not created: "${title}"` : `created: "${title}"`);

    const subjects = await prisma.subject.findMany({ where: { code: form.subjectCode } });
    if (subjects.length === 0) {
      console.log(`subject not found: ${form.subjectCode}`);
      continue;
    }
    for (const subject of subjects) {
      if (subject.templateId === template.id) {
        console.log(`already linked: ${form.subjectCode}`);
        continue;
      }
      // Never take a subject away from another form
      if (subject.templateId) {
        console.log(`subject already linked to another form, skipped: ${form.subjectCode}`);
        continue;
      }
      await prisma.subject.update({ where: { id: subject.id }, data: { templateId: template.id } });
      console.log(`linked: ${form.subjectCode}`);
    }
  }
}

async function createForm(title, form, dept) {
  // Single nested create: the form, its clusters and criteria are all-or-nothing.
  return prisma.template.create({
    data: {
      title,
      instructions: INSTRUCTIONS,
      scaleType: '1_TO_5',
      level: 'COLLEGE',
      departmentId: dept ? dept.id : null,
      isActive: false,
      allowNotApplicable: true,
      clusters: {
        create: [
          { title: OVERALL_TITLE, order: 1, criteria: { create: OVERALL_ITEMS.map((q, i) => scale(q, i + 1)) } },
          { title: form.sectionTitle, order: 2, criteria: { create: form.items.map((q, i) => scale(q, i + 1)) } },
          { title: 'QUALITATIVE FEEDBACK', order: 3, criteria: { create: FEEDBACK_ITEMS.map((q, i) => text(q, i + 1)) } },
        ],
      },
    },
  });
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); await pool.end(); });
