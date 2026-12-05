# NSTP Facilitator Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** NSTP facilitators are evaluated with subject-linked forms (Overall + group/facet items + N/A), and an NSTP coordinator sub-admin can review only the NSTP evaluations of facilitators from any department.

**Architecture:** A `Subject` can link to a `Template`. A single resolver picks subject form, then department override, then level form, and both the student page and the submit action use it. N/A is a template flag plus an `Answer.notApplicable` column, stored with `score = null`, which every aggregate already skips. `requireProfessorAccess` now returns an evaluation scope (`full` or `department`), and every faculty-report query applies it.

**Tech Stack:** Next.js 16.2 (App Router, server actions), React 19, Prisma 7 + Neon Postgres (`prisma db push`, no migrations folder), zod 4, `node --test` with `.ts` imports.

**Spec:** `docs/superpowers/specs/2026-12-05-nstp-facilitator-evaluation-design.md`

## Global Constraints

- Read `node_modules/next/dist/docs/` before writing route/action code. This Next.js has breaking changes (AGENTS.md).
- Schema changes are additive only: nullable columns, or columns with defaults. Apply them with `npx prisma db push` against `DATABASE_URL_UNPOOLED`, then `npx prisma generate`.
- Every new server action starts with its own guard (`requireUser` / `requireRole` / `requireStaff` / `requireAdmin`).
- Student anonymity is unchanged: no new field links a student to an `Evaluation` or `Answer`.
- NSTP forms use the exact Overall section title `OVERALL FACILITATOR EVALUATION` and the exact item wording from the spec's source document.
- No ROTC-specific code, subject, or option.
- Unit tests live in `tests/*.test.ts`, use `node:test` + `node:assert/strict`, and import pure modules with a `.ts` extension. Run them with `npm test`. Pure rules go in files that have no Prisma or session imports.

## Review Focus

1. **Visiting faculty with no NSTP evaluations yet.** An NSTP coordinator opens a facilitator assigned to NSTP who has no submissions this term. Expect an empty profile, not a 403 and not the home-department data. *Test: Task 6, `evaluationScope grants department scope from an assignment alone`.*
2. **A form toggled N/A-off after N/A answers exist.** Old N/A answers stay null and skipped. New submissions on that form reject N/A. *Test: Task 1, `rejects N/A when the form does not allow it`.*
3. **Student restores a saved in-progress evaluation (localStorage) from before this change.** The restored `template` must be re-resolved for the selected subject, never trusted. *Covered in Task 3 Step 3. Verified manually in Task 3 Step 5.*
4. **A sub-admin who is also the home sub-admin of the same teacher.** Own department wins: full scope. *Test: Task 6, `own-department teacher keeps full scope even when they teach in other departments`.*
5. **Radar for a teacher evaluated with two forms whose sections share a title** (Overall in all 7 NSTP forms). One axis, not seven. *Test: Task 7, `merges clusters with the same title into one axis`.*

---

### Task 1: Schema + N/A validation

**Files:**
- Modify: `prisma/schema.prisma` (models `Subject`, `Template`, `Answer`)
- Modify: `lib/evaluation-validation.ts`
- Test: `tests/evaluation-validation.test.ts`

**Interfaces:**
- Produces:
  - Schema: `Subject.templateId String?` + `template Template? @relation(fields:[templateId], references:[id], onDelete: SetNull)`; `Template.subjects Subject[]`; `Template.allowNotApplicable Boolean @default(false)`; `Answer.notApplicable Boolean @default(false)`.
  - `submissionSchema` answers gain `notApplicable: z.boolean().optional()`.
  - `validateAnswers(criteria: CriterionRule[], answers, opts?: { allowNotApplicable?: boolean }): ValidationResult`.
  - `CleanAnswer` gains `notApplicable?: true`. A valid N/A scale answer cleans to `{ criterionId, notApplicable: true }`, with no score.

- [ ] **Step 1: Write the failing tests** in `tests/evaluation-validation.test.ts`

