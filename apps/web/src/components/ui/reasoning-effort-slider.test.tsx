// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReasoningEffort } from '@switchboard/contracts';
import { ReasoningEffortSlider } from '@/components/ui/reasoning-effort-slider';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALL_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

function mockTrackRect(width = 280, height = 28) {
  return vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLDivElement,
  ) {
    if (this.dataset.dragging !== undefined) {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: width,
        bottom: height,
        width,
        height,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 100,
      bottom: 20,
      width: 100,
      height: 20,
      toJSON: () => ({}),
    } as DOMRect;
  });
}

function StatefulSlider({
  initial = 'low',
  efforts = ALL_EFFORTS,
  onChangeSpy,
}: {
  initial?: ReasoningEffort;
  efforts?: ReasoningEffort[];
  onChangeSpy?: (effort: ReasoningEffort) => void;
}) {
  const [value, setValue] = React.useState<ReasoningEffort | undefined>(initial);
  return (
    <ReasoningEffortSlider
      efforts={efforts}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChangeSpy?.(next);
      }}
      label="思考强度"
      currentLabelTestId="current-effort"
      testId="effort"
      optionTestIdPrefix="effort-option"
    />
  );
}

describe('ReasoningEffortSlider 自由滑动与黑白粒子', () => {
  let rectSpy: ReturnType<typeof mockTrackRect>;

  beforeEach(() => {
    rectSpy = mockTrackRect(280, 28);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  afterEach(() => {
    rectSpy.mockRestore();
    cleanup();
    vi.restoreAllMocks();
  });

  it('滑块 ARIA 属性、最高档位 data-particle-active、单档位与低档位关闭粒子', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ReasoningEffortSlider
        efforts={ALL_EFFORTS}
        value="xhigh"
        onChange={() => undefined}
        testId="effort"
      />,
    );
    const slider = screen.getByTestId('effort');
    expect(slider.getAttribute('role')).toBe('slider');
    expect(slider.getAttribute('aria-valuemin')).toBe('0');
    expect(slider.getAttribute('aria-valuemax')).toBe('3');
    expect(slider.getAttribute('aria-valuenow')).toBe('3');
    expect(slider.getAttribute('aria-valuetext')).toBe('超高思考');
    expect(slider.getAttribute('tabindex')).toBe('0');
    expect(slider.getAttribute('data-particle-active')).toBe('true');
    expect(screen.getByTestId('effort-track').getAttribute('data-particle-active')).toBe('true');

    rerender(
      <ReasoningEffortSlider efforts={ALL_EFFORTS} value="high" onChange={() => undefined} testId="effort" />,
    );
    expect(slider.getAttribute('data-particle-active')).toBe('false');

    rerender(
      <ReasoningEffortSlider efforts={['high']} value="high" onChange={() => undefined} testId="effort" />,
    );
    expect(slider.getAttribute('data-particle-active')).toBe('false');
    expect(screen.queryAllByRole('button')).toHaveLength(1);

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider.getAttribute('aria-valuenow')).toBe('0');
    void user;
  });

  it('连续指针自由拖拽：跟手非跳格、途中预览标签与 >72% 粒子预热、途中不提交、松手一次提交并落位最高档', () => {
    const onChangeSpy = vi.fn();
    render(<StatefulSlider initial="low" onChangeSpy={onChangeSpy} />);
    const track = screen.getByTestId('effort-track');
    const slider = screen.getByTestId('effort');

    // usable = 280 - 28 = 252, pad = 14
    fireEvent.pointerDown(track, { pointerId: 1, button: 0, clientX: 14 });
    expect(track.getAttribute('data-dragging')).toBe('true');

    // ratio = (77 - 14) / 252 = 0.25 -> 非整档刻度位置的连续比例（档位刻度为 0、1/3、2/3、1）
    const clientXMid = 77;
    fireEvent.pointerMove(window, { pointerId: 1, clientX: clientXMid });
    expect(slider.getAttribute('data-ratio')).toBe('0.25');
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(track.getAttribute('data-particle-active')).toBe('false');

    // 拖动逼近满格 ratio = 0.86 -> 粒子预热激活，预览标签为超高思考
    const clientXWarm = 14 + 0.86 * 252;
    fireEvent.pointerMove(window, { pointerId: 1, clientX: clientXWarm });
    expect(track.getAttribute('data-particle-active')).toBe('true');
    expect(screen.getByTestId('current-effort').textContent).toBe('超高思考');
    expect(onChangeSpy).not.toHaveBeenCalled();

    // 松手吸附到 xhigh 并仅提交一次
    fireEvent.pointerUp(window, { pointerId: 1, clientX: clientXWarm });
    expect(onChangeSpy).toHaveBeenCalledTimes(1);
    expect(onChangeSpy).toHaveBeenCalledWith('xhigh');
    expect(track.getAttribute('data-dragging')).toBe('false');
    expect(track.getAttribute('data-particle-active')).toBe('true');
  });

  it('点击轨道任意位置立即提交最近档位并平滑落位；拖拽回中低档松手关闭粒子', () => {
    const onChangeSpy = vi.fn();
    render(<StatefulSlider initial="xhigh" onChangeSpy={onChangeSpy} />);
    const track = screen.getByTestId('effort-track');

    // 点按轨道 ratio = 0.34 -> 最近档位 medium（0.333）
    fireEvent.pointerDown(track, { pointerId: 2, button: 0, clientX: 14 + 0.34 * 252 });
    fireEvent.pointerUp(window, { pointerId: 2, button: 0, clientX: 14 + 0.34 * 252 });
    expect(onChangeSpy).toHaveBeenLastCalledWith('medium');
    expect(track.getAttribute('data-particle-active')).toBe('false');

    // 拖拽到 0.8（最近 high，ratio 0.666）途中粒子开启，松手后 high 非最高档粒子关闭
    fireEvent.pointerDown(track, { pointerId: 3, button: 0, clientX: 14 + 0.8 * 252 });
    expect(track.getAttribute('data-particle-active')).toBe('true');
    fireEvent.pointerUp(window, { pointerId: 3, button: 0, clientX: 14 + 0.8 * 252 });
    expect(onChangeSpy).toHaveBeenLastCalledWith('high');
    expect(track.getAttribute('data-particle-active')).toBe('false');
  });

  it('下方档位胶囊直点与键盘 Arrow/Home/End 无障碍调整', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    render(<StatefulSlider initial="high" onChangeSpy={onChangeSpy} />);
    const slider = screen.getByTestId('effort');

    await user.click(screen.getByTestId('effort-option-medium'));
    expect(onChangeSpy).toHaveBeenLastCalledWith('medium');
    expect(screen.getByTestId('effort-option-medium').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('current-effort').textContent).toBe('中思考');

    slider.focus();
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChangeSpy).toHaveBeenLastCalledWith('high');

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChangeSpy).toHaveBeenLastCalledWith('xhigh');
    expect(slider.getAttribute('data-particle-active')).toBe('true');

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChangeSpy).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(slider, { key: 'Home' });
    expect(onChangeSpy).toHaveBeenLastCalledWith('low');
    fireEvent.keyDown(slider, { key: 'End' });
    expect(onChangeSpy).toHaveBeenLastCalledWith('xhigh');
  });

  it('prefers-reduced-motion: reduce 时跳过 rAF 动画循环且松手瞬时落位', () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const onChangeSpy = vi.fn();
    try {
      render(<StatefulSlider initial="xhigh" onChangeSpy={onChangeSpy} />);
      expect(screen.getByTestId('effort').getAttribute('data-particle-active')).toBe('true');
      expect(rafSpy).not.toHaveBeenCalled();

      const track = screen.getByTestId('effort-track');
      fireEvent.pointerDown(track, { pointerId: 4, button: 0, clientX: 14 });
      fireEvent.pointerMove(window, { pointerId: 4, clientX: 14 });
      fireEvent.pointerUp(window, { pointerId: 4, button: 0, clientX: 14 });
      expect(onChangeSpy).toHaveBeenCalledWith('low');
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      window.matchMedia = originalMatchMedia;
      rafSpy.mockRestore();
    }
  });

  it('禁用态忽略拖拽、点击与键盘输入', () => {
    const onChange = vi.fn();
    render(
      <ReasoningEffortSlider
        efforts={ALL_EFFORTS}
        value="low"
        disabled
        onChange={onChange}
        testId="effort"
        optionTestIdPrefix="effort-option"
      />,
    );
    const track = screen.getByTestId('effort-track');
    fireEvent.pointerDown(track, { pointerId: 5, button: 0, clientX: 200 });
    fireEvent.pointerUp(window, { pointerId: 5, button: 0, clientX: 200 });
    fireEvent.keyDown(screen.getByTestId('effort'), { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();
  });
});
