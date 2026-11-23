'use client';

import { useEffect, useState } from 'react';
import {
  analyzeSchedule,
  getIrregularDepartments,
  searchTeachingAssignments,
  submitIrregularRequest,
  type AssignmentOption,
} from '@/app/actions/irregular';
import type { ScheduleEntry } from '@/lib/schedule-matching';
import { Button } from '@/components/ui-ua/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui-ua/card';
import { toast } from '@/components/ui-ua/toast';
import { cn } from '@/lib/utils';

export type IrregularStatus =
  | { status: 'NONE'; requestsLeft: number }
  | {
      status: 'PENDING' | 'APPROVED' | 'REJECTED';
      rejectReason: string | null;
      revoked: boolean;
      requestsLeft: number;
      assignments: (AssignmentOption & { completed: boolean })[];
    };

const MAX_DIMENSION = 1600;

/** Shrinks big phone photos to a JPEG of at most 1600px, so uploads stay small. */
async function shrinkImage(file: File): Promise<File> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 1024 * 1024) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob ? new File([blob], 'schedule.jpg', { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  }
}

function AssignmentLine({ a, onRemove }: { a: AssignmentOption; onRemove?: () => void }) {
  return (
    <li className="flex items-start justify-between gap-3 p-3 border border-border rounded-lg bg-card">
      <div className="min-w-0">
        <span className="block text-sm font-bold text-foreground truncate">{a.subjectName} <span className="font-mono text-xs text-muted-foreground">({a.subjectCode})</span></span>
        <span className="block text-[11px] text-muted-foreground font-medium">{a.professorName} · {a.sectionName} · {a.departmentName}</span>
      </div>
      {onRemove && (
        <button type="button" onClick={onRemove} className="text-[11px] font-semibold text-red-600 dark:text-red-400 hover:underline shrink-0 cursor-pointer">
          Remove
        </button>
      )}
    </li>
  );
}

