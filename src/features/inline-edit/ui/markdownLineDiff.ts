export interface DiffOp { type: 'equal' | 'insert' | 'delete'; text: string; }

function splitLinesPreservingEndings(text: string): string[] {
  if (!text) return [];
  return text.match(/[^\n]*(?:\n|$)/g)?.filter(line => line.length > 0) ?? [];
}

/** A run of consecutive lines with one diff type; `equal` runs consume lines from both sides. */
export interface LineRun { type: DiffOp['type']; count: number; }

/** Line diff that keeps line endings, so each side stays renderable Markdown. */
export function computeMarkdownDiff(oldText: string, newText: string): DiffOp[] {
  const oldLines = splitLinesPreservingEndings(oldText);
  const newLines = splitLinesPreservingEndings(newText);
  const operations: DiffOp[] = [];
  let oldIndex = 0, newIndex = 0;
  for (const { type, count } of alignLines(oldLines, newLines)) {
    const source = type === 'insert' ? newLines : oldLines;
    const from = type === 'insert' ? newIndex : oldIndex;
    operations.push({ type, text: source.slice(from, from + count).join('') });
    if (type !== 'insert') oldIndex += count;
    if (type !== 'delete') newIndex += count;
  }
  return operations;
}

/** Align lines in document order, bounding the work for large replacements. */
export function alignLines(allOldLines: readonly string[], allNewLines: readonly string[]): LineRun[] {
  // The unchanged note can dwarf a small edit. Only the changed middle needs
  // alignment. Keep the lines around it as equal runs.
  let oldEnd = allOldLines.length, newEnd = allNewLines.length;
  while (oldEnd > 0 && newEnd > 0 && allOldLines[oldEnd - 1] === allNewLines[newEnd - 1]) {
    oldEnd--; newEnd--;
  }
  let prefixLength = 0;
  while (prefixLength < oldEnd && prefixLength < newEnd
    && allOldLines[prefixLength] === allNewLines[prefixLength]) prefixLength++;
  const oldLines = allOldLines.slice(prefixLength, oldEnd);
  const newLines = allNewLines.slice(prefixLength, newEnd);
  const m = oldLines.length, n = newLines.length;
  const reversed: LineRun[] = [];
  const push = (type: DiffOp['type'], count = 1) => {
    if (count === 0) return;
    const last = reversed[reversed.length - 1];
    if (last?.type === type) last.count += count;
    else reversed.push({ type, count });
  };
  push('equal', allOldLines.length - oldEnd);
  // Keep the existing repeated-line tie ordering for small edits.
  if (!m || !n || m * n > 1_000_000) {
    let oldCursor = m;
    let newCursor = n;
    if (m && n) {
      for (const [oldIndex, newIndex] of largeMatches(oldLines, newLines)) {
        push('insert', newCursor - newIndex - 1);
        push('delete', oldCursor - oldIndex - 1);
        push('equal');
        oldCursor = oldIndex;
        newCursor = newIndex;
      }
    }
    push('insert', newCursor);
    push('delete', oldCursor);
    push('equal', prefixLength);
    return reversed.reverse();
  }

  // Scores need only the preceding row. For traceback, equality is recoverable
  // from the original lines; one bit per cell records choosing insert over delete.
  const insertSteps = new Uint8Array(Math.ceil(m * n / 8));
  let previous = new Uint32Array(n + 1);
  let current = new Uint32Array(n + 1);

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        current[j] = previous[j - 1] + 1;
      } else if (current[j - 1] >= previous[j]) {
        current[j] = current[j - 1];
        const cell = (i - 1) * n + j - 1;
        insertSteps[Math.floor(cell / 8)] |= 1 << (cell % 8);
      } else {
        current[j] = previous[j];
      }
    }
    [previous, current] = [current, previous];
  }

  let i = m, j = n;
  while (i > 0 || j > 0) {
    const cell = (i - 1) * n + j - 1;
    if (i > 0 && j > 0 && oldLines[i-1] === newLines[j-1]) {
      push('equal');
      i--; j--;
    } else if (j > 0 && (i === 0 || (insertSteps[Math.floor(cell / 8)] & (1 << (cell % 8))) !== 0)) {
      push('insert');
      j--;
    } else {
      push('delete');
      i--;
    }
  }
  push('equal', prefixLength);
  return reversed.reverse();
}

