/* global AIWorkflow, DraftStorage, TagVocab, Workspace, getLLMMessage, memoSaveInProgress */
/* exported AIReview */
/** AI responses remain separate from the draft until explicitly adopted. */
var AIReview = (function () {
  var currentReview = null;
  var lastTransaction = null;
  var busy = false;
  var runningTask = 'organize';
  let pendingAdoption = null;
  // The answer this editor is generating, as { input, text, task }: shown while it arrives, never stored.
  var streaming = null;
  // Whether a frame is awaited in which the text that arrived since the last one will be drawn.
  var frameAwaited = false;
  // Stops the generation this editor started; only that editor has a stop button.
  var stopGeneration = null;

  function message(key) {
    return getLLMMessage(key, key);
  }

  function escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function selectedProposedTags() {
    if (!currentReview || !Array.isArray(currentReview.proposedTags) || !Array.isArray(currentReview.selectedTags))
      return [];
    return currentReview.selectedTags.filter(function (tag) {
      return currentReview.proposedTags.includes(tag);
    });
  }

  function composedResult() {
    if (!currentReview) return '';
    var selected = selectedProposedTags();
    if (!selected.length || typeof TagVocab === 'undefined') return currentReview.result;
    return TagVocab.appendTags(currentReview.result, selected);
  }

  function renderProposedTags() {
    var proposed =
      !streaming && currentReview && Array.isArray(currentReview.proposedTags) ? currentReview.proposedTags : [];
    $('#aiProposedTags').prop('hidden', !proposed.length);
    if (!proposed.length) {
      $('#aiProposedTagList').html('');
      return;
    }
    var selected = new Set(selectedProposedTags());
    var html = proposed
      .map(function (tag) {
        var pressed = selected.has(tag) ? 'true' : 'false';
        return (
          '<button type="button" class="proposed-tag-chip" data-tag="' +
          escapeHtml(tag) +
          '" aria-pressed="' +
          pressed +
          '">' +
          escapeHtml('#' + tag) +
          '</button>'
        );
      })
      .join('');
    $('#aiProposedTagList').html(html);
  }

  function toggleProposedTag(tag) {
    if (
      streaming ||
      busy ||
      !currentReview ||
      !Array.isArray(currentReview.proposedTags) ||
      !currentReview.proposedTags.includes(tag)
    )
      return;
    var selected = selectedProposedTags();
    var index = selected.indexOf(tag);
    if (index >= 0) selected.splice(index, 1);
    else selected.push(tag);
    currentReview.selectedTags = selected;
    persist();
    renderProposedTags();
    renderWarning();
  }

  function persist() {
    chrome.storage.local.set({ memosAIReview: currentReview, memosAIUndo: lastTransaction }, function () {
      if (chrome.runtime.lastError) $.message({ message: message('draftSaveFailed') });
    });
  }

  function refreshTexts() {
    document.querySelectorAll('[data-feature-message]').forEach(function (element) {
      element.textContent = message(element.getAttribute('data-feature-message'));
    });
    $('#aiTask').attr('aria-label', message('aiTaskLabel'));
    $('#aiUndo').attr('title', message('aiUndo'));
    refreshTaskHint();
    renderWarning();
    renderVisibilityConfirmation();
  }

  function taskName(task) {
    return message('aiTask_' + AIWorkflow.normalizeTask(task));
  }

  function refreshTaskHint() {
    var selected = AIWorkflow.normalizeTask($('#aiTask').val());
    $('#aiTaskHelp').text(message('aiTaskHelp_' + selected));
    const taskLabel = message('aiRunTask').replace('{task}', taskName(selected));
    $('#ai_optimize').attr('title', taskLabel).attr('aria-label', taskLabel);
    $('#ai_optimize span').text('AI · ' + taskName(selected));
    $('#aiTaskStatus')
      .text(message('aiRunningTask').replace('{task}', taskName(runningTask)))
      .prop('hidden', !busy);
    $('#aiReviewTask').text(
      streaming
        ? message('aiRunningTask').replace('{task}', taskName(streaming.task))
        : currentReview
          ? message('aiExecutedTask').replace('{task}', taskName(currentReview.task))
          : ''
    );
  }

  function renderWarning() {
    var warnings = [];
    // Text that is still arriving is not a review yet: nothing is said about it and it cannot be adopted.
    var review = streaming ? null : currentReview;
    var empty = !review || !review.result.trim();
    const draft = $('#content').val();
    const canAdopt = !busy && !empty && typeof Workspace !== 'undefined' && Workspace.isVisibilityReady();
    const effectiveResult = review ? composedResult() : '';
    if (
      pendingAdoption &&
      (!canAdopt || draft !== pendingAdoption.transaction.before || effectiveResult !== pendingAdoption.result)
    ) {
      askForAdoption(null);
    }
    if (review && draft !== review.input) warnings.push(message('aiEditConflict'));
    if (review && review.truncated) warnings.push(message(AIWorkflow.incompleteMessage(review.truncated)));
    if (review && AIWorkflow.missingReferences({ input: review.input, result: effectiveResult }).length)
      warnings.push(message('aiMissingLinks'));
    $('#aiReviewWarning').text(warnings.join(' ')).prop('hidden', !warnings.length);
    $('#aiReviewReplace').prop('disabled', !canAdopt || draft !== review.input);
    $('#aiReviewAppend').prop('disabled', !canAdopt);
    $('#aiUndo').prop('disabled', !lastTransaction || busy);
  }

  function render() {
    var shown = streaming || currentReview;
    $('#aiReviewPanel').prop('hidden', !shown);
    if (shown) $('#aiReviewOriginal').val(shown.input);
    // Text that is still arriving is put in the box by stream() and draw(), a frame at a time. A result may
    // come before the frame its last text waited for, with a reader still selecting in the box.
    if (!streaming && currentReview) put($('#aiReviewResult')[0], currentReview.result);
    $('#aiReviewResult').prop('readOnly', !!streaming);
    $('#aiReviewDiscard').prop('disabled', !!streaming);
    renderProposedTags();
    renderWarning();
    refreshTaskHint();
  }

  /** Text as a text box holds it: every line ending is a line feed, whatever the answer was written with. */
  function held(text) {
    return text.replace(/\r\n?/g, '\n');
  }

  /**
   * A review, and the record of an adoption, as storage holds them: null for anything else. An earlier
   * version stored a result with the line endings its answer came with, and the record of adopting it with
   * them too. Both are read as a text box holds them, which is how they are stored now: an adoption can be
   * undone while the draft is what it wrote, and the draft holds that with line feeds only.
   */
  function storedReview(value) {
    if (!value || typeof value.input !== 'string' || typeof value.result !== 'string') return null;
    var restored = Object.assign({}, value, { result: held(value.result) });
    if (Array.isArray(value.proposedTags)) {
      var proposed = Array.from(
        new Set(
          value.proposedTags.filter(function (tag) {
            return typeof tag === 'string' && tag.trim();
          })
        )
      );
      if (proposed.length) {
        restored.proposedTags = proposed;
        restored.selectedTags = Array.isArray(value.selectedTags)
          ? Array.from(
              new Set(
                value.selectedTags.filter(function (tag) {
                  return proposed.includes(tag);
                })
              )
            )
          : [];
      } else {
        delete restored.proposedTags;
        delete restored.selectedTags;
      }
    }
    return restored;
  }

  function storedTransaction(value) {
    if (!value || typeof value.before !== 'string' || typeof value.after !== 'string') return null;
    return Object.assign({}, value, { after: held(value.after) });
  }

  function show(input, result, task, truncated, proposedTags) {
    currentReview = AIWorkflow.review(input, result, task, truncated, proposedTags);
    // Kept as the draft will hold it: an adoption can be undone while the draft is still what it wrote.
    currentReview.result = held(currentReview.result);
    streaming = null;
    persist();
    render();
  }

  /**
   * Shows the text of a generation still running, in place of a pending review, until show() or
   * setBusy(false). The first text opens the panel at once, read from its start. Later text can arrive
   * faster than a page lays it out, so the box takes the latest of it once a frame and nothing else changes:
   * what the reader has selected in the box stays selected.
   */
  function stream(input, text, task) {
    var opening = !streaming;
    streaming = { input: input, text: text, task: AIWorkflow.normalizeTask(task) };
    if (opening) {
      render();
      $('#aiReviewResult').val(text);
    } else if (!frameAwaited) {
      frameAwaited = true;
      requestAnimationFrame(draw);
    }
  }

  function draw() {
    frameAwaited = false;
    // The generation may have ended since this frame was asked for.
    if (!streaming) return;
    var box = $('#aiReviewResult')[0];
    // The box keeps up with the text only for a reader who is at its end.
    var follow = box.scrollHeight - box.scrollTop - box.clientHeight < 8;
    put(box, streaming.text);
    if (follow) box.scrollTop = box.scrollHeight;
  }

  /** Locates intact selected text, starting after any previously matched prefix. */
  function findSelection(had, text, from, to, preferred, prefix = { old: 0, restored: 0 }) {
    // The old text on either side of a candidate must still fit in order.
    let first = prefix.restored;
    for (let index = prefix.old; index < from; index++) {
      const found = text.indexOf(had[index], first);
      if (found < 0) return -1;
      first = found + 1;
    }
    let lastEnd = text.length;
    for (let index = had.length - 1; index >= to; index--) {
      if (lastEnd === 0) return -1;
      lastEnd = text.lastIndexOf(had[index], lastEnd - 1);
      if (lastEnd < 0) return -1;
    }

    const selected = had.slice(from, to);
    // Nearby characters distinguish repeated selections. Keep each comparison cheap for long answers.
    const contextLength = 64;
    const contextStart = Math.max(0, from - contextLength);
    const contextEnd = Math.min(had.length, to + contextLength);
    let best = -1;
    let bestScore = -1;
    for (
      let match = text.indexOf(selected, first);
      match >= 0 && match + selected.length <= lastEnd;
      match = selected ? text.indexOf(selected, match + 1) : match + 1
    ) {
      const offset = match - from;
      let left = from;
      while (left > contextStart && had[left - 1] === text[left + offset - 1]) left--;
      let right = to;
      while (right < contextEnd && had[right] === text[right + offset]) right++;
      const score = from - left + (right - to);
      if (score > bestScore || (score === bestScore && match === preferred)) {
        best = match;
        bestScore = score;
      }
    }
    return best;
  }

  function restoredSelection(had, text, from, to, start, end) {
    const match = findSelection(had, text, from, to, start);
    if (match >= 0) return [match, match + (to - from)];
    // Insertions inside a selection can separate its first and last characters. Anchor each one,
    // matching the old text between them in order so repeated words cannot reverse the selection.
    if (to - from > 1) {
      const first = findSelection(had, text, from, from + 1, start);
      if (first >= 0) {
        const last = findSelection(had, text, to - 1, to, end - 1, { old: from + 1, restored: first + 1 });
        if (last >= 0) return [first, last + 1];
      }
    }
    return [start, end];
  }

  /** Makes `text` what the box holds, with what is selected in it still selected, in the direction it was. */
  function put(box, text) {
    // The text is compared with what the box holds, and added to it, in the form the box holds it in.
    text = held(text);
    var had = box.value;
    if (text === had) return;
    var direction = box.selectionDirection;
    if (text.startsWith(had)) {
      // Assigning the value would drop the selection, so more text is added after what is there.
      box.setRangeText(text.slice(had.length), had.length, had.length, 'preserve');
      // That keeps what is selected and forgets which end of it moves: a selection made backwards, as with
      // Shift and the left arrow key, would shrink from its far end at the next key instead of growing.
      if (direction === 'backward') box.setSelectionRange(box.selectionStart, box.selectionEnd, direction);
    } else {
      // The text changed somewhere before its end, as when the finished answer brings a part that was lost
      // on the way. What is the same before and after the change stays selected: a selection behind the
      // change moves with its text, and one that reached into it ends where the change does.
      var most = Math.min(had.length, text.length);
      var head = 0;
      while (head < most && had[head] === text[head]) head++;
      var tail = 0;
      while (tail < most - head && had[had.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
      var moved = text.length - had.length;
      var from = box.selectionStart;
      var to = box.selectionEnd;
      var start = from < head ? from : from >= had.length - tail ? from + moved : head;
      // A caret selects nothing, and stays a caret. Its two ends are one place: taken apart, as those of a
      // selection are, a caret inside the change would come to span all of it.
      var end = to === from ? start : to <= head ? to : to >= had.length - tail ? to + moved : text.length - tail;
      // Filling several gaps can leave the original selection or caret between the changes.
      if (moved > 0) [start, end] = restoredSelection(had, text, from, to, start, end);
      box.value = text;
      box.setSelectionRange(start, end, direction);
    }
  }

  function renderVisibilityConfirmation() {
    $('#aiVisibilityConfirmation').prop('hidden', !pendingAdoption);
    if (!pendingAdoption) return;
    const { from, to } = pendingAdoption.visibility;
    $('#aiVisibilityChange').text(
      message('aiVisibilityChange').replace('{before}', message(from)).replace('{after}', message(to))
    );
  }

  function askForAdoption(confirmation) {
    pendingAdoption = confirmation;
    renderVisibilityConfirmation();
    if (confirmation) $('#aiVisibilityChange')[0].focus();
  }

  function adopt(mode, approval) {
    if (
      !currentReview ||
      !currentReview.result.trim() ||
      busy ||
      !Workspace.isVisibilityReady() ||
      (typeof memoSaveInProgress !== 'undefined' && memoSaveInProgress)
    )
      return;
    try {
      const selected = selectedProposedTags();
      const resultText = composedResult();
      const transaction = AIWorkflow.apply(
        Object.assign({}, currentReview, { result: resultText }),
        $('#content').val(),
        mode
      );
      const visibility = Workspace.widerVisibility(transaction.before, transaction.after);
      const approved =
        approval &&
        visibility &&
        transaction.before === approval.transaction.before &&
        transaction.after === approval.transaction.after &&
        Object.keys(visibility).every(key => visibility[key] === approval.visibility[key]);
      if (!approved && (visibility || approval)) {
        askForAdoption(visibility ? { mode, transaction, visibility, result: resultText } : null);
        return;
      }
      askForAdoption(null);
      lastTransaction = transaction;
      $('#content').val(lastTransaction.after).trigger('input');
      if (selected.length && typeof TagVocab !== 'undefined') {
        TagVocab.addTags(selected).catch(function () {
          $.message({ message: message('draftSaveFailed') });
        });
      }
      currentReview = null;
      persist();
      render();
      $.message({
        message: selected.length
          ? message('aiResultAppliedWithTags').replace(
              '{tags}',
              selected
                .map(function (tag) {
                  return '#' + tag;
                })
                .join(' ')
            )
          : message('aiResultApplied')
      });
    } catch (_) {
      askForAdoption(null);
      $.message({ message: message('aiEditConflict') });
    }
  }

  function undo() {
    if (busy || (typeof memoSaveInProgress !== 'undefined' && memoSaveInProgress)) return;
    try {
      $('#content')
        .val(AIWorkflow.undo(lastTransaction, $('#content').val()))
        .trigger('input');
      lastTransaction = null;
      persist();
      render();
    } catch (_) {
      $.message({ message: message('aiUndoConflict') });
    }
  }

  function onMemoSaved(content) {
    if (currentReview && currentReview.input === content) currentReview = null;
    if (lastTransaction && lastTransaction.after === content) lastTransaction = null;
    persist();
    render();
  }

  const jobKey = 'memosAIJob';
  const jobLock = 'memos-ai-generation';

  /**
   * `stop`, given by the editor that starts a generation, is what its stop button calls. An editor also
   * hears of its own job through storage, without one: that leaves the button as it is.
   */
  function setBusy(value, task, stop) {
    busy = value;
    if (task) runningTask = AIWorkflow.normalizeTask(task);
    if (typeof stop === 'function') stopGeneration = stop;
    if (!busy) {
      stopGeneration = null;
      streaming = null;
    }
    $('#aiStop').prop('hidden', !stopGeneration);
    $('#ai_optimize, #ai_quick_toggle').prop('disabled', busy);
    render();
  }

  // A closed editor releases its Web Lock even if its request never finished.
  async function observeJob(job) {
    if (!job || typeof navigator === 'undefined' || !navigator.locks) return;
    setBusy(true, job.task);
    await navigator.locks.request(jobLock, async () => {
      const data = await DraftStorage.get('local', { [jobKey]: null });
      if (data[jobKey]?.id === job.id) {
        await DraftStorage.put('local', { [jobKey]: null });
        $.message({ message: message('aiInterrupted') });
      }
      setBusy(false);
    });
  }

  function withJob(task, work) {
    if (typeof navigator === 'undefined' || !navigator.locks) return work();
    return navigator.locks.request(jobLock, { ifAvailable: true }, async lock => {
      if (!lock) {
        $.message({ message: message('aiOptimizing') });
        return;
      }
      const job = { id: crypto.randomUUID(), task };
      await DraftStorage.put('local', { [jobKey]: job });
      try {
        return await work();
      } finally {
        await DraftStorage.put('local', { [jobKey]: null });
      }
    });
  }

  function init() {
    chrome.storage.local.get(
      { memosAIReview: null, memosAIUndo: null, memosAITask: 'organize', memosAIJob: null },
      function (data) {
        var review = storedReview(data.memosAIReview);
        if (review) currentReview = review;
        var transaction = storedTransaction(data.memosAIUndo);
        if (transaction) lastTransaction = transaction;
        $('#aiTask').val(AIWorkflow.normalizeTask(data.memosAITask));
        render();
        refreshTexts();
        observeJob(data.memosAIJob);
      }
    );
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.memosAIJob?.newValue) observeJob(changes.memosAIJob.newValue);
      if (changes.memosAIReview) currentReview = storedReview(changes.memosAIReview.newValue);
      if (changes.memosAIUndo) lastTransaction = storedTransaction(changes.memosAIUndo.newValue);
      if (changes.memosAITask) $('#aiTask').val(AIWorkflow.normalizeTask(changes.memosAITask.newValue));
      if (changes.memosAIReview || changes.memosAIUndo || changes.memosAITask) render();
    });
    $('#aiTask').on('change', function () {
      chrome.storage.local.set({ memosAITask: AIWorkflow.normalizeTask(this.value) });
      refreshTaskHint();
    });
    $('#aiReviewReplace').click(function () {
      adopt('replace');
    });
    $('#aiReviewAppend').click(function () {
      adopt('append');
    });
    $('#aiConfirmAdoption').click(function () {
      if (pendingAdoption) adopt(pendingAdoption.mode, pendingAdoption);
    });
    $('#aiCancelAdoption').click(function () {
      askForAdoption(null);
    });
    $('#aiProposedTagList').on('click', '.proposed-tag-chip', function () {
      toggleProposedTag($(this).attr('data-tag'));
    });
    $('#aiReviewDiscard').click(function () {
      if (streaming) return;
      currentReview = null;
      persist();
      render();
    });
    $('#aiReviewResult').on('input', function () {
      if (!currentReview || streaming) return;
      currentReview.result = this.value;
      persist();
      renderWarning();
    });
    $('#content').on('input', renderWarning);
    $('#aiUndo').click(undo);
    $('#aiStop').click(function () {
      var stop = stopGeneration;
      if (!stop) return;
      stopGeneration = null;
      $('#aiStop').prop('hidden', true);
      stop();
    });
  }

  return {
    init: init,
    show: show,
    stream: stream,
    toggleProposedTag: toggleProposedTag,
    refresh: renderWarning,
    refreshTaskHint: refreshTaskHint,
    refreshTexts: refreshTexts,
    onMemoSaved: onMemoSaved,
    isBusy: function () {
      return busy;
    },
    setBusy,
    withJob
  };
})();
