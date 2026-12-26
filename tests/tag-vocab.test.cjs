const test = require('node:test');
const assert = require('node:assert/strict');
const { plain } = require('./helpers/scripts.cjs');
const { loadTagVocab } = require('./helpers/environments.cjs');

test('parseText and format normalize canonical tags, bilingual aliases, casing and invalid lines', () => {
  const { vocab } = loadTagVocab();
  const parsed = vocab.parseText(
    [
      '',
      '#间隔重复 = spaced repetition, 间隔复习、#spaced-repetition',
      'Anki：anki; Anki',
      'anki = flashcard',
      'bad tag name = alias',
      '#基层治理'
    ].join('\n')
  );
  assert.deepEqual(plain(parsed.invalid), [{ line: 5, raw: 'bad tag name = alias' }]);
  assert.deepEqual(plain(parsed.entries), [
    { tag: '间隔重复', aliases: ['spaced repetition', '间隔复习', 'spaced-repetition'] },
    { tag: 'Anki', aliases: ['anki', 'flashcard'] },
    { tag: '基层治理', aliases: [] }
  ]);
  assert.equal(
    vocab.format(parsed.entries),
    '#间隔重复 = spaced repetition, 间隔复习, spaced-repetition\n#Anki = anki, flashcard\n#基层治理'
  );
});

test('safeForPrompt and formatForPrompt exclude visibility rule tags, subtags and rule aliases', () => {
  const { vocab } = loadTagVocab();
  const entries = [
    { tag: '私密', aliases: ['secret'] },
    { tag: '私密/日记', aliases: ['diary'] },
    { tag: '公开', aliases: [] },
    { tag: '间隔重复', aliases: ['spaced repetition', '公开/文章'] },
    { tag: 'Anki', aliases: [] }
  ];
  const rules = { hidetag: '私密', showtag: '#公开' };
  assert.deepEqual(plain(vocab.safeForPrompt(entries, rules)), [
    { tag: '间隔重复', aliases: ['spaced repetition'] },
    { tag: 'Anki', aliases: [] }
  ]);
  assert.equal(vocab.formatForPrompt(entries, rules), '- #间隔重复 (spaced repetition)\n- #Anki');
});

test('expandSearchTags and buildTagFilter map bilingual aliases to canonical and legacy Memos tags', () => {
  const { vocab } = loadTagVocab();
  const entries = [
    { tag: '间隔重复', aliases: ['spaced repetition', '间隔复习', 'spaced-repetition'] },
    { tag: 'Anki', aliases: ['anki'] }
  ];
  const expanded = vocab.expandSearchTags('spaced repetition', entries);
  assert.deepEqual(plain(expanded), ['间隔重复', '间隔复习', 'spaced-repetition']);
  assert.equal(
    vocab.buildTagFilter(expanded),
    '("间隔重复" in tags || "间隔复习" in tags || "spaced-repetition" in tags)'
  );
  assert.deepEqual(plain(vocab.expandSearchTags('#间隔复习', entries)), ['间隔重复', '间隔复习', 'spaced-repetition']);
  assert.deepEqual(plain(vocab.expandSearchTags('anki', entries)), ['Anki', 'anki']);
  assert.deepEqual(plain(vocab.expandSearchTags('#未登记', entries)), ['未登记']);
  assert.equal(vocab.buildTagFilter(['未登记']), '"未登记" in tags');
  assert.deepEqual(plain(vocab.expandSearchTags('  ', entries)), []);
  assert.equal(vocab.buildTagFilter([]), '');
});

test('extractProposed removes trailing <new-tags>, filters rule tags, vocab aliases and duplicates, and caps at 2', () => {
  const { vocab } = loadTagVocab();
  const entries = [{ tag: '间隔重复', aliases: ['spaced-repetition'] }];
  const rules = { hidetag: '私密', showtag: '公开' };
  const output =
    '## 笔记\n\n内容 #已有\n\n<new-tags>#私密 #私密/子标签 #公开 #spaced-repetition #已有 #费曼学习法 #主动回忆 #第三词</new-tags>\n';
  const extracted = vocab.extractProposed(output, { input: '原文', vocabulary: entries, rules });
  assert.equal(extracted.text, '## 笔记\n\n内容 #已有');
  assert.deepEqual(plain(extracted.proposedTags), ['费曼学习法', '主动回忆']);
});

test('extractProposed and stripStreamingNewTags leave literal code and input markers alone', () => {
  const { vocab } = loadTagVocab();
  const withLiteral = '说明 <new-tags>#示例</new-tags>';
  assert.deepEqual(plain(vocab.extractProposed('正文\n<new-tags>#新词</new-tags>', { input: withLiteral })), {
    text: '正文\n<new-tags>#新词</new-tags>',
    proposedTags: []
  });
  const fenced = '```html\n<new-tags>#示例</new-tags>';
  assert.equal(vocab.stripStreamingNewTags(fenced, '原文'), fenced);
  assert.deepEqual(plain(vocab.extractProposed(fenced + '\n```', { input: '原文' })), {
    text: fenced + '\n```',
    proposedTags: []
  });
  const indented = '例子：\n\n    <new-tags>#示例</new-tags>';
  assert.deepEqual(plain(vocab.extractProposed(indented, { input: '原文' })), { text: indented, proposedTags: [] });

  assert.equal(vocab.stripStreamingNewTags('正文\n<new-t', '原文'), '正文');
  assert.equal(vocab.stripStreamingNewTags('正文\n<new-tags>#费曼', '原文'), '正文');
  assert.equal(vocab.stripStreamingNewTags('正文\n<new-tags>#费曼</new-tags>\n', '原文'), '正文');
  assert.deepEqual(plain(vocab.extractProposed('正文\n<new-tags>#半截', { input: '原文', truncated: true })), {
    text: '正文',
    proposedTags: []
  });
});

test('appendTags joins a trailing tag line, starts a new paragraph otherwise, and skips existing tags', () => {
  const { vocab } = loadTagVocab();
  assert.equal(vocab.appendTags('正文\n\n#Anki', ['间隔重复', 'Anki']), '正文\n\n#Anki #间隔重复');
  assert.equal(vocab.appendTags('正文内容\n', ['间隔重复']), '正文内容\n\n#间隔重复');
  assert.equal(vocab.appendTags('    #codeTag', ['间隔重复']), '    #codeTag\n\n#间隔重复');
  assert.equal(vocab.appendTags('```txt\n#inCode', ['间隔重复']), '```txt\n#inCode\n\n#间隔重复');
  assert.equal(vocab.appendTags('已有 #间隔重复', ['间隔重复']), '已有 #间隔重复');
});

test('load, save and addTags persist normalized entries in local storage without duplicates', async () => {
  const { vocab, local } = loadTagVocab();
  assert.deepEqual(plain(await vocab.load()), []);
  await vocab.save([{ tag: '间隔重复', aliases: ['spaced repetition'] }]);
  assert.deepEqual(plain(local.memosTagVocabulary), [{ tag: '间隔重复', aliases: ['spaced repetition'] }]);
  await vocab.addTags(['#间隔重复', '#费曼学习法', 'bad tag', '费曼学习法']);
  assert.deepEqual(plain(await vocab.load()), [
    { tag: '间隔重复', aliases: ['spaced repetition'] },
    { tag: '费曼学习法', aliases: [] }
  ]);
});
