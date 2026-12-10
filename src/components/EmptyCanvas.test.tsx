// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentRegistry, Layout } from '../types';
import { VantageBuilder } from './Builder';

const components: ComponentRegistry = {
  block: { component: () => null, defaults: { w: 1, h: 1 } },
};

const empty: Layout = {
  breakpoints: ['desktop'],
  breakpointWidths: {},
  breakpointPreviewWidths: {},
  sections: [],
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('renderEmptyCanvas', () => {
  it('keeps the default empty canvas when omitted', () => {
    render(<VantageBuilder components={components} value={empty} onChange={vi.fn()} />);
    expect(screen.getByText('No sections yet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add section' })).toBeTruthy();
  });

  it('replaces the whole default empty canvas', () => {
    render(
      <VantageBuilder
        components={components}
        value={empty}
        onChange={vi.fn()}
        renderEmptyCanvas={() => <button type="button">Custom add</button>}
      />,
    );
    expect(screen.queryByText('No sections yet.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add section' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Custom add' })).toBeTruthy();
  });

  it('appends a labelled section through addSection', () => {
    const onChange = vi.fn();
    render(
      <VantageBuilder
        components={components}
        value={empty}
        onChange={onChange}
        defaultLabels={{ section: (n) => `Abschnitt ${n}` }}
        renderEmptyCanvas={({ addSection }) => (
          <button type="button" onClick={addSection}>
            Custom add
          </button>
        )}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Custom add' }));
    const next = onChange.mock.calls.at(-1)![0] as Layout;
    expect(next.sections).toHaveLength(1);
    expect(next.sections[0].label).toBe('Abschnitt 1');
  });

  it('is not rendered once the layout has a section', () => {
    const renderEmptyCanvas = vi.fn(() => <span>Empty</span>);
    render(
      <VantageBuilder
        components={components}
        value={{
          ...empty,
          sections: [{ id: 'a', columns: 12, colGap: 8, rowGap: 8, rows: 4, items: [] }],
        }}
        onChange={vi.fn()}
        renderEmptyCanvas={renderEmptyCanvas}
      />,
    );
    expect(renderEmptyCanvas).not.toHaveBeenCalled();
    expect(screen.queryByText('Empty')).toBeNull();
  });
});