```ts
test('accepts N/A on scale questions when the form allows it', () => {
  const answers = valid().map(a => (a.criterionId === 'q2' ? { criterionId: 'q2', notApplicable: true } : a));
  const r = validateAnswers(criteria, answers, { allowNotApplicable: true });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.answers.find(a => a.criterionId === 'q2'), { criterionId: 'q2', notApplicable: true });
});

test('rejects N/A when the form does not allow it', () => {
  const answers = valid().map(a => (a.criterionId === 'q2' ? { criterionId: 'q2', notApplicable: true } : a));
  assert.equal(validateAnswers(criteria, answers).ok, false);
});

test('N/A is ignored on non-scale questions', () => {
  const answers = valid().map(a => (a.criterionId === 'q5' ? { criterionId: 'q5', notApplicable: true } : a));
  assert.equal(validateAnswers(criteria, answers, { allowNotApplicable: true }).ok, false); // text still required
});

test('a score with N/A set keeps only N/A', () => {
  const answers = valid().map(a => (a.criterionId === 'q1' ? { criterionId: 'q1', score: 3, notApplicable: true } : a));
  const r = validateAnswers(criteria, answers, { allowNotApplicable: true });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.answers[0], { criterionId: 'q1', notApplicable: true });
});
```

- [ ] **Step 2: Run** `npm test`. Expected: the 4 new tests FAIL. The N/A answers are rejected as "Ratings must be between…", and the schema strips `notApplicable`.

- [ ] **Step 3: Implement.** Add the zod field. In the scale `case`, if `opts?.allowNotApplicable && ans.notApplicable === true`, push `{ criterionId, notApplicable: true }`; otherwise use the existing range check. Edit `schema.prisma` as in Interfaces.

- [ ] **Step 4: Run** `npm test`. Expected: all PASS. Then run `npx prisma db push` and `npx prisma generate`. Expected: "Your database is now in sync", with no data-loss warning.

- [ ] **Step 5: Commit** `feat: N/A ratings in validation; link forms to subjects in schema`

---

### Task 2: Form resolution + student server actions

**Files:**
- Create: `lib/template-choice.ts` (pure)
- Modify: `app/actions/student.ts`
- Modify: `app/actions/management.ts` (~L290–318, radar fallback lookups)
- Test: `tests/template-choice.test.ts`

**Interfaces:**
- Consumes: Task 1 schema and `validateAnswers(..., { allowNotApplicable })`.
- Produces:
  - `chooseTemplateId(c: { subjectLinked: string | null; departmentOverride: string | null; levelGlobal: string | null }): string | null`, in `lib/template-choice.ts`.
  - `resolveTemplate(sectionId: string, subjectId: string)`: internal to `student.ts`. Returns the template with `TEMPLATE_INCLUDE`, or `null`.
  - Server action `getEvaluationTemplateFor(sectionId: string, subjectId: string)`. `requireUser`; returns `null` unless a `TeachingAssignment` exists for that section+subject; otherwise `resolveTemplate`.
  - `findActiveTemplate` and the two `management.ts` radar-fallback `findFirst` calls add `subjects: { none: {} }` to their `where`.

- [ ] **Step 1: Write the failing test** `tests/template-choice.test.ts`

