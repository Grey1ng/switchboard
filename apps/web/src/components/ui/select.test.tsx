// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Select } from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
});

describe('Alma 自定义 Select', () => {
  it('兼容 option 子节点解析，Portal 展开、点击选值回调原生 event 结构、禁用项不可选', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { container } = render(
      <Select
        id="mode-select"
        aria-label="合并方式"
        data-testid="merge-select"
        value="merge"
        onChange={onChange}
        className="w-44"
      >
        <option value="merge">合并提交 (--no-ff)</option>
        <option value="squash">压缩合并 (Squash)</option>
        <option value="locked" disabled>
          禁用策略
        </option>
      </Select>,
    );

    expect(container.querySelector('select')).toBeNull();
    const trigger = screen.getByTestId('merge-select');
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.getAttribute('role')).toBe('combobox');
    expect(trigger.getAttribute('data-slot')).toBe('select-trigger');
    expect(trigger.getAttribute('data-value')).toBe('merge');
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toContain('合并提交 (--no-ff)');

    await user.click(trigger);
    const listbox = screen.getByRole('listbox');
    expect(listbox.getAttribute('data-slot')).toBe('select-content');
    expect(listbox.parentElement).toBe(document.body);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(listbox.contains(document.activeElement)).toBe(false);
    expect(document.activeElement).toBe(trigger);

    const mergeOption = screen.getByTestId('merge-select-option-merge');
    const squashOption = screen.getByTestId('merge-select-option-squash');
    const lockedOption = screen.getByTestId('merge-select-option-locked');
    expect(mergeOption.getAttribute('aria-selected')).toBe('true');
    expect(lockedOption.getAttribute('aria-disabled')).toBe('true');

    await user.click(lockedOption);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toBeTruthy();

    await user.click(squashOption);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      target: { value: 'squash' },
      currentTarget: { value: 'squash' },
    });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('完整键盘导航：方向键循环跳过禁用项、Home/End、Enter 选中与外部点击关闭', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Select aria-label="键盘测试" data-testid="kbd" value="a" onChange={onChange}>
        <option value="a">甲</option>
        <option value="b" disabled>
          乙禁用
        </option>
        <option value="c">丙</option>
      </Select>,
    );
    const trigger = screen.getByTestId('kbd');
    trigger.focus();

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(trigger.getAttribute('aria-activedescendant')).toBeTruthy();

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(screen.getByTestId('kbd-option-c').getAttribute('data-slot')).toBe('select-option');
    const activeId = trigger.getAttribute('aria-activedescendant');
    expect(document.getElementById(activeId!)?.getAttribute('data-value')).toBe('c');

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const wrappedId = trigger.getAttribute('aria-activedescendant');
    expect(document.getElementById(wrappedId!)?.getAttribute('data-value')).toBe('a');

    fireEvent.keyDown(trigger, { key: 'End' });
    const endId = trigger.getAttribute('aria-activedescendant');
    expect(document.getElementById(endId!)?.getAttribute('data-value')).toBe('c');

    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith({
      target: { value: 'c' },
      currentTarget: { value: 'c' },
    });
    expect(screen.queryByRole('listbox')).toBeNull();

    await user.click(trigger);
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });

  it('与 Radix Dialog 共存：菜单内点击与 Escape 均不误关弹窗，Escape 仅收起下拉', async () => {
    const user = userEvent.setup();
    const onDialogOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onDialogOpenChange}>
        <DialogContent data-testid="outer-dialog">
          <DialogHeader>
            <DialogTitle>权限模式弹窗</DialogTitle>
            <DialogDescription>选择权限模式</DialogDescription>
          </DialogHeader>
          <Select aria-label="权限模式" data-testid="dialog-select" defaultValue="GRADED">
            <option value="GRADED">分级授权</option>
            <option value="SUPERVISED">全程监督</option>
            <option value="FULL_ACCESS">完全访问</option>
          </Select>
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByTestId('dialog-select');
    await user.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();

    await user.click(screen.getByTestId('dialog-select-option-SUPERVISED'));
    expect(trigger.getAttribute('data-value')).toBe('SUPERVISED');
    expect(screen.getByTestId('outer-dialog')).toBeTruthy();
    expect(onDialogOpenChange).not.toHaveBeenCalledWith(false);

    await user.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(screen.getByTestId('outer-dialog')).toBeTruthy();
    expect(onDialogOpenChange).not.toHaveBeenCalledWith(false);

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(onDialogOpenChange).toHaveBeenCalledWith(false));
  });

  it('支持结构化 options 富项（badge/secondary/locked/title）与底部空间不足向上翻转', () => {
    const originalInnerHeight = window.innerHeight;
    window.innerHeight = 700;
    const spy = vi
      .spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({
        x: 30,
        y: 630,
        top: 630,
        bottom: 662,
        left: 30,
        right: 230,
        width: 200,
        height: 32,
        toJSON: () => ({}),
      } as DOMRect);
    try {
      render(
        <Select
          data-testid="rich-select"
          value="m1"
          options={[
            { value: 'm1', label: '模型甲', badge: <span>#6 · 75.3分</span>, secondary: <span>0.10x</span> },
            { value: 'm2', label: '锁定模型', locked: true, title: '锁定不可选' },
          ]}
        />,
      );
      const trigger = screen.getByTestId('rich-select');
      expect(trigger.textContent).toBe('模型甲');

      fireEvent.click(trigger);
      const content = document.querySelector('[data-slot="select-content"]');
      expect(content?.getAttribute('data-side')).toBe('top');
      expect(trigger.getAttribute('aria-controls')).toBe(content?.id);
      const lockedOption = screen.getByTestId('rich-select-option-m2');
      expect(lockedOption.textContent).toContain('已锁定');
      expect(lockedOption.getAttribute('title')).toBe('锁定不可选');

      fireEvent.click(lockedOption);
      expect(trigger.getAttribute('data-value')).toBe('m1');
      expect(screen.getByRole('listbox')).toBeTruthy();
    } finally {
      spy.mockRestore();
      window.innerHeight = originalInnerHeight;
    }
  });

  it('包裹在 label 与 form 内时点击选项不冒泡触发 label 切换或表单提交', async () => {
    const user = userEvent.setup();
    const onLabelClick = vi.fn();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <label onClick={onLabelClick}>
          执行 CLI
          <Select data-testid="label-select" defaultValue="agy">
            <option value="agy">Antigravity CLI</option>
            <option value="qoder">Qoder CLI</option>
          </Select>
        </label>
      </form>,
    );
    await user.click(screen.getByTestId('label-select'));
    await user.click(screen.getByTestId('label-select-option-qoder'));
    expect(screen.getByTestId('label-select').getAttribute('data-value')).toBe('qoder');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('label-select').textContent).toBe('Qoder CLI');

    // 点击关联 label 文本仅单次切换菜单（不会外部 pointerdown 关闭后又被 label 合成 click 重开）
    const labelText = screen.getByText('执行 CLI');
    await user.click(labelText);
    expect(screen.getByRole('listbox')).toBeTruthy();
    await user.click(labelText);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('选项右侧 action 槽点击只触发自身回调：不改选中值、不关下拉、不关外层 Dialog，键盘选择仍正常', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onAction = vi.fn();
    const onDialogOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onDialogOpenChange}>
        <DialogContent data-testid="action-dialog">
          <DialogHeader>
            <DialogTitle>策略选择</DialogTitle>
            <DialogDescription>选择协作策略</DialogDescription>
          </DialogHeader>
          <Select
            aria-label="策略"
            data-testid="action-select"
            value="s1"
            onChange={onChange}
            options={[
              {
                value: 's1',
                label: '策略一',
                action: (
                  <button type="button" data-testid="opt-action-s1" onClick={onAction}>
                    详情
                  </button>
                ),
              },
              {
                value: 's2',
                label: '策略二',
                action: (
                  <button type="button" data-testid="opt-action-s2" onClick={onAction}>
                    详情
                  </button>
                ),
              },
            ]}
          />
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByTestId('action-select');
    await user.click(trigger);
    const actionButton = screen.getByTestId('opt-action-s2');
    await user.click(actionButton);

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute('data-value')).toBe('s1');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(screen.getByTestId('action-dialog')).toBeTruthy();
    expect(onDialogOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByTestId('action-select-option-s2').getAttribute('aria-selected')).toBe('false');

    fireEvent.keyDown(trigger, { key: 'Home' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({
      target: { value: 's2' },
      currentTarget: { value: 's2' },
    });
  });
});
