'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  getIrregularRequestImage,
  listIrregularRequests,
  reviewIrregularRequest,
  revokeIrregularApproval,
  type AssignmentOption,
} from '@/app/actions/irregular';
import { AssignmentSearch } from '@/components/evaluate/IrregularFlow';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui-ua/card';
import { Button } from '@/components/ui-ua/button';
import { Modal } from '@/components/ui-ua/modal';
import { toast } from '@/components/ui-ua/toast';
import { cn } from '@/lib/utils';

type Status = 'PENDING' | 'APPROVED' | 'REJECTED';
type RequestRow = Awaited<ReturnType<typeof listIrregularRequests>>[number];

const fmt = (iso: string) => new Date(iso).toLocaleString();

function ReviewDialog({ request, onClose, onDone }: { request: RequestRow; onClose: () => void; onDone: () => void }) {
  const [image, setImage] = useState<string | null>(null);
  const [imageLoading, setImageLoading] = useState(request.hasImage);
  const [items, setItems] = useState<AssignmentOption[]>(request.assignments);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const editable = request.status === 'PENDING';
  const revocable = request.status === 'APPROVED';

  useEffect(() => {
    if (!request.hasImage) return;
    getIrregularRequestImage(request.id)
      .then(setImage)
      .catch(() => toast.error('Could not load the schedule image.'))
      .finally(() => setImageLoading(false));
  }, [request.id, request.hasImage]);

  const revoke = async () => {
    setBusy(true);
    try {
      await revokeIrregularApproval(request.id, { reason });
      toast.success('Approval revoked. The student can no longer evaluate their remaining classes.');
      onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to revoke the approval.');
    } finally {
      setBusy(false);
    }
  };

  const decide = async (decision: 'APPROVE' | 'REJECT') => {
    setBusy(true);
    try {
      await reviewIrregularRequest(
        request.id,
        decision === 'APPROVE' ? { decision, teachingAssignmentIds: items.map(i => i.id) } : { decision, reason }
      );
      toast.success(decision === 'APPROVE' ? 'Schedule approved. The image has been deleted.' : 'Request rejected. The image has been deleted.');
      onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save the review.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={request.studentName || request.studentEmail}
      description={`${request.studentEmail} · ${request.departmentName} · ${request.term}`}
      className="max-w-5xl"
      footer={
        editable ? (
          rejecting ? (
            <div className="flex flex-col sm:flex-row gap-2 w-full">
              <input
                value={reason}
                onChange={e => setReason(e.target.value)}
                placeholder="Reason shown to the student (e.g. image unreadable)"
                maxLength={500}
                className="flex-1 h-10 px-3 border border-border rounded-lg text-sm bg-card text-foreground outline-none focus:ring-2 focus:ring-ua-gold/30"
              />
              <Button uaVariant="destructive" disabled={busy || !reason.trim()} onClick={() => decide('REJECT')} className="h-10 text-xs font-bold">
                Confirm reject
              </Button>
              <Button uaVariant="outline" disabled={busy} onClick={() => setRejecting(false)} className="h-10 text-xs">
                Back
              </Button>
            </div>
          ) : (
            <div className="flex gap-2 justify-end w-full">
              <Button uaVariant="outline" disabled={busy} onClick={() => setRejecting(true)} className="h-10 text-xs font-bold">
                Reject
              </Button>
              <Button uaVariant="primary" disabled={busy || items.length === 0} onClick={() => decide('APPROVE')} className="h-10 text-xs font-bold">
                {busy ? 'Saving…' : `Approve ${items.length} class${items.length === 1 ? '' : 'es'}`}
              </Button>
            </div>
          )
        ) : revocable ? (
          rejecting ? (
            <div className="flex flex-col gap-2 w-full">
              <p className="text-[11px] text-muted-foreground">
                The student will no longer be able to evaluate classes they haven&apos;t done yet. Evaluations already submitted stay, since they are anonymous. The student can upload a new schedule.
              </p>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  placeholder="Reason shown to the student (e.g. schedule did not match registrar records)"
                  maxLength={500}
                  className="flex-1 h-10 px-3 border border-border rounded-lg text-sm bg-card text-foreground outline-none focus:ring-2 focus:ring-ua-gold/30"
                />
                <Button uaVariant="destructive" disabled={busy || !reason.trim()} onClick={revoke} className="h-10 text-xs font-bold">
                  {busy ? 'Revoking…' : 'Confirm revoke'}
                </Button>
                <Button uaVariant="outline" disabled={busy} onClick={() => setRejecting(false)} className="h-10 text-xs">
                  Back
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end w-full">
              <Button uaVariant="outline" onClick={() => setRejecting(true)} className="h-10 text-xs font-bold text-red-600 dark:text-red-400">
                Revoke approval
              </Button>
            </div>
          )
        ) : undefined
      }
    >
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Uploaded schedule</h3>
          {imageLoading ? (
            <div className="h-64 rounded-lg bg-muted animate-pulse" />
          ) : image ? (
            <a href={image} target="_blank" rel="noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={image} alt="Student's uploaded schedule" className="w-full max-h-[60vh] object-contain rounded-lg border border-border bg-muted/30" />
            </a>
          ) : (
            <p className="text-xs p-4 rounded-lg border border-dashed border-border text-muted-foreground">
              The image was deleted after review.
            </p>
          )}
          {request.aiExtracted && request.aiExtracted.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer font-semibold text-muted-foreground">What the AI read ({request.aiExtracted.length} rows)</summary>
              <ul className="mt-2 space-y-1 text-muted-foreground">
                {request.aiExtracted.map((e, i) => (
                  <li key={i} className="font-mono">{[e.subjectCode, e.subjectName, e.section, e.professorName].filter(Boolean).join(' · ')}</li>
                ))}
              </ul>
            </details>
          )}
        </div>

        <div className="space-y-3">
          <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
            Classes to evaluate {editable && <span className="normal-case font-medium">(compare with the image and correct if needed)</span>}
          </h3>
          {items.length === 0 ? (
            <p className="text-xs text-muted-foreground">No classes selected.</p>
          ) : (
            <ul className="space-y-2">
              {items.map(a => (
                <li key={a.id} className="flex items-start justify-between gap-3 p-3 border border-border rounded-lg bg-card">
                  <div className="min-w-0">
                    <span className="block text-sm font-bold text-foreground">{a.subjectCode} · {a.subjectName}</span>
                    <span className="block text-[11px] text-muted-foreground">{a.professorName} · {a.sectionName} · {a.departmentName}</span>
                  </div>
                  {editable && (
                    <button
                      type="button"
                      onClick={() => setItems(list => list.filter(x => x.id !== a.id))}
                      className="text-[11px] font-semibold text-red-600 dark:text-red-400 hover:underline shrink-0 cursor-pointer"
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {editable && (
            <div className="space-y-1 pt-2">
              <span className="block text-[11px] font-semibold text-muted-foreground">Add a class</span>
              <AssignmentSearch excludeIds={new Set(items.map(i => i.id))} onAdd={a => setItems(list => [...list, a])} />
            </div>
          )}
          {request.status === 'REJECTED' && request.rejectReason && (
            <p className="text-xs p-3 rounded-lg bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900">
              {request.revokedAt ? 'Approval revoked' : 'Rejected'}: {request.rejectReason}
            </p>
          )}
          {request.reviewedBy && (
            <p className="text-[11px] text-muted-foreground">Reviewed by {request.reviewedBy}{request.reviewedAt ? ` on ${fmt(request.reviewedAt)}` : ''}</p>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default function IrregularRequestsPage() {
  const [status, setStatus] = useState<Status>('PENDING');
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<RequestRow | null>(null);

  // Callers set `loading` before calling, so the effect below doesn't set state synchronously
  const load = useCallback(async (s: Status) => {
    try {
      setRows(await listIrregularRequests(s));
    } catch {
      toast.error('Failed to load irregular student requests.');
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    listIrregularRequests(status)
      .then(r => { if (!cancelled) setRows(r); })
      .catch(() => { if (!cancelled) { toast.error('Failed to load irregular student requests.'); setRows([]); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [status]);

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-border/80">
        <h1 className="font-serif text-2xl font-bold text-foreground tracking-wide uppercase">Irregular Students</h1>
        <p className="text-xs text-muted-foreground mt-1 font-medium">
          Review uploaded class schedules. Approved students can evaluate only the classes you confirm. Images are deleted once reviewed.
        </p>
      </div>

      <Card className="border border-border/80">
        <CardHeader className="border-b border-border/40 pb-4 flex flex-row flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="text-sm font-bold uppercase tracking-wider text-ua-navy dark:text-ua-gold">Requests</CardTitle>
            <CardDescription>{loading ? 'Loading…' : `${rows.length} ${status.toLowerCase()}`}</CardDescription>
          </div>
          <div className="flex gap-1 p-1 bg-muted/40 rounded-lg border border-border">
            {(['PENDING', 'APPROVED', 'REJECTED'] as Status[]).map(s => (
              <button
                key={s}
                type="button"
                onClick={() => {
                  if (s === status) return;
                  setLoading(true);
                  setStatus(s);
                }}
                className={cn(
                  'px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider rounded-md transition cursor-pointer',
                  status === s ? 'bg-ua-navy text-ua-warm-white shadow-sm' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {s.charAt(0) + s.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-8 text-center text-xs text-muted-foreground">Loading…</div>
          ) : rows.length === 0 ? (
            <div className="p-8 text-center text-xs text-muted-foreground">No {status.toLowerCase()} requests.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/30 text-[10px] uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="text-left p-3 font-bold">Student</th>
                    <th className="text-left p-3 font-bold">Department</th>
                    <th className="text-left p-3 font-bold">Classes</th>
                    <th className="text-left p-3 font-bold">Read by AI</th>
                    <th className="text-left p-3 font-bold">Submitted</th>
                    <th className="p-3" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map(r => (
                    <tr key={r.id} className="hover:bg-muted/20">
                      <td className="p-3">
                        <span className="block font-semibold text-foreground">
                          {r.studentName || '—'}
                          {r.revokedAt && (
                            <span className="ml-2 align-middle text-[9px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/20 dark:text-red-400 dark:border-red-900">
                              Revoked
                            </span>
                          )}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">{r.studentEmail}</span>
                      </td>
                      <td className="p-3 text-xs">{r.departmentName}</td>
                      <td className="p-3 text-xs">{r.assignments.length}</td>
                      <td className="p-3 text-xs">{r.aiUsed ? 'Yes' : 'Manual'}</td>
                      <td className="p-3 text-xs whitespace-nowrap">{fmt(r.createdAt)}</td>
                      <td className="p-3 text-right">
                        <Button uaVariant={status === 'PENDING' ? 'primary' : 'outline'} onClick={() => setOpen(r)} className="h-8 px-3 text-xs font-bold">
                          {status === 'PENDING' ? 'Review' : 'View'}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {open && (
        <ReviewDialog
          key={open.id}
          request={open}
          onClose={() => setOpen(null)}
          onDone={() => {
            setOpen(null);
            setLoading(true);
            load(status);
          }}
        />
      )}
    </div>
  );
}
