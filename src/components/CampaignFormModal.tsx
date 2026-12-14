import {
  ArrowDown,
  ArrowUp,
  FileText,
  FileVideo,
  Package,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { type ChangeEvent, type DragEvent, type FormEvent, useEffect, useRef, useState } from 'react';
import { getLocalFilePath, inspectWhopUrlApi, parseCampaignBriefApi } from '../api/client';
import type {
  Campaign,
  CampaignInput,
  CampaignMaterialInput,
  CampaignMaterialType,
  CampaignRuleInput,
  CampaignStatus,
  Platform,
  TranscriptCorrectionEntry,
} from '../types/clipper';
import { ALL_PLATFORMS } from '../types/clipper';

export interface SaveCampaignOptions {
  openClipStudio?: boolean;
  newVideoMaterials?: CampaignMaterialInput[];
}

interface CampaignFormModalProps {
  open: boolean;
  editingCampaign: Campaign | null;
  onClose: () => void;
  onSubmit: (
    input: CampaignInput,
    editingId?: string,
    options?: SaveCampaignOptions
  ) => Promise<void>;
}

const BRIEF_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.html', '.htm', '.pdf']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);

function getFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
}

function classifyMaterial(file: File): CampaignMaterialType {
  const ext = getFileExtension(file.name);
  if (VIDEO_EXTENSIONS.has(ext) || file.type.startsWith('video/')) return 'video';
  if (BRIEF_EXTENSIONS.has(ext) || file.type === 'application/pdf' || file.type.startsWith('text/')) {
    return 'brief';
  }
  return 'asset';
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function getDefaultDeadline(): string {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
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
  const [requiredOverlayText, setRequiredOverlayText] = useState('');
  const [termsJargon, setTermsJargon] = useState('');
  const [correctionsDictionary, setCorrectionsDictionary] = useState<TranscriptCorrectionEntry[]>([]);
  const [newHeardTerm, setNewHeardTerm] = useState('');
  const [newCorrectTerm, setNewCorrectTerm] = useState('');
  const [status, setStatus] = useState<CampaignStatus>('active');
  const [rules, setRules] = useState<CampaignRuleInput[]>([]);
  const [materials, setMaterials] = useState<CampaignMaterialInput[]>([]);
  const [newRuleText, setNewRuleText] = useState('');
  const [newRuleRequired, setNewRuleRequired] = useState(true);
  const [briefPasteText, setBriefPasteText] = useState('');
  const [parsingBrief, setParsingBrief] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspectNotice, setInspectNotice] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [inspectingUrl, setInspectingUrl] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const filePickerRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setInspectNotice(null);
    setImportNotice(null);
    setBriefPasteText('');
    setNewRuleText('');
    setNewRuleRequired(true);
    setNewHeardTerm('');
    setNewCorrectTerm('');

    if (editingCampaign) {
      setName(editingCampaign.name);
      setLink(editingCampaign.link);
      setPayPer1kViews(String(editingCampaign.payPer1kViews));
      setBudget(String(editingCampaign.budget));
      setAllowedPlatforms(editingCampaign.allowedPlatforms);
      setDeadline(editingCampaign.deadline);
      setSourceFootageLink(editingCampaign.sourceFootageLink);
      setRequiredOverlayText(editingCampaign.requiredOverlayText || '');
      setTermsJargon(editingCampaign.termsJargon || '');
      setCorrectionsDictionary(
        (editingCampaign.correctionsDictionary ?? []).map((entry) => ({
          heard: entry.heard,
          correct: entry.correct,
        }))
      );
      setStatus(editingCampaign.status);
      setRules(
        editingCampaign.rules.map((r) => ({
          id: r.id,
          ruleText: r.ruleText,
          isRequired: r.isRequired,
        }))
      );
      setMaterials(
        (editingCampaign.materials ?? []).map((m) => ({
          id: m.id,
          fileName: m.fileName,
          filePath: m.filePath,
          materialType: m.materialType,
          fileSize: m.fileSize,
          notes: m.notes,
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
      setRequiredOverlayText('');
      setTermsJargon('');
      setCorrectionsDictionary([]);
      setStatus('active');
      setRules([]);
      setMaterials([]);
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

  function applyParsedBrief(parsed: Awaited<ReturnType<typeof parseCampaignBriefApi>>) {
    if (parsed.name && !name.trim()) setName(parsed.name);
    else if (parsed.name && !editingCampaign) setName(parsed.name);

    if (parsed.link) setLink(parsed.link);
    if (parsed.payPer1kViews !== null) setPayPer1kViews(String(parsed.payPer1kViews));
    if (parsed.budget !== null) setBudget(String(parsed.budget));
    if (parsed.deadline) setDeadline(parsed.deadline);
    if (parsed.sourceFootageLink) setSourceFootageLink(parsed.sourceFootageLink);
    if (parsed.allowedPlatforms.length > 0) setAllowedPlatforms(parsed.allowedPlatforms);

    if (parsed.rules.length > 0) {
      setRules((prev) => {
        const existingLower = new Set(prev.map((r) => r.ruleText.toLowerCase()));
        const additions = parsed.rules.filter((r) => !existingLower.has(r.ruleText.toLowerCase()));
        return [...prev, ...additions];
      });
    }

    setImportNotice(parsed.notes);
  }

  async function processDroppedFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setError(null);
    setImportNotice(null);
    setParsingBrief(true);

    let extractedBriefCount = 0;
    let addedVideoCount = 0;
    let addedAssetCount = 0;

    try {
      const nextMaterials: CampaignMaterialInput[] = [];

      for (const file of files) {
        const materialType = classifyMaterial(file);
        const resolvedPath = getLocalFilePath(file);
        const ext = getFileExtension(file.name);

        nextMaterials.push({
          fileName: file.name,
          filePath: resolvedPath,
          materialType,
          fileSize: file.size,
          notes:
            materialType === 'video'
              ? 'Video footage (auto-imports into Clip Studio)'
              : materialType === 'brief'
                ? 'Campaign rules / brief'
                : 'Campaign asset',
        });

        if (materialType === 'video') {
          addedVideoCount += 1;
        } else if (materialType === 'asset') {
          addedAssetCount += 1;
        } else {
          extractedBriefCount += 1;
          if (ext === '.pdf' || file.type === 'application/pdf') {
            const base64Pdf = await readFileAsBase64(file);
            const parsed = await parseCampaignBriefApi({
              fileName: file.name,
              base64Pdf,
            });
            applyParsedBrief(parsed);
          } else {
            const rawText = await file.text();
            setBriefPasteText((prev) => (prev ? `${prev}\n\n${rawText}` : rawText).slice(0, 12000));
            const parsed = await parseCampaignBriefApi({
              fileName: file.name,
              text: rawText,
            });
            applyParsedBrief(parsed);
          }
        }
      }

      setMaterials((prev) => {
        const seen = new Set(prev.map((m) => `${m.fileName}|${m.filePath}`));
        const uniqueNew = nextMaterials.filter((m) => !seen.has(`${m.fileName}|${m.filePath}`));
        return [...prev, ...uniqueNew];
      });

      const summaryParts: string[] = [];
      if (extractedBriefCount > 0) summaryParts.push(`parsed ${extractedBriefCount} brief/rules file(s)`);
      if (addedVideoCount > 0) summaryParts.push(`attached ${addedVideoCount} video(s) for Clip Studio`);
      if (addedAssetCount > 0) summaryParts.push(`attached ${addedAssetCount} brand/asset file(s)`);
      if (summaryParts.length > 0 && extractedBriefCount === 0) {
        setImportNotice(`Attached campaign materials: ${summaryParts.join(', ')}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to process dropped campaign file.');
    } finally {
      setParsingBrief(false);
      if (filePickerRef.current) filePickerRef.current.value = '';
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    if (e.target.files) {
      await processDroppedFiles(e.target.files);
    }
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) {
      await processDroppedFiles(e.dataTransfer.files);
    }
  }

  async function handleParsePastedBrief() {
    if (!briefPasteText.trim()) {
      setError('Paste the copied campaign rules/description or drop a rules file first.');
      return;
    }
    setError(null);
    setImportNotice(null);
    setParsingBrief(true);
    try {
      const parsed = await parseCampaignBriefApi({ text: briefPasteText });
      applyParsedBrief(parsed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse campaign brief.');
    } finally {
      setParsingBrief(false);
    }
  }

  function removeMaterial(index: number) {
    setMaterials((prev) => prev.filter((_, i) => i !== index));
  }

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

  function handleAddCorrectionPair() {
    const heard = newHeardTerm.trim();
    const correct = newCorrectTerm.trim();
    if (!heard || !correct) return;
    setCorrectionsDictionary((prev) => {
      const idx = prev.findIndex((p) => p.heard.toLowerCase() === heard.toLowerCase());
      if (idx >= 0) {
        return prev.map((p, i) => (i === idx ? { heard, correct } : p));
      }
      return [...prev, { heard, correct }];
    });
    setNewHeardTerm('');
    setNewCorrectTerm('');
  }

  function removeCorrectionPair(index: number) {
    setCorrectionsDictionary((prev) => prev.filter((_, idx) => idx !== index));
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

  async function saveCampaignFlow(openClipStudio: boolean) {
    setError(null);

    if (!name.trim()) {
      setError('Please enter a campaign name (or drop a campaign brief/rules file above).');
      return;
    }

    const finalPlatforms =
      allowedPlatforms.length > 0 ? allowedPlatforms : (['TikTok', 'YouTube Shorts'] as Platform[]);
    const parsedPay = payPer1kViews.trim() === '' ? 0 : Number(payPer1kViews);
    const parsedBudget = budget.trim() === '' ? 0 : Number(budget);
    const finalDeadline = deadline.trim() || getDefaultDeadline();

    if (!Number.isFinite(parsedPay) || parsedPay < 0) {
      setError('Pay per 1,000 views must be a valid non-negative number.');
      return;
    }
    if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
      setError('Budget must be a valid non-negative number.');
      return;
    }

    const existingIds = new Set((editingCampaign?.materials ?? []).map((m) => m.id));
    const newVideoMaterials = materials.filter(
      (m) => m.materialType === 'video' && (!m.id || !existingIds.has(m.id))
    );

    setSubmitting(true);
    try {
      await onSubmit(
        {
          name: name.trim(),
          link: link.trim(),
          payPer1kViews: parsedPay,
          budget: parsedBudget,
          allowedPlatforms: finalPlatforms,
          deadline: finalDeadline,
          sourceFootageLink: sourceFootageLink.trim(),
          requiredOverlayText: requiredOverlayText.trim(),
          termsJargon: termsJargon.trim(),
          correctionsDictionary: correctionsDictionary
            .map((c) => ({ heard: c.heard.trim(), correct: c.correct.trim() }))
            .filter((c) => c.heard && c.correct),
          status,
          rules,
          materials,
        },
        editingCampaign?.id,
        { openClipStudio, newVideoMaterials }
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save campaign.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    await saveCampaignFlow(false);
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

          {/* Quick Import: Campaign Rules Files & Given Materials */}
          <section className="rounded-lg border border-blue-500/30 bg-[#0B0F17] p-4 space-y-3">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-300">
                  <Wand2 className="h-3.5 w-3.5" />
                  <span>Quick Import: Campaign Rules & Given Materials</span>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Drop rules files (<span className="font-mono-tabular">.txt, .md, .pdf, .json</span>), creator footage (<span className="font-mono-tabular">.mp4, .mov</span>), or logos — or paste the campaign page text below to auto-fill everything.
                </p>
              </div>
              <input
                ref={filePickerRef}
                type="file"
                multiple
                onChange={handleFileSelect}
                className="hidden"
                id="campaign-files-input"
              />
              <label
                htmlFor="campaign-files-input"
                className="inline-flex items-center gap-1.5 rounded-md border border-blue-500/40 bg-blue-600/20 px-3 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-600/30 cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>{parsingBrief ? 'Reading...' : 'Choose Campaign Files'}</span>
              </label>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              className={`rounded-md border border-dashed px-3 py-2.5 text-center text-xs transition-colors ${
                dragOver
                  ? 'border-blue-400 bg-blue-500/15 text-blue-200'
                  : 'border-slate-700 bg-[#111827]/70 text-slate-400'
              }`}
            >
              Drag &amp; drop rules sheets, VOD videos, watermarks, or campaign materials here
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="camp-brief-paste" className="text-[11px] font-medium text-slate-400">
                  Or paste copied rules / campaign details (from Whop, Discord, Notion):
                </label>
                <button
                  type="button"
                  disabled={parsingBrief || !briefPasteText.trim()}
                  onClick={handleParsePastedBrief}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-45 transition-colors whitespace-nowrap"
                >
                  <Sparkles className="h-3 w-3 text-blue-400" />
                  <span>{parsingBrief ? 'Extracting...' : 'Auto-Extract Rules & Details'}</span>
                </button>
              </div>
              <textarea
                id="camp-brief-paste"
                rows={3}
                value={briefPasteText}
                onChange={(e) => setBriefPasteText(e.target.value)}
                placeholder="Paste the Cliphouse campaign text here (rate, prize pool, Google Drive link, rules) and click Auto-Extract..."
                className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            {importNotice && (
              <div className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                {importNotice}
              </div>
            )}

            {materials.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <div className="text-[11px] font-medium text-slate-300">
                  Attached Campaign Files &amp; Materials ({materials.length})
                </div>
                <ul className="divide-y divide-slate-800 rounded-md border border-slate-800 bg-[#111827]">
                  {materials.map((mat, idx) => (
                    <li
                      key={`${mat.fileName}-${idx}`}
                      className="flex items-center gap-2.5 px-3 py-2 text-xs"
                    >
                      {mat.materialType === 'video' ? (
                        <FileVideo className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                      ) : mat.materialType === 'brief' ? (
                        <FileText className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <Package className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-slate-200">{mat.fileName}</div>
                        <div className="text-[11px] text-slate-500 truncate">
                          {mat.materialType === 'video'
                            ? 'Video — will auto-import to Clip Studio'
                            : mat.notes || mat.materialType}
                          {mat.fileSize ? ` · ${formatFileSize(mat.fileSize)}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeMaterial(idx)}
                        aria-label={`Remove ${mat.fileName}`}
                        className="rounded p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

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
                placeholder="e.g. Cliphouse — Viral Shorts Campaign"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="sm:col-span-2">
              <div className="flex items-center justify-between mb-1.5 gap-2">
                <label htmlFor="camp-link" className="block text-xs font-medium text-slate-300">
                  Whop Campaign Link (Optional)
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
                value={payPer1kViews}
                onChange={(e) => setPayPer1kViews(e.target.value)}
                placeholder="0.00"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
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
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                placeholder="0"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div>
              <label htmlFor="camp-deadline" className="block text-xs font-medium text-slate-300 mb-1.5">
                Deadline
              </label>
              <input
                id="camp-deadline"
                type="date"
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

            <div className="sm:col-span-2">
              <label htmlFor="camp-required-text" className="block text-xs font-medium text-slate-300 mb-1.5">
                Required On-Screen Text (Optional — whole clip)
              </label>
              <input
                id="camp-required-text"
                type="text"
                maxLength={240}
                value={requiredOverlayText}
                onChange={(e) => setRequiredOverlayText(e.target.value)}
                placeholder="Leave empty unless campaign requires permanent text (e.g. #ad or @brand)"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Empty by default. Shown centered below the top UI for the entire clip, wrapping across lines without overlapping hooks or captions.
              </p>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="camp-terms-jargon" className="block text-xs font-medium text-slate-300 mb-1.5">
                Names &amp; Jargon (Transcription Hints)
              </label>
              <input
                id="camp-terms-jargon"
                type="text"
                maxLength={500}
                value={termsJargon}
                onChange={(e) => setTermsJargon(e.target.value)}
                placeholder="Comma-separated names, brands, or slang (e.g. Chalamet, Arrakis, Whop, Bene Gesserit)"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Passed directly into faster-whisper prompts so unusual names and campaign slang transcribe accurately.
              </p>
            </div>

            {/* Allowed Platforms */}
            <div className="sm:col-span-2">
              <span className="block text-xs font-medium text-slate-300 mb-2">
                Allowed Platforms (defaults to TikTok &amp; YouTube Shorts if none selected)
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

          {/* Transcript Corrections Dictionary */}
          <div className="border-t border-slate-800 pt-5 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-medium text-slate-300">
                Corrections Dictionary ({correctionsDictionary.length})
              </span>
              <span className="text-xs text-slate-500">
                Heard &rarr; right spelling, auto-applied on future clips
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <input
                type="text"
                value={newHeardTerm}
                onChange={(e) => setNewHeardTerm(e.target.value)}
                placeholder="Heard / wrong (e.g. Arakas)"
                aria-label="Misheard term"
                className="sm:col-span-5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <input
                type="text"
                value={newCorrectTerm}
                onChange={(e) => setNewCorrectTerm(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCorrectionPair();
                  }
                }}
                placeholder="Correct spelling (e.g. Arrakis)"
                aria-label="Correct spelling"
                className="sm:col-span-5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <button
                type="button"
                onClick={handleAddCorrectionPair}
                disabled={!newHeardTerm.trim() || !newCorrectTerm.trim()}
                className="sm:col-span-2 inline-flex items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-45 transition-colors whitespace-nowrap"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add</span>
              </button>
            </div>

            {correctionsDictionary.length > 0 && (
              <ul className="divide-y divide-slate-800 border border-slate-800 rounded-md bg-[#0B0F17]">
                {correctionsDictionary.map((pair, idx) => (
                  <li key={`${pair.heard}-${idx}`} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                    <div className="flex items-center gap-2 min-w-0 font-mono-tabular">
                      <span className="text-amber-300 truncate">{pair.heard}</span>
                      <span className="text-slate-500">&rarr;</span>
                      <span className="text-emerald-300 font-semibold truncate">{pair.correct}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeCorrectionPair(idx)}
                      aria-label={`Remove correction ${pair.heard}`}
                      className="rounded p-1 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Checklist Rules Builder */}
          <div className="border-t border-slate-800 pt-5 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-medium text-slate-300">
                Rules Checklist ({rules.length})
              </span>
              <span className="text-xs text-slate-500">
                Each rule becomes a checkable item in Clip Studio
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
          <div className="flex items-center justify-end gap-2.5 border-t border-slate-800 pt-4 flex-wrap">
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
              className="rounded-md border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50 transition-colors"
            >
              {submitting
                ? 'Saving...'
                : editingCampaign
                  ? 'Save Changes'
                  : 'Create Campaign'}
            </button>
            {!editingCampaign && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => saveCampaignFlow(true)}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors"
              >
                <Scissors className="h-4 w-4" />
                <span>Save &amp; Open Clip Studio</span>
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

