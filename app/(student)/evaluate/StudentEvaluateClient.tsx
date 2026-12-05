'use client';

import { useEffect, useState, useRef } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { getDepartments, getSections, getProfessorsBySection, getEvaluationTemplateFor, submitProfessorEvaluation, getCompletedEvaluations, getSectionByCode } from '@/app/actions/student';
import { DynamicQuestionRenderer } from '@/components/form/DynamicQuestionRenderer';
import { toast } from '@/components/ui-ua/toast';
import { Button } from '@/components/ui-ua/button';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui-ua/card';
import { ClusterStepper } from '@/components/ui-ua/cluster-stepper';
import { Modal } from '@/components/ui-ua/modal';
import { motion, AnimatePresence } from 'framer-motion';
import { signOut } from 'next-auth/react';
import { Footer } from '@/components/layout/Footer';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getMyIrregularStatus, type AssignmentOption } from '@/app/actions/irregular';
import { IrregularFlow, type IrregularStatus } from '@/components/evaluate/IrregularFlow';

const EducationLevelEnum = z.enum(["JHS", "SHS", "COLLEGE", "GRADUATE"]);

const selectionSchema = z.object({
  level: EducationLevelEnum,
  departmentId: z.string().optional(),
  sectionId: z.string().min(1, "Section is required"),
}).superRefine((data, ctx) => {
  if (data.level !== 'JHS' && data.level !== 'SHS' && !data.departmentId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Department is required for this level",
      path: ["departmentId"]
    });
  }
});

type SelectionFormValues = z.infer<typeof selectionSchema>;

interface StudentEvaluateClientProps {
  studentEmail: string;
  studentName?: string;
}

