# NSTP Facilitator Evaluation — Design

**Date:** 2026-12-05
**Status:** Draft for approval
**Source:** Stakeholder email + `(04) NSTP 2026 FACULTY EVALUATION FORM (by Students).docx`

## 1. Intent and why

The stakeholders want NSTP facilitators evaluated with their own form instead of the regular college form. NSTP has three groups:

| Group | Who takes it | Facilitators evaluated per student |
|---|---|---|
| Literacy Training Service (LTS) | 1st-year Education students | 1 |
| Citizen Discipline and Service Program (CDSP) | Mostly Criminology, plus students from other programs; ROTC students also evaluate here | 1 |
| Civic Welfare Training Service (CWTS) | Everyone else | 5, one per facet |

The five CWTS facets are Values and Virtues, Personality and Leadership Development, Social Mobilization, Drug Abuse Control and Prevention with Recreational Management, and Disaster and Emergency Preparedness with Environmental Awareness.

For every facilitator the student rates **17 items**: the **10 Overall Facilitator Evaluation items**, which are always the same, plus the **7 items of that facilitator's group or facet**. The scale is 1–5 with an **N/A** option. Two open questions follow: commendations/strengths, and suggestions.

Someone who coordinates NSTP must be able to review NSTP results for every facilitator, even though those facilitators belong to other colleges.

## 2. Goals

1. A student in an NSTP section sees, for each facilitator, the form that matches what that facilitator teaches: LTS, CDSP, or the right CWTS facet. Every form includes the 10 Overall items and the 2 open questions.
2. A CWTS student can evaluate all five facilitators in their section, each one separately.
3. Ratings can be N/A. An N/A rating is stored, is shown as N/A in exports, and is **left out of every average**.
4. Overall Facilitator results can be compared across all NSTP facilitators, whatever their group or facet.
5. An NSTP coordinator, set up as a sub-admin of an "NSTP" department, sees the NSTP evaluations of every facilitator who teaches an NSTP section, but none of their regular-class evaluations.
6. Regular evaluations work exactly as before.

## 3. Non-goals

- Nothing special for ROTC. ROTC students join a CDSP section and use the CDSP form. The app gets no ROTC subject, form or option.
- No enforcement of who may join which group (for example "LTS is only for 1st-year Education"). Section codes already control who joins a section; the school hands out the right codes.
- No shared "question block" system (option B). The 10 Overall items are copied into each NSTP form.
- Entering the real NSTP sections, facilitators and class assignments. The admins do that through the existing management pages. Creating the 7 forms themselves **is** in scope (see 6.6).
- The form's header fields (Modality, Date Accomplished, etc.) are not asked. The app already knows the section, term and date.

## 4. Anti-goals: failure even if it "works"

- A CWTS student sees the wrong facet's items for a facilitator, or the student can choose the facet themselves.
- N/A counts as a low score (1 or 0) and pulls a facilitator's average down.
- Activating an NSTP form switches off the regular college form, or the reverse.
- The NSTP coordinator can see a facilitator's regular-class ratings or comments, or the facilitator's whole-term composite score, which mixes in regular classes.
- A home-department dean loses access they have today.
- An Overall item's wording differs between forms, so the cross-facet comparison silently splits into separate groups.

## 5. Approaches considered

**A. Form linked to a subject (chosen).** NSTP is set up as 7 subjects (LTS, CDSP and the 5 CWTS facets). An admin can link a form to one or more subjects. When a student evaluates a facilitator for a subject, the app uses the subject's linked form first, then the department form, then the education-level form. Pros: sections, section codes, irregular requests, duplicate-submission receipts and per-subject reports all keep working, because each facet is its own subject. Small schema change. Con: the 10 Overall items are copied into 7 forms, so a wording change means editing 7 forms. Results still combine because analytics group by section title (see 6.5).

**B. Shared Overall block plus facet blocks.** The Overall items are stored once and combined with a facet block chosen by a tag on the facilitator's assignment. Rejected: bigger changes to the schema and the form builder, for a benefit that only matters if the Overall items change often.

