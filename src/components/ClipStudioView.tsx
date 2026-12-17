import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  FileVideo,
  FolderPlus,
  Layers,
  Link2,
  ListChecks,
  Pause,
  Play,
  Plus,
  Scissors,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Stamp,
  StopCircle,
  Trash2,
  Upload,
  Volume2,
  Wand2,
  Zap,
  ZoomIn,
} from 'lucide-react';
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  autoEditCandidateApi,
  autoEditClipApi,
  createClipApi,
  deleteClipApi,
  deleteSourceVideoApi,
  downloadFootageApi,
  exportClipApi,
  fetchClips,
  fetchLocalSettings,
  fetchSourceVideos,
  generateAiDraftApi,
  generatePostingPackApi,
  getLocalFilePath,
  getVideoStreamUrl,
  importSourceVideoApi,
  previewClipFramingApi,
  previewClipSilenceApi,
  runFinalCheckApi,
  snapBoundaryApi,
  suggestKeyMomentApi,
  toggleClipRuleApi,
  transcribeSourceVideoApi,
  updateCampaignApi,
  updateClipApi,
  updateSourceVideoTermsApi,
} from '../api/client';
import { getActiveCaptionSlice } from '../shared/captions';
import { clampCandidateEditWindow, parseCampaignLengthBounds } from '../shared/clipRules';
import type {
  AutoFindCandidate,
  AutoFindJobStatus,
  Campaign,
  CaptionStyle,
  Clip,
  CropFocus,
  FinalCheckResult,
  FinalCheckWarningCode,
  FramingPreviewResult,
  KeyMomentSlowMo,
  KeyMomentSuggestion,
  PostingPackResult,
  SilenceTrimPreviewResult,
  SourceVideo,
  TranscriptSegmentSuggestion,
  TranscriptWordTiming,
  VideoLayoutMode,
  VideoTypeOption,
  VideoZoomMode,
} from '../types/clipper';

