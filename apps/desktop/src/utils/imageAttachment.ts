import type { MessageAttachment } from '../types/protocol';

export const MAX_MESSAGE_ATTACHMENTS = 4;
export const MAX_IMAGE_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 6 * 1024 * 1024;
export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

const COMPRESS_TRIGGER_BYTES = 750 * 1024;
const MAX_IMAGE_DIMENSION = 1920;
const STEP_DOWN_THRESHOLD_BYTES = Math.floor(1.5 * 1024 * 1024);
const MAX_FILE_NAME_LENGTH = 255;

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_IMAGE_MIME_TYPES);

const EXT_BY_MIME: Record<AllowedImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const MIME_BY_EXT: Record<string, AllowedImageMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

function detectImageMime(file: File): { mime: AllowedImageMimeType | null; isSvg: boolean } {
  const rawType = file.type.trim().toLowerCase();
  const extMatch = /\.([a-z0-9]+)$/i.exec(file.name.trim());
  const ext = extMatch ? extMatch[1].toLowerCase() : '';

  if (rawType === 'image/svg+xml' || ext === 'svg') {
    return { mime: null, isSvg: true };
  }

  const normalized = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  if (ALLOWED_MIME_SET.has(normalized)) {
    return { mime: normalized as AllowedImageMimeType, isSvg: false };
  }

  if (!normalized && ext && ext in MIME_BY_EXT) {
    return { mime: MIME_BY_EXT[ext], isSvg: false };
  }

  return { mime: null, isSvg: false };
}

function sanitizeFileName(
  rawName: string,
  mime: AllowedImageMimeType,
  index: number,
  replaceExtension: boolean,
): string {
  const ext = EXT_BY_MIME[mime];
  const cleaned = rawName
    .replace(/[\r\n\t\0/\\]+/g, '_')
    .trim();

  let base = cleaned;
  if (!base || base === '.' || base === '..') {
    const suffix = index > 0 ? `-${index + 1}` : '';
    base = `image-${Date.now()}${suffix}.${ext}`;
  } else if (replaceExtension) {
    const withoutExt = base.replace(/\.[a-z0-9]+$/i, '');
    base = `${withoutExt || `image-${Date.now()}`}.${ext}`;
  } else if (!/\.[a-z0-9]+$/i.test(base)) {
    base = `${base}.${ext}`;
  }

  if (base.length > MAX_FILE_NAME_LENGTH) {
    const extSuffix = `.${ext}`;
    const stem = base.slice(0, MAX_FILE_NAME_LENGTH - extSuffix.length);
    base = `${stem}${extSuffix}`;
  }
  return base;
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法解析图片文件'));
    };
    img.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: AllowedImageMimeType,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

async function compressNonGifImage(
  img: HTMLImageElement,
  width: number,
  height: number,
): Promise<{ blob: Blob; mime: AllowedImageMimeType; width: number; height: number } | null> {
  const maxSide = Math.max(width, height);
  const scale = maxSide > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / maxSide : 1;
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  // Prefer WebP (preserves alpha & crisp text/UI screenshots); verify actual MIME since
  // some WKWebView builds fall back to PNG when WebP encoding is unavailable.
  let bestBlob = await canvasToBlob(canvas, 'image/webp', 0.85);
  let bestMime: AllowedImageMimeType | null =
    bestBlob && bestBlob.type === 'image/webp' ? 'image/webp' : null;

  if (bestBlob && bestMime === 'image/webp') {
    if (bestBlob.size > STEP_DOWN_THRESHOLD_BYTES) {
      const stepped = await canvasToBlob(canvas, 'image/webp', 0.72);
      if (stepped && stepped.type === 'image/webp' && stepped.size < bestBlob.size) {
        bestBlob = stepped;
      }
    }
    if (bestBlob.size > MAX_IMAGE_ATTACHMENT_BYTES) {
      const tighter = await canvasToBlob(canvas, 'image/webp', 0.58);
      if (tighter && tighter.type === 'image/webp' && tighter.size < bestBlob.size) {
        bestBlob = tighter;
      }
    }
    return { blob: bestBlob, mime: bestMime, width: targetWidth, height: targetHeight };
  }

  // Fallback to JPEG with white canvas backing so transparent PNGs do not turn black.
  ctx.clearRect(0, 0, targetWidth, targetHeight);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  bestBlob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
  if (!bestBlob || bestBlob.type !== 'image/jpeg') {
    return null;
  }
  if (bestBlob.size > STEP_DOWN_THRESHOLD_BYTES) {
    const stepped = await canvasToBlob(canvas, 'image/jpeg', 0.72);
    if (stepped && stepped.type === 'image/jpeg' && stepped.size < bestBlob.size) {
      bestBlob = stepped;
    }
  }
  if (bestBlob.size > MAX_IMAGE_ATTACHMENT_BYTES) {
    const tighter = await canvasToBlob(canvas, 'image/jpeg', 0.58);
    if (tighter && tighter.type === 'image/jpeg' && tighter.size < bestBlob.size) {
      bestBlob = tighter;
    }
  }
  return { blob: bestBlob, mime: 'image/jpeg', width: targetWidth, height: targetHeight };
}