// Limit the traceback to roughly 16 MiB even when the selection is mostly reordered.
const MAX_EDITS = 2_000;

/** Myers alignment for large selections. Only lines present on both sides can be anchors. */
function largeMatches(oldLines: readonly string[], newLines: readonly string[]): Array<[number, number]> {
  const ids = new Map<string, number>();
  for (const line of oldLines) {
    if (!ids.has(line)) ids.set(line, ids.size);
  }
  const shared = new Uint8Array(ids.size);
  const right: number[] = [];
  const rightPositions: number[] = [];
  newLines.forEach((line, index) => {
    const id = ids.get(line);
    if (id === undefined) return;
    shared[id] = 1;
    right.push(id);
    rightPositions.push(index);
  });
  if (!right.length) return [];
  const left: number[] = [];
  const leftPositions: number[] = [];
  oldLines.forEach((line, index) => {
    const id = ids.get(line)!;
    if (!shared[id]) return;
    left.push(id);
    leftPositions.push(index);
  });

  const limit = Math.min(MAX_EDITS, left.length + right.length);
  if (Math.abs(left.length - right.length) > limit) return [];
  // Each depth stores the furthest old-line position on diagonal x - y.
  const trace: Int32Array[] = [];
  for (let depth = 0; depth <= limit; depth++) {
    const frontier = new Int32Array(2 * depth + 1);
    for (let k = -depth; k <= depth; k += 2) {
      let x = 0;
      if (depth > 0) {
        const previous = trace[depth - 1];
        const from = previousDiagonal(previous, depth, k);
        x = previous[from + depth - 1] + (from < k ? 1 : 0);
      }
      let y = x - k;
      while (x < left.length && y < right.length && left[x] === right[y]) {
        x++;
        y++;
      }
      frontier[k + depth] = x;
      if (x >= left.length && y >= right.length) {
        return traceMatches(trace, leftPositions, rightPositions);
      }
    }
    trace.push(frontier);
  }
  // Keep the common edges and show the entire middle as a replacement.
  return [];
}

function previousDiagonal(previous: Int32Array, depth: number, k: number): number {
  const offset = depth - 1;
  return k === -depth || (k !== depth && previous[offset + k - 1] < previous[offset + k + 1])
    ? k + 1 : k - 1;
}

function traceMatches(
  trace: Int32Array[], left: number[], right: number[],
): Array<[number, number]> {
  const matches: Array<[number, number]> = [];
  let x = left.length;
  let y = right.length;
  for (let depth = trace.length; depth > 0; depth--) {
    const previous = trace[depth - 1];
    const k = previousDiagonal(previous, depth, x - y);
    const previousX = previous[k + depth - 1];
    const previousY = previousX - k;
    while (x > previousX && y > previousY) matches.push([left[--x], right[--y]]);
    x = previousX;
    y = previousY;
  }
  while (x > 0) matches.push([left[--x], right[--y]]);
  return matches;
}

export function buildMarkdownDiffDocuments(diffOps: DiffOp[]): Array<{ type: DiffOp['type']; markdown: string }> {
  const oldMarkdown = diffOps
    .filter(op => op.type !== 'insert')
    .map(op => op.text)
    .join('');
  const newMarkdown = diffOps
    .filter(op => op.type !== 'delete')
    .map(op => op.text)
    .join('');
  const hasDeletion = diffOps.some(op => op.type === 'delete');
  const hasInsertion = diffOps.some(op => op.type === 'insert');

  const documents: Array<{ type: DiffOp['type']; markdown: string }> = [];

  if (hasDeletion && oldMarkdown) {
    documents.push({ type: 'delete', markdown: oldMarkdown });
  }

  if (hasInsertion && newMarkdown) {
    documents.push({ type: 'insert', markdown: newMarkdown });
  }

  if (documents.length === 0 && newMarkdown) {
    documents.push({ type: 'equal', markdown: newMarkdown });
  }

  return documents;
}

export function diffOpsEqual(left: DiffOp[], right: DiffOp[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((op, index) => {
    const other = right[index];
    return op.type === other.type && op.text === other.text;
  });
}
