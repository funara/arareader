import * as electron from 'electron'
import type { ImageRecompressor } from './compress-pdf'

/**
 * Electron nativeImage-backed recompressor (Skia Lanczos3 resize + Chromium JPEG encoder).
 * Accesses `nativeImage` via namespace lookup so unit tests mocking `electron` without
 * `nativeImage` never fail at module import time.
 */
export function createElectronImageRecompressor(): ImageRecompressor | undefined {
  let ni: typeof import('electron').nativeImage | undefined
  try {
    ni = (electron as { nativeImage?: typeof import('electron').nativeImage }).nativeImage
  } catch {
    return undefined
  }
  if (!ni) return undefined

  return {
    recompressJpeg(jpegBytes, targetWidth, targetHeight, quality) {
      try {
        let img = ni.createFromBuffer(Buffer.from(jpegBytes))
        if (img.isEmpty()) return null
        const size = img.getSize()
        if (targetWidth < size.width || targetHeight < size.height) {
          img = img.resize({ width: targetWidth, height: targetHeight, quality: 'best' })
        }
        const out = img.toJPEG(quality)
        return out.length > 0 ? new Uint8Array(out) : null
      } catch {
        return null
      }
    },
    encodeRgbaToJpeg(bgraPixels, srcWidth, srcHeight, targetWidth, targetHeight, quality) {
      try {
        let img = ni.createFromBitmap(
          Buffer.from(bgraPixels.buffer, bgraPixels.byteOffset, bgraPixels.byteLength),
          { width: srcWidth, height: srcHeight },
        )
        if (img.isEmpty()) return null
        if (targetWidth < srcWidth || targetHeight < srcHeight) {
          img = img.resize({ width: targetWidth, height: targetHeight, quality: 'best' })
        }
        const out = img.toJPEG(quality)
        return out.length > 0 ? new Uint8Array(out) : null
      } catch {
        return null
      }
    },
  }
}