// Custom Searchable Selector/Combobox Component
function SearchableSelector({ value, onChange, options, placeholder, emptyMessage, disabled }: {
  value: string;
  onChange: (val: string) => void;
  options: { id: string; name: string }[];
  placeholder: string;
  emptyMessage: string;
  disabled?: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  
  const filtered = options.filter(opt => 
    (opt.name || '').toLowerCase().includes(search.toLowerCase())
  );
  
  const selectedOption = options.find(o => o.id === value);
  
  return (
    <div className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setIsOpen(!isOpen)}
        className="w-full h-11 px-3 border border-border rounded-lg text-sm bg-card hover:bg-muted/40 text-left flex justify-between items-center font-medium disabled:opacity-50 disabled:cursor-not-allowed select-none transition-all shadow-sm focus:outline-none focus:ring-2 focus:ring-ua-gold/30 cursor-pointer"
      >
        <span className="truncate">{selectedOption ? selectedOption.name : placeholder}</span>
        <span className="text-muted-foreground text-[10px] shrink-0 ml-2">▼</span>
      </button>
      
      {isOpen && !disabled && (
        <>
          <div className="fixed inset-0 z-35" onClick={() => setIsOpen(false)} />
          <div className="absolute left-0 mt-1.5 w-full bg-card border border-border rounded-lg shadow-lg p-2.5 z-40 space-y-2">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Type to search..."
              className="w-full h-9 p-2.5 text-xs border border-border rounded-md focus:ring-2 focus:ring-ua-gold/30 focus:border-ua-navy dark:focus:border-ua-gold transition-all font-medium outline-none bg-card text-foreground"
              autoFocus
            />
            <ul className="max-h-40 overflow-y-auto divide-y divide-border text-xs">
              {filtered.length === 0 ? (
                <li className="p-3 text-muted-foreground text-center font-medium">{emptyMessage}</li>
              ) : (
                filtered.map(opt => (
                  <li key={opt.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onChange(opt.id);
                        setIsOpen(false);
                        setSearch('');
                      }}
                      className="w-full text-left p-2.5 hover:bg-muted font-medium text-foreground transition rounded-md cursor-pointer"
                    >
                      {opt.name}
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

export default function StudentEvaluateClient({ studentEmail, studentName }: StudentEvaluateClientProps) {
  let displayName = "Student";
  if (studentName) {
    const rawFirst = studentName.split(' ')[0];
    if (rawFirst) {
      displayName = rawFirst.charAt(0).toUpperCase() + rawFirst.slice(1).toLowerCase();
    }
  } else if (studentEmail) {
    const emailPrefix = studentEmail.split('@')[0];
    const firstName = emailPrefix.split('.')[0];
    if (firstName) {
      displayName = firstName.charAt(0).toUpperCase() + firstName.slice(1).toLowerCase();
    }
  }

  const [departments, setDepartments] = useState<any[]>([]);
  const [sections, setSections] = useState<any[]>([]);
  const [professors, setProfessors] = useState<any[]>([]);
  // The form looked up for one `sectionId:subjectId` key. Only used when the key matches the current selection
  // (see `template` below), so a previous facilitator's form never renders under the next one.
  // status 'idle': no section+subject picked; 'loading': lookup in flight; 'ready': form found; 'missing': lookup returned null
  const [fetchedTemplate, setFetchedTemplate] = useState<{
    key: string;
    template: any;
    status: 'idle' | 'loading' | 'ready' | 'missing';
  }>({ key: '', template: null, status: 'idle' });
  const [completedProfs, setCompletedProfs] = useState<string[]>([]);
  
  // Wizard states
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1); // 1: Selection, 2: Questionnaire, 3: Summary
  const [currentClusterIndex, setCurrentClusterIndex] = useState(0); // Tracks current cluster screen
  const [selectedProf, setSelectedProf] = useState<any | null>(null);
  const [selectedSubject, setSelectedSubject] = useState<any | null>(null);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRestored, setIsRestored] = useState(false);
  
  const [sectionCode, setSectionCode] = useState('');
  const [isVerifyingCode, setIsVerifyingCode] = useState(false);

  // Irregular students: approved classes replace the section-code flow
  const [irregular, setIrregular] = useState<IrregularStatus | null>(null);
  const [showIrregularUpload, setShowIrregularUpload] = useState(false);
  const approvedRef = useRef<AssignmentOption[] | null>(null);
  const irregularApproved = irregular?.status === 'APPROVED';
  const irregularPending = irregular?.status === 'PENDING';

  const refreshIrregular = () =>
    getMyIrregularStatus()
      .then(st => {
        approvedRef.current = st.status === 'APPROVED' ? st.assignments : null;
        setIrregular(st as IrregularStatus);
      })
      .catch(() => setIrregular(null));

  useEffect(() => {
    refreshIrregular();
  }, []);

  /** For approved irregular students, keep only the classes on their approved schedule. */
  type SectionProfessor = Awaited<ReturnType<typeof getProfessorsBySection>>[number];
  const onlyApproved = (profs: SectionProfessor[]) => {
    const approved = approvedRef.current;
    if (!approved) return profs;
    return profs
      .map(p => ({
        ...p,
        teachingAssignments: (p.teachingAssignments || []).filter(ta =>
          approved.some(a => a.professorId === p.id && a.sectionId === ta.sectionId && a.subjectId === ta.subjectId)
        ),
      }))
      .filter(p => p.teachingAssignments.length > 0);
  };

  const handleEvaluateIrregular = (a: AssignmentOption) => {
    setDepartments([{ id: a.departmentId, name: a.departmentName, level: a.level }]);
    setSections([{ id: a.sectionId, name: a.sectionName, departmentId: a.departmentId }]);
    setValue('level', a.level as SelectionFormValues['level']);
    setValue('departmentId', a.departmentId);
    setValue('sectionId', a.sectionId);
    setSelectedProf({ id: a.professorId, name: a.professorName });
    setSelectedSubject({ id: a.subjectId, name: a.subjectName, code: a.subjectCode });
    evaluationForm.reset();
    setCurrentClusterIndex(0);
    setWizardStep(2);
  };

  const prevSectionIdRef = useRef<string>('');
  const prevLevelRef = useRef<string>('');
  const prevDeptIdRef = useRef<string>('');
  const hasRestoredRef = useRef(false);

  const handleVerifyCode = async () => {
    if (!sectionCode.trim()) {
      toast.error("Please enter your section code.");
      return;
    }
    setIsVerifyingCode(true);
    try {
      const sec = await getSectionByCode(sectionCode);
      if (sec) {
        setDepartments([sec.department]);
        setSections([sec]);
        setValue('level', sec.department.level);
        setValue('departmentId', sec.department.id);
        setValue('sectionId', sec.id);
        toast.success(`Access granted: ${sec.name}`);
      } else {
        toast.error("Invalid evaluation code. Please check your credentials.");
        setValue('level', undefined as any);
        setValue('departmentId', '');
        setValue('sectionId', '');
        setDepartments([]);
        setSections([]);
      }
    } catch (e) {
      toast.error("An error occurred while verifying the code.");
    } finally {
      setIsVerifyingCode(false);
    }
  };

  const [isSigningOut, setIsSigningOut] = useState(false);

  const { control, watch, setValue, formState: { errors } } = useForm<SelectionFormValues>({
    resolver: zodResolver(selectionSchema),
    defaultValues: {
      departmentId: '',
      sectionId: '',
    }
  });

  const evaluationForm = useForm({
    mode: "onChange",
    shouldUnregister: false,
    defaultValues: {
      answers: {} as Record<string, { score?: number | 'NA'; textVal?: string; jsonVal?: any }>
    }
  });

  const selectedLevel = watch('level');
  const selectedDepartmentId = watch('departmentId');
  const selectedSectionId = watch('sectionId');
  const answers = evaluationForm.watch("answers") || {};

  const tasks = professors.flatMap(p => {
    if (!p.teachingAssignments || p.teachingAssignments.length === 0) {
      return [{ prof: p, subject: null }];
    }
    return p.teachingAssignments.map((ta: any) => ({
      prof: p,
      subject: ta.subject
    }));
  });

  const allTasksCompleted = !!selectedSectionId && tasks.length > 0 && tasks.every(t => {
    const taskKey = t.subject ? `${t.prof.id}-${t.subject.id}` : t.prof.id;
    return completedProfs.includes(taskKey);
  });

  const handleEvaluateAnotherSection = () => {
    setSectionCode('');
    setValue('level', undefined as any);
    setValue('departmentId', '');
    setValue('sectionId', '');
    setDepartments([]);
    setSections([]);
    setProfessors([]);
    setCompletedProfs([]);
    clearFormProgress();
    toast.info("Validation cleared. Please enter another section code.");
  };

  const handleSignOut = () => {
    setIsSigningOut(true);
    localStorage.removeItem('ua_evaluation_progress');
    signOut({ callbackUrl: '/' });
  };

  // Restore progress from localStorage on mount
  useEffect(() => {
    const saved = localStorage.getItem('ua_evaluation_progress');
    if (saved) {
      try {
        const data = JSON.parse(saved);
        if (data.sectionCode) {
          setSectionCode(data.sectionCode);
          getSectionByCode(data.sectionCode).then(sec => {
            if (sec) {
              setDepartments([sec.department]);
              setSections([sec]);
            }
          });
        }
        if (data.level) setValue('level', data.level);
        if (data.departmentId) setValue('departmentId', data.departmentId);
        if (data.sectionId) setValue('sectionId', data.sectionId);
        if (data.selectedProf) setSelectedProf(data.selectedProf);
        if (data.selectedSubject) setSelectedSubject(data.selectedSubject);
        if (data.wizardStep) setWizardStep(data.wizardStep);
        if (data.currentClusterIndex !== undefined) setCurrentClusterIndex(data.currentClusterIndex);
        if (data.answers) {
          evaluationForm.reset({ answers: data.answers });
        }
      } catch (e) {
        console.error("Failed to restore saved progress:", e);
      }
    }
    setIsRestored(true);
  }, [setValue, evaluationForm]);

  // Save progress to localStorage whenever relevant state changes
  useEffect(() => {
    if (!isRestored || isSigningOut) return;

    const stateToSave = {
      sectionCode,
      level: selectedLevel,
      departmentId: selectedDepartmentId,
      sectionId: selectedSectionId,
      selectedProf,
      selectedSubject,
      wizardStep,
      currentClusterIndex,
      answers
    };

    localStorage.setItem('ua_evaluation_progress', JSON.stringify(stateToSave));
  }, [
    sectionCode,
    selectedLevel,
    selectedDepartmentId,
    selectedSectionId,
    selectedProf,
    selectedSubject,
    wizardStep,
    currentClusterIndex,
    answers,
    isRestored,
    isSigningOut
  ]);

  // Safeguard: If we finished restoring but don't have a selected professor/subject for step 2+, fall back to step 1.
  // A missing form is shown in step 2 instead, and a form still loading shows the loading screen.
  useEffect(() => {
    if (isRestored && wizardStep > 1 && (!selectedProf || !selectedSubject)) {
      setWizardStep(1);
      setSelectedProf(null);
      setSelectedSubject(null);
    }
  }, [isRestored, wizardStep, selectedProf, selectedSubject]);

  const clearFormProgress = () => {
    const saved = localStorage.getItem('ua_evaluation_progress');
    if (saved) {
      try {
        const data = JSON.parse(saved);
        const updated = {
          sectionCode: data.sectionCode,
          level: data.level,
          departmentId: data.departmentId,
          sectionId: data.sectionId,
          selectedProf: null,
          selectedSubject: null,
          wizardStep: 1,
          currentClusterIndex: 0,
          answers: {}
        };
        localStorage.setItem('ua_evaluation_progress', JSON.stringify(updated));
      } catch (e) {
        localStorage.removeItem('ua_evaluation_progress');
      }
    }
  };

  useEffect(() => {
    if (selectedLevel) {
      if (selectedLevel === 'JHS' || selectedLevel === 'SHS') {
        getDepartments(selectedLevel as any).then((deps) => {
          if (deps.length > 0) {
            getSections(deps[0].id).then(setSections);
          }
        });
      } else {
        getDepartments(selectedLevel as any).then(setDepartments);
      }
    }
  }, [selectedLevel]);

  useEffect(() => {
    if (selectedDepartmentId) {
      getSections(selectedDepartmentId).then(setSections);
    }
  }, [selectedDepartmentId]);

  useEffect(() => {
    if (!isRestored) return;

    if (selectedSectionId) {
      const isInitialRun = !hasRestoredRef.current;
      const didChange = 
        selectedSectionId !== prevSectionIdRef.current || 
        selectedLevel !== prevLevelRef.current || 
        selectedDepartmentId !== prevDeptIdRef.current;

      if (!isInitialRun && didChange) {
        setProfessors([]);
        setCompletedProfs([]);
      }

      hasRestoredRef.current = true;
      prevSectionIdRef.current = selectedSectionId;
      prevLevelRef.current = selectedLevel || '';
      prevDeptIdRef.current = selectedDepartmentId || '';

      getProfessorsBySection(selectedSectionId).then(ps => setProfessors(onlyApproved(ps)));
      getCompletedEvaluations(selectedSectionId).then(setCompletedProfs);
    } else {
      setProfessors([]);
      setCompletedProfs([]);
      prevSectionIdRef.current = '';
      prevLevelRef.current = '';
      prevDeptIdRef.current = '';
    }
  }, [selectedSectionId, selectedLevel, selectedDepartmentId, studentEmail, isRestored]);

  // Each facilitator+subject can have its own form: resolve it whenever the section or subject changes.
  // This also replaces any template from older saved progress, so a stored copy is never used as-is.
  const selectedSubjectId: string | undefined = selectedSubject?.id;
  const templateKey = selectedSectionId && selectedSubjectId ? `${selectedSectionId}:${selectedSubjectId}` : '';
  useEffect(() => {
    if (!isRestored) return;
    if (!selectedSectionId || !selectedSubjectId) {
      setFetchedTemplate({ key: '', template: null, status: 'idle' });
      return;
    }
    const key = `${selectedSectionId}:${selectedSubjectId}`;
    let cancelled = false;
    setFetchedTemplate({ key, template: null, status: 'loading' });
    getEvaluationTemplateFor(selectedSectionId, selectedSubjectId)
      .then(t => {
        if (cancelled) return;
        // A form with no sections or no questions cannot be answered: treat it like no form at all
        const usable = t && t.clusters.length > 0 && t.clusters.some(c => c.criteria.length > 0) ? t : null;
        setFetchedTemplate({ key, template: usable, status: usable ? 'ready' : 'missing' });
        // Saved progress may point past the end of a form that has since changed
        if (usable) setCurrentClusterIndex(i => (i < usable.clusters.length ? i : 0));
      })
      .catch(() => {
        if (cancelled) return;
        setFetchedTemplate({ key, template: null, status: 'missing' });
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSectionId, selectedSubjectId, isRestored]);

  // Usable only when fetched for the current section+subject; otherwise the new form is still loading
  const templateIsCurrent = !!templateKey && fetchedTemplate.key === templateKey;
  const template = templateIsCurrent ? fetchedTemplate.template : null;
  const templateStatus = !templateKey ? 'idle' : templateIsCurrent ? fetchedTemplate.status : 'loading';

  const isClusterAnswered = (cluster: any) => {
    if (!cluster) return true;
    return cluster.criteria.every((crit: any) => {
      if (!crit.isMandatory) return true;
      const ans = answers[crit.id];
      if (!ans) return false;
      if (crit.type === 'SCALE_1_TO_5' || crit.type === 'SCALE_0_TO_4') {
        return typeof ans.score === 'number' || (!!template?.allowNotApplicable && ans.score === 'NA');
      }
      if (crit.type === 'TEXT_LONG' || crit.type === 'RADIO_EXPECTATION') {
        return typeof ans.textVal === 'string' && ans.textVal.trim() !== "";
      }
      if (crit.type === 'CHECKBOX_AREAS') {
        return Array.isArray(ans.jsonVal) && ans.jsonVal.length > 0;
      }
      return false;
    });
  };

  const handleFinalSubmit = async () => {
    if (!selectedProf || !template) return;
    setIsSubmitting(true);
    
    // Only send answers to this form's questions (fields from another form may linger in the form state)
    const formCriterionIds = new Set<string>(
      template.clusters.flatMap((c: { criteria: { id: string }[] }) => c.criteria.map(crit => crit.id))
    );
    const formattedAnswers = Object.entries(answers).filter(([critId]) => formCriterionIds.has(critId)).map(([critId, val]: any) =>
      val.score === 'NA'
        ? { criterionId: critId, notApplicable: true }
        : {
            criterionId: critId,
            score: typeof val.score === 'number' ? val.score : undefined,
            textVal: val.textVal || undefined,
            jsonVal: val.jsonVal || undefined,
          }
    );

    try {
      // The server identifies the student from their session and picks the form itself
      const targetSubjectId = selectedSubject ? selectedSubject.id : "";
      const res = await submitProfessorEvaluation({
        sectionId: selectedSectionId,
        professorId: selectedProf.id,
        subjectId: targetSubjectId,
        answers: formattedAnswers,
      });

      if (res && 'success' in res && !res.success) {
        toast.error(res.error || "Failed to submit evaluation.");
        setIsSubmitting(false);
        return;
      }

      const completedKey = selectedSubject ? `${selectedProf.id}-${selectedSubject.id}` : selectedProf.id;
      const updatedCompleted = [...completedProfs, completedKey];
      setCompletedProfs(updatedCompleted);
      toast.success(`Evaluation for ${selectedProf.name} submitted successfully!`);
      if (irregularApproved) refreshIrregular();
      
      clearFormProgress();
      evaluationForm.reset();
      
      // Calculate pending tasks representing professor-subject combinations
      const tasks = professors.flatMap(p => {
        if (!p.teachingAssignments || p.teachingAssignments.length === 0) {
          return [{ prof: p, subject: null }];
        }
        return p.teachingAssignments.map((ta: any) => ({
          prof: p,
          subject: ta.subject
        }));
      });

      const nextPendingTask = tasks.find(t => 
        t.subject 
          ? !updatedCompleted.includes(`${t.prof.id}-${t.subject.id}`)
          : !updatedCompleted.includes(t.prof.id)
      );

      if (nextPendingTask) {
        setSelectedProf(nextPendingTask.prof);
        setSelectedSubject(nextPendingTask.subject);
        setWizardStep(2);
      } else {
        setSelectedProf(null);
        setSelectedSubject(null);
        setWizardStep(1);
      }
      setCurrentClusterIndex(0);
      setShowConfirmModal(false);
    } catch (err: any) {
      toast.error(err.message || "Failed to submit evaluation.");
    } finally {
      setIsSubmitting(false);
    }
  };


  // 'idle' also counts as loading: right after restore the per-subject lookup has not started yet
  const showLoading = wizardStep > 1 && (!selectedProf || (templateStatus !== 'ready' && templateStatus !== 'missing'));

  if (showLoading) {
    return (
      <div className="min-h-screen bg-background flex flex-col font-sans">
        <header className="sticky top-0 z-40 w-full bg-ua-navy text-ua-warm-white border-b border-border/20 shadow-md">
          <div className="max-w-5xl mx-auto flex items-center justify-between px-4 sm:px-6 py-4">
            <div className="flex items-center gap-3">
              <img src="/ua-logo.png" alt="UA Logo" className="w-10 h-10 object-contain rounded-full" />
              <div>
                <h1 className="text-[10px] font-semibold tracking-wider text-ua-gold leading-none mb-1">UNIVERSITY OF THE</h1>
                <h2 className="text-base font-bold tracking-wide uppercase leading-tight">Assumption</h2>
              </div>
            </div>
          </div>
        </header>
        <main className="flex-grow flex flex-col items-center justify-center space-y-4">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-ua-gold"></div>
          <p className="text-sm font-medium text-muted-foreground animate-pulse">Loading evaluation form...</p>
        </main>
        <Footer />
      </div>
    );
  }

  const allCompleted = professors.length > 0 && professors.every(p => completedProfs.includes(p.id));

  // RENDER COMPLETION SCREEN (Post-Submit signature flame motif)
  if (allCompleted) {
    return (
      <div className="min-h-screen bg-background flex flex-col font-sans">
        <header className="w-full bg-ua-navy text-ua-warm-white border-b border-border/20 py-4 px-6 flex items-center justify-between shadow-sm">
          <div className="flex items-center gap-3">
            <img src="/ua-logo.png" alt="UA Logo" className="w-10 h-10 object-contain rounded-full" />
            <div>
              <h2 className="text-sm font-bold uppercase tracking-wider text-ua-gold">University of the Assumption</h2>
            </div>
          </div>
          <Button
            uaVariant="destructive"
            onClick={handleSignOut}
            className="h-9 px-4 text-xs"
          >
            Sign Out
          </Button>
        </header>

        <main className="flex-grow flex flex-col items-center justify-center max-w-md mx-auto px-4 py-16 text-center space-y-6">
          <div className="relative">
            <div className="absolute inset-0 bg-ua-gold/10 rounded-full blur-xl scale-125" />
            <div className="w-20 h-20 bg-ua-navy border border-ua-gold rounded-full flex items-center justify-center shadow-lg relative z-10">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                className="size-10 text-ua-gold"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M15.362 5.214A8.252 8.252 0 0 1 12 21 8.25 8.25 0 0 1 6.038 7.047 8.287 8.287 0 0 0 9 9.601a8.983 8.983 0 0 1 3.361-6.867 8.21 8.21 0 0 0 3 2.48Z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 18a3.75 3.75 0 0 0 .495-7.467 5.99 5.99 0 0 0-1.925 3.546 5.974 5.974 0 0 1-2.133-1A3.75 3.75 0 0 0 12 18Z"
                />
              </svg>
            </div>
          </div>

          <div className="space-y-2">
            <span className="text-[10px] tracking-wider uppercase font-semibold text-ua-gold bg-ua-navy px-3 py-1 rounded">
              Scientia · Virtus · Communitas
            </span>
            <h1 className="font-serif text-2xl font-bold text-ua-navy dark:text-ua-gold pt-2">
              Evaluations Completed
            </h1>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Thank you, <span className="font-semibold text-foreground">{displayName}</span>. Your evaluations for this section have been securely and anonymously submitted. Your feedback helps UA maintain its commitment to educational excellence.
            </p>
          </div>

          <div className="w-full pt-4 flex flex-col gap-2">
            <Button
              uaVariant="primary"
              onClick={() => {
                localStorage.removeItem('ua_evaluation_progress');
                setSectionCode('');
                setValue('sectionId', '');
                setValue('departmentId', '');
                setProfessors([]);
                setCompletedProfs([]);
              }}
              className="w-full"
            >
              Evaluate Another Section
            </Button>
            <Button
              uaVariant="destructive"
              onClick={handleSignOut}
              className="w-full h-9 text-xs"
            >
              Sign Out
            </Button>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background flex flex-col font-sans">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-40 w-full bg-ua-navy text-ua-warm-white border-b border-border/20 shadow-md">
        <div className="max-w-5xl mx-auto flex items-center justify-between px-4 sm:px-6 py-4">
          <div className="flex items-center gap-3">
            <img src="/ua-logo.png" alt="UA Logo" className="w-10 h-10 object-contain rounded-full" />
            <div>
              <h1 className="text-[10px] font-semibold tracking-wider text-ua-gold leading-none mb-1">UNIVERSITY OF THE</h1>
              <h2 className="text-base font-bold tracking-wide uppercase leading-tight">Assumption</h2>
            </div>
          </div>
          <Button
            uaVariant="destructive"
            onClick={handleSignOut}
            className="h-9 px-4 text-xs"
          >
            Sign Out
          </Button>
        </div>
      </header>

      {/* Main Container */}
      <main className={cn(
        "flex-grow max-w-5xl w-full mx-auto p-4 sm:p-6 md:p-8 space-y-8",
        wizardStep === 2 && "max-w-xl p-0" // Narrower container for stepper
      )}>
        
        {/* Welcome & Profile State Card - hide when in stepper mode to prevent distraction */}
        {wizardStep !== 2 && (
          <Card className="border border-border/80">
            <CardContent className="p-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
              <div className="space-y-1">
                <h2 className="text-lg sm:text-xl font-bold text-foreground tracking-tight">Welcome, {displayName}!</h2>
                <p className="text-xs text-muted-foreground font-medium">Your anonymous feedback contributes directly to academic quality improvement.</p>
              </div>
              <div className="flex flex-wrap gap-2 w-full sm:w-auto">
                <div className="px-3 py-1.5 rounded-lg bg-muted/40 border border-border text-[10px] font-medium text-muted-foreground truncate max-w-xs shadow-inner">
                  User: <span className="font-semibold text-foreground">{studentEmail}</span>
                </div>
                {selectedLevel && (
                  <span className="px-3 py-1.5 rounded-lg bg-ua-gold/10 border border-ua-gold/30 text-[10px] font-bold text-ua-gold-dark dark:text-ua-gold uppercase tracking-wider">
                    {selectedLevel}
                  </span>
                )}
                {selectedSectionId && sections.find(s => s.id === selectedSectionId) && (
                  <span className="px-3 py-1.5 rounded-lg bg-ua-navy text-ua-warm-white border border-ua-navy text-[10px] font-bold uppercase tracking-wider shadow-sm">
                    Sec: {sections.find(s => s.id === selectedSectionId)?.name}
                  </span>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Wizard Steps indicator - hide when in stepper mode to prevent distraction */}
        {wizardStep !== 2 && !allTasksCompleted && (
          <div className="flex items-center justify-between max-w-md mx-auto bg-card p-3 rounded-lg border border-border/80 shadow-sm">
            {[
              { step: 1, label: 'Parameters' },
              { step: 2, label: 'Evaluate' },
              { step: 3, label: 'Review' }
            ].map((item) => (
              <div key={item.step} className="flex items-center gap-2">
                <span className={`w-7 h-7 rounded-full flex items-center justify-center font-bold text-xs transition-all ${
                  wizardStep === item.step 
                    ? 'bg-ua-navy text-ua-warm-white shadow-md shadow-ua-navy/20 ring-2 ring-ua-gold' 
                    : wizardStep > item.step 
                    ? 'bg-emerald-500 text-white'
                    : 'bg-muted text-muted-foreground'
                }`}>
                  {wizardStep > item.step ? '✓' : item.step}
                </span>
                <span className={`text-[10px] font-bold tracking-wide uppercase ${
                  wizardStep === item.step ? 'text-ua-navy dark:text-ua-gold' : 'text-muted-foreground'
                }`}>{item.label}</span>
              </div>
            ))}
          </div>
        )}

        <AnimatePresence mode="wait">
          {/* STEP 1: Select parameters and choose professor */}
          {wizardStep === 1 && (
            <motion.div 
              key={allTasksCompleted ? "success-screen" : "step-1"}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-6"
            >
              {irregular && (irregularApproved || irregularPending || showIrregularUpload) ? (
                <IrregularFlow
                  status={irregular}
                  showUpload={showIrregularUpload}
                  onShowUpload={() => setShowIrregularUpload(true)}
                  onCancelUpload={() => setShowIrregularUpload(false)}
                  onSubmitted={() => {
                    setShowIrregularUpload(false);
                    refreshIrregular();
                  }}
                  onEvaluate={handleEvaluateIrregular}
                />
              ) : allTasksCompleted ? (
                <Card className="border border-border/80 bg-card overflow-hidden shadow-xl max-w-2xl mx-auto relative">
                  {/* Decorative university branding gradient bar */}
                  <div className="h-2 bg-gradient-to-r from-ua-navy via-ua-gold to-ua-navy" />
                  
                  <CardContent className="p-8 text-center flex flex-col items-center justify-center space-y-6">
                    {/* Symbolic University Branding */}
                    <div className="relative group">
                      <div className="absolute -inset-0.5 bg-gradient-to-r from-ua-navy to-ua-gold rounded-full blur opacity-30 group-hover:opacity-60 transition duration-1000" />
                      <div className="relative bg-card p-4 rounded-full border border-border shadow-md">
                        <img 
                          src="/ua-logo.png" 
                          alt="UA Logo" 
                          className="size-16 object-contain rounded-full" 
                        />
                      </div>
                    </div>

                    <div className="space-y-2">
                      <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-widest bg-emerald-50/50 dark:bg-emerald-950/30 border border-emerald-100 dark:border-emerald-900 px-3 py-1 rounded-full">
                        ✓ Section Completed
                      </span>
                      <h2 className="text-2xl sm:text-3xl font-serif font-bold text-foreground mt-2 tracking-tight">
                        Evaluation Submitted Successfully
                      </h2>
                      <p className="text-xs font-mono text-muted-foreground bg-muted/40 border border-border/60 px-2.5 py-1 rounded inline-block">
                        Section: {sections[0]?.name || "Verified Section"}
                      </p>
                    </div>

                    {/* Personalized acknowledgement message */}
                    <div className="max-w-md mx-auto space-y-4">
                      <p className="text-sm text-foreground/85 leading-relaxed font-medium">
                        Thank you, <span className="text-ua-navy dark:text-ua-gold font-bold">{displayName || "Student"}</span>, for your valuable contribution to our institutional quality assurance.
                      </p>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Your feedback has been securely and anonymously committed to the university database. Your honest assessment plays a critical role in continuous instructional improvement.
                      </p>
                    </div>

                    {/* High-contrast exit pathways CTAs */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 w-full pt-4 border-t border-border/40">
                      <Button
                        type="button"
                        uaVariant="primary"
                        onClick={handleEvaluateAnotherSection}
                        className="h-11 text-xs font-bold uppercase tracking-wider shadow-lg shadow-ua-navy/10 hover:shadow-xl transition-all animate-fade-in"
                      >
                        Evaluate Another Section
                      </Button>
                      <Button
                        type="button"
                        uaVariant="outline"
                        onClick={handleSignOut}
                        className="h-11 text-xs font-bold uppercase tracking-wider border-red-200 dark:border-red-950 hover:bg-red-50 dark:hover:bg-red-950/20 text-red-600 dark:text-red-400 transition-all"
                      >
                        Sign Out
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ) : (
                <>
                  <Card className="border border-border/80 bg-card">
                    <CardHeader className="border-b border-border/40 pb-4">
                      <CardTitle className="text-sm font-bold uppercase tracking-wider text-ua-navy dark:text-ua-gold">
                        Course Parameters
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="p-6 space-y-6">
                      {/* Alphanumeric Code Input */}
                      <div className="space-y-3">
                        <div>
                          <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Section Access Code</label>
                          <div className="flex gap-3">
                            <input
                              type="text"
                              value={sectionCode}
                              onChange={(e) => setSectionCode(e.target.value)}
                              placeholder="Enter system-generated 8-character code (e.g. A1B2C3D4)"
                              className="flex-grow h-11 px-4 border border-border rounded-lg text-sm bg-card font-semibold uppercase tracking-wider text-foreground focus:ring-2 focus:ring-ua-gold/30 outline-none"
                            />
                            <Button 
                              type="button"
                              onClick={handleVerifyCode}
                              disabled={isVerifyingCode}
                              uaVariant="primary"
                              className="h-11 px-6 text-xs font-bold uppercase tracking-wider"
                            >
                              {isVerifyingCode ? "Verifying..." : "Verify Code"}
                            </Button>
                          </div>
                          <p className="text-[10px] text-muted-foreground mt-2 font-medium">Input the code provided by the administrator to load your course details.</p>
                        </div>
                      </div>

                      {/* Verified Course parameters layout */}
                      {selectedSectionId && (
                        <div className="p-5 border border-border/80 rounded-lg bg-muted/10 space-y-4 animate-fade-in">
                          <h3 className="text-xs font-bold text-ua-navy dark:text-ua-gold uppercase tracking-wider border-b border-border/50 pb-2">Verified Course Parameters</h3>
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div className="space-y-1">
                              <span className="block text-[10px] font-bold text-muted-foreground uppercase tracking-widest">Education Level</span>
                              <span className="block text-sm font-bold text-foreground bg-card border border-border/60 px-3 py-1.5 rounded-lg shadow-sm">{selectedLevel}</span>
                            </div>
                            <div className="space-y-1">
                              <span className="block text-[10px] font-bold text-muted-foreground uppercase tracking-widest">Department</span>
                              <span className="block text-sm font-bold text-foreground bg-card border border-border/60 px-3 py-1.5 rounded-lg shadow-sm truncate">{departments.find(d => d.id === selectedDepartmentId)?.name || "N/A (School Core)"}</span>
                            </div>
                            <div className="space-y-1">
                              <span className="block text-[10px] font-bold text-muted-foreground uppercase tracking-widest">Year & Section</span>
                              <span className="block text-sm font-bold text-foreground bg-card border border-border/60 px-3 py-1.5 rounded-lg shadow-sm">{sections.find(s => s.id === selectedSectionId)?.name || "Assigned Section"}</span>
                            </div>
                          </div>
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Irregular students: link to upload a schedule, or the rejected notice */}
                  {irregular && !selectedSectionId && (
                    <IrregularFlow
                      status={irregular}
                      showUpload={false}
                      onShowUpload={() => setShowIrregularUpload(true)}
                      onCancelUpload={() => setShowIrregularUpload(false)}
                      onSubmitted={refreshIrregular}
                      onEvaluate={handleEvaluateIrregular}
                    />
                  )}

                  {/* Professor Selection Cards */}
                  {selectedSectionId && (
                    <div className="space-y-6">
                      <Card className="border border-border/80 bg-card">
                        <CardHeader className="border-b border-border/40 pb-4">
                          <CardTitle className="text-sm font-bold uppercase tracking-wider text-ua-navy dark:text-ua-gold">
                            Your Instructors
                          </CardTitle>
                          <CardDescription>
                            The list of instructors assigned to your section.
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="p-6">
                          {professors.length === 0 ? (
                            <div className="p-8 text-center bg-muted/20 border border-dashed rounded-lg font-medium text-muted-foreground">No instructors assigned to this section.</div>
                          ) : (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                              {(() => {
                                const tasks = professors.flatMap(p => {
                                  if (!p.teachingAssignments || p.teachingAssignments.length === 0) {
                                    return [{ prof: p, subject: null }];
                                  }
                                  return p.teachingAssignments.map((ta: any) => ({
                                    prof: p,
                                    subject: ta.subject
                                  }));
                                });

                                return tasks.map((task, idx) => {
                                  const taskKey = task.subject ? `${task.prof.id}-${task.subject.id}` : task.prof.id;
                                  const isCompleted = completedProfs.includes(taskKey);

                                  return (
                                    <div
                                      key={`${taskKey}-${idx}`}
                                      onClick={() => {
                                        if (isCompleted) {
                                          toast.info(`You have already completed the evaluation for ${task.prof.name} ${task.subject ? `(${task.subject.code})` : ''}.`);
                                          return;
                                        }
                                        setSelectedProf(task.prof);
                                        setSelectedSubject(task.subject);
                                        evaluationForm.reset();
                                        setWizardStep(2);
                                        setCurrentClusterIndex(0);
                                      }}
                                      className={cn(
                                        "p-5 border rounded-lg text-left transition-all duration-200",
                                        isCompleted 
                                          ? 'border-emerald-100 bg-emerald-50/10 dark:border-emerald-950 dark:bg-emerald-950/10 opacity-80 cursor-not-allowed' 
                                          : 'border-border bg-card cursor-pointer hover:border-ua-navy dark:hover:border-ua-gold shadow-sm hover:shadow'
                                      )}
                                    >
                                      <div className="flex justify-between items-start gap-4">
                                        <div>
                                          <span className="font-bold text-sm text-foreground block">{task.prof.name}</span>
                                          <span className="text-[10px] text-muted-foreground mt-1 block font-medium">{task.prof.email}</span>
                                          {task.subject && (
                                            <div className="mt-2">
                                              <span className="text-[9px] bg-ua-navy/5 dark:bg-ua-gold/10 border border-ua-navy/15 dark:border-ua-gold/20 text-ua-navy dark:text-ua-gold px-2.5 py-0.5 rounded font-mono font-semibold">
                                                📚 {task.subject.name} ({task.subject.code})
                                              </span>
                                            </div>
                                          )}
                                        </div>
                                        {isCompleted ? (
                                          <span className="text-[9px] px-2.5 py-1 bg-emerald-50 border border-emerald-100 text-emerald-700 dark:bg-emerald-950/20 dark:text-emerald-400 rounded-full font-bold uppercase tracking-wider flex items-center gap-1 shrink-0">
                                            ✓ Done
                                          </span>
                                        ) : (
                                          <span className="text-[9px] px-2.5 py-1 bg-ua-navy/5 border border-ua-navy/10 text-ua-navy dark:bg-ua-gold/10 dark:border-ua-gold/20 dark:text-ua-gold rounded-full font-bold uppercase tracking-wider shrink-0">
                                            Pending
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  );
                                });
                              })()}
                            </div>
                          )}
                        </CardContent>
                      </Card>

                      {professors.length > 0 && (
                        <div className="flex justify-end pt-2">
                          <Button
                            type="button"
                            uaVariant="primary"
                            onClick={() => {
                              const tasks = professors.flatMap(p => {
                                if (!p.teachingAssignments || p.teachingAssignments.length === 0) {
                                  return [{ prof: p, subject: null }];
                                }
                                return p.teachingAssignments.map((ta: any) => ({
                                  prof: p,
                                  subject: ta.subject
                                }));
                              });

                              const nextPendingTask = tasks.find(t => {
                                const taskKey = t.subject ? `${t.prof.id}-${t.subject.id}` : t.prof.id;
                                return !completedProfs.includes(taskKey);
                              });

                              if (nextPendingTask) {
                                setSelectedProf(nextPendingTask.prof);
                                setSelectedSubject(nextPendingTask.subject);
                                evaluationForm.reset();
                                setWizardStep(2);
                                setCurrentClusterIndex(0);
                              } else {
                                toast.error("All instructors in this section have already been evaluated!");
                              }
                            }}
                            className="flex items-center gap-1.5"
                          >
                            Start Evaluation
                            <ChevronRight className="size-4" />
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </motion.div>
          )}

          {/* STEP 2/3: No form for this facilitator's subject */}
          {wizardStep > 1 && selectedProf && templateStatus === 'missing' && (
            <motion.div
              key="step-no-form"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="p-4 sm:p-0 space-y-4"
            >
              <div className="p-8 text-center bg-ua-gold/5 border border-ua-gold/25 rounded-lg text-ua-gold-dark dark:text-ua-gold font-medium">
                <p>No active evaluation form registered for {selectedProf.name}{selectedSubject ? ` (${selectedSubject.code})` : ''}.</p>
              </div>
              <div className="flex justify-start">
                <Button
                  type="button"
                  uaVariant="outline"
                  onClick={() => {
                    evaluationForm.reset();
                    setSelectedProf(null);
                    setSelectedSubject(null);
                    setCurrentClusterIndex(0);
                    setWizardStep(1);
                  }}
                >
                  ← Back to Instructors
                </Button>
              </div>
            </motion.div>
          )}

          {/* STEP 2: Fill Questionnaire (Now paginated ONE CLUSTER per screen via Stepper) */}
          {wizardStep === 2 && selectedProf && template && (
            <motion.div 
              key={`step-2-${selectedProf.id}`}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
            >
              {/* Introductory Letter — always visible throughout all cluster screens */}
              <Card className="border border-ua-navy/20 dark:border-ua-gold/20 bg-ua-navy/5 dark:bg-ua-gold/5 mb-5">
                <CardContent className="p-5 space-y-2 relative overflow-hidden">
                  <h4 className="text-sm font-bold text-ua-navy dark:text-ua-gold">
                    Dear Student,
                  </h4>
                  <p className="text-xs sm:text-sm text-foreground/80 leading-relaxed">
                    Please accomplish this instrument with all sincerity and honesty. Your objective assessment is counted for the further improvement of instruction. Rest assured that your responses will be held strictly confidential and will not in any manner affect your grade in the subject. The summary of the results of this evaluation will only be made available to the instructor being evaluated in the next semester.
                  </p>
                  <div className="flex justify-between items-center pt-2 border-t border-border/40 text-[10px] font-semibold text-muted-foreground">
                    <span>Thank You.</span>
                    <span className="text-[9px] uppercase tracking-wider text-muted-foreground/50">
                      Anonymous &amp; Confidential
                    </span>
                  </div>
                </CardContent>
              </Card>

              <ClusterStepper
                clusters={template.clusters}
                currentIndex={currentClusterIndex}
                isSubmitting={isSubmitting}
                disableNext={!isClusterAnswered(template.clusters[currentClusterIndex])}
                onBack={() => {
                  if (currentClusterIndex > 0) {
                    setCurrentClusterIndex(prev => prev - 1);
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  } else {
                    evaluationForm.reset();
                    setSelectedProf(null);
                    setSelectedSubject(null);
                    setWizardStep(1);
                  }
                }}
                onNext={async () => {
                  const currentCluster = template.clusters[currentClusterIndex];
                  const fieldsToValidate = currentCluster.criteria.map((crit: any) => {
                    if (crit.type === 'SCALE_1_TO_5' || crit.type === 'SCALE_0_TO_4') {
                      return `answers.${crit.id}.score`;
                    }
                    if (crit.type === 'TEXT_LONG' || crit.type === 'RADIO_EXPECTATION') {
                      return `answers.${crit.id}.textVal`;
                    }
                    return `answers.${crit.id}.jsonVal`;
                  });
                  // @ts-ignore
                  const isValid = await evaluationForm.trigger(fieldsToValidate);
                  if (isValid) {
                    if (currentClusterIndex < template.clusters.length - 1) {
                      setCurrentClusterIndex(prev => prev + 1);
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    } else {
                      setWizardStep(3);
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }
                  } else {
                    toast.error("Please answer all required questions on this screen.");
                  }
                }}
              >

                {/* Template Instructions & Legend on first screen only */}
                {currentClusterIndex === 0 && (
                  <div className="space-y-4 mb-6">
                    {template.instructions && (
                      <Card className="border border-border/80 bg-card">
                        <CardContent className="p-6 space-y-2">
                          <h4 className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider">Evaluation Instructions</h4>
                          <p className="text-xs sm:text-sm text-foreground leading-relaxed">
                            {template.instructions}
                          </p>
                        </CardContent>
                      </Card>
                    )}
                    <RatingScaleLegend level={template.level} scaleType={template.scaleType} allowNotApplicable={!!template.allowNotApplicable} />
                  </div>
                )}

                {/* Active Cluster questions */}
                <div className="space-y-6">
                  <div className="border-b border-border/50 pb-2 mb-4">
                    <div className="flex flex-col gap-1 pb-3 mb-3 border-b border-border/30">
                      <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest">Evaluating Faculty</span>
                      <h2 className="text-xl sm:text-2xl font-serif font-bold text-foreground">{selectedProf.name}</h2>
                      {selectedSubject ? (
                        <div className="flex flex-wrap gap-1.5 mt-1">
                          <span className="text-[10px] sm:text-xs bg-ua-navy/5 dark:bg-ua-gold/10 border border-ua-navy/15 dark:border-ua-gold/20 text-ua-navy dark:text-ua-gold px-2.5 py-0.5 rounded font-medium">
                            📚 {selectedSubject.name} ({selectedSubject.code})
                          </span>
                        </div>
                      ) : selectedProf.teachingAssignments && selectedProf.teachingAssignments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mt-1">
                          {selectedProf.teachingAssignments.map((ta: any) => (
                            <span key={ta.id} className="text-[10px] sm:text-xs bg-ua-navy/5 dark:bg-ua-gold/10 border border-ua-navy/15 dark:border-ua-gold/20 text-ua-navy dark:text-ua-gold px-2.5 py-0.5 rounded font-medium">
                              📚 {ta.subject.name} ({ta.subject.code})
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <h3 className="font-serif text-xl font-bold text-ua-navy dark:text-ua-gold uppercase tracking-wide">
                      {template.clusters[currentClusterIndex].title}
                    </h3>
                  </div>
                  
                  <div className="space-y-6">
                    {template.clusters[currentClusterIndex].criteria.map((criterion: any) => (
                      <DynamicQuestionRenderer 
                        key={criterion.id} 
                        question={criterion} 
                        control={evaluationForm.control} 
                        allowNotApplicable={!!template.allowNotApplicable}
                      />
                    ))}
                  </div>
                </div>
              </ClusterStepper>
            </motion.div>
          )}

          {/* STEP 3: Review Answers Summary */}
          {wizardStep === 3 && selectedProf && template && (
            <motion.div 
              key="step-3"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-6"
            >
              <Card className="border border-border/80 bg-card">
                <CardHeader className="border-b border-border/40 pb-4 flex flex-row justify-between items-center">
                  <div>
                    <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest block mb-0.5">STEP 3: SUMMARY REVIEW</span>
                    <CardTitle className="text-lg font-bold">Reviewing: {selectedProf.name}</CardTitle>
                    {selectedSubject ? (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        <span className="text-[10px] bg-muted text-muted-foreground border border-border/40 px-2 py-0.5 rounded font-medium">
                          {selectedSubject.name} ({selectedSubject.code})
                        </span>
                      </div>
                    ) : selectedProf.teachingAssignments && selectedProf.teachingAssignments.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {selectedProf.teachingAssignments.map((ta: any) => (
                          <span key={ta.id} className="text-[10px] bg-muted text-muted-foreground border border-border/40 px-2 py-0.5 rounded font-medium">
                            {ta.subject.name} ({ta.subject.code})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <Button
                    uaVariant="outline"
                    onClick={() => {
                      setWizardStep(2);
                      setCurrentClusterIndex(template.clusters.length - 1);
                    }}
                    className="h-9 text-xs"
                  >
                    ← Edit Answers
                  </Button>
                </CardHeader>

                <CardContent className="p-6">
                  <div className="space-y-6 max-h-[50vh] overflow-y-auto pr-2 divide-y divide-border/60">
                    {template.clusters.map((cluster: any) => (
                      <div key={cluster.id} className="space-y-3 pt-4 first:pt-0">
                        <h4 className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">{cluster.title}</h4>
                        {cluster.criteria.map((criterion: any) => {
                          const ans = answers[criterion.id] || {};
                          let responseText = <span className="text-muted-foreground/60 italic text-xs">No Answer</span>;

                          if (criterion.type === 'SCALE_0_TO_4' || criterion.type === 'SCALE_1_TO_5') {
                            if (typeof ans.score === 'number') {
                              responseText = <span className="text-ua-navy dark:text-ua-gold font-bold text-sm">{ans.score} / {criterion.type === 'SCALE_0_TO_4' ? '4' : '5'}</span>;
                            } else if (ans.score === 'NA' && template.allowNotApplicable) {
                              responseText = <span className="text-ua-navy dark:text-ua-gold font-bold text-sm">N/A</span>;
                            }
                          } else if (criterion.type === 'TEXT_LONG') {
                            if (ans.textVal) {
                              responseText = <span className="text-foreground font-medium italic text-xs">"{ans.textVal}"</span>;
                            }
                          } else if (criterion.type === 'CHECKBOX_AREAS') {
                            if (ans.jsonVal && Array.isArray(ans.jsonVal) && ans.jsonVal.length > 0) {
                              responseText = (
                                <div className="flex flex-wrap gap-1 mt-1 justify-end">
                                  {ans.jsonVal.map((v: string) => (
                                    <span key={v} className="bg-muted text-foreground border border-border text-[9px] px-2 py-0.5 rounded-full font-bold">{v}</span>
                                  ))}
                                </div>
                              );
                            }
                          } else if (criterion.type === 'RADIO_EXPECTATION') {
                            if (ans.textVal) {
                              responseText = <span className="bg-ua-navy/5 border border-ua-navy/10 text-ua-navy dark:bg-ua-gold/10 dark:border-ua-gold/20 dark:text-ua-gold text-[10px] px-2.5 py-0.5 rounded-full font-bold">{ans.textVal}</span>;
                            }
                          }

                          return (
                            <div key={criterion.id} className="flex justify-between items-start gap-4 py-2 border-b border-border/20 last:border-b-0">
                              <span className="text-xs font-semibold text-foreground leading-relaxed flex-grow">{criterion.question}</span>
                              <div className="shrink-0">{responseText}</div>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </CardContent>

                <CardFooter className="flex flex-col sm:flex-row gap-4 justify-between sm:items-center p-6 border-t border-border/40 bg-muted/20">
                  <span className="text-xs text-muted-foreground font-medium">Submitted evaluations are permanently anonymous and locked.</span>
                  <Button 
                    type="button" 
                    uaVariant="accent"
                    onClick={() => setShowConfirmModal(true)}
                  >
                    Submit Evaluation
                  </Button>
                </CardFooter>
              </Card>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Confirmation Modal */}
        <Modal
          isOpen={showConfirmModal}
          onClose={() => setShowConfirmModal(false)}
          title="Submit Anonymous Feedback"
          description="Permanent and completely anonymous."
          footer={
            <>
              <Button 
                uaVariant="ghost" 
                onClick={() => setShowConfirmModal(false)}
                disabled={isSubmitting}
              >
                Cancel
              </Button>
              <Button 
                uaVariant="accent"
                onClick={handleFinalSubmit}
                disabled={isSubmitting}
              >
                {isSubmitting ? 'Submitting...' : 'Confirm & Submit'}
              </Button>
            </>
          }
        >
          <p className="text-sm text-muted-foreground leading-relaxed">
            Are you sure you want to submit your evaluation for <strong>{selectedProf?.name}</strong>{selectedSubject && <> for <strong>{selectedSubject.name} ({selectedSubject.code})</strong></>}? This action is permanent and completely anonymous. Your responses cannot be altered post-submission.
          </p>
        </Modal>
      </main>
      <Footer className="mt-auto" />
    </div>
  );
}

function RatingScaleLegend({ level, scaleType, allowNotApplicable = false }: { level: string; scaleType?: string; allowNotApplicable?: boolean }) {
  const isZeroToFour = scaleType ? scaleType === '0_TO_4' : (level === 'COLLEGE' || level === 'GRADUATE');
  const scoreSteps: { val: number | string; label: string }[] = isZeroToFour 
    ? [
        { val: 0, label: 'Not at all true' },
        { val: 1, label: 'Rarely true' },
        { val: 2, label: 'Moderately true' },
        { val: 3, label: 'Mostly true' },
        { val: 4, label: 'Highly true' },
      ]
    : [
        { val: 1, label: 'Poor / Strongly Disagree' },
        { val: 2, label: 'Fair / Disagree' },
        { val: 3, label: 'Satisfactory / Neutral' },
        { val: 4, label: 'Very Satisfactory / Agree' },
        { val: 5, label: 'Outstanding / Strongly Agree' },
      ];
  const steps = allowNotApplicable ? [...scoreSteps, { val: 'N/A', label: 'Not Applicable' }] : scoreSteps;

  return (
    <Card className="border border-border/85 bg-card">
      <CardHeader className="flex flex-row justify-between items-center pb-2 border-b border-border/40">
        <h4 className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Rating Scale Legend</h4>
        <span className="text-[9px] bg-ua-navy/5 border border-ua-navy/10 text-ua-navy px-2.5 py-0.5 rounded-full font-bold uppercase dark:bg-ua-gold/10 dark:text-ua-gold dark:border-ua-gold/20">
          {isZeroToFour ? '0 - 4 Scale' : '1 - 5 Scale'}
        </span>
      </CardHeader>
      <CardContent className="p-6">
        <div className="relative pt-2 pb-6">
          <div className="absolute top-[21px] left-4 right-4 h-0.5 bg-border" />
          <div className="flex justify-between items-start relative z-10">
            {steps.map((step) => (
              <div key={step.val} className="flex flex-col items-center text-center space-y-2.5 max-w-[80px]">
                <div className="w-8 h-8 rounded-full bg-card border border-border flex items-center justify-center text-xs font-bold text-foreground shadow-sm">
                  {step.val}
                </div>
                <span className="text-[9px] sm:text-[10px] text-muted-foreground font-medium leading-tight">
                  {step.label}
                </span>
              </div>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
