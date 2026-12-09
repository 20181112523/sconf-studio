/**
 * Lightweight line-by-line LCS diff for safe save preview.
 */
function computeLineDiff(oldText = '', newText = '') {
  const oldLines = oldText === '' ? [] : oldText.replace(/\r\n/g, '\n').split('\n');
  const newLines = newText === '' ? [] : newText.replace(/\r\n/g, '\n').split('\n');

  const n = oldLines.length;
  const m = newLines.length;

  // Guard against huge files (> 4000 lines): trim common prefix/suffix first
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const a = oldLines.slice(prefix, n - suffix);
  const b = newLines.slice(prefix, m - suffix);
  const an = a.length;
  const bm = b.length;

  const result = [];
  for (let i = 0; i < prefix; i++) {
    result.push({ type: 'equal', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  if (an * bm > 2_000_000) {
    // Fallback for huge diffs: show removed block then added block
    for (let i = 0; i < an; i++) {
      result.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: a[i] });
    }
    for (let j = 0; j < bm; j++) {
      result.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: b[j] });
    }
  } else {
    // Standard LCS DP table
    const dp = Array.from({ length: an + 1 }, () => new Uint32Array(bm + 1));
    for (let i = an - 1; i >= 0; i--) {
      for (let j = bm - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < an && j < bm) {
      if (a[i] === b[j]) {
        result.push({
          type: 'equal',
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: a[i]
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        result.push({
          type: 'del',
          oldLine: prefix + i + 1,
          newLine: null,
          text: a[i]
        });
        i++;
      } else {
        result.push({
          type: 'add',
          oldLine: null,
          newLine: prefix + j + 1,
          text: b[j]
        });
        j++;
      }
    }
    while (i < an) {
      result.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: a[i] });
      i++;
    }
    while (j < bm) {
      result.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: b[j] });
      j++;
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = n - suffix + k;
    const ni = m - suffix + k;
    result.push({ type: 'equal', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] });
  }

  let added = 0;
  let removed = 0;
  for (const r of result) {
    if (r.type === 'add') added++;
    else if (r.type === 'del') removed++;
  }

  return {
    changed: added > 0 || removed > 0,
    stats: { added, removed },
    lines: result
  };
}

module.exports = { computeLineDiff };