```ts
test('subject form wins over department and level forms', () => {
  assert.equal(chooseTemplateId({ subjectLinked: 's', departmentOverride: 'd', levelGlobal: 'g' }), 's');
});
test('falls back to department override, then level form', () => {
  assert.equal(chooseTemplateId({ subjectLinked: null, departmentOverride: 'd', levelGlobal: 'g' }), 'd');
  assert.equal(chooseTemplateId({ subjectLinked: null, departmentOverride: null, levelGlobal: 'g' }), 'g');
  assert.equal(chooseTemplateId({ subjectLinked: null, departmentOverride: null, levelGlobal: null }), null);
});
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement** `chooseTemplateId`. In `student.ts`, `resolveTemplate` loads the subject's `templateId`. The linked form is used regardless of `isActive`. Otherwise it uses `findActiveTemplate(section.department.level, section.departmentId)`. `submitProfessorEvaluation` replaces its `findActiveTemplate` call with `resolveTemplate(sectionId, subjectId)`, passes `{ allowNotApplicable: template.allowNotApplicable }` to `validateAnswers`, and writes `notApplicable: ans.notApplicable ?? false` on each created answer. Keep `getEvaluationTemplate(level, departmentId)` exported; Task 3 stops using it on the student page.

- [ ] **Step 4: Run** `npm test` and `npx tsc --noEmit`. Expected: PASS, no type errors.

- [ ] **Step 5: Commit** `feat: pick evaluation form by subject first`

---

### Task 3: Student page — form per facilitator, N/A choice

**Files:**
- Modify: `components/ui-ua/scale-input.tsx`
- Modify: `components/form/DynamicQuestionRenderer.tsx`
- Modify: `app/(student)/evaluate/StudentEvaluateClient.tsx`

**Interfaces:**
- Consumes: `getEvaluationTemplateFor(sectionId, subjectId)` (Task 2). Template objects now carry `allowNotApplicable: boolean`.
- Produces: `ScaleInput` props `value?: number | 'NA' | null`, `onChange: (v: number | 'NA') => void`, `allowNotApplicable?: boolean`. `DynamicQuestionRenderer` prop `allowNotApplicable?: boolean`.

- [ ] **Step 1: ScaleInput / renderer.** When `allowNotApplicable`, `ScaleInput` renders an extra option after the highest score, labelled `N/A` with the caption "Not Applicable", in the same style as the score buttons. Its value is the string `'NA'`. In the renderer, both scale `Controller` rules become `typeof val === 'number' || (allowNotApplicable && val === 'NA') || "This rating is required"`.

- [ ] **Step 2: Answers.** `isClusterAnswered` treats a scale answer of `'NA'` as answered. `handleFinalSubmit` maps `score === 'NA'` to `{ criterionId, notApplicable: true }`. The review step shows `N/A` for those answers. Pass `allowNotApplicable={template.allowNotApplicable}` to each `DynamicQuestionRenderer`.

- [ ] **Step 3: Form per facilitator.**
  - Remove the section-level `getEvaluationTemplate` calls (~L430–438).
  - Add an effect keyed on `[selectedSectionId, selectedSubject?.id]`: it clears `template`, then calls `getEvaluationTemplateFor(selectedSectionId, selectedSubject.id)` and `setTemplate`. This effect also re-resolves a template restored from localStorage, so the restored copy is never used as-is.
  - Step 1 no longer gates on `template`. The facilitator list shows whenever `professors.length > 0`.
  - The "No active evaluation form" message moves to step 2: it shows when the per-subject lookup returns `null`.

- [ ] **Step 4: Run** `npx tsc --noEmit` and `npm run lint`. Expected: no new errors.

- [ ] **Step 5: Manual check** with `npm run dev` (use the `run` skill), after Task 5's seed and a test NSTP section with two CWTS facet assignments. Confirm:
  - The two facilitators show different facet sections.
  - N/A is selectable and counts as answered.
  - Submission succeeds.
  - A regular college section still gets the 0–4 form without N/A.
  - Reloading mid-evaluation keeps the right facet form.

- [ ] **Step 6: Commit** `feat: per-facilitator forms and N/A choice on the student page`

---

### Task 4: Admin form editor — subject links, N/A toggle, activation guard

**Files:**
- Modify: `app/actions/templates.ts`
- Modify: `app/(admin)/admin/templates/[templateId]/page.tsx`
- Modify: `app/(admin)/admin/templates/page.tsx`
- Modify: `app/api/templates/import/route.ts`

**Interfaces:**
- Consumes: Task 1 schema.
- Produces:
  - `getLinkableSubjects(): Promise<{ id; name; code; departmentName; templateId: string | null }[]>`, with `requireAdmin`.
  - `setTemplateSubjects(templateId: string, subjectIds: string[]): Promise<{ success: true }>`, with `requireAdmin`. In one transaction it unlinks subjects no longer listed and links the listed ones (a subject linked to another form moves to this one), then writes audit `TEMPLATE_SUBJECTS_LINKED`.
  - `saveEvaluationTemplate` / `updateTemplateMetadata` data gain `allowNotApplicable?: boolean`.
  - `getTemplateDetails` includes `subjects: { select: { id: true } }`.

- [ ] **Step 1: Actions.** Add the two actions. `setActiveTemplateAction` throws `"This form is linked to subjects; unlink them first."` when `target.subjects.length > 0`. Persist `allowNotApplicable`. In the import route, add `"allowNotApplicable": boolean` to the AI JSON shape, with the instruction "true if the rating table has an N/A / Not Applicable column", and save it.

- [ ] **Step 2: Editor UI.**
  - Add an "Allow N/A on ratings" checkbox next to scale type.
  - Add a "Used for subjects" multi-select from `getLinkableSubjects()`, grouped by department and labelled `code — name`. Subjects linked to another form show "(moves from another form)".
  - Saving calls `setTemplateSubjects` after `saveEvaluationTemplate`.
  - On the templates list, show a "Linked to N subject(s)" badge and disable the Activate button for linked forms, with the guard message as tooltip.

- [ ] **Step 3: Run** `npx tsc --noEmit`, `npm run lint`. Then check manually:
  - Linking a form to a subject hides the Activate button.
  - Activating the college form afterwards still works.
  - The NSTP form stays in use for its subject.

- [ ] **Step 4: Commit** `feat: link forms to subjects and allow N/A in the form editor`

---

### Task 5: Seed the 7 NSTP forms

**Files:**
- Create: `scripts/nstp-forms-data.mjs` (data only)
- Create: `scripts/seed-nstp-forms.mjs`
- Test: `tests/nstp-forms-data.test.ts`

**Interfaces:**
- Produces:
  - `export const OVERALL_TITLE = 'OVERALL FACILITATOR EVALUATION'`, `OVERALL_ITEMS: string[]` (10), and `FEEDBACK_ITEMS: string[]` (2), copied verbatim from the spec's source document (`(04) NSTP 2026 FACULTY EVALUATION FORM (by Students).docx`, also quoted in the stakeholder email).
  - `export const NSTP_FORMS: { title: string; subjectCode: string; sectionTitle: string; items: string[] }[]` with 7 entries:
    - LTS → `NSTP-LTS`
    - CDSP → `NSTP-CDSP`
    - VV → `NSTP-CWTS-VV`
    - PLD → `NSTP-CWTS-PLD`
    - SM → `NSTP-CWTS-SM`
    - DACP → `NSTP-CWTS-DACP`
    - DEPEA → `NSTP-CWTS-DEPEA`
  - `INSTRUCTIONS: string`: the document's INSTRUCTIONS paragraph followed by its RATING SCALE lines (5 to 1 and N/A).

- [ ] **Step 1: Write the failing test** `tests/nstp-forms-data.test.ts`

```ts
import { NSTP_FORMS, OVERALL_ITEMS, OVERALL_TITLE, FEEDBACK_ITEMS } from '../scripts/nstp-forms-data.mjs';
test('seven NSTP forms, each with 7 items and a unique subject code', () => {
  assert.equal(NSTP_FORMS.length, 7);
  for (const f of NSTP_FORMS) assert.equal(f.items.length, 7, f.title);
  assert.equal(new Set(NSTP_FORMS.map(f => f.subjectCode)).size, 7);
});
test('overall block is 10 items under the exact shared title', () => {
  assert.equal(OVERALL_TITLE, 'OVERALL FACILITATOR EVALUATION');
  assert.equal(OVERALL_ITEMS.length, 10);
  assert.equal(OVERALL_ITEMS[0], 'Maintains regular attendance during scheduled NSTP classes and activities.');
  assert.equal(FEEDBACK_ITEMS.length, 2);
});
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL, module not found.

