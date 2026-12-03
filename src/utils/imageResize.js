import { lazyImport } from './lazyImport'

// Client-side image downscaling (canvas based).
//
// Phone/tablet camera photos are ~12MP and several MB each. Stored raw they
// filled the Supabase storage quota, and embedded raw in a PDF they made
// html2canvas time out / hit iOS Safari's canvas memory limits (blank
// photos in the PDF). Everything that stores or embeds a photo goes through
// here instead.

async function decodeNatively(blob) {
  // createImageBitmap applies EXIF orientation by default and decodes off
  // the main thread; fall back to an <img> for older Safari.
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(blob) } catch { /* fall back */ }
  }
  const objectUrl = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.src = objectUrl
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

function looksLikeHeic(blob) {
  const type = (blob.type || '').toLowerCase()
  const name = (blob.name || '').toLowerCase()
  return type === 'image/heic' || type === 'image/heif' || /\.hei[cf]$/.test(name)
}

async function loadImageSource(blob) {
  try {
    return await decodeNatively(blob)
  } catch (err) {
    // iPhone/iPad photos are often HEIC, which only Safari can decode.
    // Chrome/Edge/Firefox/Android need a WASM decoder -- loaded lazily so
    // it never weighs on normal page loads. Also tried when the type is
    // unknown (e.g. application/octet-stream from storage).
    const { heicTo, isHeic } = await lazyImport(() => import('heic-to'))
    if (!looksLikeHeic(blob) && !(await isHeic(blob))) throw err
    return await heicTo({ blob, type: 'bitmap' })
  }
}

// Draws `blob` scaled so its longest side is at most maxPx (never upscaled)
// and hands the canvas to `encode`. Releases the canvas afterwards -- iOS
// caps total canvas memory across the page.
async function withScaledCanvas(blob, maxPx, encode) {
  const source = await loadImageSource(blob)
  const srcW = source.width || source.naturalWidth
  const srcH = source.height || source.naturalHeight
  const ratio = Math.min(1, maxPx / Math.max(srcW, srcH))
  const w = Math.max(1, Math.round(srcW * ratio))
  const h = Math.max(1, Math.round(srcH * ratio))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  // JPEG has no alpha -- paint white so transparent PNGs don't go black.
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, w, h)
  ctx.drawImage(source, 0, 0, w, h)
  source.close?.()
  try {
    return await encode(canvas)
  } finally {
    canvas.width = canvas.height = 0
  }
}

export function downscaleToJpegBlob(blob, maxPx, quality = 0.85) {
  return withScaledCanvas(blob, maxPx, canvas => new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', quality)
  }))
}

export function downscaleToJpegDataUrl(blob, maxPx, quality = 0.85) {
  return withScaledCanvas(blob, maxPx, canvas => canvas.toDataURL('image/jpeg', quality))
}

// Upload-time compression for report photos. 1600px keeps plenty of detail
// for zooming into nameplates/serials on screen while cutting a ~3-6MB
// camera shot to roughly 200-400KB. Falls back to the original file if the
// browser can't decode it (e.g. a format it doesn't support) so an upload
// is never blocked by compression.
export const UPLOAD_PHOTO_MAX_PX = 1600

export async function compressPhotoForUpload(file) {
  try {
    const out = await downscaleToJpegBlob(file, UPLOAD_PHOTO_MAX_PX, 0.82)
    // Already-small images can come out larger after re-encoding.
    return out.size < file.size ? out : file
  } catch {
    return file
  }
}
