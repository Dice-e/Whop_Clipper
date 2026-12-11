import type {
  Campaign,
  CampaignInput,
  Clip,
  ClipCreateInput,
  ClipUpdateInput,
  DashboardSummary,
  LocalSettingsPublic,
  LocalSettingsUpdate,
  MediaProbeResult,
  SourceVideo,
  SourceVideoImportInput,
  TranscriptionPreviewResult,
} from '../types/clipper';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof payload?.error === 'string' ? payload.error : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return payload as T;
}

export function safeHttpHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export async function fetchDashboard(): Promise<DashboardSummary> {
  return requestJson<DashboardSummary>('/api/dashboard');
}

export async function fetchCampaigns(): Promise<Campaign[]> {
  const data = await requestJson<{ campaigns: Campaign[] }>('/api/campaigns');
  return data.campaigns;
}

export async function createCampaignApi(input: CampaignInput): Promise<Campaign> {
  const data = await requestJson<{ campaign: Campaign }>('/api/campaigns', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.campaign;
}

export async function updateCampaignApi(id: string, input: CampaignInput): Promise<Campaign> {
  const data = await requestJson<{ campaign: Campaign }>(`/api/campaigns/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
  return data.campaign;
}

export async function deleteCampaignApi(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/campaigns/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Stage 2: Source Videos & Clips

export async function fetchSourceVideos(): Promise<SourceVideo[]> {
  const data = await requestJson<{ videos: SourceVideo[] }>('/api/videos');
  return data.videos;
}

export async function importSourceVideoApi(input: SourceVideoImportInput): Promise<{
  video: SourceVideo;
  probe: MediaProbeResult;
}> {
  return requestJson('/api/videos/import', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function transcribeSourceVideoApi(videoId: string): Promise<{
  video: SourceVideo;
  transcription: TranscriptionPreviewResult;
}> {
  return requestJson(`/api/videos/${encodeURIComponent(videoId)}/transcribe`, {
    method: 'POST',
  });
}

export async function deleteSourceVideoApi(videoId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/videos/${encodeURIComponent(videoId)}`, {
    method: 'DELETE',
  });
}

export async function fetchClips(campaignId?: string): Promise<Clip[]> {
  const query = campaignId ? `?campaignId=${encodeURIComponent(campaignId)}` : '';
  const data = await requestJson<{ clips: Clip[] }>(`/api/clips${query}`);
  return data.clips;
}

export async function createClipApi(input: ClipCreateInput): Promise<Clip> {
  const data = await requestJson<{ clip: Clip }>('/api/clips', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.clip;
}

export async function updateClipApi(clipId: string, patch: ClipUpdateInput): Promise<Clip> {
  const data = await requestJson<{ clip: Clip }>(`/api/clips/${encodeURIComponent(clipId)}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.clip;
}

export async function toggleClipRuleApi(clipId: string, ruleId: string, checked: boolean): Promise<Clip> {
  const data = await requestJson<{ clip: Clip }>(
    `/api/clips/${encodeURIComponent(clipId)}/rules/${encodeURIComponent(ruleId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ checked }),
    }
  );
  return data.clip;
}

export async function exportClipApi(clipId: string): Promise<{
  clip: Clip;
  exportResult: { adapter: 'mock' | 'local'; outputPath: string; durationSeconds: number; notes: string };
}> {
  return requestJson(`/api/clips/${encodeURIComponent(clipId)}/export`, {
    method: 'POST',
  });
}

export async function deleteClipApi(clipId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/clips/${encodeURIComponent(clipId)}`, {
    method: 'DELETE',
  });
}

// Local Settings & Media Test

export async function fetchLocalSettings(): Promise<LocalSettingsPublic> {
  const data = await requestJson<{ settings: LocalSettingsPublic }>('/api/settings');
  return data.settings;
}

export async function updateLocalSettingsApi(patch: LocalSettingsUpdate): Promise<LocalSettingsPublic> {
  const data = await requestJson<{ settings: LocalSettingsPublic }>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.settings;
}

export async function testMediaAdaptersApi(): Promise<{
  probe: MediaProbeResult;
  transcription: TranscriptionPreviewResult;
}> {
  return requestJson('/api/media/test-adapters', { method: 'POST' });
}
