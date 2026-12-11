import { ArrowDown, ArrowUp, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { inspectWhopUrlApi } from '../api/client';
import type {
  Campaign,
  CampaignInput,
  CampaignRuleInput,
  CampaignStatus,
  Platform,
} from '../types/clipper';
import { ALL_PLATFORMS } from '../types/clipper';

interface CampaignFormModalProps {
  open: boolean;
  editingCampaign: Campaign | null;
  onClose: () => void;
  onSubmit: (input: CampaignInput, editingId?: string) => Promise<void>;
}

export function CampaignFormModal({
  open,
  editingCampaign,
  onClose,
  onSubmit,
}: CampaignFormModalProps) {
  const [name, setName] = useState('');
  const [link, setLink] = useState('');
  const [payPer1kViews, setPayPer1kViews] = useState('');
  const [budget, setBudget] = useState('');
  const [allowedPlatforms, setAllowedPlatforms] = useState<Platform[]>([]);
  const [deadline, setDeadline] = useState('');
  const [sourceFootageLink, setSourceFootageLink] = useState('');
  const [status, setStatus] = useState<CampaignStatus>('active');
  const [rules, setRules] = useState<CampaignRuleInput[]>([]);
  const [newRuleText, setNewRuleText] = useState('');
  const [newRuleRequired, setNewRuleRequired] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [inspectNotice, setInspectNotice] = useState<string | null>(null);
  const [inspectingUrl, setInspectingUrl] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setInspectNotice(null);
    setNewRuleText('');
    setNewRuleRequired(true);

    if (editingCampaign) {
      setName(editingCampaign.name);
      setLink(editingCampaign.link);
      setPayPer1kViews(String(editingCampaign.payPer1kViews));
      setBudget(String(editingCampaign.budget));
      setAllowedPlatforms(editingCampaign.allowedPlatforms);
      setDeadline(editingCampaign.deadline);
      setSourceFootageLink(editingCampaign.sourceFootageLink);
      setStatus(editingCampaign.status);
      setRules(
        editingCampaign.rules.map((r) => ({
          id: r.id,
          ruleText: r.ruleText,
          isRequired: r.isRequired,
        }))
      );
    } else {
      setName('');
      setLink('');
      setPayPer1kViews('');
      setBudget('');
      setAllowedPlatforms([]);
      setDeadline('');
      setSourceFootageLink('');
      setStatus('active');
      setRules([]);
    }
  }, [open, editingCampaign]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  function togglePlatform(plat: Platform) {
    setAllowedPlatforms((prev) =>
      prev.includes(plat) ? prev.filter((p) => p !== plat) : [...prev, plat]
    );
  }

  function handleAddRule() {
    const trimmed = newRuleText.trim();
    if (!trimmed) return;
    setRules((prev) => [...prev, { ruleText: trimmed, isRequired: newRuleRequired }]);
    setNewRuleText('');
  }

  function moveRule(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= rules.length) return;
    setRules((prev) => {
      const next = [...prev];
      const temp = next[index];
      next[index] = next[target];
      next[target] = temp;
      return next;
    });
  }

  function removeRule(index: number) {
    setRules((prev) => prev.filter((_, idx) => idx !== index));
  }

  function toggleRuleRequired(index: number) {
    setRules((prev) =>
      prev.map((rule, idx) =>
        idx === index ? { ...rule, isRequired: !rule.isRequired } : rule
      )
    );
  }

  async function handlePrefillFromUrl() {
    setError(null);
    setInspectNotice(null);
    const trimmed = link.trim();
    if (!trimmed) {
      setError('Paste a whop.com campaign URL first.');
      return;
    }
    setInspectingUrl(true);
    try {
      const result = await inspectWhopUrlApi(trimmed);
      if (result.suggestedName) {
        setName(result.suggestedName);
      }
      setInspectNotice(
        result.description
          ? `Prefilled title from Whop page metadata.`
          : `Prefilled title from Whop URL slug.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not inspect Whop URL.');
    } finally {
      setInspectingUrl(false);
    }
  }

  async function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError('Please enter a campaign name.');
      return;
    }
    if (allowedPlatforms.length === 0) {
      setError('Select at least one allowed platform.');
      return;
    }

    const parsedPay = Number(payPer1kViews);
    const parsedBudget = Number(budget);
    if (!Number.isFinite(parsedPay) || parsedPay < 0) {
      setError('Pay per 1,000 views must be a valid non-negative number.');
      return;
    }
    if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
      setError('Budget must be a valid non-negative number.');
      return;
    }

    setSubmitting(true);
    try {
      await onSubmit(
        {
          name: name.trim(),
          link: link.trim(),
          payPer1kViews: parsedPay,
          budget: parsedBudget,
          allowedPlatforms,
          deadline,
          sourceFootageLink: sourceFootageLink.trim(),
          status,
          rules,
        },
        editingCampaign?.id
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save campaign.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/70 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="campaign-modal-title"
        className="relative z-10 flex max-h-[90vh] w-full max-w-2xl flex-col rounded-lg border border-slate-800 bg-[#111827] text-slate-100"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <h2 id="campaign-modal-title" className="font-display text-base font-semibold text-slate-100">
            {editingCampaign ? 'Edit Campaign' : 'Add Clipping Campaign'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleFormSubmit} className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {error && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label htmlFor="camp-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                Campaign Name
              </label>
              <input
                id="camp-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Apex Founder Podcast — Viral Clips"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="sm:col-span-2">
              <div className="flex items-center justify-between mb-1.5 gap-2">
                <label htmlFor="camp-link" className="block text-xs font-medium text-slate-300">
                  Whop Campaign Link
                </label>
                <button
                  type="button"
                  disabled={inspectingUrl || !link.trim()}
                  onClick={handlePrefillFromUrl}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-400 hover:text-blue-300 disabled:opacity-45 transition-colors whitespace-nowrap"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>{inspectingUrl ? 'Inspecting...' : 'Prefill from URL'}</span>
                </button>
              </div>
              <input
                id="camp-link"
                type="url"
                required
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="https://whop.com/discover/..."
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              {inspectNotice && (
                <p className="mt-1 text-[11px] text-emerald-400">{inspectNotice}</p>
              )}
            </div>

            <div>
              <label htmlFor="camp-pay" className="block text-xs font-medium text-slate-300 mb-1.5">
                Pay per 1,000 Views (USD)
              </label>
              <input
                id="camp-pay"
                type="number"
                step="0.01"
                min="0"
                required
                value={payPer1kViews}
                onChange={(e) => setPayPer1kViews(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div>
              <label htmlFor="camp-budget" className="block text-xs font-medium text-slate-300 mb-1.5">
                Total Budget (USD)
              </label>
              <input
                id="camp-budget"
                type="number"
                step="1"
                min="0"
                required
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div>
              <label htmlFor="camp-deadline" className="block text-xs font-medium text-slate-300 mb-1.5">
                Deadline
              </label>
              <input
                id="camp-deadline"
                type="date"
                required
                value={deadline}
                onChange={(e) => setDeadline(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div>
              <label htmlFor="camp-status" className="block text-xs font-medium text-slate-300 mb-1.5">
                Status
              </label>
              <select
                id="camp-status"
                value={status}
                onChange={(e) => setStatus(e.target.value as CampaignStatus)}
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              >
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                <option value="completed">Completed</option>
              </select>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="camp-footage" className="block text-xs font-medium text-slate-300 mb-1.5">
                Source Footage Link (Google Drive, Dropbox, YouTube VOD)
              </label>
              <input
                id="camp-footage"
                type="url"
                value={sourceFootageLink}
                onChange={(e) => setSourceFootageLink(e.target.value)}
                placeholder="https://drive.google.com/..."
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            {/* Allowed Platforms */}
            <div className="sm:col-span-2">
              <span className="block text-xs font-medium text-slate-300 mb-2">
                Allowed Platforms
              </span>
              <div className="flex flex-wrap gap-2">
                {ALL_PLATFORMS.map((plat) => {
                  const selected = allowedPlatforms.includes(plat);
                  return (
                    <button
                      key={plat}
                      type="button"
                      onClick={() => togglePlatform(plat)}
                      className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        selected
                          ? 'border-blue-500 bg-blue-600/20 text-blue-300'
                          : 'border-slate-700 bg-[#0B0F17] text-slate-400 hover:border-slate-600 hover:text-slate-200'
                      }`}
                    >
                      {plat}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Checklist Rules Builder */}
          <div className="border-t border-slate-800 pt-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-300">
                Rules Checklist ({rules.length})
              </span>
              <span className="text-xs text-slate-500">
                Each rule becomes a checkable item in Stage 2 Clip Studio
              </span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={newRuleText}
                onChange={(e) => setNewRuleText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddRule();
                  }
                }}
                placeholder="Add a rule (e.g. No watermark, tag @creator)..."
                aria-label="New campaign rule"
                className="flex-1 rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setNewRuleRequired((v) => !v)}
                  className={`rounded-md border px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                    newRuleRequired
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                      : 'border-slate-700 bg-[#0B0F17] text-slate-400'
                  }`}
                >
                  {newRuleRequired ? 'Required' : 'Optional'}
                </button>
                <button
                  type="button"
                  onClick={handleAddRule}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 transition-colors whitespace-nowrap"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Rule</span>
                </button>
              </div>
            </div>

            {rules.length > 0 && (
              <ul className="divide-y divide-slate-800 border border-slate-800 rounded-md bg-[#0B0F17]">
                {rules.map((rule, index) => (
                  <li key={`${rule.id ?? 'new'}-${index}`} className="flex items-center justify-between gap-2 px-3 py-2.5 text-sm">
                    <span className="text-slate-200 flex-1 min-w-0 break-words">{rule.ruleText}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => toggleRuleRequired(index)}
                        className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                          rule.isRequired
                            ? 'text-emerald-400 hover:bg-emerald-500/10'
                            : 'text-slate-400 hover:bg-slate-800'
                        }`}
                      >
                        {rule.isRequired ? 'Required' : 'Optional'}
                      </button>
                      <button
                        type="button"
                        disabled={index === 0}
                        onClick={() => moveRule(index, -1)}
                        aria-label="Move rule up"
                        className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={index === rules.length - 1}
                        onClick={() => moveRule(index, 1)}
                        aria-label="Move rule down"
                        className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeRule(index)}
                        aria-label="Remove rule"
                        className="rounded p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Submit Footer */}
          <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors"
            >
              {submitting
                ? 'Saving...'
                : editingCampaign
                  ? 'Save Changes'
                  : 'Create Campaign'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
