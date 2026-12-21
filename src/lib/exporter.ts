import JSZip from 'jszip';
import { TextureEntry } from '../types/txb';
import { imageDataToPngBlob } from './decoders';
import { formatHexOffset } from './parsers';

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'texture';
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadTextureAsPng(entry: TextureEntry): Promise<void> {
  if (!entry.imageData) {
    throw new Error(`No decoded image data available for ${entry.name}`);
  }
  const blob = await imageDataToPngBlob(entry.imageData);
  const filename = `${sanitizeFilename(entry.name)}.png`;
  triggerBlobDownload(blob, filename);
}

export async function downloadTexturesAsZip(
  entries: TextureEntry[],
  zipName: string,
  includeManifest: boolean,
  onProgress?: (current: number, total: number) => void
): Promise<number> {
  const zip = new JSZip();
  const usedNames = new Map<string, number>();
  const manifestItems: Record<string, unknown>[] = [];
  let exported = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.imageData) continue;

    let base = sanitizeFilename(entry.name);
    const seen = usedNames.get(base) ?? 0;
    usedNames.set(base, seen + 1);
    if (seen > 0) base = `${base}_${seen}`;
    const filename = `${base}.png`;

    const blob = await imageDataToPngBlob(entry.imageData);
    zip.file(filename, blob);
    exported++;

    manifestItems.push({
      file: filename,
      sourceArchive: entry.archiveName,
      containerType: entry.containerType,
      width: entry.params.width,
      height: entry.params.height,
      pixelFormat: entry.params.pixelFormat,
      headerOffset: formatHexOffset(entry.headerOffset),
      pixelOffset: formatHexOffset(entry.params.pixelOffset),
      paletteOffset:
        entry.params.paletteOffset > 0 ? formatHexOffset(entry.params.paletteOffset) : null,
      swizzleMode: entry.params.swizzleMode,
      clutOrder: entry.params.clutOrder,
      dxtBlockSwap: entry.params.dxtBlockSwap,
      ps2AlphaScale: entry.params.ps2AlphaScale,
      manuallyOverridden: entry.isModified,
    });

    if (onProgress) onProgress(i + 1, entries.length);
  }

  if (exported === 0) {
    throw new Error('No decodable textures available to export.');
  }

  if (includeManifest) {
    zip.file(
      'manifest.json',
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          count: exported,
          textures: manifestItems,
        },
        null,
        2
      )
    );
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const safeZip = sanitizeFilename(zipName.replace(/\.zip$/i, '')) + '.zip';
  triggerBlobDownload(zipBlob, safeZip);
  return exported;
}
