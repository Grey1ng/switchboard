import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WINDOW_CONSTRAINTS,
  clampWindowBoundsToDisplays,
  createDebouncedWindowStateSaver,
  loadWindowState,
  saveWindowState,
  type DisplayWorkArea,
} from './window-state.js';

const PRIMARY_DISPLAY: DisplayWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
const SECONDARY_DISPLAY: DisplayWorkArea = { x: 1920, y: 0, width: 2560, height: 1400 };

describe('Window state persistence & multi-display clamping', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('preserves valid coordinates on an active secondary display', () => {
    const clamped = clampWindowBoundsToDisplays(
      { width: 1500, height: 950, x: 2100, y: 120, isMaximized: false },
      [PRIMARY_DISPLAY, SECONDARY_DISPLAY],
    );
    expect(clamped).toEqual({
      width: 1500,
      height: 950,
      x: 2100,
      y: 120,
      isMaximized: false,
    });
  });

  it('re-centers onto primary display when saved coordinates belong to an unplugged monitor', () => {
    const clamped = clampWindowBoundsToDisplays(
      { width: 1440, height: 920, x: 2400, y: 150, isMaximized: false },
      [PRIMARY_DISPLAY],
    );
    expect(clamped.width).toBe(1440);
    expect(clamped.height).toBe(920);
    expect(clamped.x).toBe(Math.floor((1920 - 1440) / 2));
    expect(clamped.y).toBe(Math.floor((1040 - 920) / 2));
  });

  it('enforces minimum dimensions and clamps oversized windows to display workArea', () => {
    const tooSmall = clampWindowBoundsToDisplays(
      { width: 640, height: 400, x: 100, y: 100, isMaximized: false },
      [PRIMARY_DISPLAY],
    );
    expect(tooSmall.width).toBe(DEFAULT_WINDOW_CONSTRAINTS.minWidth);
    expect(tooSmall.height).toBe(DEFAULT_WINDOW_CONSTRAINTS.minHeight);

    const tooLarge = clampWindowBoundsToDisplays(
      { width: 3200, height: 2200, x: 0, y: -40, isMaximized: true },
      [PRIMARY_DISPLAY],
    );
    expect(tooLarge.width).toBe(PRIMARY_DISPLAY.width);
    expect(tooLarge.height).toBe(PRIMARY_DISPLAY.height);
    expect(tooLarge.y).toBe(PRIMARY_DISPLAY.y);
    expect(tooLarge.isMaximized).toBe(true);
  });

  it('persists, reloads, and recovers gracefully from missing or corrupt state files', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-win-state-'));
    tempDirs.push(tempDir);
    const stateFile = path.join(tempDir, 'nested', 'desktop-window.json');

    // Missing file -> centered defaults
    const fallback = loadWindowState(stateFile, [PRIMARY_DISPLAY]);
    expect(fallback.width).toBe(1440);
    expect(fallback.height).toBe(920);
    expect(fallback.isMaximized).toBe(false);

    // Save & reload round-trip
    saveWindowState(stateFile, {
      width: 1360,
      height: 860,
      x: 200,
      y: 80,
      isMaximized: true,
    });
    const reloaded = loadWindowState(stateFile, [PRIMARY_DISPLAY]);
    expect(reloaded).toEqual({
      width: 1360,
      height: 860,
      x: 200,
      y: 80,
      isMaximized: true,
    });

    // Corrupt JSON -> safe fallback
    await fs.writeFile(stateFile, '{not valid json', 'utf8');
    const recovered = loadWindowState(stateFile, [PRIMARY_DISPLAY]);
    expect(recovered.width).toBe(1440);
    expect(recovered.height).toBe(920);
  });

  it('coalesces rapid updates via debounced saver and flushes immediately on demand', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-win-debounce-'));
    tempDirs.push(tempDir);
    const stateFile = path.join(tempDir, 'desktop-window.json');

    const saver = createDebouncedWindowStateSaver(stateFile, 200);
    saver.schedule({ width: 1200, height: 800, x: 50, y: 50, isMaximized: false });
    saver.schedule({ width: 1280, height: 840, x: 90, y: 70, isMaximized: false });
    saver.flush();

    const loaded = loadWindowState(stateFile, [PRIMARY_DISPLAY]);
    expect(loaded).toEqual({
      width: 1280,
      height: 840,
      x: 90,
      y: 70,
      isMaximized: false,
    });
  });
});