- [ ] **Step 3: Write the data file.** Then write the seed script with `@prisma/client` + `@prisma/adapter-pg`, connecting the way `prisma/seed.js` does. For each form:
  - Skip it if a template with the same title exists.
  - Otherwise create it with: title `NSTP Facilitator Evaluation — <sectionTitle>`, level `COLLEGE`, `scaleType '1_TO_5'`, `allowNotApplicable true`, `isActive false`, `departmentId` = the department named `NSTP` if one exists, else `null`.
  - Clusters, in order:
    1. `OVERALL_TITLE`: 10 × `SCALE_1_TO_5`
    2. `sectionTitle`: 7 × `SCALE_1_TO_5`
    3. `QUALITATIVE FEEDBACK`: 2 × `TEXT_LONG`
  - Then link the form to the `Subject` with `code === subjectCode` if one exists.
  - Log "created / skipped / linked / subject not found" for each form.

- [ ] **Step 4: Run** `npm test` (PASS). Then run `node scripts/seed-nstp-forms.mjs` twice. Expected: the first run creates 7 forms; the second skips all 7.

- [ ] **Step 5: Commit** `feat: script to create the seven NSTP facilitator forms`

---

### Task 6: Evaluation scope in access rules

**Files:**
- Modify: `lib/authz-rules.ts`
- Modify: `lib/authz.ts`
- Test: `tests/authz.test.ts`

