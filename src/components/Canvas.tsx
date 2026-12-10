import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import builder from '../styles/builder.module.css';
import { useBuilderActions } from '../hooks/useBuilderActions';
import { useBuilderContext } from '../context/BuilderContext';
import {
  CanvasDndContext,
  sameDropTarget,
  type DropTarget,
  type SectionDropHandle,
} from '../context/CanvasDndContext';
import { sectionAtY, type ClientPoint, type SectionBand } from '../lib/dropTargeting';
import type { DropSource } from '../lib/arrangementPreview';
import { edgeAutoScroll, scrollParent } from '../lib/autoScroll';
import {
  BlockDragContext,
  useBlockDragController,
  type BlockDragData,
  type BlockDragEvent,
} from '../lib/blockDrag';
import { getEnabledBreakpoints, resolveSection, sectionRows } from '../lib/breakpoint';
import { groupBounds, moveItemsToSection } from '../mutations/group';
import { moveItemToSection } from '../mutations/layout';
import type { SelectionRef } from '../context/BuilderContext';
import type { Breakpoint, Layout } from '../types';
import { ArrangementSectionView } from './ArrangementSectionView';
import { SectionView } from './SectionView';

/** Height of the dragged block: its chrome (as large as the block) around the grabbed handle. */
function draggedHeight(event: BlockDragEvent): number {
  return event.target.closest('[data-vantage-block]')!.getBoundingClientRect().height;
}

const topIn = (el: HTMLElement, root: HTMLElement) =>
  el.getBoundingClientRect().top - root.getBoundingClientRect().top;

/** Ids of the multi-selection the dragged block belongs to, or `null` for a single-block drag. */
function draggedGroup(data: BlockDragData, selection: SelectionRef[]): string[] | null {
  if (selection.length < 2) return null;
  const inGroup = selection.some(
    (ref) => ref.sectionId === data.sectionId && ref.itemId === data.item.id,
  );
  return inGroup ? selection.map((ref) => ref.itemId) : null;
}

/**
 * Where a dragged group lands in a free-grid section: its bounding box anchored so that the
 * dragged block sits on `cell`, shifted into the target's columns. `cell` may lie below the
 * target's rows. The box starts at most directly below the target's last row, so the drop grows
 * the section by at most the box's height (see `moveItemsToSection`), and the preview stops
 * growing there while the canvas auto-scrolls.
 */
function groupDropBox(
  layout: Layout,
  data: BlockDragData,
  itemIds: string[],
  targetSectionId: string,
  cell: { x: number; y: number },
  breakpoint: Breakpoint,
) {
  const enabled = getEnabledBreakpoints(layout);
  const source = layout.sections.find((s) => s.id === data.sectionId);
  const target = layout.sections.find((s) => s.id === targetSectionId);
  const box = source && groupBounds(source, itemIds, breakpoint, enabled);
  if (!box || !target) return null;
  const { columns } = resolveSection(target, breakpoint, enabled);
  const left = data.item.fullBleed ? box.x : cell.x - (data.placement.x - box.x);
  const top = cell.y - (data.placement.y - box.y);
  return {
    x: Math.max(0, Math.min(left, columns - box.w)),
    y: Math.max(0, Math.min(top, sectionRows(target, breakpoint, enabled))),
    w: Math.min(box.w, columns),
    h: box.h,
  };
}

/**
 * A single block's drop cell in a free-grid section, from `cellAt` with `{ grow: true }`: it may
 * reach below the target's rows, but starts at most directly below its last row, so the drop
 * grows the section by at most the block's height (see `moveItemToSection` / `addItem` with
 * `grow`), and the preview stops growing there while the canvas auto-scrolls.
 */
function growingCell<T extends { y: number }>(
  layout: Layout,
  targetSectionId: string,
  cell: T,
  breakpoint: Breakpoint,
): T {
  const target = layout.sections.find((s) => s.id === targetSectionId);
  if (!target) return cell;
  const rows = sectionRows(target, breakpoint, getEnabledBreakpoints(layout));
  return { ...cell, y: Math.min(cell.y, rows) };
}

