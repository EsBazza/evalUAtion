/** Which form applies: the subject's linked form, then the department override, then the level-wide form. */
export function chooseTemplateId(c: {
  subjectLinked: string | null;
  departmentOverride: string | null;
  levelGlobal: string | null;
}): string | null {
  return c.subjectLinked ?? c.departmentOverride ?? c.levelGlobal ?? null;
}
