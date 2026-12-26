/* global DraftStorage, MemoTags */
/* exported TagVocab */
/**
 * Personal bilingual tag vocabulary: canonical Memos tags, search aliases,
 * AI prompt vocabulary formatting, and out-of-body proposed new-tag parsing.
 */
var TagVocab = (function () {
  var STORAGE_KEY = 'memosTagVocabulary';
  var MAX_ENTRIES = 200;
  var MAX_ALIASES = 20;
  var MAX_ALIAS_LENGTH = 64;
  var MAX_PROPOSED = 2;
  var PROMPT_MAX_ENTRIES = 120;
  var PROMPT_MAX_CHARS = 3600;

  function cleanTag(value) {
    return String(value || '')
      .trim()
      .replace(/^#/, '');
  }

  function cleanAlias(value) {
    return String(value || '')
      .trim()
      .replace(/^#/, '')
      .replace(/\s+/g, ' ');
  }

  function addAlias(list, tag, raw) {
    if (list.length >= MAX_ALIASES) return;
    var alias = cleanAlias(raw);
    if (!alias || alias.length > MAX_ALIAS_LENGTH || alias === tag) return;
    var validTag = MemoTags.isValidTag(alias);
    var lower = alias.toLocaleLowerCase();
    // Preserve distinct casing for valid Memos tags (e.g. #anki vs #Anki), while deduplicating phrases case-insensitively.
    var exists = list.some(function (item) {
      return validTag && MemoTags.isValidTag(item) ? item === alias : item.toLocaleLowerCase() === lower;
    });
    if (!exists) list.push(alias);
  }

  function normalize(rawEntries) {
    var list = Array.isArray(rawEntries) ? rawEntries : [];
    var byKey = new Map();
    var result = [];
    for (var i = 0; i < list.length; i++) {
      var raw = list[i];
      var rawTag = typeof raw === 'string' ? raw : raw && raw.tag;
      var tag = cleanTag(rawTag);
      if (!MemoTags.isValidTag(tag)) continue;
      var key = tag.toLocaleLowerCase();
      var entry = byKey.get(key);
      if (!entry) {
        if (result.length >= MAX_ENTRIES) continue;
        entry = { tag: tag, aliases: [] };
        byKey.set(key, entry);
        result.push(entry);
      }
      var aliases = raw && Array.isArray(raw.aliases) ? raw.aliases : [];
      for (var j = 0; j < aliases.length; j++) addAlias(entry.aliases, entry.tag, aliases[j]);
    }
    return result;
  }

  function parseText(text) {
    var lines = String(text || '').split(/\r?\n/);
    var parsed = [];
    var invalid = [];
    for (var i = 0; i < lines.length; i++) {
      var trimmed = lines[i].trim();
      if (!trimmed) continue;
      var separator = trimmed.search(/[=＝:：]/);
      var head = separator >= 0 ? trimmed.slice(0, separator) : trimmed;
      var tail = separator >= 0 ? trimmed.slice(separator + 1) : '';
      var tag = cleanTag(head);
      if (!MemoTags.isValidTag(tag)) {
        invalid.push({ line: i + 1, raw: trimmed });
        continue;
      }
      var aliases = tail
        ? tail
            .split(/[,，、;；]+/)
            .map(cleanAlias)
            .filter(Boolean)
        : [];
      parsed.push({ tag: tag, aliases: aliases });
    }
    return { entries: normalize(parsed), invalid: invalid };
  }

  function format(entries) {
    return normalize(entries)
      .map(function (entry) {
        return '#' + entry.tag + (entry.aliases.length ? ' = ' + entry.aliases.join(', ') : '');
      })
      .join('\n');
  }

  function safeForPrompt(entries, rules) {
    return normalize(entries)
      .filter(function (entry) {
        return !MemoTags.matchesRule(entry.tag, rules);
      })
      .map(function (entry) {
        return {
          tag: entry.tag,
          aliases: entry.aliases.filter(function (alias) {
            return !MemoTags.matchesRule(alias, rules);
          })
        };
      });
  }

  function formatForPrompt(entries, rules) {
    var safe = safeForPrompt(entries, rules);
    if (!safe.length) return '';
    var lines = [];
    var chars = 0;
    for (var i = 0; i < safe.length && lines.length < PROMPT_MAX_ENTRIES; i++) {
      var entry = safe[i];
      var line = '- #' + entry.tag + (entry.aliases.length ? ' (' + entry.aliases.join(', ') + ')' : '');
      if (lines.length && chars + line.length + 1 > PROMPT_MAX_CHARS) break;
      lines.push(line);
      chars += line.length + 1;
    }
    return lines.join('\n');
  }

  function resolveCanonical(raw, entries) {
    var term = cleanAlias(raw);
    if (!term) return '';
    var list = normalize(entries);
    for (var i = 0; i < list.length; i++) {
      if (list[i].tag === term) return list[i].tag;
    }
    var lower = term.toLocaleLowerCase();
    for (var j = 0; j < list.length; j++) {
      if (list[j].tag.toLocaleLowerCase() === lower) return list[j].tag;
    }
    for (var k = 0; k < list.length; k++) {
      if (
        list[k].aliases.some(function (alias) {
          return alias.toLocaleLowerCase() === lower;
        })
      )
        return list[k].tag;
    }
    return '';
  }

  function expandSearchTags(raw, entries) {
    var term = cleanAlias(raw);
    if (!term) return [];
    var lower = term.toLocaleLowerCase();
    var list = normalize(entries);
    var matched = list.filter(function (entry) {
      return (
        entry.tag.toLocaleLowerCase() === lower ||
        entry.aliases.some(function (alias) {
          return alias.toLocaleLowerCase() === lower;
        })
      );
    });
    if (!matched.length) return [term];
    var expanded = [];
    for (var i = 0; i < matched.length; i++) {
      if (!expanded.includes(matched[i].tag)) expanded.push(matched[i].tag);
      for (var j = 0; j < matched[i].aliases.length; j++) {
        var alias = matched[i].aliases[j];
        if (MemoTags.isValidTag(alias) && !expanded.includes(alias)) expanded.push(alias);
      }
    }
    return expanded;
  }

  function buildTagFilter(tags) {
    var list = Array.isArray(tags) ? tags.filter(Boolean) : [];
    if (!list.length) return '';
    if (list.length === 1) return JSON.stringify(list[0]) + ' in tags';
    return (
      '(' +
      list
        .map(function (tag) {
          return JSON.stringify(tag) + ' in tags';
        })
        .join(' || ') +
      ')'
    );
  }

  function endsInsideFence(text) {
    var fence = null;
    var lines = String(text || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var marker = lines[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      } else if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
        fence = marker[1];
      }
    }
    return !!fence;
  }

  // Matches a trailing unindented <new-tags>...</new-tags> block.
  var trailingComplete = /(?:^|\r\n?|\n) {0,3}<new-tags>((?:(?!<\/?new-tags>)[\s\S])*?)<\/new-tags>[ \t\r\n]*$/;
  // Matches a trailing unindented <new-tags>... (closed or still arriving) or partial opening prefix like "<new-t".
  var trailingStreaming =
    /(?:^|\r\n?|\n) {0,3}<(?:new-tags>(?:(?!<\/new-tags>)[\s\S])*(?:<\/new-tags>[ \t\r\n]*)?$|n(?:e(?:w(?:-(?:t(?:a(?:g(?:s)?)?)?)?)?)?)?[ \t]*$|$)/;

  function trimTrailingGap(text) {
    return text.replace(/[ \t\r\n]+$/, '');
  }

  function stripStreamingNewTags(text, input) {
    var value = String(text || '');
    if (String(input || '').includes('<new-tags>')) return value;
    var match = trailingStreaming.exec(value);
    if (!match) return value;
    var prefix = value.slice(0, match.index);
    if (endsInsideFence(prefix)) return value;
    return trimTrailingGap(prefix);
  }

  function extractProposed(text, options) {
    var value = String(text || '');
    var opts = options || {};
    var input = String(opts.input || '');
    if (input.includes('<new-tags>')) return { text: value, proposedTags: [] };

    var match = trailingComplete.exec(value);
    if (!match) {
      if (opts.truncated) return { text: stripStreamingNewTags(value, input), proposedTags: [] };
      return { text: value, proposedTags: [] };
    }
    var prefix = value.slice(0, match.index);
    if (endsInsideFence(prefix)) return { text: value, proposedTags: [] };

    var body = trimTrailingGap(prefix);
    var vocab = normalize(opts.vocabulary);
    var rules = opts.rules || {};
    var bodyTags = new Set(
      MemoTags.rawTags(body, false)
        .concat(MemoTags.extract(body, false))
        .map(function (tag) {
          return tag.toLocaleLowerCase();
        })
    );
    var seen = new Set();
    var proposed = [];
    var tokens = match[1].split(/[\s,，、;；]+/);
    for (var i = 0; i < tokens.length && proposed.length < MAX_PROPOSED; i++) {
      var tag = cleanTag(tokens[i]);
      if (!MemoTags.isValidTag(tag)) continue;
      if (MemoTags.matchesRule(tag, rules)) continue;
      if (resolveCanonical(tag, vocab)) continue;
      var lower = tag.toLocaleLowerCase();
      if (bodyTags.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      proposed.push(tag);
    }
    return { text: body, proposedTags: proposed };
  }

  function isTagOnlyLine(line) {
    var tokens = line.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    return tokens.every(function (token) {
      return token.startsWith('#') && MemoTags.isValidTag(token);
    });
  }

  function appendTags(text, tags) {
    var value = String(text || '');
    var existing = new Set(MemoTags.rawTags(value, false));
    var toAdd = [];
    var seen = new Set();
    var list = Array.isArray(tags) ? tags : [];
    for (var i = 0; i < list.length; i++) {
      var tag = cleanTag(list[i]);
      if (!MemoTags.isValidTag(tag) || existing.has(tag) || seen.has(tag)) continue;
      seen.add(tag);
      toAdd.push(tag);
    }
    if (!toAdd.length) return value;
    var addition = toAdd
      .map(function (tag) {
        return '#' + tag;
      })
      .join(' ');
    var base = value.replace(/\s+$/, '');
    if (!base) return addition;
    var lines = base.split(/\r?\n/);
    var last = lines[lines.length - 1];
    if (!endsInsideFence(base) && !/^(?: {4}|\t)/.test(last) && isTagOnlyLine(last)) return base + ' ' + addition;
    return base + '\n\n' + addition;
  }

  async function load() {
    var data = await DraftStorage.get('local', { [STORAGE_KEY]: [] });
    return normalize(data[STORAGE_KEY]);
  }

  function save(entries) {
    var cleaned = normalize(entries);
    return DraftStorage.locked('memos-tag-vocab', async function () {
      await DraftStorage.put('local', { [STORAGE_KEY]: cleaned });
      return cleaned;
    });
  }

  function addTags(tags) {
    var candidates = Array.isArray(tags) ? tags : [];
    return DraftStorage.locked('memos-tag-vocab', async function () {
      var data = await DraftStorage.get('local', { [STORAGE_KEY]: [] });
      var existing = normalize(data[STORAGE_KEY]);
      var additions = candidates
        .map(cleanTag)
        .filter(function (tag) {
          return MemoTags.isValidTag(tag);
        })
        .map(function (tag) {
          return { tag: tag, aliases: [] };
        });
      var merged = normalize(existing.concat(additions));
      await DraftStorage.put('local', { [STORAGE_KEY]: merged });
      return merged;
    });
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    normalize: normalize,
    parseText: parseText,
    format: format,
    safeForPrompt: safeForPrompt,
    formatForPrompt: formatForPrompt,
    resolveCanonical: resolveCanonical,
    expandSearchTags: expandSearchTags,
    buildTagFilter: buildTagFilter,
    stripStreamingNewTags: stripStreamingNewTags,
    extractProposed: extractProposed,
    appendTags: appendTags,
    load: load,
    save: save,
    addTags: addTags
  };
})();
