import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Download,
  FileVideo,
  FolderPlus,
  Layers,
  Link2,
  ListChecks,
  Pause,
  Play,
  Plus,
  Scissors,
  Sparkles,
  Stamp,
  StopCircle,
  Trash2,
  Upload,
  Wand2,
  Zap,
  ZoomIn,
} from 'lucide-react';
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  autoEditCandidateApi,
  autoEditClipApi,
  cancelAutoFindJobApi,
  createClipApi,
  deleteClipApi,
  deleteSourceVideoApi,
  downloadFootageApi,
  exportClipApi,
  fetchAutoFindJobApi,
  fetchClips,
  fetchLocalSettings,
  fetchSourceVideos,
  generateAiDraftApi,
  getLocalFilePath,
  getVideoStreamUrl,
  importSourceVideoApi,
  runFinalCheckApi,
  startAutoFindJobApi,
  suggestKeyMomentApi,
  toggleClipRuleApi,
  transcribeSourceVideoApi,
  updateClipApi,
} from '../api/client';
import type {
  AutoFindCandidate,
  AutoFindJobStatus,
  Campaign,
  CaptionStyle,
  Clip,
  CropFocus,
  FinalCheckResult,
  FinalCheckWarningCode,
  KeyMomentSlowMo,
  KeyMomentSuggestion,
  SourceVideo,
  TranscriptSegmentSuggestion,
  VideoLayoutMode,
  VideoTypeOption,
  VideoZoomMode,
} from '../types/clipper';

