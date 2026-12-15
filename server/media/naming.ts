import fs from 'node:fs';
import path from 'node:path';
import type { Campaign, Clip, PublishQueueItem } from '../../src/types/clipper';

function resolveSafeChild(baseDir: string, fileName: string): string {
  const normalizedBase = path.resolve(baseDir);
  const safeName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
  const resolved = path.resolve(normalizedBase, safeName);
  if (!resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Resolved output path escaped configured output directory.');
  }
  return resolved;
}

export function campaignRequiresLogoOverlay(campaign: Campaign | null | undefined): boolean {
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

export function getRequiredLogoOverlayPath(campaign: Campaign | null | undefined): string {
  if (!campaign || !campaignRequiresLogoOverlay(campaign)) return '';
  const matched = campaign.materials.find(
    (m) =>
      (m.materialType === 'asset' || /\.(png|jpe?g|webp)$/i.test(m.filePath || m.fileName)) &&
      /\.(png|jpe?g|webp)$/i.test(m.filePath || m.fileName)
  );
  return matched ? matched.filePath || matched.fileName || '' : '';
}

function slugifyHookOrTitle(raw: string, maxLength = 40): string {
  const normalized = (raw || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized) return 'clip';
  if (normalized.length <= maxLength) return normalized;
  const sliced = normalized.slice(0, maxLength);
  const lastUnderscore = sliced.lastIndexOf('_');
  const trimmed = lastUnderscore >= 14 ? sliced.slice(0, lastUnderscore) : sliced;
  return trimmed.replace(/^_+|_+$/g, '') || 'clip';
}

export function buildExportBaseName(
  clip: Clip,
  campaignClips: Clip[],
  allClips: Clip[],
  outputDir: string
): string {
  const normalizedOutDir = path.resolve(outputDir);

  if (clip.outputFilePath) {
    const existingResolved = path.resolve(clip.outputFilePath);
    const existingDir = path.dirname(existingResolved);
    const existingStem = path.basename(existingResolved, path.extname(existingResolved));
    const ownedByOther = allClips.some(
      (c) =>
        c.id !== clip.id &&
        c.outputFilePath &&
        path.resolve(c.outputFilePath).toLowerCase() === existingResolved.toLowerCase()
    );
    if (
      existingDir.toLowerCase() === normalizedOutDir.toLowerCase() &&
      /^\d{2}_[a-z0-9_]+$/i.test(existingStem) &&
      !ownedByOther
    ) {
      resolveSafeChild(normalizedOutDir, `${existingStem}.mp4`);
      return existingStem;
    }
  }

  const ordered = [...campaignClips].sort((a, b) => {
    const timeDiff = (a.createdAt || '').localeCompare(b.createdAt || '');
    return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
  });
  const indexInCampaign = Math.max(
    0,
    ordered.findIndex((c) => c.id === clip.id)
  );
  const nn = String(indexInCampaign + 1).padStart(2, '0');
  const slug = slugifyHookOrTitle(clip.hookText || clip.title || 'clip', 40);
  const baseStem = `${nn}_${slug}`;

  const otherClaimedStems = new Set(
    allClips
      .filter((c) => c.id !== clip.id && Boolean(c.outputFilePath))
      .map((c) => path.basename(c.outputFilePath, path.extname(c.outputFilePath)).toLowerCase())
  );

  const ownExistingResolved = clip.outputFilePath ? path.resolve(clip.outputFilePath).toLowerCase() : '';
  const ownExistingStem = ownExistingResolved
    ? path.basename(ownExistingResolved, path.extname(ownExistingResolved)).toLowerCase()
    : '';

  const isTaken = (stem: string): boolean => {
    const normalizedStem = stem.toLowerCase();
    if (otherClaimedStems.has(normalizedStem)) return true;
    const isOwnStem = Boolean(ownExistingStem && normalizedStem === ownExistingStem);
    for (const ext of ['.mp4', '.srt', '.export.json']) {
      const candidatePath = resolveSafeChild(normalizedOutDir, `${stem}${ext}`);
      if (fs.existsSync(candidatePath) && !isOwnStem) {
        return true;
      }
    }
    return false;
  };

  let candidate = baseStem;
  let counter = 2;
  while (isTaken(candidate)) {
    candidate = `${baseStem}_${counter}`;
    counter += 1;
  }

  resolveSafeChild(normalizedOutDir, `${candidate}.mp4`);
  return candidate;
}

export function resolvePublishQueueArtifactPaths(
  item: Pick<PublishQueueItem, 'outputFilePath' | 'sourceFileName'>,
  outputDir: string
): {
  folderPath: string;
  mp4Path: string;
  srtPath: string;
  manifestPath: string;
} {
  const fallbackName = item.sourceFileName || 'clip.mp4';
  const mp4Path = path.resolve(item.outputFilePath || path.join(outputDir, fallbackName));
  const folderPath = path.dirname(mp4Path);
  const stem = path.basename(mp4Path, path.extname(mp4Path));
  const srtPath = path.join(folderPath, `${stem}.srt`);
  const manifestPath = path.join(folderPath, `${stem}.export.json`);
  return { folderPath, mp4Path, srtPath, manifestPath };
}