**Interfaces:**
- Produces:
  - `export type EvaluationScope = { kind: 'full' } | { kind: 'department'; departmentId: string }`.
  - `evaluationScope(user: CurrentUser, professor: { email: string; departmentId: string }, teachesInUserDepartment: boolean): EvaluationScope | null`. Rules:
    - Admin → `full`.
    - Sub-admin of the professor's home department → `full`.
    - Sub-admin with `teachesInUserDepartment` → `department`.
    - Faculty viewing themselves → `full`.
    - Anyone else → `null`.
  - `export function scopeEvaluationWhere(scope: EvaluationScope): { departmentId?: string }` returns `{}` or `{ departmentId }`.
  - `requireProfessorAccess(professorId): Promise<{ user: CurrentUser; scope: EvaluationScope }>`. **This changes the return type.** It loads `teachingAssignments: { where: { section: { departmentId: user.departmentId } }, take: 1 }` only for sub-admins. Update every caller: `admin.ts`, `management.ts`, `ai.ts`, and the PDF route. Callers that only need the user destructure `{ user }`.
  - `canAccessProfessor` stays, for existing tests and callers.

- [ ] **Step 1: Write the failing tests** in `tests/authz.test.ts`

```ts
test('own-department teacher keeps full scope even when they teach in other departments', () => {
  assert.deepEqual(evaluationScope(subCit, citProf, true), { kind: 'full' });
});
test('evaluationScope grants department scope from an assignment alone', () => {
  assert.deepEqual(evaluationScope(subCit, ceaProf, true), { kind: 'department', departmentId: 'cit' });
});
test('sub admin cannot see an outside teacher with no class in their department', () => {
  assert.equal(evaluationScope(subCit, ceaProf, false), null);
});
test('admin and the teacher themself get full scope; students nothing', () => {
  assert.deepEqual(evaluationScope(admin, ceaProf, false), { kind: 'full' });
  assert.deepEqual(evaluationScope(faculty, citProf, false), { kind: 'full' });
  assert.equal(evaluationScope(student, citProf, true), null);
});
test('scopeEvaluationWhere', () => {
  assert.deepEqual(scopeEvaluationWhere({ kind: 'full' }), {});
  assert.deepEqual(scopeEvaluationWhere({ kind: 'department', departmentId: 'n' }), { departmentId: 'n' });
});
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL, not exported.
- [ ] **Step 3: Implement** the rules and the new `requireProfessorAccess`. Fix the callers' types. For this task only, call sites ignore `scope`; Task 7 applies it.
- [ ] **Step 4: Run** `npm test`, `npx tsc --noEmit`. Expected: PASS, clean.
- [ ] **Step 5: Commit** `feat: department-scoped access to visiting faculty`

---

### Task 7: Apply the scope to faculty reports + radar from rated sections

**Files:**
- Create: `lib/cluster-axes.ts` (pure)
- Modify: `app/actions/management.ts` (`getFacultyProfileData`)
- Modify: `app/actions/admin.ts` (`getFacultyFeedback`)
- Modify: `app/actions/ai.ts` (`processFacultyEvaluationSummary`, `getFacultySummary`)
- Modify: `app/(admin)/admin/faculty/[professorId]/FacultyPreviewClient.tsx`
- Test: `tests/cluster-axes.test.ts`

**Interfaces:**
- Consumes: `requireProfessorAccess` → `{ user, scope }`; `scopeEvaluationWhere` (Task 6).
- Produces:
  - `clusterAxes(rated: { title: string; order: number }[]): string[]`: unique titles, sorted by lowest `order`, ties by first seen, excluding titles whose lowercase contains `comments`, `suggestions` or `feedback`.
  - `getFacultyProfileData` result gains `scope: 'full' | 'department'`. When scope is `department`:
    - `professor.subjects` holds only subjects whose `departmentId` is the scope department.
    - `scoreCache.aiQualityScore` and `scoreCache.compositeScore` are `null`; `scaleScore` is computed from scoped evaluations.
    - `historicalScores = []`.
    - `aiSummary` is `null` when `subjectId` is `'all'`.

- [ ] **Step 1: Write the failing test** `tests/cluster-axes.test.ts`

```ts
test('merges clusters with the same title into one axis', () => {
  assert.deepEqual(clusterAxes([
    { title: 'OVERALL FACILITATOR EVALUATION', order: 1 }, { title: 'SOCIAL MOBILIZATION', order: 2 },
    { title: 'OVERALL FACILITATOR EVALUATION', order: 1 }, { title: 'VALUES AND VIRTUES', order: 2 },
  ]), ['OVERALL FACILITATOR EVALUATION', 'SOCIAL MOBILIZATION', 'VALUES AND VIRTUES']);
});
test('drops comment sections', () => {
  assert.deepEqual(clusterAxes([{ title: 'QUALITATIVE FEEDBACK', order: 3 }, { title: 'Cluster 1: Teaching', order: 1 }]), ['Cluster 1: Teaching']);
});
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - `getFacultyProfileData`:
    - Spread `scopeEvaluationWhere(scope)` into `evaluationsWhere`.
    - Build radar axes with `clusterAxes` from the answered criteria's clusters. Keep the existing active-template lookup only as the fallback when there are no evaluations.
    - Apply the department-scope rules from Interfaces. For `department` scope, skip `getOrComputeScoreCache`.
  - `getFacultyFeedback`: spread the scope into its `evaluation` filter.
  - `ai.ts`: when the scope is `department`:
    - Both actions throw an `AuthorizationError` if `subjectId` is missing, is `'all'`, or is not a subject of the scope department.
    - `processFacultyEvaluationSummary` computes per-subject summaries only. This is already scoped, because a subject belongs to one department.
  - `FacultyPreviewClient`: when `data.scope === 'department'`:
    - Hide the composite/AI score tiles, the historical chart, and the "all subjects" summary/regenerate button.
    - Default the subject picker to the first scoped subject.
    - Show a "Visiting faculty — showing <department> evaluations only" banner.