interface ClipStudioViewProps {
  campaigns: Campaign[];
  onWorkspaceChanged: () => Promise<void>;
  onCreateCampaign: () => void;
  onSendToPublishQueue?: (clip: Clip) => Promise<void>;
  studioActiveVideoId: string | null;
  onSelectStudioVideoId: (videoId: string | null) => void;
  videoTypeOption: VideoTypeOption;
  onVideoTypeOptionChange: (videoType: VideoTypeOption) => void;
  autoFindJob: AutoFindJobStatus | null;
  autoFindResultsByVideo: Record<string, AutoFindJobStatus>;
  autoFindNotice: string | null;
  autoFindError: string | null;
  onClearAutoFindFeedback: () => void;
  onStartAutoFind: (videoId: string, campaignId: string, videoType: VideoTypeOption) => Promise<void>;
  onCancelAutoFind: () => Promise<void>;
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, seconds);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe % 1) * 10);
  return `${mins}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function campaignRequiresLogoOverlayClient(campaign: Campaign | null | undefined): boolean {
  if (!campaign) return false;
  for (const r of campaign.rules) {
    const text = (r.ruleText || '').toLowerCase();
    if (!text) continue;
    if (
      /\b(?:no|without|avoid|never|don't|do not|remove)\b[^.]{0,25}\b(?:logo|watermark|badge|bug)\b/.test(
        text
      )
    ) {
      continue;
    }
    if (/\b(?:logo|watermark|corner bug|brand bug|brand mark)\b/.test(text)) {
      return true;
    }
  }
  return false;
}

function getRequiredLogoOverlayClientPath(campaign: Campaign | null | undefined): string {
  if (!campaign || !campaignRequiresLogoOverlayClient(campaign)) return '';
  const matched = campaign.materials.find(
    (m) =>
      (m.materialType === 'asset' || /\.(png|jpe?g|webp)$/i.test(m.filePath || m.fileName)) &&
      /\.(png|jpe?g|webp)$/i.test(m.filePath || m.fileName)
  );
  return matched ? matched.filePath || matched.fileName || '' : '';
}

function readBrowserVideoMetadata(file: File): Promise<{
  objectUrl: string;
  durationSeconds: number;
  width: number;
  height: number;
}> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const probeEl = document.createElement('video');
    probeEl.preload = 'metadata';
    probeEl.onloadedmetadata = () => {
      resolve({
        objectUrl,
        durationSeconds: Number.isFinite(probeEl.duration) && probeEl.duration > 0 ? Math.round(probeEl.duration * 10) / 10 : 0,
        width: probeEl.videoWidth || 0,
        height: probeEl.videoHeight || 0,
      });
    };
    probeEl.onerror = () => {
      resolve({
        objectUrl,
        durationSeconds: 0,
        width: 0,
        height: 0,
      });
    };
    probeEl.src = objectUrl;
  });
}

export function ClipStudioView({
  campaigns,
  onWorkspaceChanged,
  onCreateCampaign,
  onSendToPublishQueue,
  studioActiveVideoId,
  onSelectStudioVideoId,
  videoTypeOption,
  onVideoTypeOptionChange,
  autoFindJob,
  autoFindResultsByVideo,
  autoFindNotice,
  autoFindError,
  onClearAutoFindFeedback,
  onStartAutoFind,
  onCancelAutoFind,
}: ClipStudioViewProps) {
  const [videos, setVideos] = useState<SourceVideo[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Import state
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>('');
  const [localPathInput, setLocalPathInput] = useState('');
  const [footageUrlInput, setFootageUrlInput] = useState('');
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [downloadingUrl, setDownloadingUrl] = useState(false);
  const [mediaMode, setMediaMode] = useState<'mock' | 'local'>('mock');

  // Browser session ObjectURLs keyed by sourceVideo.id
  const [videoBlobUrls, setVideoBlobUrls] = useState<Record<string, string>>({});

  // Active selection
  const activeVideoId = studioActiveVideoId;
  const setActiveVideoId = onSelectStudioVideoId;
  const [activeClipId, setActiveClipId] = useState<string | null>(null);
  const [transcribingId, setTranscribingId] = useState<string | null>(null);
  const autoFindingId = autoFindJob?.status === 'running' ? autoFindJob.videoId : null;

  // Clip editor draft state
  const [draftTitle, setDraftTitle] = useState('');
  const [draftStart, setDraftStart] = useState('0');
  const [draftEnd, setDraftEnd] = useState('30');
  const [draftTranscript, setDraftTranscript] = useState('');
  const [draftCaptionStyle, setDraftCaptionStyle] = useState<CaptionStyle>('bold-bottom');
  const [draftCaptionsEnabled, setDraftCaptionsEnabled] = useState(true);
  const [draftCropFocus, setDraftCropFocus] = useState<CropFocus>('center');
  const [draftCropFocusX, setDraftCropFocusX] = useState<number>(0.5);
  const [draftTrimSilence, setDraftTrimSilence] = useState(false);
  const [draftHookText, setDraftHookText] = useState('');
  const [draftPostCaption, setDraftPostCaption] = useState('');
  const [draftZoomMode, setDraftZoomMode] = useState<VideoZoomMode>('none');
  const [draftLayoutMode, setDraftLayoutMode] = useState<VideoLayoutMode>('single');
  const [draftOverlayAssetPath, setDraftOverlayAssetPath] = useState('');
  const [draftLoudnessNormalize, setDraftLoudnessNormalize] = useState(true);
  const [showAdvancedEdits, setShowAdvancedEdits] = useState(false);
  const [draftKmStart, setDraftKmStart] = useState('');
  const [draftKmEnd, setDraftKmEnd] = useState('');
  const [draftKmSlowMo, setDraftKmSlowMo] = useState<KeyMomentSlowMo>(1);
  const [draftKmZoom, setDraftKmZoom] = useState(false);
  const [draftZoomCenterX, setDraftZoomCenterX] = useState(0.5);
  const [draftZoomCenterY, setDraftZoomCenterY] = useState(0.5);
  const [suggestingKm, setSuggestingKm] = useState(false);
  const [kmSuggestion, setKmSuggestion] = useState<KeyMomentSuggestion | null>(null);
  const [savingClip, setSavingClip] = useState(false);
  const [exportingClip, setExportingClip] = useState(false);
  const [runningFinalCheck, setRunningFinalCheck] = useState(false);
  const [finalCheckByClipId, setFinalCheckByClipId] = useState<Record<string, FinalCheckResult>>({});
  const [autoEditingCandidateId, setAutoEditingCandidateId] = useState<string | null>(null);
  const [autoEditingActiveClip, setAutoEditingActiveClip] = useState(false);
  const [confirmDeleteClipId, setConfirmDeleteClipId] = useState<string | null>(null);
  const [draftingHooks, setDraftingHooks] = useState(false);
  const [hookSuggestions, setHookSuggestions] = useState<string[]>([]);
  const [hookModelNote, setHookModelNote] = useState<string | null>(null);

  // Phases 2-4 Studio state: Jargon hints, Clip Plan edits, Framing preview, Silence preview, Proofreader
  const [videoTermsById, setVideoTermsById] = useState<Record<string, string>>({});
  const [savingTermsId, setSavingTermsId] = useState<string | null>(null);
  const [candidateEditsById, setCandidateEditsById] = useState<
    Record<string, { title?: string; startSeconds?: number; endSeconds?: number }>
  >({});
  const [snappingCandidateId, setSnappingCandidateId] = useState<string | null>(null);
  const [showSafeZoneOverlay, setShowSafeZoneOverlay] = useState(false);
  const [framingPreview, setFramingPreview] = useState<FramingPreviewResult | null>(null);
  const [loadingFramingPreview, setLoadingFramingPreview] = useState(false);
  const [silencePreview, setSilencePreview] = useState<SilenceTrimPreviewResult | null>(null);
  const [loadingSilencePreview, setLoadingSilencePreview] = useState(false);
  const [activeFixToken, setActiveFixToken] = useState<{
    wordIndex: number;
    originalWord: string;
    probability?: number;
  } | null>(null);
  const [replacementWordInput, setReplacementWordInput] = useState('');
  const [savingDictionaryFix, setSavingDictionaryFix] = useState(false);

  // Batch multi-clip & Posting Pack state
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Record<string, boolean>>({});
  const [batchCreatingMode, setBatchCreatingMode] = useState<'draft' | 'auto-edit' | null>(null);
  const [batchCreateProgress, setBatchCreateProgress] = useState<string | null>(null);
  const [selectedClipIds, setSelectedClipIds] = useState<Record<string, boolean>>({});
  const [batchExporting, setBatchExporting] = useState(false);
  const [batchExportProgress, setBatchExportProgress] = useState<string | null>(null);
  const [postingPack, setPostingPack] = useState<PostingPackResult | null>(null);
  const [buildingPostingPack, setBuildingPostingPack] = useState(false);
  const [copiedPostingText, setCopiedPostingText] = useState<string | null>(null);

  // 9:16 Video monitor playback state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachFileInputRef = useRef<HTMLInputElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSeconds, setPlayheadSeconds] = useState(0);

  const loadStudioData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [vidList, clipList] = await Promise.all([fetchSourceVideos(), fetchClips()]);
      setVideos(vidList);
      setClips(clipList);
      if (!studioActiveVideoId && vidList[0]?.id) {
        onSelectStudioVideoId(vidList[0].id);
      }
      setActiveClipId((prev) => prev ?? clipList[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Clip Studio data.');
    } finally {
      setLoading(false);
    }
  }, [studioActiveVideoId, onSelectStudioVideoId]);

  useEffect(() => {
    loadStudioData();
    fetchLocalSettings()
      .then((s) => setMediaMode(s.mediaMode))
      .catch(() => {});
  }, [loadStudioData]);

  useEffect(() => {
    if (!selectedCampaignId && campaigns.length > 0) {
      setSelectedCampaignId(campaigns[0].id);
    }
  }, [campaigns, selectedCampaignId]);

  const selectedCampaign = useMemo(
    () => campaigns.find((c) => c.id === selectedCampaignId) ?? null,
    [campaigns, selectedCampaignId]
  );

  const activeVideo = useMemo(
    () => videos.find((v) => v.id === activeVideoId) ?? null,
    [videos, activeVideoId]
  );

  const activeClip = useMemo(
    () => clips.find((c) => c.id === activeClipId) ?? null,
    [clips, activeClipId]
  );

  const activeClipCampaign = useMemo(
    () => (activeClip ? campaigns.find((c) => c.id === activeClip.campaignId) ?? null : null),
    [activeClip, campaigns]
  );

  const imageAssetsForActiveClip = useMemo(
    () =>
      (activeClipCampaign?.materials ?? []).filter((m) =>
        /\.(png|jpe?g|webp)$/i.test(m.filePath || m.fileName)
      ),
    [activeClipCampaign]
  );

  const syncDraftFromClip = useCallback((clip: Clip) => {
    setDraftTitle(clip.title);
    setDraftStart(String(clip.startSeconds));
    setDraftEnd(String(clip.endSeconds));
    setDraftTranscript(clip.transcriptText);
    setDraftCaptionStyle(clip.captionStyle);
    setDraftCaptionsEnabled(clip.captionsEnabled);
    setDraftCropFocus(clip.cropFocus);
    setDraftCropFocusX(
      typeof clip.cropFocusX === 'number' && Number.isFinite(clip.cropFocusX)
        ? clip.cropFocusX
        : clip.cropFocus === 'left'
          ? 0
          : clip.cropFocus === 'right'
            ? 1
            : 0.5
    );
    setDraftTrimSilence(clip.trimSilence);
    setDraftHookText(clip.hookText || '');
    setDraftPostCaption(clip.postCaption || '');
    setDraftZoomMode(clip.zoomMode || 'none');
    setDraftLayoutMode(clip.layoutMode || 'single');
    setDraftOverlayAssetPath(clip.overlayAssetPath || '');
    setDraftLoudnessNormalize(clip.loudnessNormalize !== false);
    setShowAdvancedEdits(
      Boolean(
        clip.trimSilence ||
          (clip.zoomMode && clip.zoomMode !== 'none') ||
          clip.layoutMode === 'split-screen' ||
          (clip.hookText && clip.hookText.trim()) ||
          clip.keyMomentZoom ||
          clip.keyMomentSlowMo < 1
      )
    );
    setDraftKmStart(
      clip.keyMomentStart !== null && clip.keyMomentStart !== undefined
        ? String(clip.keyMomentStart)
        : ''
    );
    setDraftKmEnd(
      clip.keyMomentEnd !== null && clip.keyMomentEnd !== undefined
        ? String(clip.keyMomentEnd)
        : ''
    );
    setDraftKmSlowMo(clip.keyMomentSlowMo || 1);
    setDraftKmZoom(Boolean(clip.keyMomentZoom));
    setDraftZoomCenterX(Number.isFinite(clip.zoomCenterX) ? clip.zoomCenterX : 0.5);
    setDraftZoomCenterY(Number.isFinite(clip.zoomCenterY) ? clip.zoomCenterY : 0.5);
    setKmSuggestion(null);
    setFramingPreview(null);
    setSilencePreview(null);
    setActiveFixToken(null);
    setReplacementWordInput('');
    setPlayheadSeconds(clip.startSeconds);
    setIsPlaying(false);
    setConfirmDeleteClipId(null);
    setHookSuggestions([]);
    setHookModelNote(null);

    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.currentTime = clip.startSeconds;
    }
  }, []);

  // Sync draft state when activeClip changes
  useEffect(() => {
    if (!activeClip) return;
    syncDraftFromClip(activeClip);
  }, [activeClip?.id, syncDraftFromClip]);

  const activePreviewUrl = useMemo(() => {
    if (!activeClip) return null;
    if (activeClip.sourceVideoId && videoBlobUrls[activeClip.sourceVideoId]) {
      return videoBlobUrls[activeClip.sourceVideoId];
    }
    if (activeVideo && videoBlobUrls[activeVideo.id]) {
      return videoBlobUrls[activeVideo.id];
    }
    const streamSourceId = activeClip.sourceVideoId || activeVideo?.id;
    if (mediaMode === 'local' && streamSourceId) {
      return getVideoStreamUrl(streamSourceId);
    }
    return null;
  }, [activeClip, activeVideo, videoBlobUrls, mediaMode]);

  function stripSurroundingQuotes(value: string): string {
    return value.trim().replace(/^["']+|["']+$/g, '').trim();
  }

  function handleFilePicked(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    const prevPickedPath = pickedFile ? getLocalFilePath(pickedFile) : '';
    const currentInput = stripSurroundingQuotes(localPathInput);
    setPickedFile(file);
    if (file && (!currentInput || (prevPickedPath && currentInput === prevPickedPath))) {
      setLocalPathInput(getLocalFilePath(file));
    }
  }

  async function handleImportVideo() {
    setError(null);
    setNotice(null);

    const typedPath = stripSurroundingQuotes(localPathInput);

    if (!pickedFile && !typedPath) {
      setError('Choose a local video file or enter a local file path to import.');
      return;
    }

    setImporting(true);
    try {
      let objectUrl: string | null = null;
      let durationSeconds: number | undefined;
      let width: number | undefined;
      let height: number | undefined;

      if (pickedFile) {
        const meta = await readBrowserVideoMetadata(pickedFile);
        objectUrl = meta.objectUrl;
        durationSeconds = meta.durationSeconds;
        width = meta.width;
        height = meta.height;
      }

      const resolvedPickedPath = pickedFile ? getLocalFilePath(pickedFile) : '';
      const fileName = pickedFile?.name || typedPath.split(/[/\\]/).pop() || 'video.mp4';
      const filePath = typedPath || resolvedPickedPath || fileName;

      const { video, probe } = await importSourceVideoApi({
        campaignId: selectedCampaignId || null,
        fileName,
        filePath,
        durationSeconds,
        width,
        height,
      });

      if (objectUrl) {
        setVideoBlobUrls((prev) => ({ ...prev, [video.id]: objectUrl }));
      }

      setVideos((prev) => [video, ...prev]);
      setActiveVideoId(video.id);
      setPickedFile(null);
      setLocalPathInput('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      setNotice(
        `Imported "${video.fileName}" (${
          probe.width && probe.height ? `${probe.width}x${probe.height}` : 'Unknown res'
        }, ${
          probe.durationSeconds ? formatTime(probe.durationSeconds) : 'Unknown duration'
        }${probe.isEstimated ? ', Preview estimate' : ''}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import video.');
    } finally {
      setImporting(false);
    }
  }

  async function handleDownloadFromUrl() {
    setError(null);
    setNotice(null);
    const trimmed = footageUrlInput.trim();
    if (!trimmed) {
      setError('Enter an http:// or https:// VOD URL to download via yt-dlp.');
      return;
    }

    setDownloadingUrl(true);
    try {
      const { video, download, probe } = await downloadFootageApi({
        url: trimmed,
        campaignId: selectedCampaignId || null,
      });
      setVideos((prev) => [video, ...prev]);
      setActiveVideoId(video.id);
      setFootageUrlInput('');
      setNotice(
        `Ready "${video.fileName}" (${
          probe.width && probe.height ? `${probe.width}x${probe.height}` : 'Unknown res'
        }, ${
          probe.durationSeconds ? formatTime(probe.durationSeconds) : 'Unknown duration'
        }${probe.isEstimated ? ', Preview estimate' : ''}) · ${download.notes}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download footage from URL.');
    } finally {
      setDownloadingUrl(false);
    }
  }

  async function handleAttachPreviewFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !activeClip?.sourceVideoId) return;
    const meta = await readBrowserVideoMetadata(file);
    setVideoBlobUrls((prev) => ({ ...prev, [activeClip.sourceVideoId!]: meta.objectUrl }));
    setNotice(`Attached "${file.name}" for live 9:16 preview playback.`);
  }

  function getVideoTermsValue(video: SourceVideo): string {
    if (Object.prototype.hasOwnProperty.call(videoTermsById, video.id)) {
      return videoTermsById[video.id];
    }
    return video.termsJargon || '';
  }

  async function handleSaveVideoTerms(video: SourceVideo) {
    const terms = getVideoTermsValue(video).trim();
    setSavingTermsId(video.id);
    setError(null);
    try {
      const updated = await updateSourceVideoTermsApi(video.id, terms);
      setVideos((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
      setNotice(`Saved transcription jargon hints for "${updated.fileName}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save video terms.');
    } finally {
      setSavingTermsId(null);
    }
  }

  async function handleTranscribe(video: SourceVideo) {
    setError(null);
    setNotice(null);
    setTranscribingId(video.id);
    try {
      const termsJargon = getVideoTermsValue(video).trim();
      const { video: updatedVideo, transcription } = await transcribeSourceVideoApi(video.id, {
        termsJargon,
        videoType: videoTypeOption,
      });
      setVideos((prev) => prev.map((v) => (v.id === updatedVideo.id ? updatedVideo : v)));
      setActiveVideoId(updatedVideo.id);
      setNotice(
        `Transcribed "${updatedVideo.fileName}" (${transcription.segments.length} suggested segments · ${transcription.notes})`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to transcribe video.');
    } finally {
      setTranscribingId(null);
    }
  }

  useEffect(() => {
    if (autoFindNotice) {
      setNotice(autoFindNotice);
      fetchSourceVideos()
        .then((refreshed) => setVideos(refreshed))
        .catch(() => {});
      onClearAutoFindFeedback();
    }
  }, [autoFindNotice, onClearAutoFindFeedback]);

  useEffect(() => {
    if (autoFindError) {
      setError(autoFindError);
      onClearAutoFindFeedback();
    }
  }, [autoFindError, onClearAutoFindFeedback]);

  async function handleAutoFindClips(video: SourceVideo) {
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create or select a campaign before running Auto-Find Clips.');
      return;
    }

    try {
      await onStartAutoFind(video.id, targetCampaignId, videoTypeOption);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-Find Clips failed.');
    }
  }

  async function handleCancelAutoFind() {
    if (!autoFindJob || autoFindJob.status !== 'running') return;
    try {
      await onCancelAutoFind();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel Auto-Find Clips.');
    }
  }

  async function handleDeleteVideo(videoId: string) {
    setError(null);
    try {
      await deleteSourceVideoApi(videoId);
      setVideos((prev) => prev.filter((v) => v.id !== videoId));
      if (activeVideoId === videoId) {
        setActiveVideoId(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete imported video.');
    }
  }

  function getEffectiveCandidate(cand: AutoFindCandidate): AutoFindCandidate {
    const edit = candidateEditsById[cand.id];
    if (!edit) return cand;
    return {
      ...cand,
      title: edit.title !== undefined ? edit.title : cand.title || cand.hook,
      hook: edit.title !== undefined ? edit.title : cand.hook,
      startSeconds: edit.startSeconds !== undefined ? edit.startSeconds : cand.startSeconds,
      endSeconds: edit.endSeconds !== undefined ? edit.endSeconds : cand.endSeconds,
    };
  }

  function updateCandidateEdit(
    cand: AutoFindCandidate,
    patch: { title?: string; startSeconds?: number; endSeconds?: number },
    sourceDuration: number | null,
    campaignId?: string | null
  ) {
    const resolvedCampaignId = campaignId || selectedCampaignId || activeVideo?.campaignId || campaigns[0]?.id;
    const targetCampaign = campaigns.find((c) => c.id === resolvedCampaignId);
    const { maxSeconds: campaignMaxSeconds } = parseCampaignLengthBounds(
      (targetCampaign?.rules ?? []).map((r) => r.ruleText)
    );
    setCandidateEditsById((prev) => {
      const cur = prev[cand.id] || {};
      const currentStart = cur.startSeconds ?? cand.startSeconds;
      const currentEnd = cur.endSeconds ?? cand.endSeconds;
      const clamped = clampCandidateEditWindow({
        currentStart,
        currentEnd,
        patchStart: patch.startSeconds,
        patchEnd: patch.endSeconds,
        sourceDuration,
        campaignMaxSeconds,
      });
      return {
        ...prev,
        [cand.id]: {
          ...cur,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          startSeconds: clamped.startSeconds,
          endSeconds: clamped.endSeconds,
        },
      };
    });
  }

  async function handleSnapCandidateBounds(video: SourceVideo, rawCand: AutoFindCandidate) {
    const cand = getEffectiveCandidate(rawCand);
    setSnappingCandidateId(cand.id);
    setError(null);
    try {
      const snapped = await snapBoundaryApi({
        videoId: video.id,
        startSeconds: cand.startSeconds,
        endSeconds: cand.endSeconds,
        sourceDuration: video.durationSeconds,
      });
      updateCandidateEdit(
        rawCand,
        { startSeconds: snapped.startSeconds, endSeconds: snapped.endSeconds },
        video.durationSeconds,
        video.campaignId
      );
      setNotice(
        snapped.notes.length > 0
          ? `Snapped bounds (${formatTime(snapped.startSeconds)} → ${formatTime(snapped.endSeconds)}): ${snapped.notes[0]}`
          : `Snapped bounds to ${formatTime(snapped.startSeconds)} → ${formatTime(snapped.endSeconds)}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to snap clip boundaries.');
    } finally {
      setSnappingCandidateId(null);
    }
  }

  async function handleCreateClipFromCandidate(video: SourceVideo, rawCandidate: AutoFindCandidate) {
    const candidate = getEffectiveCandidate(rawCandidate);
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create a campaign first so the clip can load its campaign rules checklist.');
      return;
    }

    try {
      const targetCampaign = campaigns.find((c) => c.id === targetCampaignId);
      const created = await createClipApi({
        campaignId: targetCampaignId,
        sourceVideoId: video.id,
        title: candidate.title || candidate.hook || `${video.fileName.replace(/\.[^.]+$/, '')} — Moment`,
        sourceFileName: video.fileName,
        sourceFilePath: video.filePath,
        sourceDuration: video.durationSeconds,
        startSeconds: candidate.startSeconds,
        endSeconds: candidate.endSeconds,
        transcriptText: candidate.transcriptText,
        captionStyle: 'bold-bottom',
        captionsEnabled: true,
        cropFocus: 'center',
        cropFocusX: 0.5,
        trimSilence: false,
        hookText: '',
        zoomMode: 'none',
        layoutMode: 'single',
        overlayAssetPath: getRequiredLogoOverlayClientPath(targetCampaign),
        loudnessNormalize: true,
      });

      setClips((prev) => [created, ...prev]);
      setActiveClipId(created.id);
      await onWorkspaceChanged();
      setNotice(`Approved & created Clean Edit draft "${created.title}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create clip draft.');
    }
  }

  async function handleAutoEditCandidate(video: SourceVideo, rawCandidate: AutoFindCandidate) {
    const candidate = getEffectiveCandidate(rawCandidate);
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create a campaign first so Auto-Edit can read its rules.');
      return;
    }

    setAutoEditingCandidateId(candidate.id);
    try {
      const resolvedType = autoFindResultsByVideo[video.id]?.resolvedVideoType;
      const result = await autoEditCandidateApi({
        videoId: video.id,
        campaignId: targetCampaignId,
        startSeconds: candidate.startSeconds,
        endSeconds: candidate.endSeconds,
        hook: candidate.hook,
        transcriptText: candidate.transcriptText,
        title: candidate.title || candidate.hook,
        videoType: resolvedType,
      });
      setClips((prev) => [result.clip, ...prev]);
      setActiveClipId(result.clip.id);
      await onWorkspaceChanged();
      setNotice(result.notes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-Edit candidate failed.');
    } finally {
      setAutoEditingCandidateId(null);
    }
  }

  async function handleAutoEditActiveClip() {
    if (!activeClip) return;
    setError(null);
    setNotice(null);
    setAutoEditingActiveClip(true);
    try {
      const result = await autoEditClipApi(activeClip.id);
      if (!result.keptExisting) {
        const refreshedClips = await fetchClips().catch(() => null);
        const freshClip =
          refreshedClips?.find((c) => c.id === result.clip.id) ?? result.clip;
        if (refreshedClips) {
          setClips(refreshedClips);
        } else {
          setClips((prev) => prev.map((c) => (c.id === freshClip.id ? freshClip : c)));
        }
        syncDraftFromClip(freshClip);
        setFinalCheckByClipId((prev) => {
          const next = { ...prev };
          delete next[freshClip.id];
          return next;
        });
        await onWorkspaceChanged();
        setNotice(result.notes);
      } else {
        setError(result.notes);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-Edit failed.');
    } finally {
      setAutoEditingActiveClip(false);
    }
  }

  async function handleBatchCreateFromCandidates(
    video: SourceVideo,
    candidatesToUse: AutoFindCandidate[],
    mode: 'draft' | 'auto-edit'
  ) {
    if (candidatesToUse.length === 0) return;
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create a campaign first so batch clips can load campaign rules.');
      return;
    }

    setBatchCreatingMode(mode);
    const createdList: Clip[] = [];
    try {
      const resolvedType = autoFindResultsByVideo[video.id]?.resolvedVideoType;
      for (let i = 0; i < candidatesToUse.length; i++) {
        const cand = getEffectiveCandidate(candidatesToUse[i]);
        setBatchCreateProgress(
          `${mode === 'auto-edit' ? 'Auto-Editing' : 'Creating'} ${i + 1}/${candidatesToUse.length}...`
        );
        if (mode === 'auto-edit') {
          const res = await autoEditCandidateApi({
            videoId: video.id,
            campaignId: targetCampaignId,
            startSeconds: cand.startSeconds,
            endSeconds: cand.endSeconds,
            hook: cand.hook,
            transcriptText: cand.transcriptText,
            title: cand.title || cand.hook,
            videoType: resolvedType,
          });
          createdList.push(res.clip);
        } else {
          const targetCampaign = campaigns.find((c) => c.id === targetCampaignId);
          const created = await createClipApi({
            campaignId: targetCampaignId,
            sourceVideoId: video.id,
            title: cand.title || cand.hook || `${video.fileName.replace(/\.[^.]+$/, '')} — Moment ${i + 1}`,
            sourceFileName: video.fileName,
            sourceFilePath: video.filePath,
            sourceDuration: video.durationSeconds,
            startSeconds: cand.startSeconds,
            endSeconds: cand.endSeconds,
            transcriptText: cand.transcriptText,
            captionStyle: 'bold-bottom',
            captionsEnabled: true,
            cropFocus: 'center',
            cropFocusX: 0.5,
            trimSilence: false,
            hookText: '',
            zoomMode: 'none',
            layoutMode: 'single',
            overlayAssetPath: getRequiredLogoOverlayClientPath(targetCampaign),
            loudnessNormalize: true,
          });
          createdList.push(created);
        }
      }

      if (createdList.length > 0) {
        setClips((prev) => [...createdList.slice().reverse(), ...prev]);
        setActiveClipId(createdList[0].id);
        setSelectedClipIds((prev) => {
          const next = { ...prev };
          for (const c of createdList) next[c.id] = true;
          return next;
        });
        await onWorkspaceChanged();
        setNotice(
          `Approved & created ${createdList.length} clips (${mode === 'auto-edit' ? 'Auto-Edited' : 'Clean Edit drafts'}). Select them in Clips below to batch export or build a Posting Pack.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch clip creation failed.');
    } finally {
      setBatchCreatingMode(null);
      setBatchCreateProgress(null);
    }
  }

  async function handleBatchExportSelectedClips() {
    const selected = clips.filter((c) => selectedClipIds[c.id]);
    const targetIds = selected.map((c) => c.id);
    if (targetIds.length === 0) {
      setError('Select one or more clips in the Clips list first.');
      return;
    }
    if (selected.some((c) => c.transcriptIsMock)) {
      setError(
        'Mock transcript (preview only): unselect preview-only clips before batch exporting or building a Posting Pack.'
      );
      return;
    }

    setBatchExporting(true);
    setError(null);
    setNotice(null);
    let exportedCount = 0;
    try {
      for (let i = 0; i < targetIds.length; i++) {
        const cid = targetIds[i];
        setBatchExportProgress(`Exporting ${i + 1}/${targetIds.length}...`);
        if (activeClip?.id === cid) {
          await persistDraftEdits();
        }
        const { clip: exportedClip, finalCheck } = await exportClipApi(cid);
        exportedCount += 1;
        setClips((prev) => prev.map((c) => (c.id === exportedClip.id ? exportedClip : c)));
        if (finalCheck) {
          setFinalCheckByClipId((prev) => ({ ...prev, [exportedClip.id]: finalCheck }));
        }
      }
      await onWorkspaceChanged();
      const pack = await generatePostingPackApi(targetIds);
      setPostingPack(pack);
      setNotice(`Batch exported ${exportedCount} clips (with .srt sidecars and -14 LUFS audio) and built Posting Pack.`);
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} (${exportedCount}/${targetIds.length} exported before stopping).`
          : 'Batch export failed.'
      );
    } finally {
      setBatchExporting(false);
      setBatchExportProgress(null);
    }
  }

  async function handleBuildPostingPack() {
    const checked = clips.filter((c) => selectedClipIds[c.id]);
    if (checked.some((c) => c.transcriptIsMock)) {
      setError(
        'Mock transcript (preview only): unselect preview-only clips before building a Posting Pack.'
      );
      return;
    }
    const targetIds =
      checked.length > 0
        ? checked.map((c) => c.id)
        : clips.filter((c) => c.status === 'ready' && !c.transcriptIsMock).map((c) => c.id);
    const fallbackIds =
      targetIds.length > 0
        ? targetIds
        : activeClip && !activeClip.transcriptIsMock
          ? [activeClip.id]
          : [];
    if (fallbackIds.length === 0) {
      setError('Create or select at least one real-transcript clip to generate a Posting Pack.');
      return;
    }

    setBuildingPostingPack(true);
    setError(null);
    try {
      const pack = await generatePostingPackApi(fallbackIds);
      setPostingPack(pack);
      setNotice(`Built Posting Pack for ${pack.items.length} clip${pack.items.length === 1 ? '' : 's'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to build Posting Pack.');
    } finally {
      setBuildingPostingPack(false);
    }
  }

  function handleCopyPostingText(key: string, text: string) {
    if (!navigator.clipboard?.writeText) return;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedPostingText(key);
        setTimeout(() => setCopiedPostingText((prev) => (prev === key ? null : prev)), 2000);
      })
      .catch(() => {});
  }

  async function handleCreateClipFromSegment(
    video: SourceVideo,
    segment?: TranscriptSegmentSuggestion
  ) {
    setError(null);
    setNotice(null);
    const isMockVideo = Boolean(
      video.transcriptIsMock ||
        video.transcribedDevice.toLowerCase() === 'mock' ||
        video.segments.some((s) => s.isMock) ||
        segment?.isMock
    );
    if (isMockVideo) {
      setError(
        'Mock transcript (preview only): switch to Local mode with faster-whisper before creating exportable clips.'
      );
      return;
    }

    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create a campaign first so the clip can load its campaign rules checklist.');
      return;
    }

    const targetCampaign = campaigns.find((c) => c.id === targetCampaignId);
    const { maxSeconds: campaignMaxSeconds } = parseCampaignLengthBounds(
      (targetCampaign?.rules ?? []).map((r) => r.ruleText)
    );
    const manualDefaultSpan = Math.min(campaignMaxSeconds ?? 30, 30);
    const startSeconds = segment ? segment.startSeconds : 0;
    const endSeconds = segment
      ? segment.endSeconds
      : video.durationSeconds !== null && video.durationSeconds > 0
        ? Math.min(manualDefaultSpan, Math.max(1, video.durationSeconds))
        : manualDefaultSpan;

    try {
      const created = await createClipApi({
        campaignId: targetCampaignId,
        sourceVideoId: video.id,
        title: segment ? segment.title : `${video.fileName.replace(/\.[^.]+$/, '')} — Cut`,
        sourceFileName: video.fileName,
        sourceFilePath: video.filePath,
        sourceDuration: video.durationSeconds,
        startSeconds,
        endSeconds,
        transcriptText: segment ? segment.transcript : '',
        captionStyle: 'bold-bottom',
        captionsEnabled: true,
        cropFocus: 'center',
        trimSilence: false,
        hookText: '',
        zoomMode: 'none',
        layoutMode: 'single',
        overlayAssetPath: getRequiredLogoOverlayClientPath(targetCampaign),
        loudnessNormalize: true,
      });

      setClips((prev) => [created, ...prev]);
      setActiveClipId(created.id);
      await onWorkspaceChanged();
      setNotice(`Added "${created.title}" to clips in progress.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create clip.');
    }
  }

  async function persistDraftEdits(): Promise<Clip | null> {
    if (!activeClip) return null;
    const startVal = Math.max(0, Number(draftStart) || 0);
    const endVal = Math.max(startVal + 0.5, Number(draftEnd) || startVal + 1);
    const parsedKmStart = draftKmStart.trim() ? Number(draftKmStart) : null;
    const parsedKmEnd = draftKmEnd.trim() ? Number(draftKmEnd) : null;
    const validKmStart =
      parsedKmStart !== null && Number.isFinite(parsedKmStart)
        ? Math.max(startVal, Math.min(endVal, parsedKmStart))
        : null;
    const validKmEnd =
      validKmStart !== null && parsedKmEnd !== null && Number.isFinite(parsedKmEnd)
        ? Math.max(validKmStart, Math.min(endVal, validKmStart + 3, parsedKmEnd))
        : null;

    const updated = await updateClipApi(activeClip.id, {
      title: draftTitle.trim() || activeClip.title,
      startSeconds: startVal,
      endSeconds: endVal,
      transcriptText: draftTranscript,
      captionStyle: draftCaptionStyle,
      captionsEnabled: draftCaptionsEnabled,
      cropFocus: draftCropFocus,
      cropFocusX: draftCropFocusX,
      trimSilence: draftTrimSilence,
      hookText: draftHookText.trim(),
      postCaption: draftPostCaption.trim(),
      zoomMode: draftZoomMode,
      layoutMode: draftLayoutMode,
      overlayAssetPath: draftOverlayAssetPath.trim(),
      loudnessNormalize: draftLoudnessNormalize,
      keyMomentStart: validKmStart,
      keyMomentEnd: validKmEnd,
      keyMomentSlowMo: draftKmSlowMo,
      keyMomentZoom: draftKmZoom,
      zoomCenterX: draftZoomCenterX,
      zoomCenterY: draftZoomCenterY,
    });
    setClips((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    return updated;
  }

  function handleApplyCleanEditPreset() {
    setDraftLayoutMode('single');
    setDraftCropFocus('center');
    setDraftCropFocusX(0.5);
    setDraftCaptionsEnabled(true);
    setDraftCaptionStyle('bold-bottom');
    setDraftTrimSilence(false);
    setDraftZoomMode('none');
    setDraftKmZoom(false);
    setDraftKmSlowMo(1);
    setDraftKmStart('');
    setDraftKmEnd('');
    setDraftHookText('');
    setDraftOverlayAssetPath(getRequiredLogoOverlayClientPath(activeClipCampaign));
    setDraftLoudnessNormalize(true);
    setNotice(
      'Applied Clean Edit (recommended) preset: single 9:16, center crop, Bold Bottom captions, -14 LUFS loudness normalization, no extra effects.'
    );
  }

  async function handlePreviewFraming() {
    if (!activeClip) return;
    setLoadingFramingPreview(true);
    setError(null);
    try {
      const startVal = Math.max(0, Number(draftStart) || 0);
      const endVal = Math.max(startVal + 0.5, Number(draftEnd) || startVal + 1);
      const preview = await previewClipFramingApi(activeClip.id, {
        cropFocus: draftCropFocus,
        cropFocusX: draftCropFocusX,
        layoutMode: draftLayoutMode,
        startSeconds: startVal,
        endSeconds: endVal,
        captionsEnabled: draftCaptionsEnabled,
        captionStyle: draftCaptionStyle,
        transcriptText: draftTranscript,
      });
      setFramingPreview(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate 3-frame framing preview.');
    } finally {
      setLoadingFramingPreview(false);
    }
  }

  async function handlePreviewSilence() {
    if (!activeClip) return;
    setLoadingSilencePreview(true);
    setError(null);
    try {
      const startVal = Math.max(0, Number(draftStart) || 0);
      const endVal = Math.max(startVal + 0.5, Number(draftEnd) || startVal + 1);
      const preview = await previewClipSilenceApi(activeClip.id, {
        startSeconds: startVal,
        endSeconds: endVal,
        transcriptText: draftTranscript,
      });
      setSilencePreview(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to preview silence removals.');
    } finally {
      setLoadingSilencePreview(false);
    }
  }

  async function handleApplyProofreadFix(saveToCampaign: boolean) {
    if (!activeClip || !activeFixToken) return;
    const replacement = replacementWordInput.trim();
    if (!replacement) return;

    const words = draftTranscript.trim().split(/\s+/).filter(Boolean);
    if (activeFixToken.wordIndex >= 0 && activeFixToken.wordIndex < words.length) {
      words[activeFixToken.wordIndex] = replacement;
      setDraftTranscript(words.join(' '));
    }

    if (saveToCampaign && activeClipCampaign) {
      const heardCleaned = activeFixToken.originalWord.replace(/^[^\w']+|[^\w']+$/g, '');
      const correctCleaned = replacement.replace(/^[^\w']+|[^\w']+$/g, '');
      if (heardCleaned && correctCleaned && heardCleaned.toLowerCase() !== correctCleaned.toLowerCase()) {
        setSavingDictionaryFix(true);
        try {
          const currentDict = activeClipCampaign.correctionsDictionary ?? [];
          const existingIdx = currentDict.findIndex(
            (e) => e.heard.toLowerCase() === heardCleaned.toLowerCase()
          );
          const nextDict =
            existingIdx >= 0
              ? currentDict.map((e, i) => (i === existingIdx ? { heard: heardCleaned, correct: correctCleaned } : e))
              : [...currentDict, { heard: heardCleaned, correct: correctCleaned }];

          await updateCampaignApi(activeClipCampaign.id, {
            name: activeClipCampaign.name,
            link: activeClipCampaign.link,
            payPer1kViews: activeClipCampaign.payPer1kViews,
            budget: activeClipCampaign.budget,
            allowedPlatforms: activeClipCampaign.allowedPlatforms,
            deadline: activeClipCampaign.deadline,
            sourceFootageLink: activeClipCampaign.sourceFootageLink,
            requiredOverlayText: activeClipCampaign.requiredOverlayText,
            termsJargon: activeClipCampaign.termsJargon,
            correctionsDictionary: nextDict,
            status: activeClipCampaign.status,
            rules: activeClipCampaign.rules.map((r) => ({
              id: r.id,
              ruleText: r.ruleText,
              isRequired: r.isRequired,
            })),
          });
          await onWorkspaceChanged();
          setNotice(`Fixed word and saved "${heardCleaned} → ${correctCleaned}" to campaign dictionary.`);
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Updated clip transcript, but failed to save dictionary rule.');
        } finally {
          setSavingDictionaryFix(false);
        }
      }
    }

    setActiveFixToken(null);
    setReplacementWordInput('');
  }

  async function handleSuggestKeyMoment() {
    if (!activeClip) return;
    setSuggestingKm(true);
    setError(null);
    setNotice(null);
    try {
      await persistDraftEdits();
      const resolvedType =
        activeClip.sourceVideoId ? autoFindResultsByVideo[activeClip.sourceVideoId]?.resolvedVideoType : undefined;
      const suggestion = await suggestKeyMomentApi(activeClip.id, resolvedType);
      setKmSuggestion(suggestion);
      setNotice(suggestion.notes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to suggest key moment.');
    } finally {
      setSuggestingKm(false);
    }
  }

  function handleApplyKeyMomentSuggestion() {
    if (!kmSuggestion) return;
    setDraftKmStart(String(kmSuggestion.startSeconds));
    setDraftKmEnd(String(kmSuggestion.endSeconds));
    setDraftKmSlowMo(kmSuggestion.slowMo);
    setDraftKmZoom(kmSuggestion.zoom);
    setDraftZoomCenterX(kmSuggestion.zoomCenterX);
    setDraftZoomCenterY(kmSuggestion.zoomCenterY);
    setNotice('Applied suggested Key Moment settings to draft (save or export to keep).');
  }

  async function handleSaveClip() {
    if (!activeClip) return;
    setSavingClip(true);
    setError(null);
    setNotice(null);
    try {
      await persistDraftEdits();
      setNotice('Clip timestamps and caption settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save clip.');
    } finally {
      setSavingClip(false);
    }
  }

  async function handleToggleRule(ruleId: string, currentChecked: boolean) {
    if (!activeClip) return;
    setError(null);
    try {
      const updated = await toggleClipRuleApi(activeClip.id, ruleId, !currentChecked);
      setClips((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update rule checklist.');
    }
  }

  async function handleExportClip() {
    if (!activeClip) return;
    setExportingClip(true);
    setError(null);
    setNotice(null);
    try {
      await persistDraftEdits();
      const { clip: exportedClip, exportResult, finalCheck } = await exportClipApi(activeClip.id);
      setClips((prev) => prev.map((c) => (c.id === exportedClip.id ? exportedClip : c)));
      if (finalCheck) {
        setFinalCheckByClipId((prev) => ({ ...prev, [exportedClip.id]: finalCheck }));
      }
      await onWorkspaceChanged();
      const srtSuffix = exportResult.srtPath ? ` (+ .srt & .export.json sidecars)` : '';
      if (finalCheck && finalCheck.warnings.length > 0) {
        setNotice(
          `Exported 9:16 clip to ${exportResult.outputPath}${srtSuffix} (${finalCheck.warnings.length} final check ${finalCheck.warnings.length === 1 ? 'warning' : 'warnings'} below).`
        );
      } else {
        setNotice(`Exported 9:16 clip to ${exportResult.outputPath}${srtSuffix}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export 9:16 clip.');
    } finally {
      setExportingClip(false);
    }
  }

  async function handleReRunFinalCheck() {
    if (!activeClip) return;
    setRunningFinalCheck(true);
    setError(null);
    try {
      const result = await runFinalCheckApi(activeClip.id);
      setFinalCheckByClipId((prev) => ({ ...prev, [activeClip.id]: result }));
      setNotice(result.notes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run final AI check.');
    } finally {
      setRunningFinalCheck(false);
    }
  }

  async function handleDeleteClip(clipId: string) {
    setError(null);
    try {
      await deleteClipApi(clipId);
      const remaining = clips.filter((c) => c.id !== clipId);
      setClips(remaining);
      if (activeClipId === clipId) {
        setActiveClipId(remaining[0]?.id ?? null);
      }
      setConfirmDeleteClipId(null);
      await onWorkspaceChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete clip.');
    }
  }

  async function handleDraftHooksWithAi() {
    if (!activeClip) return;
    setDraftingHooks(true);
    setError(null);
    setHookModelNote(null);
    try {
      const result = await generateAiDraftApi({
        transcript: draftTranscript,
        clipTitle: draftTitle,
        campaignName: activeClip.campaignName,
        campaignRules: activeClip.ruleChecklist.map((r) => r.ruleText),
      });
      setHookSuggestions(result.hooks);
      setHookModelNote(
        result.hooks.length > 0
          ? `${result.notes} Click a hook below to apply it.`
          : result.notes
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to draft hooks with local Ollama AI.');
    } finally {
      setDraftingHooks(false);
    }
  }

  function togglePlayback() {
    const startVal = Math.max(0, Number(draftStart) || 0);
    const endVal = Math.max(startVal + 0.5, Number(draftEnd) || startVal + 1);
    const el = videoRef.current;

    if (!el) {
      setIsPlaying((p) => !p);
      return;
    }

    if (el.paused) {
      if (el.currentTime < startVal || el.currentTime >= endVal) {
        el.currentTime = startVal;
      }
      el.play().catch(() => {});
      setIsPlaying(true);
    } else {
      el.pause();
      setIsPlaying(false);
    }
  }

  function ensureDefaultKeyMomentWindow() {
    const startVal = Math.max(0, Number(draftStart) || 0);
    const endVal = Math.max(startVal + 0.5, Number(draftEnd) || startVal + 1);
    const curStart = draftKmStart.trim() ? Number(draftKmStart) : NaN;
    const curEnd = draftKmEnd.trim() ? Number(draftKmEnd) : NaN;
    if (
      Number.isFinite(curStart) &&
      Number.isFinite(curEnd) &&
      curEnd > curStart + 0.25 &&
      curStart >= startVal &&
      curEnd <= endVal
    ) {
      return;
    }
    const anchor =
      playheadSeconds >= startVal && playheadSeconds <= endVal
        ? playheadSeconds
        : startVal + (endVal - startVal) * 0.5;
    const winStart = Math.max(startVal, Math.min(endVal - 0.5, Math.round((anchor - 0.8) * 10) / 10));
    const winEnd = Math.min(endVal, Math.max(winStart + 0.5, Math.round((winStart + 2.0) * 10) / 10));
    setDraftKmStart(String(winStart));
    setDraftKmEnd(String(winEnd));
  }

  function previewKeyMomentPlayback() {
    const startVal = Math.max(0, Number(draftStart) || 0);
    const endVal = Math.max(startVal + 0.5, Number(draftEnd) || startVal + 1);
    const kmS = Number(draftKmStart);
    const kmE = Number(draftKmEnd);
    const seekTo =
      Number.isFinite(kmS) && Number.isFinite(kmE) && kmE > kmS
        ? Math.max(startVal, Math.min(endVal - 0.3, kmS - 0.4))
        : startVal;
    handleScrub(seekTo);
    const el = videoRef.current;
    if (el) {
      el.currentTime = seekTo;
      el.play().catch(() => {});
      setIsPlaying(true);
    }
  }

  function handleScrub(seconds: number) {
    setPlayheadSeconds(seconds);
    if (videoRef.current) {
      videoRef.current.currentTime = seconds;
    }
  }

  const parsedStart = Math.max(0, Number(draftStart) || 0);
  const parsedEnd = Math.max(parsedStart + 0.5, Number(draftEnd) || parsedStart + 1);
  const clipDuration = Math.max(0.5, parsedEnd - parsedStart);
  const maxVideoDuration = Math.max(parsedEnd, activeClip?.sourceDuration || activeVideo?.durationSeconds || 60);

  const uncheckedRequiredRules = activeClip
    ? activeClip.ruleChecklist.filter((r) => r.isRequired && !r.checked)
    : [];

  const activeClipSourceWords = useMemo(() => {
    if (!activeClip?.sourceVideoId) return [];
    const sourceVid = videos.find((v) => v.id === activeClip.sourceVideoId) ?? activeVideo;
    return sourceVid ? sourceVid.segments.flatMap((s) => s.words ?? []) : [];
  }, [activeClip?.sourceVideoId, videos, activeVideo]);

  const liveCaptionSlice = useMemo(
    () =>
      draftCaptionsEnabled
        ? getActiveCaptionSlice(
            draftTranscript,
            playheadSeconds,
            parsedStart,
            parsedEnd,
            activeClipSourceWords
          )
        : { lines: [], words: [], activeWordIndex: -1 },
    [draftCaptionsEnabled, draftTranscript, playheadSeconds, parsedStart, parsedEnd, activeClipSourceWords]
  );

  // Proofreader: map overlapping source Whisper word timings (<60% probability flagged) onto current draftTranscript tokens
  const proofreadTokens = useMemo(() => {
    const tokens = draftTranscript.trim().split(/\s+/).filter(Boolean);
    if (!activeClip) return [];
    const sourceVid = videos.find((v) => v.id === activeClip.sourceVideoId) ?? activeVideo;
    const timingWords: TranscriptWordTiming[] = [];
    if (sourceVid) {
      for (const seg of sourceVid.segments) {
        if (!Array.isArray(seg.words)) continue;
        for (const w of seg.words) {
          if (w.end >= parsedStart - 0.5 && w.start <= parsedEnd + 0.5) {
            timingWords.push(w);
          }
        }
      }
    }

    return tokens.map((token, idx) => {
      const cleaned = token.toLowerCase().replace(/[^\w']/g, '');
      const timing =
        timingWords[idx] && timingWords[idx].word.toLowerCase().replace(/[^\w']/g, '') === cleaned
          ? timingWords[idx]
          : timingWords.find(
              (w) =>
                w.probability !== undefined &&
                w.probability < 0.6 &&
                w.word.toLowerCase().replace(/[^\w']/g, '') === cleaned
            );
      const prob = timing?.probability;
      const isLowConfidence = typeof prob === 'number' && prob < 0.6;
      return {
        wordIndex: idx,
        text: token,
        probability: prob,
        isLowConfidence,
      };
    });
  }, [draftTranscript, activeClip, activeVideo, videos, parsedStart, parsedEnd]);

  const lowConfidenceCount = useMemo(
    () => proofreadTokens.filter((t) => t.isLowConfidence).length,
    [proofreadTokens]
  );

  const activeClipResolvedType = useMemo(() => {
    if (activeClip?.sourceVideoId && autoFindResultsByVideo[activeClip.sourceVideoId]?.resolvedVideoType) {
      return autoFindResultsByVideo[activeClip.sourceVideoId].resolvedVideoType;
    }
    return videoTypeOption === 'auto' ? undefined : videoTypeOption;
  }, [activeClip, autoFindResultsByVideo, videoTypeOption]);

  // Live zoom scale synced to playheadSeconds & zoomCenterX/Y
  const previewScale = useMemo(() => {
    let scale = 1;
    const rel = Math.max(0, playheadSeconds - parsedStart);
    if (draftZoomMode === 'slow-push') {
      const progress = Math.min(1, rel / Math.max(0.5, clipDuration));
      scale *= 1 + 0.18 * progress;
    } else if (draftZoomMode === 'punch-in') {
      if (rel % 6 < 3) {
        scale *= 1.15;
      }
    }

    if (draftKmZoom) {
      const kmS = Number(draftKmStart);
      const kmE = Number(draftKmEnd);
      if (Number.isFinite(kmS) && Number.isFinite(kmE) && kmE > kmS + 0.2) {
        if (playheadSeconds >= kmS && playheadSeconds <= kmE) {
          const kmProgress = Math.min(1, Math.max(0, (playheadSeconds - kmS) / (kmE - kmS)));
          scale *= 1 + 0.3 * 0.5 * (1 - Math.cos(2 * Math.PI * kmProgress));
        }
      }
    }
    return scale;
  }, [
    playheadSeconds,
    parsedStart,
    clipDuration,
    draftZoomMode,
    draftKmZoom,
    draftKmStart,
    draftKmEnd,
  ]);

  if (campaigns.length === 0) {
    return (
      <div className="border border-slate-800 rounded-lg bg-[#111827] px-6 py-16 text-center max-w-2xl mx-auto">
        <FolderPlus className="mx-auto h-9 w-9 text-slate-500 mb-3" />
        <h2 className="font-display text-base font-semibold text-slate-100">
          Add a campaign before producing clips
        </h2>
        <p className="mt-1.5 text-sm text-slate-400">
          Clip Studio links every exported 9:16 clip to a campaign so its payout rules checklist stays attached.
        </p>
        <button
          type="button"
          onClick={onCreateCampaign}
          className="mt-5 inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors"
        >
          <Plus className="h-4 w-4" />
          <span>Add First Campaign</span>
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
          {error}
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Top Import Strip */}
      <section
        aria-label="Import local video"
        className="border border-slate-800 rounded-lg bg-[#111827] p-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Import Local Video
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Select a local video file for browser preview or enter a Windows path for FFmpeg and faster-whisper.
            </p>
          </div>
          <div className="w-full sm:w-72">
            <select
              aria-label="Target campaign"
              value={selectedCampaignId}
              onChange={(e) => setSelectedCampaignId(e.target.value)}
              className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs font-medium text-slate-200 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              {campaigns.map((camp) => (
                <option key={camp.id} value={camp.id}>
                  Campaign: {camp.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-col md:flex-row items-stretch md:items-center gap-3">
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*"
            onChange={handleFilePicked}
            className="hidden"
            id="clip-studio-video-input"
          />
          <label
            htmlFor="clip-studio-video-input"
            className="inline-flex items-center justify-center gap-2 rounded-md border border-slate-700 bg-[#0B0F17] px-3.5 py-2 text-xs font-medium text-slate-200 hover:border-slate-500 hover:bg-slate-800/60 cursor-pointer transition-colors whitespace-nowrap shrink-0"
          >
            <Upload className="h-3.5 w-3.5 text-slate-400" />
            <span>{pickedFile ? pickedFile.name : 'Choose Video File'}</span>
          </label>

          <input
            type="text"
            value={localPathInput}
            onChange={(e) => setLocalPathInput(e.target.value)}
            placeholder="Optional local Windows path (e.g. C:\Videos\vod.mp4)"
            aria-label="Local video file path"
            className="flex-1 rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />

          <button
            type="button"
            disabled={importing || (!pickedFile && !localPathInput.trim())}
            onClick={handleImportVideo}
            className="inline-flex items-center justify-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
          >
            <FileVideo className="h-3.5 w-3.5" />
            <span>{importing ? 'Importing...' : 'Import Video'}</span>
          </button>
        </div>

        {/* One-Click yt-dlp Footage Download Row */}
        <div className="flex flex-col md:flex-row items-stretch md:items-center gap-3 border-t border-slate-800/80 pt-3">
          <div className="relative flex-1">
            <Link2 className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="url"
              value={footageUrlInput}
              onChange={(e) => setFootageUrlInput(e.target.value)}
              placeholder="Or paste YouTube / Twitch / VOD URL to download locally with yt-dlp..."
              aria-label="Source footage URL for yt-dlp"
              className="w-full rounded-md border border-slate-700 bg-[#0B0F17] pl-8 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          {selectedCampaign?.sourceFootageLink && (
            <button
              type="button"
              onClick={() => setFootageUrlInput(selectedCampaign.sourceFootageLink)}
              className="rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              Use Campaign Footage Link
            </button>
          )}
          <button
            type="button"
            disabled={downloadingUrl || !footageUrlInput.trim()}
            onClick={handleDownloadFromUrl}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5 text-blue-400" />
            <span>{downloadingUrl ? 'Downloading...' : 'Download URL (yt-dlp)'}</span>
          </button>
        </div>
      </section>

      {/* Main Production Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Imported Sources, Transcript Suggestions & Clip List */}
        <div className="lg:col-span-5 space-y-6">
          {/* Imported Videos + Transcription */}
          <section className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3 bg-[#0E131D] flex-wrap">
              <h3 className="font-display text-xs font-semibold text-slate-200">
                Imported Source Videos ({videos.length})
              </h3>
              <div className="flex items-center gap-2">
                <label htmlFor="video-type-select" className="text-[11px] text-slate-400">
                  Video type
                </label>
                <select
                  id="video-type-select"
                  value={videoTypeOption}
                  disabled={autoFindingId !== null}
                  onChange={(e) => onVideoTypeOptionChange(e.target.value as VideoTypeOption)}
                  className="rounded border border-slate-700 bg-[#0B0F17] px-2 py-1 text-[11px] font-medium text-slate-200 focus:border-blue-500 focus:outline-none"
                >
                  <option value="auto">Auto</option>
                  <option value="sports">Sports/Gameplay</option>
                  <option value="talking">Talking (podcast or interview)</option>
                  <option value="gaming">Gaming/Stream</option>
                  <option value="other">Other</option>
                </select>
              </div>
            </div>

            {autoFindJob && autoFindJob.status === 'running' && (
              <div className="border-b border-slate-800 bg-blue-500/8 px-4 py-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-blue-200 truncate">{autoFindJob.phase}</span>
                  <button
                    type="button"
                    onClick={handleCancelAutoFind}
                    className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-200 hover:bg-red-500/20 shrink-0"
                  >
                    <StopCircle className="h-3 w-3" />
                    <span>Cancel</span>
                  </button>
                </div>
                <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all duration-300"
                    style={{
                      width: `${
                        autoFindJob.total > 0
                          ? Math.min(100, Math.round((autoFindJob.processed / autoFindJob.total) * 100))
                          : 8
                      }%`,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono-tabular">
                  <span>
                    {autoFindJob.total > 0
                      ? `${autoFindJob.processed}/${autoFindJob.total} scored · ${autoFindJob.resolvedVideoType}`
                      : `Preparing (${autoFindJob.videoTypeRequested})...`}
                  </span>
                  <span>
                    {autoFindJob.etaSeconds !== null && autoFindJob.etaSeconds > 0
                      ? `~${autoFindJob.etaSeconds}s left`
                      : ''}
                  </span>
                </div>
              </div>
            )}

            {loading && videos.length === 0 ? (
              <div className="p-4 text-xs text-slate-500">Loading imported videos...</div>
            ) : videos.length === 0 ? (
              <div className="p-5 text-xs text-slate-400">
                No source videos imported yet. Use the bar above to import a local video file.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {videos.map((vid) => {
                  const isActive = activeVideoId === vid.id;
                  const isTranscribing = transcribingId === vid.id;
                  const isAutoFinding = autoFindingId === vid.id;
                  return (
                    <div
                      key={vid.id}
                      onClick={() => setActiveVideoId(vid.id)}
                      className={`p-4 space-y-2.5 cursor-pointer transition-colors ${
                        isActive ? 'bg-blue-500/8' : 'hover:bg-slate-800/35'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-slate-100 truncate">{vid.fileName}</div>
                          <div className="mt-0.5 text-xs text-slate-500 font-mono-tabular">
                            {vid.durationSeconds !== null && vid.durationSeconds > 0
                              ? formatTime(vid.durationSeconds)
                              : 'Unknown duration'}{' '}
                            ·{' '}
                            {vid.width !== null && vid.width > 0 && vid.height !== null && vid.height > 0
                              ? `${vid.width}x${vid.height}`
                              : 'Unknown res'}
                            {vid.fps !== null && vid.fps > 0 ? ` · ${vid.fps} fps` : ' · unknown fps'}
                            {vid.transcriptIsMock ? ' · Mock transcript (preview only)' : ''}
                            {!vid.transcriptIsMock && vid.adapterMode === 'mock' ? ' · Preview mode' : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteVideo(vid.id);
                          }}
                          aria-label={`Remove ${vid.fileName}`}
                          className="rounded p-1.5 text-slate-500 hover:bg-red-500/15 hover:text-red-400 transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          disabled={autoFindingId !== null || isTranscribing}
                          onClick={() => handleAutoFindClips(vid)}
                          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors"
                        >
                          <Zap className="h-3.5 w-3.5" />
                          <span>{isAutoFinding ? 'Finding Clips...' : 'Auto-Find Clips'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isTranscribing || autoFindingId !== null}
                          onClick={() => handleTranscribe(vid)}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50 transition-colors"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-blue-400" />
                          <span>
                            {isTranscribing
                              ? 'Transcribing...'
                              : vid.segments.length > 0
                                ? 'Re-Transcribe'
                                : 'Transcribe & Suggest'}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(
                            vid.transcriptIsMock ||
                              vid.transcribedDevice.toLowerCase() === 'mock' ||
                              vid.segments.some((s) => s.isMock)
                          )}
                          onClick={() => handleCreateClipFromSegment(vid)}
                          title={
                            vid.transcriptIsMock ||
                            vid.transcribedDevice.toLowerCase() === 'mock' ||
                            vid.segments.some((s) => s.isMock)
                              ? 'Mock transcript is preview-only; switch to Local mode with faster-whisper.'
                              : undefined
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                        >
                          <Scissors className="h-3.5 w-3.5" />
                          <span>
                            {vid.transcriptIsMock ||
                            vid.transcribedDevice.toLowerCase() === 'mock' ||
                            vid.segments.some((s) => s.isMock)
                              ? 'Preview Only (Mock)'
                              : 'Manual Clip'}
                          </span>
                        </button>
                      </div>
                      {/* Per-Video Names & Jargon Hints */}
                      {isActive && (() => {
                        const videoCampaign = vid.campaignId
                          ? campaigns.find((c) => c.id === vid.campaignId) ?? null
                          : null;
                        return (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="space-y-1 pt-1"
                          >
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={getVideoTermsValue(vid)}
                                onChange={(e) =>
                                  setVideoTermsById((prev) => ({ ...prev, [vid.id]: e.target.value }))
                                }
                                placeholder={
                                  videoCampaign?.termsJargon
                                    ? `Extra video-only hints (campaign has: ${videoCampaign.termsJargon})`
                                    : 'Names & jargon hints for this video (e.g. Chalamet, Arrakis)'
                                }
                                aria-label={`Names and jargon hints for ${vid.fileName}`}
                                className="flex-1 min-w-0 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={savingTermsId === vid.id}
                                onClick={() => handleSaveVideoTerms(vid)}
                                className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap"
                              >
                                {savingTermsId === vid.id ? 'Saving...' : 'Save Hints'}
                              </button>
                            </div>
                            {videoCampaign?.termsJargon && (
                              <p className="text-[10px] text-slate-500 truncate">
                                Campaign hints included automatically: {videoCampaign.termsJargon}
                              </p>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Top 10 Auto-Find Candidates — Editable Clip Plan Approval */}
            {activeVideo &&
              autoFindResultsByVideo[activeVideo.id] &&
              autoFindResultsByVideo[activeVideo.id].status !== 'running' &&
              (() => {
                const jobRes = autoFindResultsByVideo[activeVideo.id];
                const cands = jobRes.candidates;
                if (cands.length === 0) {
                  return (
                    <div className="border-t border-slate-800 bg-[#0B0F17] p-4 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs flex-wrap">
                        <span className="font-medium text-slate-200">
                          {jobRes.isPreviewOnly
                            ? 'Auto-Find Blocked · Preview-Only Mock Transcript'
                            : `Auto-Find Complete · 0 Qualifying Candidates (${jobRes.resolvedVideoType})`}
                        </span>
                        <span className="text-[11px] text-slate-400">
                          {jobRes.usedVision
                            ? `Vision: ${jobRes.modelUsed}`
                            : jobRes.usedAi
                              ? `AI scored: ${jobRes.modelUsed}`
                              : 'Transcript & loudness scan'}
                        </span>
                      </div>
                      <p
                        className={`rounded border px-3 py-2 text-[11px] ${
                          jobRes.isPreviewOnly
                            ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                            : 'border-slate-800 bg-[#111827] text-slate-300'
                        }`}
                      >
                        {jobRes.notes}
                      </p>
                    </div>
                  );
                }
                const selectedCands = cands.filter((c) => selectedCandidateIds[c.id]);
                return (
                  <div className="border-t border-slate-800 bg-[#0B0F17] p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2 text-xs flex-wrap">
                      <span className="font-medium text-slate-200">
                        Clip Plan Review · {cands.length} Candidates ({jobRes.resolvedVideoType})
                      </span>
                      <span className="text-[11px] text-slate-400">
                        {jobRes.usedVision
                          ? `Vision: ${jobRes.modelUsed}`
                          : jobRes.usedAi
                            ? `AI scored: ${jobRes.modelUsed}`
                            : 'Loudness & transcript rank'}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      {jobRes.notes} Adjust title or boundaries, then approve selected candidates to create Clean Edit drafts.
                    </p>

                    {/* Multi-Clip Batch Plan Controls */}
                    <div className="flex items-center justify-between gap-2 flex-wrap rounded border border-slate-800 bg-[#111827] px-3 py-2">
                      <div className="flex items-center gap-2 text-[11px] flex-wrap">
                        <button
                          type="button"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            cands.slice(0, 6).forEach((c) => {
                              next[c.id] = true;
                            });
                            setSelectedCandidateIds(next);
                          }}
                          className="text-blue-400 hover:underline whitespace-nowrap"
                        >
                          Select Top 6
                        </button>
                        <span className="text-slate-600">·</span>
                        <button
                          type="button"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            cands.slice(0, 3).forEach((c) => {
                              next[c.id] = true;
                            });
                            setSelectedCandidateIds(next);
                          }}
                          className="text-slate-300 hover:underline whitespace-nowrap"
                        >
                          Top 3
                        </button>
                        <span className="text-slate-600">·</span>
                        <button
                          type="button"
                          onClick={() => setSelectedCandidateIds({})}
                          className="text-slate-400 hover:underline whitespace-nowrap"
                        >
                          Clear
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          disabled={batchCreatingMode !== null || selectedCands.length === 0}
                          onClick={() => handleBatchCreateFromCandidates(activeVideo, selectedCands, 'draft')}
                          className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-45 whitespace-nowrap"
                        >
                          {batchCreatingMode === 'draft' && batchCreateProgress
                            ? batchCreateProgress
                            : `Approve & Create Selected (${selectedCands.length || 0})`}
                        </button>
                        <button
                          type="button"
                          disabled={batchCreatingMode !== null || selectedCands.length === 0}
                          onClick={() => handleBatchCreateFromCandidates(activeVideo, selectedCands, 'auto-edit')}
                          className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-45 whitespace-nowrap"
                        >
                          <Wand2 className="h-3 w-3" />
                          <span>
                            {batchCreatingMode === 'auto-edit' && batchCreateProgress
                              ? batchCreateProgress
                              : `Auto-Edit (${selectedCands.length || 0})`}
                          </span>
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2.5">
                      {cands.map((rawCand, idx) => {
                        const cand = getEffectiveCandidate(rawCand);
                        const checked = Boolean(selectedCandidateIds[cand.id]);
                        const spanSeconds = Math.max(0.5, cand.endSeconds - cand.startSeconds);
                        return (
                          <div
                            key={cand.id}
                            className={`rounded-md border p-3 space-y-2 transition-colors ${
                              checked
                                ? 'border-blue-500/45 bg-blue-500/8'
                                : 'border-slate-800 bg-[#111827]'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0 flex-1">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  aria-label={`Select candidate ${idx + 1}`}
                                  onChange={() =>
                                    setSelectedCandidateIds((prev) => ({
                                      ...prev,
                                      [cand.id]: !prev[cand.id],
                                    }))
                                  }
                                  className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-blue-600 shrink-0"
                                />
                                <span className="font-mono-tabular text-[11px] text-slate-500 shrink-0">
                                  #{idx + 1}
                                </span>
                                <input
                                  type="text"
                                  value={cand.title || cand.hook}
                                  onChange={(e) =>
                                    updateCandidateEdit(
                                      rawCand,
                                      { title: e.target.value },
                                      activeVideo.durationSeconds
                                    )
                                  }
                                  aria-label={`Candidate ${idx + 1} title`}
                                  className="min-w-0 flex-1 rounded border border-slate-700/80 bg-[#0B0F17] px-2 py-1 text-xs font-semibold text-slate-100 focus:border-blue-500 focus:outline-none"
                                />
                              </div>
                              <span className="font-mono-tabular text-[11px] text-blue-400 shrink-0">
                                Estimated {cand.score.toFixed(1)}/10
                              </span>
                            </div>

                            <div className="flex items-center justify-between gap-2 flex-wrap pl-5 text-[11px] font-mono-tabular">
                              <div className="flex items-center gap-1.5 flex-wrap text-slate-300">
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateCandidateEdit(
                                      rawCand,
                                      { startSeconds: cand.startSeconds - 0.5 },
                                      activeVideo.durationSeconds
                                    )
                                  }
                                  className="rounded border border-slate-700 bg-[#0B0F17] px-1.5 py-0.5 text-slate-400 hover:text-white"
                                >
                                  -0.5s
                                </button>
                                <span>{formatTime(cand.startSeconds)}</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateCandidateEdit(
                                      rawCand,
                                      { startSeconds: cand.startSeconds + 0.5 },
                                      activeVideo.durationSeconds
                                    )
                                  }
                                  className="rounded border border-slate-700 bg-[#0B0F17] px-1.5 py-0.5 text-slate-400 hover:text-white"
                                >
                                  +0.5s
                                </button>
                                <span className="text-slate-600">&rarr;</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateCandidateEdit(
                                      rawCand,
                                      { endSeconds: cand.endSeconds - 0.5 },
                                      activeVideo.durationSeconds
                                    )
                                  }
                                  className="rounded border border-slate-700 bg-[#0B0F17] px-1.5 py-0.5 text-slate-400 hover:text-white"
                                >
                                  -0.5s
                                </button>
                                <span>{formatTime(cand.endSeconds)}</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateCandidateEdit(
                                      rawCand,
                                      { endSeconds: cand.endSeconds + 0.5 },
                                      activeVideo.durationSeconds
                                    )
                                  }
                                  className="rounded border border-slate-700 bg-[#0B0F17] px-1.5 py-0.5 text-slate-400 hover:text-white"
                                >
                                  +0.5s
                                </button>
                                <span className="text-slate-500">({spanSeconds.toFixed(1)}s)</span>
                              </div>
                              <button
                                type="button"
                                disabled={snappingCandidateId === cand.id}
                                onClick={() => handleSnapCandidateBounds(activeVideo, rawCand)}
                                className="rounded border border-slate-700 bg-[#0B0F17] px-2 py-0.5 text-[11px] font-sans text-slate-300 hover:bg-slate-800 disabled:opacity-50"
                              >
                                {snappingCandidateId === cand.id ? 'Snapping...' : 'Snap Bounds'}
                              </button>
                            </div>

                            <p className="text-xs text-slate-400 leading-relaxed pl-5">{cand.reason}</p>
                            {cand.selectionNotes && cand.selectionNotes.length > 0 && (
                              <div className="pl-5 text-[11px] text-slate-500 font-mono-tabular">
                                {cand.selectionNotes.slice(0, 2).join(' · ')}
                              </div>
                            )}
                            <div className="flex items-center gap-2 flex-wrap pl-5">
                              <button
                                type="button"
                                disabled={autoEditingCandidateId !== null || batchCreatingMode !== null}
                                onClick={() => handleAutoEditCandidate(activeVideo, rawCand)}
                                className="inline-flex items-center gap-1 rounded bg-blue-600/25 border border-blue-500/40 px-2.5 py-1 text-xs font-medium text-blue-200 hover:bg-blue-600/35 disabled:opacity-50 transition-colors"
                              >
                                <Wand2 className="h-3 w-3" />
                                <span>{autoEditingCandidateId === cand.id ? 'Auto-Editing...' : 'Auto-Edit'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={batchCreatingMode !== null}
                                onClick={() => handleCreateClipFromCandidate(activeVideo, rawCand)}
                                className="inline-flex items-center gap-1 rounded bg-slate-800 border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors"
                              >
                                <Plus className="h-3 w-3" />
                                <span>Approve Draft</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

            {/* Suggested Segments for Active Video */}
            {activeVideo && activeVideo.segments.length > 0 && (() => {
              const isMockTranscript = Boolean(
                activeVideo.transcriptIsMock ||
                  activeVideo.transcribedDevice.toLowerCase() === 'mock' ||
                  activeVideo.segments.some((s) => s.isMock)
              );
              return (
                <div className="border-t border-slate-800 bg-[#0B0F17] p-4 space-y-3">
                  <div className="flex items-center justify-between text-xs gap-2 flex-wrap">
                    <span className="font-medium text-slate-300">
                      Suggested Short Segments ({activeVideo.segments.length})
                      {isMockTranscript ? ' · Mock transcript (preview only)' : ''}
                    </span>
                    <span className="font-mono-tabular text-slate-500">
                      {activeVideo.transcribedDevice.toUpperCase()}
                    </span>
                  </div>
                  {isMockTranscript && (
                    <div className="rounded border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                      Mock transcript (preview only): switch to Local mode with faster-whisper to generate real clip plans and exports.
                    </div>
                  )}
                  <div className="space-y-2.5">
                    {activeVideo.segments.map((seg) => (
                      <div
                        key={seg.id}
                        className="rounded-md border border-slate-800 bg-[#111827] p-3 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-xs font-medium text-slate-200">{seg.title}</span>
                          <span className="font-mono-tabular text-[11px] text-blue-400 shrink-0">
                            {formatTime(seg.startSeconds)} → {formatTime(seg.endSeconds)}
                            {seg.confidence !== null && seg.confidence !== undefined
                              ? ` · ${Math.round(seg.confidence * 100)}% conf`
                              : ''}
                          </span>
                        </div>
                        <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed">
                          {seg.transcript}
                        </p>
                        <button
                          type="button"
                          disabled={isMockTranscript}
                          onClick={() => handleCreateClipFromSegment(activeVideo, seg)}
                          className="inline-flex items-center gap-1 rounded bg-blue-600/20 border border-blue-500/30 px-2.5 py-1 text-xs font-medium text-blue-300 hover:bg-blue-600/30 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                        >
                          <Plus className="h-3 w-3" />
                          <span>{isMockTranscript ? 'Preview Only (Mock)' : 'Use Segment'}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}
          </section>

          {/* Clips Queue + Batch Export & Posting Pack */}
          <section className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3 bg-[#0E131D] flex-wrap">
              <h3 className="font-display text-xs font-semibold text-slate-200">
                Clips ({clips.length})
              </h3>
              {clips.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      const allSelected = clips.every((c) => selectedClipIds[c.id]);
                      if (allSelected) {
                        setSelectedClipIds({});
                      } else {
                        const next: Record<string, boolean> = {};
                        clips.forEach((c) => {
                          next[c.id] = true;
                        });
                        setSelectedClipIds(next);
                      }
                    }}
                    className="rounded border border-slate-700 bg-[#0B0F17] px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 whitespace-nowrap"
                  >
                    {clips.every((c) => selectedClipIds[c.id]) ? 'Unselect All' : 'Select All'}
                  </button>
                  <button
                    type="button"
                    disabled={batchExporting || clips.filter((c) => selectedClipIds[c.id]).length === 0}
                    onClick={handleBatchExportSelectedClips}
                    className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-45 whitespace-nowrap"
                  >
                    <Download className="h-3 w-3" />
                    <span>
                      {batchExporting && batchExportProgress
                        ? batchExportProgress
                        : `Export (${clips.filter((c) => selectedClipIds[c.id]).length})`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={buildingPostingPack}
                    onClick={handleBuildPostingPack}
                    className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-45 whitespace-nowrap"
                  >
                    <ListChecks className="h-3 w-3" />
                    <span>{buildingPostingPack ? 'Building...' : 'Posting Pack'}</span>
                  </button>
                </div>
              )}
            </div>

            {clips.length === 0 ? (
              <div className="p-5 text-xs text-slate-400">
                No clips created yet. Import a video and transcribe segments or click Manual Clip.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {clips.map((clip) => {
                  const isActive = activeClipId === clip.id;
                  const isClipChecked = Boolean(selectedClipIds[clip.id]);
                  const requiredTotal = clip.ruleChecklist.filter((r) => r.isRequired).length;
                  const requiredDone = clip.ruleChecklist.filter((r) => r.isRequired && r.checked).length;

                  return (
                    <div
                      key={clip.id}
                      onClick={() => setActiveClipId(clip.id)}
                      className={`p-4 cursor-pointer transition-colors ${
                        isActive ? 'bg-blue-500/10' : 'hover:bg-slate-800/35'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={isClipChecked}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() =>
                              setSelectedClipIds((prev) => ({
                                ...prev,
                                [clip.id]: !prev[clip.id],
                              }))
                            }
                            aria-label={`Select ${clip.title} for batch export`}
                            className="mt-0.5 h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-blue-600 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-slate-100 truncate">
                              {clip.title}
                            </div>
                            <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 flex-wrap">
                              <span className="truncate max-w-[160px]">{clip.campaignName}</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono-tabular">
                                {formatTime(clip.startSeconds)}–{formatTime(clip.endSeconds)}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {requiredDone}/{requiredTotal} required rules
                              </span>
                            </div>
                          </div>
                        </div>

                        <span
                          className={`inline-flex items-center gap-1 text-xs font-medium shrink-0 ${
                            clip.transcriptIsMock
                              ? 'text-amber-300'
                              : clip.status === 'ready'
                                ? 'text-emerald-400'
                                : clip.status === 'posted'
                                  ? 'text-blue-400'
                                  : 'text-amber-400'
                          }`}
                        >
                          {clip.transcriptIsMock ? (
                            <>
                              <AlertTriangle className="h-3.5 w-3.5" />
                              <span>Preview Only (Mock)</span>
                            </>
                          ) : clip.status === 'ready' ? (
                            <>
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              <span>Ready 9:16</span>
                            </>
                          ) : clip.status === 'posted' ? (
                            <span>Posted</span>
                          ) : (
                            <>
                              <Clock className="h-3.5 w-3.5" />
                              <span>In Progress</span>
                            </>
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Posting Pack Drawer / Panel */}
          {postingPack && (
            <section className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3 bg-[#0E131D] flex-wrap">
                <div>
                  <h3 className="font-display text-xs font-semibold text-slate-100">
                    Posting Pack ({postingPack.items.length})
                  </h3>
                  <p className="text-[11px] text-slate-400 mt-0.5">{postingPack.suggestedOrderNote}</p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopyPostingText('all', postingPack.formattedText)}
                    className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 whitespace-nowrap"
                  >
                    <Copy className="h-3 w-3" />
                    <span>{copiedPostingText === 'all' ? 'Copied All' : 'Copy All'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPostingPack(null)}
                    className="rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-800"
                  >
                    Close
                  </button>
                </div>
              </div>
              <div className="divide-y divide-slate-800/80 max-h-96 overflow-y-auto">
                {postingPack.items.map((item) => {
                  const blockText = `${item.title}\n\n${item.caption}\n\n${item.hashtags}`;
                  return (
                    <div key={item.clipId} className="p-4 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-100">
                          Post #{item.orderIndex} · {item.title}{' '}
                          <span className="font-mono-tabular text-slate-400">({item.durationSeconds}s)</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopyPostingText(item.clipId, blockText)}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0B0F17] px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800 whitespace-nowrap"
                        >
                          <Copy className="h-3 w-3" />
                          <span>{copiedPostingText === item.clipId ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                      <p className="text-slate-300 leading-relaxed">{item.caption}</p>
                      <p className="font-mono-tabular text-[11px] text-blue-400">{item.hashtags}</p>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        {/* Right Column: Active Clip Editor, 9:16 Preview & Rule Checklist */}
        <div className="lg:col-span-7">
          {!activeClip ? (
            <div className="border border-slate-800 rounded-lg bg-[#111827] p-12 text-center">
              <Scissors className="mx-auto h-8 w-8 text-slate-500 mb-3" />
              <h3 className="font-display text-base font-semibold text-slate-100">
                Select or create a clip
              </h3>
              <p className="mt-1.5 text-sm text-slate-400 max-w-md mx-auto">
                Adjust start and end timestamps, preview burned-in captions in a 9:16 vertical frame, check off campaign rules, and export.
              </p>
            </div>
          ) : (
            <div className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
              {/* Editor Header */}
              <div className="flex items-center justify-between gap-4 border-b border-slate-800 bg-[#0E131D] px-5 py-3.5">
                <div className="min-w-0">
                  <div className="text-xs text-slate-400 truncate">{activeClip.campaignName}</div>
                  <div className="font-display text-sm font-semibold text-slate-100 truncate">
                    {activeClip.sourceFileName || 'Clip Editor'}
                  </div>
                </div>

                {confirmDeleteClipId === activeClip.id ? (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleDeleteClip(activeClip.id)}
                      className="rounded bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500"
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteClipId(null)}
                      className="rounded px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteClipId(activeClip.id)}
                    aria-label="Delete clip"
                    className="rounded-md p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400 transition-colors"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="p-5 space-y-6">
                {activeClip.transcriptIsMock && (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 flex items-center gap-2 text-xs text-amber-200">
                    <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
                    <span>
                      Mock transcript (preview only): export, Auto-Edit, Posting Pack, and Publish Queue are disabled until this source video is transcribed locally with faster-whisper.
                    </span>
                  </div>
                )}
                {/* 9:16 Monitor + Time Trimmer */}
                <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-start">
                  {/* 9:16 Vertical Preview */}
                  <div className="md:col-span-5 flex flex-col items-center space-y-3">
                    <div
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (rect.width <= 0 || rect.height <= 0) return;
                        const x = Math.round(Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width)) * 100) / 100;
                        const y = Math.round(Math.max(0.05, Math.min(0.95, (e.clientY - rect.top) / rect.height)) * 100) / 100;
                        setDraftZoomCenterX(x);
                        setDraftZoomCenterY(y);
                        setNotice(`Zoom center set to (${Math.round(x * 100)}%, ${Math.round(y * 100)}%).`);
                      }}
                      title="Click anywhere on the 9:16 preview to set key-moment zoom center"
                      className="relative aspect-[9/16] w-56 sm:w-60 rounded-lg overflow-hidden border border-slate-700 bg-black flex items-center justify-center cursor-crosshair"
                    >
                      {activePreviewUrl ? (
                        <div
                          className="h-full w-full will-change-transform"
                          style={{
                            transform: `scale(${previewScale.toFixed(4)})`,
                            transformOrigin: `${Math.round(draftZoomCenterX * 100)}% ${Math.round(draftZoomCenterY * 100)}%`,
                            transition: isPlaying ? 'transform 110ms linear' : 'transform 180ms ease-out',
                          }}
                        >
                          {draftLayoutMode === 'split-screen' ? (
                            <div className="flex flex-col h-full w-full">
                              <div className="relative h-1/2 w-full overflow-hidden border-b border-slate-700/80">
                                <video
                                  ref={videoRef}
                                  src={activePreviewUrl}
                                  playsInline
                                  onTimeUpdate={(e) => {
                                    const t = e.currentTarget.currentTime;
                                    setPlayheadSeconds(t);
                                    if (t >= parsedEnd) {
                                      e.currentTarget.pause();
                                      e.currentTarget.currentTime = parsedStart;
                                      setIsPlaying(false);
                                    }
                                  }}
                                  onEnded={() => setIsPlaying(false)}
                                  style={{ objectPosition: `${Math.round(draftCropFocusX * 100)}% 50%` }}
                                  className="h-full w-full object-cover"
                                />
                                <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[9px] font-medium text-slate-300">
                                  CAM ({Math.round(draftCropFocusX * 100)}%)
                                </span>
                              </div>
                              <div className="relative h-1/2 w-full overflow-hidden bg-slate-950">
                                <video
                                  src={activePreviewUrl}
                                  muted
                                  playsInline
                                  ref={(el) => {
                                    if (el && videoRef.current && Math.abs(el.currentTime - videoRef.current.currentTime) > 0.25) {
                                      el.currentTime = videoRef.current.currentTime;
                                    }
                                  }}
                                  className="h-full w-full object-cover object-center opacity-95"
                                />
                                <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[9px] font-medium text-slate-300">
                                  MAIN CONTENT
                                </span>
                              </div>
                            </div>
                          ) : (
                            <video
                              ref={videoRef}
                              src={activePreviewUrl}
                              playsInline
                              onTimeUpdate={(e) => {
                                const t = e.currentTarget.currentTime;
                                setPlayheadSeconds(t);
                                if (t >= parsedEnd) {
                                  e.currentTarget.pause();
                                  e.currentTarget.currentTime = parsedStart;
                                  setIsPlaying(false);
                                }
                              }}
                              onEnded={() => setIsPlaying(false)}
                              style={{ objectPosition: `${Math.round(draftCropFocusX * 100)}% 50%` }}
                              className="h-full w-full object-cover"
                            />
                          )}
                        </div>
                      ) : draftLayoutMode === 'split-screen' ? (
                        <div className="flex flex-col h-full w-full">
                          <div className="flex-1 flex flex-col items-center justify-center border-b border-slate-700/80 bg-slate-900/80 p-3 text-center">
                            <Layers className="h-5 w-5 text-blue-400 mb-1" />
                            <div className="text-[10px] font-semibold text-slate-200 uppercase">
                              Top Frame: Cam ({draftCropFocus})
                            </div>
                          </div>
                          <div className="flex-1 flex flex-col items-center justify-center bg-slate-950 p-3 text-center">
                            <FileVideo className="h-5 w-5 text-slate-500 mb-1" />
                            <div className="text-[10px] font-semibold text-slate-300 uppercase">
                              Bottom Frame: Main Content
                            </div>
                            <div className="font-mono-tabular text-[10px] text-slate-500 mt-1 break-all">
                              {activeClip.sourceFileName}
                            </div>
                            {activeClip.sourceVideoId && (
                              <div onClick={(e) => e.stopPropagation()}>
                                <input
                                  ref={attachFileInputRef}
                                  type="file"
                                  accept="video/*"
                                  onChange={handleAttachPreviewFile}
                                  className="hidden"
                                  id="attach-preview-file"
                                />
                                <label
                                  htmlFor="attach-preview-file"
                                  className="inline-block mt-2 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                                >
                                  Attach file to preview
                                </label>
                              </div>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="p-4 text-center space-y-2">
                          <FileVideo className="mx-auto h-7 w-7 text-slate-600" />
                          <div className="text-xs text-slate-400">9:16 Vertical Monitor</div>
                          <div className="font-mono-tabular text-[11px] text-slate-500 break-all">
                            {activeClip.sourceFileName}
                          </div>
                          {activeClip.sourceVideoId && (
                            <div onClick={(e) => e.stopPropagation()}>
                              <input
                                ref={attachFileInputRef}
                                type="file"
                                accept="video/*"
                                onChange={handleAttachPreviewFile}
                                className="hidden"
                                id="attach-preview-file"
                              />
                              <label
                                htmlFor="attach-preview-file"
                                className="inline-block mt-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                              >
                                Attach file to preview
                              </label>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Live Top-Right Campaign Logo / Watermark Overlay Indicator */}
                      {draftOverlayAssetPath.trim() && (
                        <div className="pointer-events-none absolute top-2.5 right-2.5 inline-flex items-center gap-1 rounded bg-black/75 border border-slate-600/60 px-2 py-0.5 text-[10px] font-semibold text-slate-200">
                          <Stamp className="h-2.5 w-2.5 text-blue-400" />
                          <span className="max-w-[72px] truncate">
                            {draftOverlayAssetPath.split(/[/\\]/).pop()}
                          </span>
                        </div>
                      )}

                      {/* Live Required Campaign Text (y=170 centered) & Hook Banner stacked cleanly below without overlapping */}
                      {activeClipCampaign?.requiredOverlayText?.trim() ? (
                        <div className="pointer-events-none absolute top-[8.9%] inset-x-3 flex flex-col items-center gap-1.5 text-center">
                          <span className="max-w-[92%] rounded bg-black/75 border border-white/15 px-2.5 py-1 text-[10px] font-semibold text-white/95 leading-snug break-words shadow">
                            {activeClipCampaign.requiredOverlayText.trim()}
                          </span>
                          {draftHookText.trim() && (!isPlaying || playheadSeconds - parsedStart <= 4.5) && (
                            <span className="max-w-[94%] rounded-md bg-black/85 border border-white/15 px-3 py-1.5 text-xs font-extrabold text-white leading-snug break-words shadow-md">
                              {draftHookText}
                            </span>
                          )}
                        </div>
                      ) : (
                        draftHookText.trim() && (!isPlaying || playheadSeconds - parsedStart <= 4.5) && (
                          <div className="pointer-events-none absolute top-[8.6%] inset-x-3 flex justify-center text-center">
                            <span className="max-w-[94%] rounded-md bg-black/85 border border-white/15 px-3 py-1.5 text-xs font-extrabold text-white leading-snug break-words shadow-md">
                              {draftHookText}
                            </span>
                          </div>
                        )
                      )}

                      {/* Live Key Moment Zoom Center Crosshair */}
                      {(draftKmZoom || draftZoomCenterX !== 0.5 || draftZoomCenterY !== 0.5) && (
                        <div
                          style={{
                            left: `${draftZoomCenterX * 100}%`,
                            top: `${draftZoomCenterY * 100}%`,
                          }}
                          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 z-10 flex items-center justify-center"
                        >
                          <span className="h-4 w-4 rounded-full border-2 border-amber-400 bg-amber-400/20 shadow" />
                        </div>
                      )}

                      {/* Live Zoom Mode Indicator */}
                      {(draftZoomMode !== 'none' || draftKmZoom || draftKmSlowMo < 1) && (
                        <div className="pointer-events-none absolute bottom-2 right-2 rounded bg-blue-600/80 px-1.5 py-0.5 font-mono-tabular text-[9px] font-semibold text-white uppercase">
                          {[
                            draftZoomMode === 'slow-push'
                              ? 'Slow Push'
                              : draftZoomMode === 'punch-in'
                                ? 'Punch-In'
                                : '',
                            draftKmSlowMo < 1 ? `${draftKmSlowMo}x KM` : '',
                            draftKmZoom ? '1.3x KM' : '',
                            previewScale > 1.005 ? `${previewScale.toFixed(2)}x` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      )}

                      {/* Live Burned-In Caption Overlay (matched to shared ASS chunkWords + balanced lines) */}
                      {draftCaptionsEnabled && liveCaptionSlice.words.length > 0 && (
                        <div
                          className={`pointer-events-none absolute inset-x-3 flex justify-center text-center ${
                            draftCaptionStyle === 'center-highlight'
                              ? 'top-1/2 -translate-y-1/2'
                              : draftCaptionStyle === 'minimal-clean'
                                ? 'bottom-[13.5%]'
                                : 'bottom-[15.5%]'
                          }`}
                        >
                          {draftCaptionStyle === 'word-highlight' ? (
                            <span className="px-2 py-0.5 text-xs font-extrabold tracking-wide leading-tight drop-shadow-[0_2px_2px_rgba(0,0,0,0.95)]">
                              {(() => {
                                let runningIdx = 0;
                                return liveCaptionSlice.lines.map((lineWords, lineIdx) => (
                                  <span key={`line-${lineIdx}`} className="block">
                                    {lineWords.map((word, wIdx) => {
                                      const flatIdx = runningIdx++;
                                      return (
                                        <span
                                          key={`${flatIdx}-${word}`}
                                          className={
                                            flatIdx === liveCaptionSlice.activeWordIndex
                                              ? 'text-amber-300'
                                              : 'text-white'
                                          }
                                        >
                                          {wIdx > 0 ? ' ' : ''}
                                          {word}
                                        </span>
                                      );
                                    })}
                                  </span>
                                ));
                              })()}
                            </span>
                          ) : (
                            <span
                              className={
                                draftCaptionStyle === 'center-highlight'
                                  ? 'rounded bg-black/65 px-2.5 py-1 text-xs font-extrabold text-white tracking-wide leading-tight shadow-sm'
                                  : draftCaptionStyle === 'minimal-clean'
                                    ? 'px-2 py-0.5 text-[11px] font-semibold text-white leading-tight drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]'
                                    : 'px-2 py-0.5 text-sm font-extrabold text-white leading-tight drop-shadow-[0_2px_2px_rgba(0,0,0,0.95)]'
                              }
                            >
                              {liveCaptionSlice.lines.map((lineWords, lineIdx) => (
                                <span key={`line-${lineIdx}`} className="block">
                                  {lineWords.join(' ')}
                                </span>
                              ))}
                            </span>
                          )}
                        </div>
                      )}
                      {/* Platform Safe-Zone Overlay (TikTok / Reels / Shorts) */}
                      {showSafeZoneOverlay && (
                        <div className="pointer-events-none absolute inset-0 z-10">
                          <div className="absolute top-0 inset-x-0 h-[9%] border-b border-dashed border-rose-400/70 bg-rose-500/15 flex items-center justify-center">
                            <span className="text-[8px] font-mono-tabular font-semibold text-rose-200 tracking-wide">
                              TOP UI SAFE ZONE
                            </span>
                          </div>
                          <div className="absolute right-0 top-[42%] bottom-[17%] w-[14%] border-l border-dashed border-rose-400/70 bg-rose-500/15 flex items-center justify-center">
                            <span className="text-[8px] font-mono-tabular font-semibold text-rose-200 -rotate-90">
                              UI
                            </span>
                          </div>
                          <div className="absolute bottom-0 inset-x-0 h-[15.5%] border-t border-dashed border-rose-400/70 bg-rose-500/15 flex items-end justify-center pb-1">
                            <span className="text-[8px] font-mono-tabular font-semibold text-rose-200 tracking-wide">
                              BOTTOM SAFE ZONE
                            </span>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Playback Controls + Safe-Zone & 3-Frame Preview Actions */}
                    <div className="w-56 sm:w-60 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={togglePlayback}
                          className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800"
                        >
                          {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                          <span>{isPlaying ? 'Pause' : 'Play Clip'}</span>
                        </button>
                        <span className="font-mono-tabular text-xs text-slate-400">
                          {formatTime(playheadSeconds)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={maxVideoDuration}
                        step={0.1}
                        value={Math.min(playheadSeconds, maxVideoDuration)}
                        onChange={(e) => handleScrub(Number(e.target.value))}
                        aria-label="Seek video playhead"
                        className="w-full accent-blue-500"
                      />
                      <div className="flex items-center justify-between gap-1.5 pt-0.5">
                        <button
                          type="button"
                          onClick={() => setShowSafeZoneOverlay((v) => !v)}
                          className={`flex-1 inline-flex items-center justify-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                            showSafeZoneOverlay
                              ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                              : 'border-slate-700 bg-[#0B0F17] text-slate-300 hover:bg-slate-800'
                          }`}
                        >
                          <Eye className="h-3 w-3" />
                          <span>Safe Zones</span>
                        </button>
                        <button
                          type="button"
                          disabled={loadingFramingPreview}
                          onClick={handlePreviewFraming}
                          className="flex-1 inline-flex items-center justify-center gap-1 rounded border border-slate-700 bg-[#0B0F17] px-2 py-1 text-[11px] font-medium text-blue-300 hover:bg-slate-800 disabled:opacity-50"
                        >
                          <SlidersHorizontal className="h-3 w-3" />
                          <span>{loadingFramingPreview ? 'Rendering...' : '3 Frames'}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Trimmer + Title + Captions */}
                  <div className="md:col-span-7 space-y-4">
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label htmlFor="clip-title" className="text-xs font-medium text-slate-300">
                          Clip Title
                        </label>
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            disabled={autoEditingActiveClip || Boolean(activeClip.transcriptIsMock)}
                            onClick={handleAutoEditActiveClip}
                            className="inline-flex items-center gap-1.5 rounded-md border border-blue-500/40 bg-blue-600/15 px-2.5 py-1 text-[11px] font-medium text-blue-200 hover:bg-blue-600/25 disabled:opacity-50 transition-colors"
                          >
                            <Sparkles className="h-3 w-3" />
                            <span>
                              {activeClip.transcriptIsMock
                                ? 'Auto-Edit Disabled (Mock)'
                                : autoEditingActiveClip
                                  ? 'Auto-Editing...'
                                  : 'Auto-Edit'}
                            </span>
                          </button>
                          <button
                            type="button"
                            disabled={draftingHooks}
                            onClick={handleDraftHooksWithAi}
                            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-[11px] font-medium text-blue-300 hover:bg-slate-700 disabled:opacity-50 transition-colors"
                          >
                            <Wand2 className="h-3 w-3" />
                            <span>{draftingHooks ? 'Drafting...' : 'Draft Viral Hooks (AI)'}</span>
                          </button>
                        </div>
                      </div>
                      <input
                        id="clip-title"
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                      {hookSuggestions.length > 0 && (
                        <div className="mt-2 rounded-md border border-slate-800 bg-[#0B0F17] p-2.5 space-y-1.5">
                          <div className="text-[11px] text-slate-400">
                            {hookModelNote || 'Suggested hooks (click to apply):'}
                          </div>
                          <div className="flex flex-col gap-1.5">
                            {hookSuggestions.map((hook, idx) => (
                              <button
                                key={`${idx}-${hook}`}
                                type="button"
                                onClick={() => {
                                  setDraftTitle(hook);
                                }}
                                className="rounded border border-slate-700/80 bg-[#111827] px-2.5 py-1.5 text-left text-xs text-slate-200 hover:border-blue-500/60 hover:bg-slate-800 transition-colors"
                              >
                                {hook}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Clean Edit Preset & Warning Bar */}
                    <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                          <div className="text-xs font-semibold text-slate-200">
                            Editing Preset
                          </div>
                          <div className="text-[11px] text-slate-400">
                            Trim, center crop, Bold Bottom captions, -14 LUFS loudness normalization, no extra effects.
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={handleApplyCleanEditPreset}
                          className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/12 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 transition-colors whitespace-nowrap"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>Clean Edit (recommended)</span>
                        </button>
                      </div>

                      {(draftTrimSilence || draftZoomMode !== 'none' || draftKmZoom || draftKmSlowMo < 1) && (
                        <div className="flex items-start gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                          <span>
                            Advanced edit — preview before exporting. This changes the original pacing/framing.
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Start / End Time Inputs */}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <label htmlFor="clip-start" className="text-xs font-medium text-slate-300">
                            Start (sec)
                          </label>
                          <button
                            type="button"
                            onClick={() => setDraftStart(String(Math.round(playheadSeconds * 10) / 10))}
                            className="text-[11px] text-blue-400 hover:underline"
                          >
                            Use playhead
                          </button>
                        </div>
                        <input
                          id="clip-start"
                          type="number"
                          min="0"
                          step="0.1"
                          value={draftStart}
                          onChange={(e) => setDraftStart(e.target.value)}
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <label htmlFor="clip-end" className="text-xs font-medium text-slate-300">
                            End (sec)
                          </label>
                          <button
                            type="button"
                            onClick={() => setDraftEnd(String(Math.round(playheadSeconds * 10) / 10))}
                            className="text-[11px] text-blue-400 hover:underline"
                          >
                            Use playhead
                          </button>
                        </div>
                        <input
                          id="clip-end"
                          type="number"
                          min="0.5"
                          step="0.1"
                          value={draftEnd}
                          onChange={(e) => setDraftEnd(e.target.value)}
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                    </div>

                    <div className="text-xs text-slate-400 font-mono-tabular">
                      Segment duration: {formatTime(clipDuration)} ({clipDuration.toFixed(1)}s)
                    </div>

                    {/* Basic Clean Edit Controls */}
                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <div>
                        <span className="block text-xs font-medium text-slate-300 mb-1.5">
                          Burned-In Captions
                        </span>
                        <button
                          type="button"
                          onClick={() => setDraftCaptionsEnabled((v) => !v)}
                          className={`w-full rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                            draftCaptionsEnabled
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                              : 'border-slate-700 bg-[#0B0F17] text-slate-400'
                          }`}
                        >
                          {draftCaptionsEnabled ? 'Enabled (Burn-in)' : 'Disabled'}
                        </button>
                      </div>

                      <div>
                        <label htmlFor="caption-style" className="block text-xs font-medium text-slate-300 mb-1.5">
                          Caption Style
                        </label>
                        <select
                          id="caption-style"
                          value={draftCaptionStyle}
                          disabled={!draftCaptionsEnabled}
                          onChange={(e) => setDraftCaptionStyle(e.target.value as CaptionStyle)}
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 disabled:opacity-50 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        >
                          <option value="bold-bottom">Bold Bottom</option>
                          <option value="center-highlight">Center Highlight</option>
                          <option value="word-highlight">Word-by-Word Highlight</option>
                          <option value="minimal-clean">Minimal Clean</option>
                        </select>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="text-xs font-medium text-slate-300">9:16 Crop Focus</span>
                          <span className="font-mono-tabular text-[11px] text-slate-400">
                            X: {Math.round(draftCropFocusX * 100)}%
                          </span>
                        </div>
                        <div className="grid grid-cols-3 rounded-md border border-slate-700 bg-[#0B0F17] p-0.5">
                          {(['left', 'center', 'right'] as const).map((focus) => (
                            <button
                              key={focus}
                              type="button"
                              onClick={() => {
                                setDraftCropFocus(focus);
                                setDraftCropFocusX(focus === 'left' ? 0 : focus === 'right' ? 1 : 0.5);
                              }}
                              className={`rounded py-1.5 text-xs font-medium capitalize transition-colors ${
                                draftCropFocus === focus
                                  ? 'bg-blue-600 text-white'
                                  : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {focus}
                            </button>
                          ))}
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.02}
                          value={draftCropFocusX}
                          aria-label="Continuous horizontal crop focus"
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            setDraftCropFocusX(val);
                            setDraftCropFocus(val <= 0.33 ? 'left' : val >= 0.67 ? 'right' : 'center');
                          }}
                          className="mt-2 w-full accent-blue-500"
                        />
                      </div>

                      <div>
                        <span className="block text-xs font-medium text-slate-300 mb-1.5">
                          <span className="inline-flex items-center gap-1">
                            <Volume2 className="h-3.5 w-3.5 text-emerald-400" />
                            <span>Audio Loudness</span>
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => setDraftLoudnessNormalize((v) => !v)}
                          className={`w-full rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                            draftLoudnessNormalize
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                              : 'border-slate-700 bg-[#0B0F17] text-slate-400'
                          }`}
                        >
                          {draftLoudnessNormalize ? 'Normalized (-14 LUFS)' : 'Original Level (Off)'}
                        </button>
                      </div>
                    </div>

                    {/* 3-Frame Cropped Framing Preview Grid */}
                    {framingPreview && (
                      <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-2 text-xs flex-wrap">
                          <span className="font-semibold text-slate-200">
                            Cropped 9:16 Framing Preview (X: {Math.round(framingPreview.cropFocusX * 100)}%)
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setShowSafeZoneOverlay((v) => !v)}
                              className="text-[11px] text-blue-400 hover:underline"
                            >
                              {showSafeZoneOverlay ? 'Hide Safe Zones' : 'Show Safe Zones'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setFramingPreview(null)}
                              className="text-[11px] text-slate-500 hover:text-slate-300"
                            >
                              Close
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-2.5">
                          {framingPreview.frames.map((frame) => (
                            <div
                              key={frame.label}
                              className="relative aspect-[9/16] rounded overflow-hidden border border-slate-700 bg-black flex flex-col items-center justify-center"
                            >
                              {frame.imageDataUrl ? (
                                <img
                                  src={frame.imageDataUrl}
                                  alt={`${frame.label} 9:16 framing preview`}
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <span className="px-2 text-center text-[10px] text-slate-500">
                                  {frame.label} ({formatTime(frame.timestampSeconds)})
                                </span>
                              )}
                              <span className="pointer-events-none absolute top-1 left-1 rounded bg-black/75 px-1 py-0.5 font-mono-tabular text-[9px] text-slate-200">
                                {frame.label} · {formatTime(frame.timestampSeconds)}
                              </span>
                              {showSafeZoneOverlay && (
                                <div className="pointer-events-none absolute inset-0 border-y-[10px] border-rose-500/25" />
                              )}
                              {frame.sampleCaption && (
                                <span className="pointer-events-none absolute bottom-3 inset-x-1 text-center text-[8px] font-bold text-white drop-shadow">
                                  {frame.sampleCaption}
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                        {framingPreview.warnings.length > 0 && (
                          <div className="space-y-1 text-[11px] text-amber-300">
                            {framingPreview.warnings.map((w, idx) => (
                              <div key={idx} className="flex items-start gap-1.5">
                                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                                <span>{w}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label htmlFor="clip-transcript" className="text-xs font-medium text-slate-300">
                          Caption Transcript Text
                        </label>
                        {lowConfidenceCount > 0 && (
                          <span className="font-mono-tabular text-[11px] text-amber-300">
                            {lowConfidenceCount} word{lowConfidenceCount === 1 ? '' : 's'} &lt;60% confidence below
                          </span>
                        )}
                      </div>
                      <textarea
                        id="clip-transcript"
                        rows={4}
                        value={draftTranscript}
                        onChange={(e) => setDraftTranscript(e.target.value)}
                        placeholder="Edit spoken caption text burned into the 9:16 export..."
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 leading-relaxed placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />

                      {/* Phase 2 Transcript Proofreader */}
                      {proofreadTokens.length > 0 && lowConfidenceCount > 0 && (
                        <div className="mt-2 rounded-md border border-slate-800 bg-[#0B0F17] p-3 space-y-2.5">
                          <div className="flex items-center justify-between gap-2 text-[11px] flex-wrap">
                            <span className="font-semibold text-slate-300">
                              Transcript Proofreader (click amber &lt;60% words to fix)
                            </span>
                            <span className="text-slate-500">
                              Saves directly or adds to Campaign Dictionary
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1 leading-relaxed text-xs">
                            {proofreadTokens.map((tok) => (
                              <button
                                key={`${tok.wordIndex}-${tok.text}`}
                                type="button"
                                onClick={() => {
                                  setActiveFixToken({
                                    wordIndex: tok.wordIndex,
                                    originalWord: tok.text,
                                    probability: tok.probability,
                                  });
                                  setReplacementWordInput(tok.text);
                                }}
                                title={
                                  tok.probability !== undefined
                                    ? `Confidence: ${Math.round(tok.probability * 100)}% — click to edit`
                                    : 'Click to edit word'
                                }
                                className={`rounded px-1 py-0.5 transition-colors ${
                                  tok.isLowConfidence
                                    ? 'bg-amber-500/15 text-amber-200 underline decoration-amber-400/80 decoration-dotted hover:bg-amber-500/25'
                                    : 'text-slate-300 hover:bg-slate-800'
                                }`}
                              >
                                {tok.text}
                              </button>
                            ))}
                          </div>

                          {activeFixToken && (
                            <div className="border-t border-slate-800 pt-2.5 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                              <div className="text-[11px] text-slate-400 shrink-0 font-mono-tabular">
                                Replace <span className="text-amber-300">{activeFixToken.originalWord}</span>
                                {activeFixToken.probability !== undefined
                                  ? ` (${Math.round(activeFixToken.probability * 100)}%)`
                                  : ''}
                                :
                              </div>
                              <input
                                type="text"
                                value={replacementWordInput}
                                onChange={(e) => setReplacementWordInput(e.target.value)}
                                aria-label="Corrected word"
                                className="flex-1 rounded border border-slate-700 bg-[#111827] px-2.5 py-1 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                              />
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => handleApplyProofreadFix(false)}
                                  className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                                >
                                  Fix Clip
                                </button>
                                <button
                                  type="button"
                                  disabled={savingDictionaryFix}
                                  onClick={() => handleApplyProofreadFix(true)}
                                  className="rounded bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                                >
                                  {savingDictionaryFix ? 'Saving...' : 'Fix + Save to Dictionary'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div>
                      <label htmlFor="clip-post-caption" className="block text-xs font-medium text-slate-300 mb-1.5">
                        Post Caption (Social Upload)
                      </label>
                      <textarea
                        id="clip-post-caption"
                        rows={2}
                        value={draftPostCaption}
                        onChange={(e) => setDraftPostCaption(e.target.value)}
                        placeholder="Social post caption following campaign rules (used when queueing)..."
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 leading-relaxed placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                    </div>

                    {/* Advanced edits (optional overrides: hook banner, silence trim, zoom, split-screen, logo overlay, key moment) */}
                    <div className="rounded-md border border-slate-800 bg-[#0B0F17] overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setShowAdvancedEdits((v) => !v)}
                        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-slate-800/40 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          {showAdvancedEdits ? (
                            <ChevronDown className="h-4 w-4 text-slate-400" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-slate-400" />
                          )}
                          <span className="text-xs font-semibold text-slate-200">
                            Advanced edits
                          </span>
                          <span className="text-[11px] text-slate-500">
                            {[
                              draftHookText.trim() ? 'Hook banner' : '',
                              draftTrimSilence ? 'Silence trim' : '',
                              draftZoomMode !== 'none' ? `Zoom (${draftZoomMode})` : '',
                              draftLayoutMode === 'split-screen' ? 'Split-Screen' : '',
                              draftOverlayAssetPath.trim() ? 'Logo overlay' : '',
                              draftKmZoom || draftKmSlowMo < 1 ? 'Key moment' : '',
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'Off (Clean Edit)'}
                          </span>
                        </div>
                        <span className="text-[11px] text-blue-400">
                          {showAdvancedEdits ? 'Hide' : 'Show'}
                        </span>
                      </button>

                      {showAdvancedEdits && (
                        <div className="border-t border-slate-800 p-3.5 space-y-4">
                          {/* On-Screen Hook Banner */}
                          <div>
                            <label htmlFor="clip-hook-banner" className="block text-xs font-medium text-slate-300 mb-1.5">
                              On-Screen Hook Banner (First 4.5s)
                            </label>
                            <input
                              id="clip-hook-banner"
                              type="text"
                              maxLength={90}
                              value={draftHookText}
                              onChange={(e) => setDraftHookText(e.target.value)}
                              placeholder="Optional bold top text banner burned onto the first 4.5s..."
                              className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                            />
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div>
                              <div className="flex items-center justify-between gap-1 mb-1.5">
                                <span className="text-xs font-medium text-slate-300">
                                  Silence Trimming
                                </span>
                                <button
                                  type="button"
                                  disabled={loadingSilencePreview}
                                  onClick={handlePreviewSilence}
                                  className="text-[11px] text-blue-400 hover:underline disabled:opacity-50"
                                >
                                  {loadingSilencePreview ? 'Scanning...' : 'Preview Removals'}
                                </button>
                              </div>
                              <button
                                type="button"
                                onClick={() => setDraftTrimSilence((v) => !v)}
                                className={`w-full rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                                  draftTrimSilence
                                    ? 'border-blue-500/40 bg-blue-500/12 text-blue-300'
                                    : 'border-slate-700 bg-[#111827] text-slate-400'
                                }`}
                              >
                                {draftTrimSilence ? 'Trim Pauses (FFmpeg)' : 'Keep Original Timing'}
                              </button>
                              {(activeClipResolvedType === 'sports' ||
                                activeClipResolvedType === 'gaming') && (
                                <p className="mt-1 text-[10px] text-amber-300">
                                  Keep Off for {activeClipResolvedType} / music-heavy action.
                                </p>
                              )}
                            </div>

                            <div>
                              <label htmlFor="zoom-mode" className="block text-xs font-medium text-slate-300 mb-1.5">
                                <span className="inline-flex items-center gap-1">
                                  <ZoomIn className="h-3.5 w-3.5 text-blue-400" />
                                  <span>Retention Zoom</span>
                                </span>
                              </label>
                              <select
                                id="zoom-mode"
                                value={draftZoomMode}
                                onChange={(e) => setDraftZoomMode(e.target.value as VideoZoomMode)}
                                className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                              >
                                <option value="none">Static Frame (None)</option>
                                <option value="slow-push">Slow Push-In (+18%)</option>
                                <option value="punch-in">Punch-In Cuts (+15% / 3s)</option>
                              </select>
                            </div>

                            <div>
                              <span className="block text-xs font-medium text-slate-300 mb-1.5">
                                <span className="inline-flex items-center gap-1">
                                  <Layers className="h-3.5 w-3.5 text-blue-400" />
                                  <span>Frame Layout</span>
                                </span>
                              </span>
                              <div className="grid grid-cols-2 rounded-md border border-slate-700 bg-[#111827] p-0.5">
                                <button
                                  type="button"
                                  onClick={() => setDraftLayoutMode('single')}
                                  className={`rounded py-1.5 text-xs font-medium transition-colors ${
                                    draftLayoutMode === 'single'
                                      ? 'bg-blue-600 text-white'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  Single 9:16
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDraftLayoutMode('split-screen')}
                                  className={`rounded py-1.5 text-xs font-medium transition-colors ${
                                    draftLayoutMode === 'split-screen'
                                      ? 'bg-blue-600 text-white'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  Split-Screen
                                </button>
                              </div>
                            </div>
                          </div>

                          {/* Silence Removal Preview Box */}
                          {silencePreview && (
                            <div className="rounded border border-slate-800 bg-[#111827] p-3 space-y-2 text-xs">
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="font-semibold text-slate-200 font-mono-tabular">
                                  Silence Trim Preview: -{silencePreview.totalRemovedSeconds.toFixed(1)}s ({silencePreview.percentRemoved}%) · {silencePreview.estimatedWpmAfter} WPM
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setSilencePreview(null)}
                                  className="text-[11px] text-slate-500 hover:text-slate-300"
                                >
                                  Close
                                </button>
                              </div>
                              <p className="text-[11px] text-slate-400">{silencePreview.notes}</p>
                              {silencePreview.warningReasons.length > 0 && (
                                <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200 space-y-1">
                                  {silencePreview.warningReasons.map((reason, idx) => (
                                    <div key={idx} className="flex items-start gap-1.5">
                                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-400" />
                                      <span>{reason}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {silencePreview.removals.length > 0 && (
                                <div className="max-h-28 overflow-y-auto flex flex-wrap gap-1.5 font-mono-tabular text-[11px]">
                                  {silencePreview.removals.map((rem, idx) => (
                                    <span
                                      key={idx}
                                      className="rounded border border-slate-700 bg-[#0B0F17] px-2 py-0.5 text-slate-300"
                                    >
                                      {formatTime(rem.startSeconds)}–{formatTime(rem.endSeconds)} (-{rem.savedSeconds}s)
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {/* Campaign Logo / Watermark Overlay */}
                          <div>
                            <label htmlFor="overlay-asset" className="block text-xs font-medium text-slate-300 mb-1.5">
                              <span className="inline-flex items-center gap-1.5">
                                <Stamp className="h-3.5 w-3.5 text-blue-400" />
                                <span>Campaign Logo / Watermark Overlay (.png / .jpg / .webp)</span>
                              </span>
                            </label>
                            {imageAssetsForActiveClip.length > 0 && (
                              <select
                                aria-label="Select campaign image asset"
                                value={
                                  imageAssetsForActiveClip.some(
                                    (m) => (m.filePath || m.fileName) === draftOverlayAssetPath
                                  )
                                    ? draftOverlayAssetPath
                                    : ''
                                }
                                onChange={(e) => setDraftOverlayAssetPath(e.target.value)}
                                className="mb-2 w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-200 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                              >
                                <option value="">No logo overlay (or enter local image path below)</option>
                                {imageAssetsForActiveClip.map((asset) => {
                                  const assetVal = asset.filePath || asset.fileName;
                                  return (
                                    <option key={asset.id} value={assetVal}>
                                      Campaign Asset: {asset.fileName} ({assetVal})
                                    </option>
                                  );
                                })}
                              </select>
                            )}
                            <input
                              id="overlay-asset"
                              type="text"
                              value={draftOverlayAssetPath}
                              onChange={(e) => setDraftOverlayAssetPath(e.target.value)}
                              placeholder="Optional local logo path (e.g. C:\Branding\logo.png)"
                              className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 font-mono-tabular text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                            />
                          </div>

                          {/* Stage 3: Key Moment Effects & AI Suggestion */}
                          <div className="rounded-md border border-slate-800 bg-[#111827] p-3.5 space-y-3">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <div>
                                <div className="text-xs font-semibold text-slate-200">
                                  Key Moment Effects (Max 3s)
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  Slow motion &amp; 1.3x eased zoom apply only during this span. Click the 9:16 preview to set zoom center ({Math.round(draftZoomCenterX * 100)}%, {Math.round(draftZoomCenterY * 100)}%).
                                </div>
                              </div>
                              <div className="flex items-center gap-2 flex-wrap">
                                {activePreviewUrl && (draftKmZoom || draftKmSlowMo < 1) && (
                                  <button
                                    type="button"
                                    onClick={previewKeyMomentPlayback}
                                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                                  >
                                    <Play className="h-3 w-3" />
                                    <span>Preview Key Moment</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={suggestingKm}
                                  onClick={handleSuggestKeyMoment}
                                  className="inline-flex items-center gap-1.5 rounded border border-blue-500/40 bg-blue-600/15 px-2.5 py-1 text-[11px] font-medium text-blue-200 hover:bg-blue-600/25 disabled:opacity-50"
                                >
                                  <Zap className="h-3 w-3" />
                                  <span>{suggestingKm ? 'Analyzing...' : 'Suggest Key Moment (AI)'}</span>
                                </button>
                              </div>
                            </div>

                            <div className="grid grid-cols-2 gap-3">
                              <div>
                                <div className="flex items-center justify-between mb-1">
                                  <label htmlFor="km-start" className="text-[11px] font-medium text-slate-300">
                                    Key moment start (sec)
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const clamped = Math.max(parsedStart, Math.min(parsedEnd, Math.round(playheadSeconds * 10) / 10));
                                      setDraftKmStart(String(clamped));
                                      const curEnd = Number(draftKmEnd);
                                      if (!Number.isFinite(curEnd) || curEnd <= clamped || curEnd - clamped > 3) {
                                        setDraftKmEnd(String(Math.min(parsedEnd, Math.round((clamped + 2) * 10) / 10)));
                                      }
                                    }}
                                    className="text-[11px] text-blue-400 hover:underline"
                                  >
                                    Use playhead
                                  </button>
                                </div>
                                <input
                                  id="km-start"
                                  type="number"
                                  min={parsedStart}
                                  max={parsedEnd}
                                  step="0.1"
                                  value={draftKmStart}
                                  onChange={(e) => setDraftKmStart(e.target.value)}
                                  placeholder="Optional"
                                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 font-mono-tabular text-xs text-slate-100"
                                />
                              </div>
                              <div>
                                <div className="flex items-center justify-between mb-1">
                                  <label htmlFor="km-end" className="text-[11px] font-medium text-slate-300">
                                    Key moment end (max +3s)
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const curStart = Number(draftKmStart);
                                      const safeStart = Number.isFinite(curStart) ? curStart : parsedStart;
                                      const clampedEnd = Math.max(
                                        safeStart + 0.3,
                                        Math.min(parsedEnd, safeStart + 3, Math.round(playheadSeconds * 10) / 10)
                                      );
                                      setDraftKmEnd(String(Math.round(clampedEnd * 10) / 10));
                                    }}
                                    className="text-[11px] text-blue-400 hover:underline"
                                  >
                                    Use playhead
                                  </button>
                                </div>
                                <input
                                  id="km-end"
                                  type="number"
                                  min={parsedStart}
                                  max={parsedEnd}
                                  step="0.1"
                                  value={draftKmEnd}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    const num = Number(v);
                                    const st = Number(draftKmStart);
                                    if (v && Number.isFinite(num) && Number.isFinite(st) && num - st > 3) {
                                      setDraftKmEnd(String(Math.round((st + 3) * 10) / 10));
                                    } else {
                                      setDraftKmEnd(v);
                                    }
                                  }}
                                  placeholder="Optional"
                                  className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 font-mono-tabular text-xs text-slate-100"
                                />
                              </div>
                            </div>

                            <div className="grid grid-cols-2 gap-3">
                              <div>
                                <span className="block text-[11px] font-medium text-slate-300 mb-1">
                                  Key-moment Slow Motion
                                </span>
                                <div className="grid grid-cols-3 rounded border border-slate-700 bg-[#0B0F17] p-0.5">
                                  {([1, 0.75, 0.5] as const).map((rate) => (
                                    <button
                                      key={rate}
                                      type="button"
                                      onClick={() => {
                                        if (rate < 1) ensureDefaultKeyMomentWindow();
                                        setDraftKmSlowMo(rate);
                                      }}
                                      className={`rounded py-1 text-xs font-medium transition-colors ${
                                        draftKmSlowMo === rate
                                          ? 'bg-blue-600 text-white'
                                          : 'text-slate-400 hover:text-slate-200'
                                      }`}
                                    >
                                      {rate === 1 ? 'Off' : `${rate}x`}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div>
                                <span className="block text-[11px] font-medium text-slate-300 mb-1">
                                  Key-moment 1.3x Zoom
                                </span>
                                <div className="grid grid-cols-2 rounded border border-slate-700 bg-[#0B0F17] p-0.5">
                                  <button
                                    type="button"
                                    onClick={() => setDraftKmZoom(false)}
                                    className={`rounded py-1 text-xs font-medium transition-colors ${
                                      !draftKmZoom
                                        ? 'bg-slate-700 text-white'
                                        : 'text-slate-400 hover:text-slate-200'
                                    }`}
                                  >
                                    Off
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      ensureDefaultKeyMomentWindow();
                                      setDraftKmZoom(true);
                                    }}
                                    className={`rounded py-1 text-xs font-medium transition-colors ${
                                      draftKmZoom
                                        ? 'bg-blue-600 text-white'
                                        : 'text-slate-400 hover:text-slate-200'
                                    }`}
                                  >
                                    1.3x Eased
                                  </button>
                                </div>
                              </div>
                            </div>

                            {kmSuggestion && (
                              <div className="rounded border border-blue-500/35 bg-blue-500/10 p-3 flex items-start justify-between gap-3">
                                <div className="space-y-1 text-xs">
                                  <div className="font-medium text-blue-100">
                                    Suggestion ({kmSuggestion.usedVision ? kmSuggestion.modelUsed : 'Audio peak fallback'}):{' '}
                                    {formatTime(kmSuggestion.startSeconds)} → {formatTime(kmSuggestion.endSeconds)}
                                  </div>
                                  <div className="text-[11px] text-slate-300">
                                    Slow-mo: {kmSuggestion.slowMo === 1 ? 'Off' : `${kmSuggestion.slowMo}x`} · Zoom:{' '}
                                    {kmSuggestion.zoom ? '1.3x Eased' : 'Off'} · Center: (
                                    {Math.round(kmSuggestion.zoomCenterX * 100)}%, {Math.round(kmSuggestion.zoomCenterY * 100)}%)
                                  </div>
                                  <div className="text-[11px] text-slate-400">{kmSuggestion.reason}</div>
                                </div>
                                <button
                                  type="button"
                                  onClick={handleApplyKeyMomentSuggestion}
                                  className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 shrink-0"
                                >
                                  Apply
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Campaign Rules Checklist for This Clip */}
                <div className="border-t border-slate-800 pt-5 space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <h4 className="font-display text-sm font-semibold text-slate-100">
                      Campaign Rules Checklist
                    </h4>
                    {uncheckedRequiredRules.length > 0 ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-amber-400">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        <span>
                          {uncheckedRequiredRules.length} required{' '}
                          {uncheckedRequiredRules.length === 1 ? 'rule' : 'rules'} unchecked
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-xs text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>All required rules verified</span>
                      </span>
                    )}
                  </div>

                  {activeClip.ruleChecklist.length === 0 ? (
                    <p className="text-xs text-slate-500 border border-dashed border-slate-800 rounded-md p-4">
                      No rules were added to this campaign.
                    </p>
                  ) : (
                    <ul className="divide-y divide-slate-800/80 border border-slate-800 rounded-md bg-[#0B0F17]">
                      {activeClip.ruleChecklist.map((item) => (
                        <li key={item.ruleId}>
                          <button
                            type="button"
                            onClick={() => handleToggleRule(item.ruleId, item.checked)}
                            className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-slate-800/40 transition-colors"
                          >
                            <span
                              className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                                item.checked
                                  ? 'border-blue-500 bg-blue-600 text-white'
                                  : 'border-slate-600 bg-transparent'
                              }`}
                            >
                              {item.checked && <Check className="h-3 w-3" />}
                            </span>
                            <span className="flex-1 space-y-0.5">
                              <span
                                className={`block text-xs leading-snug ${
                                  item.checked ? 'text-slate-400 line-through' : 'text-slate-200'
                                }`}
                              >
                                {item.ruleText}
                              </span>
                              <span className="block text-[11px] text-slate-500">
                                {item.isRequired ? 'Required for payout' : 'Recommended'}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Export Status Output & Stage 5 Final Check Warnings */}
                {activeClip.outputFilePath && (() => {
                  const finalCheck = finalCheckByClipId[activeClip.id];
                  const warningLabels: Record<FinalCheckWarningCode, string> = {
                    subject_not_visible: 'Subject Not Visible',
                    text_covering_subject: 'Text Covering Subject',
                    required_text_missing: 'Required Text Missing',
                    weak_opening: 'Weak Opening',
                  };
                  return (
                    <div className="space-y-2.5">
                      <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-1.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-400">Exported File ({activeClip.adapterMode})</span>
                          <span className="font-mono-tabular text-emerald-400 truncate max-w-[340px]">
                            {activeClip.outputFilePath}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="text-slate-500">Sidecars (.srt / .export.json)</span>
                          <span className="font-mono-tabular text-slate-400 truncate max-w-[340px]">
                            {activeClip.outputFilePath.replace(/\.[^./\\]+$/, '.srt')} ·{' '}
                            {activeClip.outputFilePath.replace(/\.[^./\\]+$/, '.export.json').split(/[/\\]/).pop()}
                          </span>
                        </div>
                        {activeClip.exportNotes && (
                          <div className="text-slate-500">{activeClip.exportNotes}</div>
                        )}
                      </div>

                      <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-3 text-xs">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2 flex-wrap">
                            <ShieldCheck className="h-4 w-4 text-blue-400 shrink-0" />
                            <span className="font-medium text-slate-200">
                              Export QA: Deterministic Checks + Vision Review
                            </span>
                            {finalCheck?.layer2Status && (
                              <span className="font-mono-tabular text-[11px] text-slate-400">
                                · Layer 2:{' '}
                                {finalCheck.layer2Status === 'ran'
                                  ? `Ran (${finalCheck.modelUsed})`
                                  : finalCheck.layer2Status === 'skipped_offline'
                                    ? 'Skipped (Ollama offline)'
                                    : finalCheck.layer2Status === 'skipped_no_vision'
                                      ? 'Skipped (no vision model)'
                                      : finalCheck.layer2Status === 'skipped_preview'
                                        ? 'Skipped (preview mode)'
                                        : 'Error'}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={runningFinalCheck || exportingClip}
                            onClick={handleReRunFinalCheck}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                          >
                            <Sparkles className="h-3 w-3 text-blue-400" />
                            <span>{runningFinalCheck ? 'Checking...' : 'Re-run Final Check'}</span>
                          </button>
                        </div>

                        {finalCheck?.layer1Checks && finalCheck.layer1Checks.length > 0 && (
                          <ul className="divide-y divide-slate-800/70 rounded border border-slate-800 bg-[#111827]">
                            {finalCheck.layer1Checks.map((item) => (
                              <li key={item.id} className="flex items-start justify-between gap-3 px-3 py-2 text-[11px]">
                                <div className="flex items-center gap-2">
                                  {item.status === 'pass' ? (
                                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                                  ) : item.status === 'warn' ? (
                                    <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                                  ) : (
                                    <Clock className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                                  )}
                                  <span className="font-medium text-slate-200">{item.label}</span>
                                </div>
                                <span
                                  className={`font-mono-tabular text-right ${
                                    item.status === 'warn'
                                      ? 'text-amber-300'
                                      : item.status === 'pass'
                                        ? 'text-emerald-300'
                                        : 'text-slate-400'
                                  }`}
                                >
                                  {item.detail}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        {finalCheck?.manifestSaved === false && (
                          <div className="flex items-start gap-2 rounded border border-red-500/40 bg-red-500/10 px-2.5 py-2 text-red-200 text-[11px]">
                            <AlertTriangle className="h-3.5 w-3.5 text-red-400 shrink-0 mt-0.5" />
                            <span>
                              Final check completed, but saving results to <code className="font-mono">.export.json</code> failed:{' '}
                              {finalCheck.manifestSaveError || 'unknown write error'}
                            </span>
                          </div>
                        )}

                        {finalCheck ? (
                          finalCheck.warnings.length > 0 ? (
                            <ul className="space-y-1.5">
                              {finalCheck.warnings.map((w, idx) => (
                                <li
                                  key={`${w.code}-${idx}`}
                                  className="flex items-start gap-2 rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-amber-200"
                                >
                                  <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                                  <div className="space-y-0.5">
                                    <div className="font-semibold text-[11px]">
                                      {warningLabels[w.code] || w.code}
                                      {w.timestampSeconds !== undefined ? ` (${formatTime(w.timestampSeconds)})` : ''}
                                    </div>
                                    <div className="text-[11px] text-amber-100/90">{w.message}</div>
                                  </div>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <div className="flex items-center gap-1.5 text-slate-300 text-[11px]">
                              <CheckCircle2
                                className={`h-3.5 w-3.5 shrink-0 ${
                                  finalCheck.layer1Passed !== false ? 'text-emerald-400' : 'text-amber-400'
                                }`}
                              />
                              <span>{finalCheck.notes}</span>
                            </div>
                          )
                        ) : (
                          <div className="text-[11px] text-slate-500">
                            Click Re-run Final Check (or export again) to run Layer 1 technical verification and Layer 2 vision checks.
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {lowConfidenceCount > 0 && (
                <div className="border-t border-amber-500/30 bg-amber-500/8 px-5 py-2.5 flex items-center gap-2 text-xs text-amber-200">
                  <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
                  <span>
                    {lowConfidenceCount} low-confidence caption word{lowConfidenceCount === 1 ? '' : 's'} (&lt;60%) detected — review in Transcript Proofreader above or export anyway.
                  </span>
                </div>
              )}

              {/* Editor Footer Actions */}
              <div className="flex items-center justify-between gap-3 border-t border-slate-800 bg-[#0E131D] px-5 py-4 flex-wrap">
                <button
                  type="button"
                  disabled={savingClip || autoEditingActiveClip}
                  onClick={handleSaveClip}
                  className="rounded-md border border-slate-700 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  {savingClip ? 'Saving...' : 'Save Clip Draft'}
                </button>

                <div className="flex items-center gap-2.5 flex-wrap">
                  {activeClip.status === 'ready' && onSendToPublishQueue && (
                    <button
                      type="button"
                      disabled={Boolean(activeClip.transcriptIsMock)}
                      onClick={() => onSendToPublishQueue(activeClip)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/12 px-3.5 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-45 transition-colors whitespace-nowrap"
                    >
                      <ListChecks className="h-3.5 w-3.5" />
                      <span>
                        {activeClip.transcriptIsMock ? 'Queue Disabled (Mock)' : 'Queue for Publishing'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={exportingClip || autoEditingActiveClip || Boolean(activeClip.transcriptIsMock)}
                    onClick={handleExportClip}
                    className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>
                      {activeClip.transcriptIsMock
                        ? 'Preview Only (Mock)'
                        : exportingClip
                          ? 'Exporting 9:16...'
                          : 'Export 9:16 Clip'}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