export function Canvas() {
  const {
    layout,
    onChange,
    activeBreakpoint,
    setInteracting,
    setSelection,
    setSelectedItems,
    selectedItems,
    externalDrag,
    onExternalDrop,
    defaultLabels,
    renderEmptyCanvas,
    announce,
    announcements,
  } = useBuilderContext();
  // Read during a drag, whose handlers are bound when it starts.
  const latest = useRef({ selectedItems, layout, activeBreakpoint });
  useEffect(() => {
    latest.current = { selectedItems, layout, activeBreakpoint };
  });
  const { addSection } = useBuilderActions();
  const { sections } = layout;
  const handles = useRef(new Map<string, SectionDropHandle>());
  const [dropTarget, setDropTargetState] = useState<DropTarget | null>(null);
  const [dragSourceSectionId, setDragSourceSectionId] = useState<string | null>(null);
  const [blockDrag, setBlockDrag] = useState<{ source: DropSource; height: number } | null>(null);

  const setDropTarget = useCallback((next: DropTarget | null) => {
    setDropTargetState((prev) => (sameDropTarget(prev, next) ? prev : next));
  }, []);

  const registerSection = useCallback((sectionId: string, handle: SectionDropHandle) => {
    handles.current.set(sectionId, handle);
    return () => {
      if (handles.current.get(sectionId) === handle) handles.current.delete(sectionId);
    };
  }, []);

  /**
   * Section a drag at `clientY` targets, from the grids' live rects. The band between two grids
   * (header bar, gap, footer) belongs to the section below, so there is always a target.
   */
  const sectionAtPointer = useCallback((clientY: number): string | null => {
    const bands: SectionBand[] = [];
    for (const [sectionId, handle] of handles.current) {
      const rect = handle.getElement()?.getBoundingClientRect();
      if (rect) bands.push({ sectionId, top: rect.top, bottom: rect.bottom });
    }
    return sectionAtY(clientY, bands);
  }, []);

  /*
   * Everything here is in client (viewport) coordinates, read live, so scrolling during a drag
   * cannot skew the target. The drag's `delta` must not be used for this: it includes the scroll
   * distance since the drag started (content coordinates), while rects are client coordinates.
   */
  const pointer = useRef<ClientPoint | null>(null);
  const activeBlock = useRef<BlockDragEvent | null>(null);

  /** Cross-section placement for a dragged block, or null when it stays in its section. */
  const crossSectionTarget = useCallback((): DropTarget | null => {
    const data = activeBlock.current?.data;
    // The block as drawn under the pointer: its start rect plus the pointer's travel (no scroll).
    const rect = activeBlock.current?.rect;
    if (!data || !pointer.current || !rect) return null;
    const { selectedItems: selection, layout: current, activeBreakpoint: bp } = latest.current;
    const group = draggedGroup(data, selection);
    const sectionId = sectionAtPointer(pointer.current.y);
    if (!sectionId) return null;
    const handle = handles.current.get(sectionId);
    if (!handle) return null;
    // Inside its own section a free-grid block or a group is moved by `dropWithin`; an
    // arrangement reorders.
    if (sectionId === data.sectionId && (group || !handle.byPointer)) return null;
    if (group && !handle.byPointer) {
      // The dragged block's cell may lie below the target's last row: the drop grows it.
      const anchor = handle.cellAt(rect.left, rect.top, 1, 1, data.item.id, { grow: true });
      const box = groupDropBox(current, data, group, sectionId, anchor, bp);
      return box ? { sectionId, ...box } : null;
    }
    if (handle.byPointer) {
      const cell = handle.cellAt(
        pointer.current.x,
        pointer.current.y,
        data.placement.w,
        data.placement.h,
        data.item.id,
      );
      return { sectionId, ...cell };
    }
    const cell = handle.cellAt(
      rect.left,
      rect.top,
      data.placement.w,
      data.placement.h,
      data.item.id,
      {
        grow: true,
      },
    );
    return { sectionId, ...growingCell(current, sectionId, cell, bp) };
  }, [sectionAtPointer]);

  const stopTracking = useRef<(() => void) | null>(null);

  /*
   * A preview in a section above the dragged block's own section changes its height and would
   * move the dragged block away from the pointer. The source grid gets the opposite shift as
   * `--vantage-drag-shift-y`, which the dragged block adds to its transform.
   */
  const canvasRef = useRef<HTMLDivElement>(null);
  const sourceOffset = useRef<{ el: HTMLElement; top: number } | null>(null);

  const endDrag = useCallback(() => {
    stopTracking.current?.();
    stopTracking.current = null;
    sourceOffset.current?.el.style.removeProperty('--vantage-drag-shift-y');
    sourceOffset.current = null;
    setInteracting(false);
    setDragSourceSectionId(null);
    setBlockDrag(null);
    setDropTarget(null);
  }, [setInteracting, setDropTarget]);

  useLayoutEffect(() => {
    const source = sourceOffset.current;
    if (!source) return;
    const shift = source.top - topIn(source.el, canvasRef.current!);
    source.el.style.setProperty('--vantage-drag-shift-y', `${shift}px`);
  }, [dropTarget]);

  useEffect(() => () => stopTracking.current?.(), []);

  const onDragStart = useCallback(
    (event: BlockDragEvent) => {
      setInteracting(true);
      const { data } = event;
      setDragSourceSectionId(data.sectionId);
      setBlockDrag({
        source: { type: 'block', sectionId: data.sectionId, itemId: data.item.id },
        height: draggedHeight(event),
      });
      const el = handles.current.get(data.sectionId)?.getElement();
      sourceOffset.current = el ? { el, top: topIn(el, canvasRef.current!) } : null;
      setDropTarget(null);
      activeBlock.current = event;
      pointer.current = event.origin;

      // Follow the real pointer, and re-target on any scroll (wheel, trackpad, auto-scroll, nested
      // scroll containers) even while the pointer rests.
      const autoScroll = edgeAutoScroll(scrollParent(canvasRef.current));
      const onPointerMove = (e: PointerEvent) => {
        pointer.current = { x: e.clientX, y: e.clientY };
        autoScroll.update(pointer.current);
      };
      const onScroll = () => setDropTarget(crossSectionTarget());
      window.addEventListener('pointermove', onPointerMove, true);
      window.addEventListener('scroll', onScroll, true);
      stopTracking.current?.();
      stopTracking.current = () => {
        autoScroll.stop();
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('scroll', onScroll, true);
        activeBlock.current = null;
        pointer.current = null;
      };
    },
    [setInteracting, setDropTarget, crossSectionTarget],
  );

  const onDragMove = useCallback(
    (event: BlockDragEvent) => {
      activeBlock.current = event;
      setDropTarget(crossSectionTarget());
    },
    [crossSectionTarget, setDropTarget],
  );

  const onDragEnd = useCallback(
    (event: BlockDragEvent) => {
      const { data } = event;
      activeBlock.current = event;
      const target = crossSectionTarget();
      const group = draggedGroup(data, latest.current.selectedItems);
      endDrag();
      if (!target) {
        handles.current.get(data.sectionId)?.dropWithin(event);
        return;
      }
      if (group) {
        const next = moveItemsToSection(layout, data.sectionId, group, target.sectionId, {
          x: target.x,
          y: target.y,
          index: target.index,
          breakpoint: activeBreakpoint,
        });
        if (next === layout) return;
        onChange(next);
        const before = new Set(
          layout.sections.find((s) => s.id === target.sectionId)?.items.map((i) => i.id),
        );
        const targetSection = next.sections.find((s) => s.id === target.sectionId)!;
        const moved = targetSection.items.filter((i) => !before.has(i.id));
        // The dragged block stays the primary (last) one, unless its id changed on a collision.
        const ordered = [
          ...moved.filter((i) => i.id !== data.item.id),
          ...moved.filter((i) => i.id === data.item.id),
        ];
        setSelectedItems(ordered.map((i) => ({ sectionId: target.sectionId, itemId: i.id })));
        announce(
          announcements.groupMovedToSection({
            count: moved.length,
            items: moved,
            section: targetSection,
          }),
        );
        return;
      }
      const next = moveItemToSection(layout, data.sectionId, data.item.id, target.sectionId, {
        x: target.x,
        y: target.y,
        index: target.index,
        breakpoint: activeBreakpoint,
        grow: true,
      });
      if (next === layout) return;
      onChange(next);
      const targetItems = next.sections.find((s) => s.id === target.sectionId)?.items;
      const moved =
        target.index !== undefined
          ? targetItems?.find((i) => i.id === data.item.id)
          : targetItems?.at(-1);
      if (moved) setSelection({ sectionId: target.sectionId, itemId: moved.id });
    },
    [
      crossSectionTarget,
      endDrag,
      layout,
      activeBreakpoint,
      onChange,
      setSelection,
      setSelectedItems,
      announce,
      announcements,
    ],
  );

  const blockDragContext = useBlockDragController({
    onDragStart,
    onDragMove,
    onDragEnd,
    onDragCancel: endDrag,
  });

  /*
   * New blocks dragged in from a palette (native HTML5 drag-and-drop). Handled on the canvas, not
   * per grid, so header bars and gaps between sections accept the drop too.
   */
  const externalPointer = useRef<ClientPoint | null>(null);

  const externalTarget = useCallback(
    (point: ClientPoint): DropTarget | null => {
      if (!externalDrag) return null;
      const sectionId = sectionAtPointer(point.y);
      const handle = sectionId ? handles.current.get(sectionId) : undefined;
      if (!sectionId || !handle) return null;
      // The ghost is centered on the pointer.
      const size = handle.blockSize(externalDrag.w, externalDrag.h);
      const left = point.x - size.width / 2;
      const top = point.y - size.height / 2;
      if (handle.byPointer) {
        return { sectionId, ...handle.cellAt(left, top, externalDrag.w, externalDrag.h) };
      }
      const cell = handle.cellAt(left, top, externalDrag.w, externalDrag.h, undefined, {
        grow: true,
      });
      return {
        sectionId,
        ...growingCell(latest.current.layout, sectionId, cell, latest.current.activeBreakpoint),
      };
    },
    [externalDrag, sectionAtPointer],
  );

  const onExternalDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const point = { x: e.clientX, y: e.clientY };
      const target = externalTarget(point);
      if (!target) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      externalPointer.current = point;
      setDropTarget(target);
    },
    [externalTarget, setDropTarget],
  );

  const onExternalDragLeave = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      // `relatedTarget` is null in Safari, so check the point: moving between children is no leave.
      const rect = e.currentTarget.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left &&
        e.clientX < rect.right &&
        e.clientY >= rect.top &&
        e.clientY < rect.bottom;
      if (inside) return;
      externalPointer.current = null;
      setDropTarget(null);
    },
    [setDropTarget],
  );

  const onExternalDropEvent = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const target = externalTarget({ x: e.clientX, y: e.clientY });
      if (!target || !onExternalDrop) return;
      // Also stops a text field under the pointer (e.g. a section name) from inserting the data.
      e.preventDefault();
      externalPointer.current = null;
      setDropTarget(null);
      onExternalDrop({
        sectionId: target.sectionId,
        x: target.x,
        y: target.y,
        index: target.index,
        breakpoint: activeBreakpoint,
        dataTransfer: e.dataTransfer,
      });
    },
    [externalTarget, onExternalDrop, setDropTarget, activeBreakpoint],
  );

  // While a palette item is dragged: re-target on scroll and auto-scroll near the edges.
  const acceptsExternal = Boolean(externalDrag && onExternalDrop);
  useEffect(() => {
    if (!acceptsExternal) return;
    const autoScroll = edgeAutoScroll(scrollParent(canvasRef.current));

    const onScroll = () => {
      if (externalPointer.current) setDropTarget(externalTarget(externalPointer.current));
    };
    // Anywhere on the page, so the edge zones work over sticky headers too.
    const onDocumentDragOver = (e: DragEvent) => autoScroll.update({ x: e.clientX, y: e.clientY });
    const stop = autoScroll.pause;
    // Leaving the window fires no further dragover; stop instead of scrolling on.
    const onDocumentDragLeave = (e: DragEvent) => {
      const outside =
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight;
      if (outside) stop();
    };

    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('dragover', onDocumentDragOver, true);
    document.addEventListener('dragleave', onDocumentDragLeave, true);
    document.addEventListener('drop', stop, true);
    document.addEventListener('dragend', stop, true);
    return () => {
      autoScroll.stop();
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('dragover', onDocumentDragOver, true);
      document.removeEventListener('dragleave', onDocumentDragLeave, true);
      document.removeEventListener('drop', stop, true);
      document.removeEventListener('dragend', stop, true);
      externalPointer.current = null;
    };
  }, [acceptsExternal, externalTarget, setDropTarget]);

  // A target left over from an aborted palette drag (no dragleave/drop fired) must not linger.
  const visibleDropTarget = externalDrag || dragSourceSectionId ? dropTarget : null;
  const externalW = externalDrag?.w;
  const externalH = externalDrag?.h;
  const dragSource = useMemo<DropSource | null>(
    () =>
      blockDrag?.source ??
      (externalW !== undefined && externalH !== undefined
        ? { type: 'new', w: externalW, h: externalH }
        : null),
    [blockDrag, externalW, externalH],
  );
  const dndValue = useMemo(
    () => ({
      registerSection,
      dropTarget: visibleDropTarget,
      setDropTarget,
      dragSourceSectionId,
      dragSource,
      dragHeight: blockDrag?.height ?? null,
    }),
    [registerSection, visibleDropTarget, setDropTarget, dragSourceSectionId, dragSource, blockDrag],
  );

  if (sections.length === 0) {
    if (renderEmptyCanvas) return <>{renderEmptyCanvas({ addSection: () => addSection() })}</>;
    return (
      <div className={builder['canvas-empty']}>
        <p>{defaultLabels.noSections}</p>
        <button type="button" onClick={() => addSection()}>
          {defaultLabels.addSection}
        </button>
      </div>
    );
  }

  return (
    <CanvasDndContext.Provider value={dndValue}>
      <BlockDragContext.Provider value={blockDragContext}>
        <div
          ref={canvasRef}
          className={builder.canvas}
          onDragOver={acceptsExternal ? onExternalDragOver : undefined}
          onDragLeave={acceptsExternal ? onExternalDragLeave : undefined}
          onDrop={acceptsExternal ? onExternalDropEvent : undefined}
        >
          {sections.map((section) =>
            section.arrangement ? (
              <ArrangementSectionView key={section.id} section={section} />
            ) : (
              <SectionView key={section.id} section={section} />
            ),
          )}
        </div>
      </BlockDragContext.Provider>
    </CanvasDndContext.Provider>
  );
}