**C. One NSTP form where the student picks the facet.** Rejected: students can pick the wrong facet, and the results of different facets mix in one form.

The user picked **A**.

## 6. Design

### 6.1 Data setup (admin work, no code)

- An **"NSTP" department** at level `COLLEGE`.
- **7 subjects** in that department, for example:
  - `NSTP-LTS` — Literacy Training Service
  - `NSTP-CDSP` — Citizen Discipline and Service Program
  - `NSTP-CWTS-VV` — CWTS: Values and Virtues
  - `NSTP-CWTS-PLD` — CWTS: Personality and Leadership Development
  - `NSTP-CWTS-SM` — CWTS: Social Mobilization
  - `NSTP-CWTS-DACP` — CWTS: Drug Abuse Control and Prevention with Recreational Management
  - `NSTP-CWTS-DEPEA` — CWTS: Disaster and Emergency Preparedness with Environmental Awareness

  The admins choose the exact codes and names.
- **NSTP sections** in that department, each with a section code. A CWTS section gets 5 class assignments (facilitator × facet subject); an LTS or CDSP section gets 1.
- Facilitators keep their **home department** (Education, Criminology, …). They don't need a second faculty record.
- The NSTP coordinator is a `SUB_ADMIN` whose department is NSTP.

### 6.2 Schema changes

1. `Subject.templateId String?`: an optional link to a `Template`. Several subjects can share one form. Deleting a template clears the link (`onDelete: SetNull`).
2. `Template.allowNotApplicable Boolean @default(false)`: when on, every 1–5 or 0–4 rating in the form offers N/A.
3. `Answer.notApplicable Boolean @default(false)`: an N/A answer is stored as `score = null, notApplicable = true`.

### 6.3 Which form a student gets

A new lookup, `resolveTemplate(sectionId, subjectId)`:

1. If the subject has a linked form, use it.
2. Otherwise use today's rule: the department's override form, then the level-wide form.

Today the student page loads **one form per section** (`getEvaluationTemplate(level, departmentId)`) and uses it for every teacher. Instead, it loads the form **for the selected facilitator and subject** once the student picks one. The server action takes `(sectionId, subjectId)` and checks that the subject is taught in that section.

`submitProfessorEvaluation` uses the same `resolveTemplate` on the server, so the client still can't choose a different form.

**Forms linked to a subject sit outside activation.** They are in use when linked to a subject, whatever `isActive` says. The GLOBAL/OVERRIDE activation actions refuse a form that is linked to a subject. The level and department lookups (`findActiveTemplate`, and the radar fallback in `management.ts`) ignore forms linked to any subject. This keeps an NSTP form from replacing the college form, and the reverse.

**Form editor:** the form page gets a "Used for subjects" picker. It lists subjects by department and code, and saving updates `Subject.templateId`. An activation that is blocked shows why ("This form is linked to subjects; unlink them first").

### 6.4 N/A ratings

- **Student page:** when the form allows N/A, each rating row shows an extra **N/A** choice after 5. Picking N/A counts as answered for required questions.
- **Validation** (`lib/evaluation-validation.ts`): a rating answer is valid if its score is in range, **or** if `notApplicable === true` and the form allows N/A. N/A on a form that doesn't allow it is rejected.
- **Scoring:** analytics already skip answers with `score === null` (`lib/scoring.ts`, `management.ts` cluster/section maps). The builder confirms that every aggregate (rankings, radar, section bars, exports, PDF, historical trend) skips null scores, and fixes any that don't.
- **Exports and the per-question view:** show "N/A" and, where there are per-question counts, an N/A count.
- **Form import** (`/api/templates/import`): when the document has an N/A column, set `allowNotApplicable = true`.

### 6.5 Reports

