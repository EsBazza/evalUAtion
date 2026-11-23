import { generateAi } from '@/lib/ai';
import { parseJsonObject } from '@/lib/ai-fallback';
import type { ScheduleEntry } from '@/lib/schedule-matching';

const MAX_ENTRIES = 30;

const PROMPT = `This image is a university student's class schedule or assessment form.
Extract ONLY the enrolled class rows. For each class give the subject code, the subject (course) title, the section, and the instructor/professor name exactly as printed.
Use an empty string for anything not shown.
Ignore fees, totals, payment details, student numbers, addresses and any other personal information.
If the image is not a class schedule or assessment form, return an empty list.
Return ONLY a JSON object in exactly this shape:
{"entries": [{"subjectCode": "", "subjectName": "", "section": "", "professorName": ""}]}`;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    entries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          subjectCode: { type: 'string' },
          subjectName: { type: 'string' },
          section: { type: 'string' },
          professorName: { type: 'string' },
        },
        required: ['subjectCode', 'subjectName', 'section', 'professorName'],
      },
    },
  },
  required: ['entries'],
};

const clean = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 120) : '');

/**
 * Server-only: reads class rows from a schedule image. DeepSeek first; the backup
 * is the schedule-only Gemini key (GEMINI_SCHEDULE_API_KEY), never the main one.
 */
export async function extractSchedule(imageBase64: string, mimeType: string): Promise<ScheduleEntry[]> {
  const response = await generateAi({
    purpose: 'schedule',
    prompt: PROMPT,
    image: { base64: imageBase64, mimeType },
    json: true,
    geminiJsonSchema: RESPONSE_SCHEMA,
    temperature: 0,
  });

  let parsed: unknown;
  try {
    parsed = parseJsonObject(response.text || '{}');
  } catch {
    throw new Error('Schedule AI returned unreadable output');
  }
  const rows = (parsed as { entries?: unknown })?.entries;
  if (!Array.isArray(rows)) return [];

  return rows.slice(0, MAX_ENTRIES).map(r => {
    const row = (r ?? {}) as Record<string, unknown>;
    return {
      subjectCode: clean(row.subjectCode),
      subjectName: clean(row.subjectName),
      section: clean(row.section),
      professorName: clean(row.professorName),
    };
  });
}
