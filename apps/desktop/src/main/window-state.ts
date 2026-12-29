import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopWindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized: boolean;
}

export interface WindowBoundsConstraints {
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
}

export const DEFAULT_WINDOW_CONSTRAINTS: WindowBoundsConstraints = {
  defaultWidth: 1440,
  defaultHeight: 920,
  minWidth: 1080,
  minHeight: 700,
};

const MIN_VISIBLE_OVERLAP_X = 120;
const MIN_VISIBLE_OVERLAP_Y = 60;

export function getDefaultWindowStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard', 'desktop-window.json');
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
}

function intersectionArea(
  rect: { x: number; y: number; width: number; height: number },
  area: DisplayWorkArea,
): { overlapX: number; overlapY: number } {
  const left = Math.max(rect.x, area.x);
  const right = Math.min(rect.x + rect.width, area.x + area.width);
  const top = Math.max(rect.y, area.y);
  const bottom = Math.min(rect.y + rect.height, area.y + area.height);
  return {
    overlapX: Math.max(0, right - left),
    overlapY: Math.max(0, bottom - top),
  };
}

export function clampWindowBoundsToDisplays(
  rawState: Partial<DesktopWindowState> | null | undefined,
  displays: DisplayWorkArea[],
  constraints: WindowBoundsConstraints = DEFAULT_WINDOW_CONSTRAINTS,
): DesktopWindowState {
  let width = Math.max(
    constraints.minWidth,
    finiteOrUndefined(rawState?.width) ?? constraints.defaultWidth,
  );
  let height = Math.max(
    constraints.minHeight,
    finiteOrUndefined(rawState?.height) ?? constraints.defaultHeight,
  );
  const isMaximized = Boolean(rawState?.isMaximized);
  const rawX = finiteOrUndefined(rawState?.x);
  const rawY = finiteOrUndefined(rawState?.y);

  if (displays.length === 0) {
    return {
      width,
      height,
      ...(rawX !== undefined ? { x: rawX } : {}),
      ...(rawY !== undefined ? { y: rawY } : {}),
      isMaximized,
    };
  }

  let matchedDisplay: DisplayWorkArea | null = null;
  if (rawX !== undefined && rawY !== undefined) {
    let bestScore = 0;
    for (const area of displays) {
      const { overlapX, overlapY } = intersectionArea(
        { x: rawX, y: rawY, width, height },
        area,
      );
      const minX = Math.min(MIN_VISIBLE_OVERLAP_X, Math.floor(area.width * 0.5));
      const minY = Math.min(MIN_VISIBLE_OVERLAP_Y, Math.floor(area.height * 0.5));
      if (overlapX >= minX && overlapY >= minY) {
        const score = overlapX * overlapY;
        if (score > bestScore) {
          bestScore = score;
          matchedDisplay = area;
        }
      }
    }
  }

  const targetDisplay = matchedDisplay ?? displays[0]!;
  width = Math.min(width, Math.max(constraints.minWidth, targetDisplay.width));
  height = Math.min(height, Math.max(constraints.minHeight, targetDisplay.height));
  if (targetDisplay.width < width) width = targetDisplay.width;
  if (targetDisplay.height < height) height = targetDisplay.height;

  if (!matchedDisplay || rawX === undefined || rawY === undefined) {
    const centeredX = targetDisplay.x + Math.max(0, Math.floor((targetDisplay.width - width) / 2));
    const centeredY = targetDisplay.y + Math.max(0, Math.floor((targetDisplay.height - height) / 2));
    return {
      width,
      height,
      x: centeredX,
      y: centeredY,
      isMaximized,
    };
  }

  // Keep titlebar reachable inside the matched display workArea.
  const minX = targetDisplay.x - width + Math.min(MIN_VISIBLE_OVERLAP_X, width);
  const maxX = targetDisplay.x + targetDisplay.width - Math.min(MIN_VISIBLE_OVERLAP_X, width);
  const minY = targetDisplay.y;
  const maxY = targetDisplay.y + targetDisplay.height - Math.min(MIN_VISIBLE_OVERLAP_Y, height);

  const clampedX = Math.min(Math.max(rawX, minX), maxX);
  const clampedY = Math.min(Math.max(rawY, minY), Math.max(minY, maxY));

  return {
    width,
    height,
    x: Math.round(clampedX),
    y: Math.round(clampedY),
    isMaximized,
  };
}

export function loadWindowState(
  filePath: string,
  displays: DisplayWorkArea[],
  constraints: WindowBoundsConstraints = DEFAULT_WINDOW_CONSTRAINTS,
): DesktopWindowState {
  let parsed: Partial<DesktopWindowState> | null = null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const json = JSON.parse(raw) as unknown;
    if (json && typeof json === 'object') {
      parsed = json as Partial<DesktopWindowState>;
    }
  } catch {
    parsed = null;
  }
  return clampWindowBoundsToDisplays(parsed, displays, constraints);
}

export function saveWindowState(filePath: string, state: DesktopWindowState): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(
    {
      width: Math.round(state.width),
      height: Math.round(state.height),
      ...(state.x !== undefined ? { x: Math.round(state.x) } : {}),
      ...(state.y !== undefined ? { y: Math.round(state.y) } : {}),
      isMaximized: Boolean(state.isMaximized),
    },
    null,
    2,
  );
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

export interface DebouncedWindowStateSaver {
  schedule(state: DesktopWindowState): void;
  flush(): void;
  cancel(): void;
}

export function createDebouncedWindowStateSaver(
  filePath: string,
  delayMs = 300,
): DebouncedWindowStateSaver {
  let timer: NodeJS.Timeout | null = null;
  let pending: DesktopWindowState | null = null;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending) {
      const snapshot = pending;
      pending = null;
      try {
        saveWindowState(filePath, snapshot);
      } catch {
        // Never crash desktop app on window state disk write failure.
      }
    }
  };

  return {
    schedule(state: DesktopWindowState) {
      pending = { ...state };
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
    },
  };
}