- **Radar / section chart:** today the radar's axes come from the professor's home department active form (`management.ts` ~L290–335). Instead, take the axes from the **sections (clusters) the professor was actually rated on** in the filtered evaluations, grouped by title in first-seen order. Leave out comment sections as today. For a CWTS facilitator viewed with the NSTP subject filter, this shows "Overall Facilitator Evaluation" plus their facet. For a teacher with no evaluations yet, fall back to today's behaviour.
- **Comparing Overall across facets:** every NSTP form uses the **exact same section title**, "OVERALL FACILITATOR EVALUATION", so cluster-title grouping combines them. The forms created in 6.6 do this. Admins should be told to keep it identical if they edit the forms.

### 6.6 Creating the 7 NSTP forms

A one-time script (`scripts/seed-nstp-forms.mjs`, run by hand) creates the 7 forms with the **exact wording** from the stakeholder document. We don't use the AI importer here, because it may reword items.

- Title: "NSTP Facilitator Evaluation — <Group/Facet>"; level `COLLEGE`; department NSTP; `scaleType 1_TO_5`; `allowNotApplicable = true`.
- Instructions: the "INSTRUCTIONS" and "RATING SCALE" text from the document.
- Section 1: "OVERALL FACILITATOR EVALUATION" (10 items, `SCALE_1_TO_5`).
- Section 2: the group or facet title (7 items, `SCALE_1_TO_5`).
- Section 3: "QUALITATIVE FEEDBACK" (2 `TEXT_LONG` questions).
- If the NSTP subjects exist (matched by code), the script links each form to its subject. Otherwise the admin links them in the form editor.
- Running it twice does nothing: it skips a form whose title already exists.

### 6.7 NSTP coordinator access (cross-department view)

General rule, not NSTP-specific: **a sub-admin can open a teacher from another department if that teacher has a class assignment in a section of the sub-admin's department. In that view they see only evaluations whose `Evaluation.departmentId` is their own department.** (`Evaluation.departmentId` is already the section's department.) Teachers in the sub-admin's own department stay fully visible, as today.

Changes:

- `lib/authz-rules.ts` / `lib/authz.ts`: `requireProfessorAccess` returns, besides the user, an **evaluation scope**: `none` (full access, as today) or `{ departmentId }` (cross-department view). Pure rule functions get unit tests in `tests/authz.test.ts`.
- **Faculty list / rankings** (`getFacultyRankings`): for a sub-admin, include home teachers **plus** teachers with class assignments in the sub-admin's sections. For cross-department teachers, the score shown is the **scale score from that department's evaluations only**, computed on the fly. The cached whole-term composite is not shown for them, and the row is marked "visiting".
- **Faculty profile, comments, AI summary, PDF, print, CSV export** (`management.ts` faculty dashboard, `getFacultyFeedback`, `app/actions/ai.ts`, `app/api/faculty/[professorId]/pdf`, `app/print/faculty-report`, `lib/exports.ts`): every evaluation/answer query applies the scope. Subject pickers list only that department's subjects. The AI summary in a cross-department view uses the existing **per-subject** summaries (`AiSummary.subjectId`) for that department's subjects. It never shows or regenerates the "all subjects" summary or the composite.
- `recalculateStaleScoreCaches` keeps working from home teachers only. Visiting teachers' caches belong to their home department.
- Home-department deans and the main admin keep full access, including NSTP evaluations.
- The faculty member's own page shows all their evaluations, NSTP included, as today.

## 7. Constraints

- Next.js 16 in this repo has breaking changes. Read `node_modules/next/dist/docs/` before writing route or action code (AGENTS.md).
- Prisma 7 + Neon Postgres. The schema changes are additive and need a migration that is safe on live data: new columns are nullable or have defaults.
- Student submissions stay anonymous and encrypted as today. Nothing new links a student to their answers.
- Every new server action does its own authorization (`requireUser`/`requireStaff`/`requireAdmin`), like the existing ones.

## 8. Left to the builder

- Exact UI of the N/A choice and the "Used for subjects" picker, within the existing `ui-ua` components.
- How the faculty list marks a cross-department ("visiting") row.
- Whether the student page caches loaded forms per subject.
- Test coverage beyond what's listed: validation of N/A answers (`tests/evaluation-validation.test.ts`), template resolution order, and the authz scope rules.