/** Search box that lists classes and adds the picked one. Shared with the admin review dialog. */
export function AssignmentSearch({ onAdd, excludeIds }: { onAdd: (a: AssignmentOption) => void; excludeIds: Set<string> }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AssignmentOption[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return;
    const t = setTimeout(() => {
      setLoading(true);
      searchTeachingAssignments(q)
        .then(setResults)
        .catch(() => setResults([]))
        .finally(() => setLoading(false));
    }, 300);
    return () => clearTimeout(t);
  }, [query]);

  const visible = query.trim().length < 2 ? [] : results.filter(r => !excludeIds.has(r.id));

  return (
    <div className="space-y-2">
      <input
        type="text"
        value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder="Search subject code, title, professor or section"
        className="w-full h-10 px-3 border border-border rounded-lg text-sm bg-card text-foreground focus:ring-2 focus:ring-ua-gold/30 outline-none"
      />
      {query.trim().length >= 2 && (
        <ul className="max-h-56 overflow-y-auto divide-y divide-border border border-border rounded-lg bg-card text-xs">
          {loading ? (
            <li className="p-3 text-center text-muted-foreground">Searching…</li>
          ) : visible.length === 0 ? (
            <li className="p-3 text-center text-muted-foreground">No matching classes.</li>
          ) : (
            visible.map(r => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => {
                    onAdd(r);
                    setQuery('');
                  }}
                  className="w-full text-left p-2.5 hover:bg-muted transition cursor-pointer"
                >
                  <span className="font-semibold text-foreground">{r.subjectCode} · {r.subjectName}</span>
                  <span className="block text-muted-foreground">{r.professorName} · {r.sectionName}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

function UploadForm({ onSubmitted, onCancel }: { onSubmitted: () => void; onCancel: () => void }) {
  const [departments, setDepartments] = useState<{ id: string; name: string }[]>([]);
  const [departmentId, setDepartmentId] = useState('');
  const [image, setImage] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzed, setAnalyzed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<AssignmentOption[]>([]);
  const [unmatched, setUnmatched] = useState<ScheduleEntry[]>([]);
  const [extracted, setExtracted] = useState<ScheduleEntry[] | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    getIrregularDepartments().then(setDepartments).catch(() => setDepartments([]));
  }, []);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    const small = await shrinkImage(file);
    if (small.size > 3 * 1024 * 1024) {
      toast.error('The image is too large (max 3MB). Please use a smaller screenshot.');
      return;
    }
    setImage(small);
    setPreview(URL.createObjectURL(small));
    setAnalyzed(false);
    setSelected([]);
    setUnmatched([]);
    setExtracted(null);
    setNotice(null);
  };

  const handleAnalyze = async () => {
    if (!image) return;
    setAnalyzing(true);
    try {
      const fd = new FormData();
      fd.append('image', image);
      const res = await analyzeSchedule(fd);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      if (res.aiAvailable) {
        setSelected(res.matched);
        setUnmatched(res.unmatched);
        setExtracted(res.extracted);
        setNotice(res.matched.length === 0 ? 'We could not match any class automatically. Please add your subjects below.' : null);
      } else {
        setNotice(res.message);
      }
      setAnalyzed(true);
    } catch {
      setNotice('We could not read your schedule automatically. Please choose your subjects manually.');
      setAnalyzed(true);
    } finally {
      setAnalyzing(false);
    }
  };

  const handleSubmit = async () => {
    if (!image || !departmentId || selected.length === 0) return;
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('image', image);
      fd.append('departmentId', departmentId);
      fd.append('teachingAssignmentIds', JSON.stringify(selected.map(s => s.id)));
      if (extracted) fd.append('aiExtracted', JSON.stringify(extracted));
      const res = await submitIrregularRequest(fd);
      if (!res.success) {
        toast.error(res.error);
        return;
      }
      toast.success('Schedule submitted. Your department office will review it.');
      onSubmitted();
    } catch {
      toast.error('Failed to submit your schedule. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const selectedIds = new Set(selected.map(s => s.id));

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider">1. Your department</label>
        <select
          value={departmentId}
          onChange={e => setDepartmentId(e.target.value)}
          className="w-full h-11 px-3 border border-border rounded-lg text-sm bg-card text-foreground focus:ring-2 focus:ring-ua-gold/30 outline-none"
        >
          <option value="">Select your home department…</option>
          {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <p className="text-[10px] text-muted-foreground">Your request is reviewed by this department&apos;s office.</p>
      </div>

      <div className="space-y-2">
        <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider">2. Schedule or assessment form from SERP</label>
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={e => handleFile(e.target.files?.[0])}
          className="block w-full text-xs text-muted-foreground file:mr-3 file:h-9 file:px-4 file:rounded-lg file:border-0 file:bg-ua-navy file:text-ua-warm-white file:text-xs file:font-semibold cursor-pointer"
        />
        <p className="text-[10px] text-muted-foreground">
          A clear screenshot or photo showing your subject codes, sections and instructors. Please crop out fees and other personal details. The image is deleted after review.
        </p>
        {preview && <img src={preview} alt="Your uploaded schedule" className="max-h-64 rounded-lg border border-border object-contain" />}
        {image && !analyzed && (
          <Button type="button" uaVariant="primary" onClick={handleAnalyze} disabled={analyzing} className="h-10 text-xs font-bold uppercase tracking-wider">
            {analyzing ? 'Reading your schedule…' : 'Continue'}
          </Button>
        )}
      </div>

      {analyzed && (
        <div className="space-y-3">
          <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wider">3. Confirm your classes</label>
          {notice && <p className="text-xs p-3 rounded-lg bg-ua-gold/10 border border-ua-gold/30 text-foreground">{notice}</p>}

          {selected.length > 0 && (
            <ul className="space-y-2">
              {selected.map(a => (
                <AssignmentLine key={a.id} a={a} onRemove={() => setSelected(s => s.filter(x => x.id !== a.id))} />
              ))}
            </ul>
          )}

          {unmatched.length > 0 && (
            <div className="p-3 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-800 space-y-1">
              <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">We couldn&apos;t match these rows. Please add them using the search below:</p>
              <ul className="text-[11px] text-amber-800 dark:text-amber-300 list-disc pl-4">
                {unmatched.map((u, i) => (
                  <li key={i}>{[u.subjectCode, u.subjectName, u.section, u.professorName].filter(Boolean).join(' · ') || 'Unreadable row'}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-1">
            <span className="block text-[11px] font-semibold text-muted-foreground">Add a subject manually</span>
            <AssignmentSearch excludeIds={selectedIds} onAdd={a => setSelected(s => [...s, a])} />
          </div>
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-3 pt-2 border-t border-border/40">
        <Button
          type="button"
          uaVariant="primary"
          onClick={handleSubmit}
          disabled={!analyzed || !departmentId || selected.length === 0 || submitting}
          className="h-11 text-xs font-bold uppercase tracking-wider"
        >
          {submitting ? 'Submitting…' : `Submit for review${selected.length ? ` (${selected.length})` : ''}`}
        </Button>
        <Button type="button" uaVariant="outline" onClick={onCancel} className="h-11 text-xs font-bold uppercase tracking-wider">
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * Irregular-student panel: upload a schedule, see review status, and once approved,
 * pick which approved class to evaluate next.
 */
export function IrregularFlow({
  status,
  showUpload,
  onShowUpload,
  onCancelUpload,
  onSubmitted,
  onEvaluate,
}: {
  status: IrregularStatus;
  showUpload: boolean;
  onShowUpload: () => void;
  onCancelUpload: () => void;
  onSubmitted: () => void;
  onEvaluate: (a: AssignmentOption) => void;
}) {
  if (showUpload) {
    return (
      <Card className="border border-border/80 bg-card">
        <CardHeader className="border-b border-border/40 pb-4">
          <CardTitle className="text-sm font-bold uppercase tracking-wider text-ua-navy dark:text-ua-gold">Irregular Student</CardTitle>
          <CardDescription>Upload your class schedule so you only evaluate the instructors you actually have.</CardDescription>
        </CardHeader>
        <CardContent className="p-6">
          <UploadForm onSubmitted={onSubmitted} onCancel={onCancelUpload} />
        </CardContent>
      </Card>
    );
  }

  if (status.status === 'NONE') {
    return (
      <p className="text-xs text-center text-muted-foreground">
        Taking subjects from different sections?{' '}
        <button type="button" onClick={onShowUpload} className="font-semibold text-ua-navy dark:text-ua-gold hover:underline cursor-pointer">
          I&apos;m an irregular student
        </button>
      </p>
    );
  }

  if (status.status === 'PENDING') {
    return (
      <Card className="border border-ua-gold/40 bg-ua-gold/5">
        <CardContent className="p-6 space-y-3">
          <span className="text-[10px] font-bold uppercase tracking-widest text-ua-gold-dark dark:text-ua-gold">Waiting for review</span>
          <p className="text-sm text-foreground">Your department office is reviewing your schedule. Check back later; once approved, your instructors will appear here.</p>
          <ul className="space-y-2">{status.assignments.map(a => <AssignmentLine key={a.id} a={a} />)}</ul>
        </CardContent>
      </Card>
    );
  }

  if (status.status === 'REJECTED') {
    return (
      <Card className="border border-red-200 dark:border-red-900 bg-red-50/40 dark:bg-red-950/10">
        <CardContent className="p-6 space-y-3">
          <span className="text-[10px] font-bold uppercase tracking-widest text-red-600 dark:text-red-400">
            {status.revoked ? 'Approval revoked' : 'Schedule not approved'}
          </span>
          {status.revoked && (
            <p className="text-xs text-muted-foreground">Your department office revoked your approved schedule. Evaluations you already submitted are kept.</p>
          )}
          {status.rejectReason && <p className="text-sm text-foreground">Reason: {status.rejectReason}</p>}
          {status.requestsLeft > 0 ? (
            <Button type="button" uaVariant="primary" onClick={onShowUpload} className="h-10 text-xs font-bold uppercase tracking-wider">
              Upload again ({status.requestsLeft} left)
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">You have no uploads left this term. Please contact your department office.</p>
          )}
        </CardContent>
      </Card>
    );
  }

  // APPROVED
  const remaining = status.assignments.filter(a => !a.completed).length;
  return (
    <Card className="border border-border/80 bg-card">
      <CardHeader className="border-b border-border/40 pb-4">
        <CardTitle className="text-sm font-bold uppercase tracking-wider text-ua-navy dark:text-ua-gold">Your Approved Classes</CardTitle>
        <CardDescription>
          {remaining === 0 ? 'All done. Thank you for your feedback!' : `${remaining} of ${status.assignments.length} evaluations remaining.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="p-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {status.assignments.map(a => (
            <button
              key={a.id}
              type="button"
              onClick={() => (a.completed ? toast.info(`You already evaluated ${a.professorName} (${a.subjectCode}).`) : onEvaluate(a))}
              className={cn(
                'p-5 border rounded-lg text-left transition-all duration-200',
                a.completed
                  ? 'border-emerald-100 bg-emerald-50/10 dark:border-emerald-950 dark:bg-emerald-950/10 opacity-80 cursor-not-allowed'
                  : 'border-border bg-card cursor-pointer hover:border-ua-navy dark:hover:border-ua-gold shadow-sm hover:shadow'
              )}
            >
              <div className="flex justify-between items-start gap-4">
                <div className="min-w-0">
                  <span className="font-bold text-sm text-foreground block">{a.professorName}</span>
                  <span className="text-[10px] text-muted-foreground mt-1 block font-medium">{a.sectionName} · {a.departmentName}</span>
                  <span className="mt-2 inline-block text-[9px] bg-ua-navy/5 dark:bg-ua-gold/10 border border-ua-navy/15 dark:border-ua-gold/20 text-ua-navy dark:text-ua-gold px-2.5 py-0.5 rounded font-mono font-semibold">
                    📚 {a.subjectName} ({a.subjectCode})
                  </span>
                </div>
                <span
                  className={cn(
                    'text-[9px] px-2.5 py-1 rounded-full font-bold uppercase tracking-wider shrink-0 border',
                    a.completed
                      ? 'bg-emerald-50 border-emerald-100 text-emerald-700 dark:bg-emerald-950/20 dark:text-emerald-400'
                      : 'bg-ua-navy/5 border-ua-navy/10 text-ua-navy dark:bg-ua-gold/10 dark:border-ua-gold/20 dark:text-ua-gold'
                  )}
                >
                  {a.completed ? '✓ Done' : 'Pending'}
                </span>
              </div>
            </button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