async function blobToBase64(blob: Blob): Promise<{ base64: string; sizeBytes: number }> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x2000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return { base64: btoa(binary), sizeBytes: bytes.byteLength };
}

export async function prepareImageAttachments(
  files: File[],
  existing: MessageAttachment[],
): Promise<{ added: MessageAttachment[]; errors: string[] }> {
  const added: MessageAttachment[] = [];
  const errors: string[] = [];

  if (files.length === 0) {
    return { added, errors };
  }

  let totalBytes = existing.reduce((sum, item) => sum + item.size_bytes, 0);

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const displayLabel = file.name.trim() || `图片 ${i + 1}`;

    if (existing.length + added.length >= MAX_MESSAGE_ATTACHMENTS) {
      errors.push(`每条消息最多添加 ${MAX_MESSAGE_ATTACHMENTS} 张图片，已忽略超出部分`);
      break;
    }

    const { mime: initialMime, isSvg } = detectImageMime(file);
    if (isSvg) {
      errors.push(`暂不支持 SVG 图片（${displayLabel}），请上传 PNG、JPG、WebP 或 GIF`);
      continue;
    }
    if (!initialMime) {
      errors.push(`不支持的文件格式（${displayLabel}），仅支持 PNG、JPG、WebP、GIF 图片`);
      continue;
    }
    if (file.size <= 0) {
      errors.push(`图片文件为空（${displayLabel}）`);
      continue;
    }

    let width: number | null = null;
    let height: number | null = null;
    let img: HTMLImageElement | null = null;

    try {
      img = await loadImageElement(file);
      width = img.naturalWidth > 0 ? img.naturalWidth : null;
      height = img.naturalHeight > 0 ? img.naturalHeight : null;
    } catch {
      errors.push(`图片「${displayLabel}」已损坏或无法解析`);
      continue;
    }

    let finalBlob: Blob = file;
    let finalMime: AllowedImageMimeType = initialMime;
    let finalWidth = width;
    let finalHeight = height;

    const needsCompression =
      initialMime !== 'image/gif' &&
      img !== null &&
      width !== null &&
      height !== null &&
      (file.size > COMPRESS_TRIGGER_BYTES || Math.max(width, height) > MAX_IMAGE_DIMENSION);

    if (needsCompression && img && width && height) {
      const compressed = await compressNonGifImage(img, width, height);
      const resized = Math.max(width, height) > MAX_IMAGE_DIMENSION;
      if (compressed && (resized || compressed.blob.size < file.size)) {
        finalBlob = compressed.blob;
        finalMime = compressed.mime;
        finalWidth = compressed.width;
        finalHeight = compressed.height;
      }
    }

    const { base64, sizeBytes } = await blobToBase64(finalBlob);
    if (sizeBytes <= 0 || !base64) {
      errors.push(`图片「${displayLabel}」处理失败，文件内容为空`);
      continue;
    }

    if (sizeBytes > MAX_IMAGE_ATTACHMENT_BYTES) {
      const reason =
        initialMime === 'image/gif'
          ? `GIF 图片「${displayLabel}」过大（${formatBytes(sizeBytes)}），单张不能超过 ${formatBytes(MAX_IMAGE_ATTACHMENT_BYTES)}`
          : `图片「${displayLabel}」压缩后仍为 ${formatBytes(sizeBytes)}，超过单张 ${formatBytes(MAX_IMAGE_ATTACHMENT_BYTES)} 限制`;
      errors.push(reason);
      continue;
    }

    if (totalBytes + sizeBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push(
        `图片总大小超过 ${formatBytes(MAX_TOTAL_ATTACHMENT_BYTES)} 限制，无法继续添加「${displayLabel}」`,
      );
      continue;
    }

    const fileName = sanitizeFileName(
      file.name,
      finalMime,
      existing.length + added.length,
      finalMime !== initialMime,
    );

    added.push({
      file_name: fileName,
      mime_type: finalMime,
      data_base64: base64,
      size_bytes: sizeBytes,
      width: finalWidth,
      height: finalHeight,
    });
    totalBytes += sizeBytes;
  }

  return { added, errors };
}

export function attachmentDataUrl(att: MessageAttachment): string {
  if (!ALLOWED_MIME_SET.has(att.mime_type) || !att.data_base64) {
    return '';
  }
  return `data:${att.mime_type};base64,${att.data_base64}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
