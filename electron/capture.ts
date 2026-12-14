/**
 * On-demand screen snapshot of the display under the cursor.
 * The app's own windows are hidden for the instant of capture so they don't appear in the image.
 * The JPEG is kept in memory only and is never written to disk.
 */
import { BrowserWindow, desktopCapturer, screen, systemPreferences } from 'electron';

const MAX_WIDTH = 1920; // keeps small text legible while bounding upload size
const JPEG_QUALITY = 78;

export interface Snapshot {
  base64: string;
  width: number;
  height: number;
  bytes: number;
}

export function screenPermissionStatus(): string {
  return process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted';
}

export async function captureActiveDisplay(ownWindows: BrowserWindow[]): Promise<Snapshot> {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const size = {
    width: Math.round(display.size.width * display.scaleFactor),
    height: Math.round(display.size.height * display.scaleFactor),
  };

  const visible = ownWindows.filter((w) => !w.isDestroyed() && w.isVisible());
  visible.forEach((w) => w.hide());
  await new Promise((r) => setTimeout(r, 100));

  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
    if (sources.length === 0 || !source || source.thumbnail.isEmpty()) {
      const perm = screenPermissionStatus();
      const msg =
        process.platform === 'darwin'
          ? `Screen capture returned empty (status: ${perm}). Enable Screen Recording for Electron in System Settings → Privacy & Security → Screen & System Audio Recording, then restart.`
          : 'Screen capture returned nothing.';
      console.error('[capture]', msg);
      throw new Error(msg);
    }
    let image = source.thumbnail;
    const { width } = image.getSize();
    if (width > MAX_WIDTH) image = image.resize({ width: MAX_WIDTH, quality: 'good' });
    const jpeg = image.toJPEG(JPEG_QUALITY);
    const final = image.getSize();
    return { base64: jpeg.toString('base64'), width: final.width, height: final.height, bytes: jpeg.length };
  } finally {
    visible.forEach((w) => !w.isDestroyed() && w.showInactive());
  }
}