interface ClipStudioViewProps {
  campaigns: Campaign[];
  onWorkspaceChanged: () => Promise<void>;
  onCreateCampaign: () => void;
  onSendToPublishQueue?: (clip: Clip) => Promise<void>;
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, seconds);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe % 1) * 10);
  return `${mins}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function getCaptionSliceData(
  transcript: string,
  currentTime: number,
  start: number,
  end: number
): { words: string[]; activeWordIndex: number } {
  const allWords = transcript.trim().split(/\s+/).filter(Boolean);
  if (allWords.length === 0) return { words: [], activeWordIndex: -1 };
  const span = Math.max(1, end - start);
  const progress = Math.min(0.999, Math.max(0, (currentTime - start) / span));
  const chunkSize = 5;
  const totalChunks = Math.ceil(allWords.length / chunkSize);
  const globalWordIdx = Math.min(allWords.length - 1, Math.floor(progress * allWords.length));
  const chunkIndex = Math.min(totalChunks - 1, Math.floor(globalWordIdx / chunkSize));
  const sliceStart = chunkIndex * chunkSize;
  const words = allWords.slice(sliceStart, sliceStart + chunkSize);
  return {
    words,
    activeWordIndex: globalWordIdx - sliceStart,
  };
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
        durationSeconds: Number.isFinite(probeEl.duration) ? Math.round(probeEl.duration * 10) / 10 : 120,
        width: probeEl.videoWidth || 1920,
        height: probeEl.videoHeight || 1080,
      });
    };
    probeEl.onerror = () => {
      resolve({
        objectUrl,
        durationSeconds: 120,
        width: 1920,
        height: 1080,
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
  const [activeVideoId, setActiveVideoId] = useState<string | null>(null);
  const [activeClipId, setActiveClipId] = useState<string | null>(null);
  const [transcribingId, setTranscribingId] = useState<string | null>(null);
  const [autoFindingId, setAutoFindingId] = useState<string | null>(null);
  const [videoTypeOption, setVideoTypeOption] = useState<VideoTypeOption>('auto');
  const [autoFindJob, setAutoFindJob] = useState<AutoFindJobStatus | null>(null);
  const [autoFindResultsByVideo, setAutoFindResultsByVideo] = useState<Record<string, AutoFindJobStatus>>({});

  // Clip editor draft state
  const [draftTitle, setDraftTitle] = useState('');
  const [draftStart, setDraftStart] = useState('0');
  const [draftEnd, setDraftEnd] = useState('30');
  const [draftTranscript, setDraftTranscript] = useState('');
  const [draftCaptionStyle, setDraftCaptionStyle] = useState<CaptionStyle>('bold-bottom');
  const [draftCaptionsEnabled, setDraftCaptionsEnabled] = useState(true);
  const [draftCropFocus, setDraftCropFocus] = useState<CropFocus>('center');
  const [draftTrimSilence, setDraftTrimSilence] = useState(false);
  const [draftHookText, setDraftHookText] = useState('');
  const [draftPostCaption, setDraftPostCaption] = useState('');
  const [draftZoomMode, setDraftZoomMode] = useState<VideoZoomMode>('none');
  const [draftLayoutMode, setDraftLayoutMode] = useState<VideoLayoutMode>('single');
  const [draftOverlayAssetPath, setDraftOverlayAssetPath] = useState('');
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
      setActiveVideoId((prev) => prev ?? vidList[0]?.id ?? null);
      setActiveClipId((prev) => prev ?? clipList[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Clip Studio data.');
    } finally {
      setLoading(false);
    }
  }, []);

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

  // Sync draft state when activeClip changes
  useEffect(() => {
    if (!activeClip) return;
    setDraftTitle(activeClip.title);
    setDraftStart(String(activeClip.startSeconds));
    setDraftEnd(String(activeClip.endSeconds));
    setDraftTranscript(activeClip.transcriptText);
    setDraftCaptionStyle(activeClip.captionStyle);
    setDraftCaptionsEnabled(activeClip.captionsEnabled);
    setDraftCropFocus(activeClip.cropFocus);
    setDraftTrimSilence(activeClip.trimSilence);
    setDraftHookText(activeClip.hookText || '');
    setDraftPostCaption(activeClip.postCaption || '');
    setDraftZoomMode(activeClip.zoomMode || 'none');
    setDraftLayoutMode(activeClip.layoutMode || 'single');
    setDraftOverlayAssetPath(activeClip.overlayAssetPath || '');
    setDraftKmStart(
      activeClip.keyMomentStart !== null && activeClip.keyMomentStart !== undefined
        ? String(activeClip.keyMomentStart)
        : ''
    );
    setDraftKmEnd(
      activeClip.keyMomentEnd !== null && activeClip.keyMomentEnd !== undefined
        ? String(activeClip.keyMomentEnd)
        : ''
    );
    setDraftKmSlowMo(activeClip.keyMomentSlowMo || 1);
    setDraftKmZoom(Boolean(activeClip.keyMomentZoom));
    setDraftZoomCenterX(Number.isFinite(activeClip.zoomCenterX) ? activeClip.zoomCenterX : 0.5);
    setDraftZoomCenterY(Number.isFinite(activeClip.zoomCenterY) ? activeClip.zoomCenterY : 0.5);
    setKmSuggestion(null);
    setPlayheadSeconds(activeClip.startSeconds);
    setIsPlaying(false);
    setConfirmDeleteClipId(null);
    setHookSuggestions([]);
    setHookModelNote(null);

    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.currentTime = activeClip.startSeconds;
    }
  }, [activeClip?.id]);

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
      setNotice(`Imported "${video.fileName}" (${probe.width}x${probe.height}, ${formatTime(probe.durationSeconds)}).`);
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
        `Ready "${video.fileName}" (${probe.width}x${probe.height}, ${formatTime(probe.durationSeconds)}) · ${download.notes}`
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

  async function handleTranscribe(video: SourceVideo) {
    setError(null);
    setNotice(null);
    setTranscribingId(video.id);
    try {
      const { video: updatedVideo, transcription } = await transcribeSourceVideoApi(video.id);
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
    if (!autoFindJob || autoFindJob.status !== 'running') return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const latest = await fetchAutoFindJobApi(autoFindJob.jobId);
        if (!active) return;
        setAutoFindJob(latest);
        if (latest.status !== 'running') {
          setAutoFindingId(null);
          if (latest.status === 'completed') {
            setAutoFindResultsByVideo((prev) => ({ ...prev, [latest.videoId]: latest }));
            setActiveVideoId(latest.videoId);
            setNotice(latest.notes || `Found top ${latest.candidates.length} candidates.`);
            const refreshedVideos = await fetchSourceVideos().catch(() => null);
            if (active && refreshedVideos) {
              setVideos(refreshedVideos);
            }
          } else if (latest.status === 'cancelled') {
            setNotice(latest.notes || 'Auto-Find Clips cancelled.');
          } else if (latest.status === 'error') {
            setError(latest.error || latest.notes || 'Auto-Find Clips failed.');
          }
        }
      } catch {
        // ignore transient poll error
      }
    }, 650);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [autoFindJob]);

  async function handleAutoFindClips(video: SourceVideo) {
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create or select a campaign before running Auto-Find Clips.');
      return;
    }

    setAutoFindingId(video.id);
    setActiveVideoId(video.id);
    try {
      const job = await startAutoFindJobApi(video.id, targetCampaignId, videoTypeOption);
      setAutoFindJob(job);
    } catch (err) {
      setAutoFindingId(null);
      setError(err instanceof Error ? err.message : 'Auto-Find Clips failed.');
    }
  }

  async function handleCancelAutoFind() {
    if (!autoFindJob || autoFindJob.status !== 'running') return;
    try {
      const cancelled = await cancelAutoFindJobApi(autoFindJob.jobId);
      setAutoFindJob(cancelled);
      setAutoFindingId(null);
      setNotice(cancelled.notes || 'Auto-Find Clips cancelled.');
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

  async function handleCreateClipFromCandidate(video: SourceVideo, candidate: AutoFindCandidate) {
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create a campaign first so the clip can load its campaign rules checklist.');
      return;
    }

    try {
      const created = await createClipApi({
        campaignId: targetCampaignId,
        sourceVideoId: video.id,
        title: candidate.hook || `${video.fileName.replace(/\.[^.]+$/, '')} — Moment`,
        sourceFileName: video.fileName,
        sourceFilePath: video.filePath,
        sourceDuration: video.durationSeconds,
        startSeconds: candidate.startSeconds,
        endSeconds: candidate.endSeconds,
        transcriptText: candidate.transcriptText,
        captionStyle: 'word-highlight',
        captionsEnabled: true,
        cropFocus: 'center',
        trimSilence: false,
        hookText: candidate.hook,
        zoomMode: 'none',
        layoutMode: 'single',
      });

      setClips((prev) => [created, ...prev]);
      setActiveClipId(created.id);
      await onWorkspaceChanged();
      setNotice(`Created editable draft "${created.title}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create clip draft.');
    }
  }

  async function handleAutoEditCandidate(video: SourceVideo, candidate: AutoFindCandidate) {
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
        title: candidate.hook,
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
        const updated = result.clip;
        setClips((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setDraftTitle(updated.title);
        setDraftStart(String(updated.startSeconds));
        setDraftEnd(String(updated.endSeconds));
        setDraftTranscript(updated.transcriptText);
        setDraftCropFocus(updated.cropFocus);
        setDraftTrimSilence(updated.trimSilence);
        setDraftHookText(updated.hookText || '');
        setDraftPostCaption(updated.postCaption || '');
        setDraftZoomMode(updated.zoomMode || 'none');
        setDraftLayoutMode(updated.layoutMode || 'single');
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

  async function handleCreateClipFromSegment(
    video: SourceVideo,
    segment?: TranscriptSegmentSuggestion
  ) {
    setError(null);
    setNotice(null);
    const targetCampaignId = selectedCampaignId || video.campaignId || campaigns[0]?.id;
    if (!targetCampaignId) {
      setError('Create a campaign first so the clip can load its campaign rules checklist.');
      return;
    }

    const startSeconds = segment ? segment.startSeconds : 0;
    const endSeconds = segment
      ? segment.endSeconds
      : Math.min(30, Math.max(5, video.durationSeconds || 30));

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
      trimSilence: draftTrimSilence,
      hookText: draftHookText.trim(),
      postCaption: draftPostCaption.trim(),
      zoomMode: draftZoomMode,
      layoutMode: draftLayoutMode,
      overlayAssetPath: draftOverlayAssetPath.trim(),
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
      if (finalCheck && finalCheck.warnings.length > 0) {
        setNotice(
          `Exported 9:16 clip to ${exportResult.outputPath} (${finalCheck.warnings.length} final check ${finalCheck.warnings.length === 1 ? 'warning' : 'warnings'} below).`
        );
      } else {
        setNotice(`Exported 9:16 clip to ${exportResult.outputPath}`);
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

  const liveCaptionSlice = draftCaptionsEnabled
    ? getCaptionSliceData(draftTranscript, playheadSeconds, parsedStart, parsedEnd)
    : { words: [], activeWordIndex: -1 };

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
                  onChange={(e) => setVideoTypeOption(e.target.value as VideoTypeOption)}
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
                            {formatTime(vid.durationSeconds)} · {vid.width}x{vid.height}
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
                          onClick={() => handleCreateClipFromSegment(vid)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 transition-colors"
                        >
                          <Scissors className="h-3.5 w-3.5" />
                          <span>Manual Clip</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Top 10 Auto-Find Candidates for Active Video */}
            {activeVideo &&
              autoFindResultsByVideo[activeVideo.id] &&
              autoFindResultsByVideo[activeVideo.id].candidates.length > 0 && (
                <div className="border-t border-slate-800 bg-[#0B0F17] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 text-xs flex-wrap">
                    <span className="font-medium text-slate-200">
                      Top {autoFindResultsByVideo[activeVideo.id].candidates.length} Auto-Find Moments (
                      {autoFindResultsByVideo[activeVideo.id].resolvedVideoType})
                    </span>
                    <span className="text-[11px] text-slate-400">
                      {autoFindResultsByVideo[activeVideo.id].usedVision
                        ? `Vision: ${autoFindResultsByVideo[activeVideo.id].modelUsed}`
                        : 'Loudness & transcript rank'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {autoFindResultsByVideo[activeVideo.id].notes}
                  </p>
                  <div className="space-y-2.5">
                    {autoFindResultsByVideo[activeVideo.id].candidates.map((cand, idx) => (
                      <div
                        key={cand.id}
                        className="rounded-md border border-slate-800 bg-[#111827] p-3 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-100">
                            #{idx + 1} · {cand.hook}
                          </span>
                          <span className="font-mono-tabular text-[11px] text-blue-400 shrink-0">
                            {cand.score.toFixed(1)}/10 · {formatTime(cand.startSeconds)} →{' '}
                            {formatTime(cand.endSeconds)}
                          </span>
                        </div>
                        <p className="text-xs text-slate-400 leading-relaxed">{cand.reason}</p>
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            disabled={autoEditingCandidateId !== null}
                            onClick={() => handleAutoEditCandidate(activeVideo, cand)}
                            className="inline-flex items-center gap-1 rounded bg-blue-600/25 border border-blue-500/40 px-2.5 py-1 text-xs font-medium text-blue-200 hover:bg-blue-600/35 disabled:opacity-50 transition-colors"
                          >
                            <Wand2 className="h-3 w-3" />
                            <span>{autoEditingCandidateId === cand.id ? 'Auto-Editing...' : 'Auto-Edit'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCreateClipFromCandidate(activeVideo, cand)}
                            className="inline-flex items-center gap-1 rounded bg-slate-800 border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors"
                          >
                            <Plus className="h-3 w-3" />
                            <span>Use as Draft</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

            {/* Suggested Segments for Active Video */}
            {activeVideo && activeVideo.segments.length > 0 && (
              <div className="border-t border-slate-800 bg-[#0B0F17] p-4 space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-300">
                    Suggested Short Segments ({activeVideo.segments.length})
                  </span>
                  <span className="font-mono-tabular text-slate-500">
                    {activeVideo.transcribedDevice.toUpperCase()}
                  </span>
                </div>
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
                        </span>
                      </div>
                      <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed">
                        {seg.transcript}
                      </p>
                      <button
                        type="button"
                        onClick={() => handleCreateClipFromSegment(activeVideo, seg)}
                        className="inline-flex items-center gap-1 rounded bg-blue-600/20 border border-blue-500/30 px-2.5 py-1 text-xs font-medium text-blue-300 hover:bg-blue-600/30 transition-colors"
                      >
                        <Plus className="h-3 w-3" />
                        <span>Use Segment</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Clips Queue */}
          <section className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3 bg-[#0E131D]">
              <h3 className="font-display text-xs font-semibold text-slate-200">
                Clips ({clips.length})
              </h3>
            </div>

            {clips.length === 0 ? (
              <div className="p-5 text-xs text-slate-400">
                No clips created yet. Import a video and transcribe segments or click Manual Clip.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {clips.map((clip) => {
                  const isActive = activeClipId === clip.id;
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

                        <span
                          className={`inline-flex items-center gap-1 text-xs font-medium shrink-0 ${
                            clip.status === 'ready'
                              ? 'text-emerald-400'
                              : clip.status === 'posted'
                                ? 'text-blue-400'
                                : 'text-amber-400'
                          }`}
                        >
                          {clip.status === 'ready' ? (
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
                          className={`h-full w-full ${
                            draftZoomMode === 'slow-push'
                              ? 'preview-zoom-slow-push'
                              : draftZoomMode === 'punch-in'
                                ? 'preview-zoom-punch-in'
                                : ''
                          }`}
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
                                  className={`h-full w-full object-cover ${
                                    draftCropFocus === 'left'
                                      ? 'object-left'
                                      : draftCropFocus === 'right'
                                        ? 'object-right'
                                        : 'object-center'
                                  }`}
                                />
                                <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[9px] font-medium text-slate-300">
                                  CAM ({draftCropFocus})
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
                              className={`h-full w-full object-cover ${
                                draftCropFocus === 'left'
                                  ? 'object-left'
                                  : draftCropFocus === 'right'
                                    ? 'object-right'
                                    : 'object-center'
                              }`}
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
                              <>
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
                              </>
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
                            <>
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
                            </>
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

                      {/* Live Required Campaign Text (whole clip, top-left clear of logo, hook banner & captions) */}
                      {activeClipCampaign?.requiredOverlayText?.trim() && (
                        <div className="pointer-events-none absolute top-2.5 left-2.5 max-w-[58%] rounded bg-black/75 border border-white/10 px-2 py-0.5 text-[10px] font-semibold text-white/95 leading-tight shadow">
                          {activeClipCampaign.requiredOverlayText}
                        </div>
                      )}

                      {/* Live On-Screen Hook Banner (visible when paused or during first 4.5s) */}
                      {draftHookText.trim() && (!isPlaying || playheadSeconds - parsedStart <= 4.5) && (
                        <div className="pointer-events-none absolute top-10 inset-x-3 flex justify-center text-center">
                          <span className="rounded-md bg-black/85 border border-white/15 px-3 py-1.5 text-xs font-extrabold text-white leading-snug shadow-md">
                            {draftHookText}
                          </span>
                        </div>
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
                        <div className="pointer-events-none absolute bottom-2 right-2 rounded bg-blue-600/80 px-1.5 py-0.5 text-[9px] font-semibold text-white uppercase">
                          {[
                            draftZoomMode === 'slow-push'
                              ? 'Slow Push'
                              : draftZoomMode === 'punch-in'
                                ? 'Punch-In'
                                : '',
                            draftKmSlowMo < 1 ? `${draftKmSlowMo}x KM` : '',
                            draftKmZoom ? '1.3x KM' : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      )}

                      {/* Live Burned-In Caption Overlay */}
                      {draftCaptionsEnabled && liveCaptionSlice.words.length > 0 && (
                        <div
                          className={`pointer-events-none absolute inset-x-3 flex justify-center text-center ${
                            draftCaptionStyle === 'center-highlight' || draftCaptionStyle === 'word-highlight'
                              ? 'top-1/2 -translate-y-1/2'
                              : 'bottom-7'
                          }`}
                        >
                          {draftCaptionStyle === 'word-highlight' ? (
                            <span className="rounded bg-black/75 px-2.5 py-1 text-xs font-extrabold uppercase tracking-wide shadow-sm">
                              {liveCaptionSlice.words.map((word, idx) => (
                                <span
                                  key={`${idx}-${word}`}
                                  className={
                                    idx === liveCaptionSlice.activeWordIndex
                                      ? 'text-amber-300'
                                      : 'text-white'
                                  }
                                >
                                  {idx > 0 ? ' ' : ''}
                                  {word}
                                </span>
                              ))}
                            </span>
                          ) : (
                            <span
                              className={
                                draftCaptionStyle === 'center-highlight'
                                  ? 'rounded bg-black/75 px-2.5 py-1 text-xs font-bold text-amber-300 uppercase tracking-wide shadow-sm'
                                  : draftCaptionStyle === 'minimal-clean'
                                    ? 'rounded bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white'
                                    : 'px-2 py-0.5 text-xs font-bold text-white drop-shadow-[0_2px_2px_rgba(0,0,0,0.95)]'
                              }
                            >
                              {liveCaptionSlice.words.join(' ')}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Playback Controls */}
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
                            disabled={autoEditingActiveClip}
                            onClick={handleAutoEditActiveClip}
                            className="inline-flex items-center gap-1.5 rounded-md border border-blue-500/40 bg-blue-600/15 px-2.5 py-1 text-[11px] font-medium text-blue-200 hover:bg-blue-600/25 disabled:opacity-50 transition-colors"
                          >
                            <Sparkles className="h-3 w-3" />
                            <span>{autoEditingActiveClip ? 'Auto-Editing...' : 'Auto-Edit'}</span>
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
                                  setDraftHookText(hook.slice(0, 75));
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

                    {/* On-Screen Hook Banner (burned onto top of video for first 4.5s) */}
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
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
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

                    {/* Caption & Export Controls */}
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
                        <span className="block text-xs font-medium text-slate-300 mb-1.5">
                          9:16 Crop Focus
                        </span>
                        <div className="grid grid-cols-3 rounded-md border border-slate-700 bg-[#0B0F17] p-0.5">
                          {(['left', 'center', 'right'] as const).map((focus) => (
                            <button
                              key={focus}
                              type="button"
                              onClick={() => setDraftCropFocus(focus)}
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
                      </div>

                      <div>
                        <span className="block text-xs font-medium text-slate-300 mb-1.5">
                          Silence Trimming
                        </span>
                        <button
                          type="button"
                          onClick={() => setDraftTrimSilence((v) => !v)}
                          className={`w-full rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                            draftTrimSilence
                              ? 'border-blue-500/40 bg-blue-500/12 text-blue-300'
                              : 'border-slate-700 bg-[#0B0F17] text-slate-400'
                          }`}
                        >
                          {draftTrimSilence ? 'Trim Pauses (FFmpeg)' : 'Keep Original Timing'}
                        </button>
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
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        >
                          <option value="none">Static Frame (None)</option>
                          <option value="slow-push">Slow Push-In (+12%)</option>
                          <option value="punch-in">Punch-In Cuts (Every 3s)</option>
                        </select>
                      </div>

                      <div>
                        <span className="block text-xs font-medium text-slate-300 mb-1.5">
                          <span className="inline-flex items-center gap-1">
                            <Layers className="h-3.5 w-3.5 text-blue-400" />
                            <span>Frame Layout</span>
                          </span>
                        </span>
                        <div className="grid grid-cols-2 rounded-md border border-slate-700 bg-[#0B0F17] p-0.5">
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
                          className="mb-2 w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-200 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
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
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                    </div>

                    <div>
                      <label htmlFor="clip-transcript" className="block text-xs font-medium text-slate-300 mb-1.5">
                        Caption Transcript Text
                      </label>
                      <textarea
                        id="clip-transcript"
                        rows={4}
                        value={draftTranscript}
                        onChange={(e) => setDraftTranscript(e.target.value)}
                        placeholder="Edit spoken caption text burned into the 9:16 export..."
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 leading-relaxed placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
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

                    {/* Stage 3: Key Moment Effects & AI Suggestion */}
                    <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-3">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div>
                          <div className="text-xs font-semibold text-slate-200">
                            Key Moment Effects (Max 3s)
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Slow motion &amp; 1.3x eased zoom apply only during this span. Click the 9:16 preview to set zoom center ({Math.round(draftZoomCenterX * 100)}%, {Math.round(draftZoomCenterY * 100)}%).
                          </div>
                        </div>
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
                            className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono-tabular text-xs text-slate-100"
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
                            className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono-tabular text-xs text-slate-100"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <span className="block text-[11px] font-medium text-slate-300 mb-1">
                            Key-moment Slow Motion
                          </span>
                          <div className="grid grid-cols-3 rounded border border-slate-700 bg-[#111827] p-0.5">
                            {([1, 0.75, 0.5] as const).map((rate) => (
                              <button
                                key={rate}
                                type="button"
                                onClick={() => setDraftKmSlowMo(rate)}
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
                          <div className="grid grid-cols-2 rounded border border-slate-700 bg-[#111827] p-0.5">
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
                              onClick={() => setDraftKmZoom(true)}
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
                      <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-1 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-400">Exported File ({activeClip.adapterMode})</span>
                          <span className="font-mono-tabular text-emerald-400 truncate max-w-[340px]">
                            {activeClip.outputFilePath}
                          </span>
                        </div>
                        {activeClip.exportNotes && (
                          <div className="text-slate-500">{activeClip.exportNotes}</div>
                        )}
                      </div>

                      <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="font-medium text-slate-300">
                            Final AI Frame Check (Warnings Only)
                          </span>
                          <button
                            type="button"
                            disabled={runningFinalCheck || exportingClip}
                            onClick={handleReRunFinalCheck}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                          >
                            <Sparkles className="h-3 w-3 text-blue-400" />
                            <span>{runningFinalCheck ? 'Checking Frames...' : 'Re-run Final Check'}</span>
                          </button>
                        </div>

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
                          ) : finalCheck.checked ? (
                            <div className="flex items-center gap-1.5 text-emerald-400 text-[11px]">
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                              <span>{finalCheck.notes}</span>
                            </div>
                          ) : (
                            <div className="text-[11px] text-slate-400">{finalCheck.notes}</div>
                          )
                        ) : (
                          <div className="text-[11px] text-slate-500">
                            Click Re-run Final Check (or export again) to scan frames for visibility, overlapping text, missing required text, or weak openings.
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {/* Editor Footer Actions */}
              <div className="flex items-center justify-between gap-3 border-t border-slate-800 bg-[#0E131D] px-5 py-4 flex-wrap">
                <button
                  type="button"
                  disabled={savingClip}
                  onClick={handleSaveClip}
                  className="rounded-md border border-slate-700 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  {savingClip ? 'Saving...' : 'Save Clip Draft'}
                </button>

                <div className="flex items-center gap-2.5 flex-wrap">
                  {activeClip.status === 'ready' && onSendToPublishQueue && (
                    <button
                      type="button"
                      onClick={() => onSendToPublishQueue(activeClip)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/12 px-3.5 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 transition-colors whitespace-nowrap"
                    >
                      <ListChecks className="h-3.5 w-3.5" />
                      <span>Queue for Publishing</span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={exportingClip}
                    onClick={handleExportClip}
                    className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{exportingClip ? 'Exporting 9:16...' : 'Export 9:16 Clip'}</span>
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