- [ ] **Step 4: Run** `npm test`, `npx tsc --noEmit`, `npm run lint`. Then, as the NSTP sub-admin, open a CWTS facilitator from another department and check:
  - Only NSTP subjects, comments and sections appear.
  - No composite score appears.
  - Opening `/print/faculty-report/<id>` and the PDF route shows the same scoped data. Both go through `getFacultyProfileData`.
  - As the facilitator's home sub-admin, everything still appears, NSTP included.

- [ ] **Step 5: Commit** `feat: scope visiting-faculty reports to the viewer's department`

---

### Task 8: Faculty list for the NSTP coordinator

**Files:**
- Modify: `app/actions/admin.ts` (`getFacultyRankings`)
- Modify: `app/(admin)/admin/page.tsx` (faculty table rendering)

**Interfaces:**
- Consumes: `lib/scoring.ts` `normalize` logic. Export it as `normalizeScore(type: string, score: number): number | null` from a new pure `lib/score-normalize.ts`, and have `scoring.ts` and `management.ts` import it instead of their own copies.
- Produces: each ranking row gains `visiting: boolean`. For a sub-admin, the professor query is `OR: [{ departmentId }, { teachingAssignments: { some: { section: { departmentId } } } }]`.
  - For `visiting` rows: `averageScore` is the scale score from evaluations with `departmentId` = the sub-admin's department, and `teachingAssignments` contains only assignments in that department.
  - Admin rows and own-department rows are unchanged.

- [ ] **Step 1: Write a failing test** `tests/score-normalize.test.ts`: `normalizeScore('SCALE_1_TO_5', 1) === 0`, `('SCALE_1_TO_5', 5) === 100`, `('SCALE_0_TO_4', 2) === 50`, `('TEXT_LONG', 3) === null`. Run `npm test`. Expected: FAIL.
- [ ] **Step 2: Implement** `normalizeScore`, the rankings changes, and a "Visiting" badge on visiting rows in the admin faculty table. Compute visiting scores in one `prisma.answer.findMany` over all visiting professors, grouped in memory. Do not loop one query per professor.
- [ ] **Step 3: Run** `npm test`, `npx tsc --noEmit`, `npm run lint`. Then check manually: the NSTP sub-admin's list shows NSTP facilitators marked Visiting, with NSTP-only scores, and the main admin's list is unchanged.
- [ ] **Step 4: Commit** `feat: list visiting NSTP facilitators for the coordinator`

---

### Task 9: Whole-branch verification

- [ ] **Step 1:** Run `npm test`, `npx tsc --noEmit`, `npm run lint`, `npm run build`. Expected: all pass.
- [ ] **Step 2:** Run the spec's anti-goal checks end to end in dev:
  - Wrong-facet form is impossible: the form follows the subject.
  - N/A doesn't lower averages: compare the scale score with and without an N/A submission.
  - Activating the college form leaves the NSTP forms in use.
  - The coordinator never sees regular-class data.
  - The home dean loses nothing.
- [ ] **Step 3:** Use superpowers:requesting-code-review on the branch.
