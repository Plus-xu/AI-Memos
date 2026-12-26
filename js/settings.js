/* global DraftStorage, MemoTags, MemosAPI, ModelCatalog, TagVocab, cacheCurrentProviderForm, extractLLMErrorMessage, getCurrentFormConfig, persistLLMState, rebuildModelChoices, uiMessage */
document.addEventListener('DOMContentLoaded', () => {
  const el = id => document.getElementById(id);
  let savedUrl = '',
    savedToken = '',
    savedUserName = '',
    lastSavedVocab = '',
    refreshId = 0;
  DraftStorage.get('sync', {
    apiUrl: '',
    apiTokens: '',
    memosVersion: '',
    hidetag: '',
    showtag: '',
    userName: ''
  }).then(info => {
    savedUrl = info.apiUrl;
    savedToken = info.apiTokens;
    savedUserName = info.userName;
    el('apiUrl').value = savedUrl;
    if (savedToken) el('apiTokens').placeholder = uiMessage('modelSavedKey');
    el('hideInput').value = info.hidetag;
    el('showInput').value = info.showtag;
    el('connectionStatus').textContent = [info.userName, info.memosVersion && 'Memos ' + info.memosVersion]
      .filter(Boolean)
      .join(' · ');
  });
  TagVocab.load()
    .then(entries => {
      lastSavedVocab = TagVocab.format(entries);
      el('tagVocabInput').value = lastSavedVocab;
    })
    .catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[TagVocab.STORAGE_KEY]) {
      const updated = TagVocab.format(changes[TagVocab.STORAGE_KEY].newValue);
      if (el('tagVocabInput').value === lastSavedVocab) el('tagVocabInput').value = updated;
      lastSavedVocab = updated;
    }
  });
  el('connectionForm').onsubmit = async event => {
    event.preventDefault();
    const apiUrl = MemosAPI.normalizeBaseUrl(el('apiUrl').value);
    const apiTokens =
      el('apiTokens').value.trim() || (apiUrl === MemosAPI.normalizeBaseUrl(savedUrl) ? savedToken : '');
    const status = el('connectionStatus');
    if (!apiTokens) {
      status.textContent = uiMessage('placeApiTokens');
      el('apiTokens').focus();
      return;
    }
    el('saveKey').disabled = true;
    status.textContent = uiMessage('working');
    try {
      const user = await MemosAPI.currentUser(apiUrl, apiTokens);
      const profile = await MemosAPI.getInstanceProfile({ apiUrl, apiTokens }).catch(() => ({ version: '' }));
      await DraftStorage.put('sync', {
        apiUrl,
        apiTokens,
        userName: user.userName,
        userid: user.userId,
        memosVersion: profile.version
      });
      savedUrl = apiUrl;
      savedToken = apiTokens;
      savedUserName = user.userName;
      el('apiTokens').value = '';
      el('apiTokens').placeholder = uiMessage('modelSavedKey');
      status.textContent = [uiMessage('settingsSaved'), user.userName, profile.version && 'Memos ' + profile.version]
        .filter(Boolean)
        .join(' · ');
    } catch (error) {
      status.textContent = uiMessage(
        error.status === 401 ? 'invalidToken' : error.code === 'invalid_url' ? 'invalidUrl' : 'apiFailed'
      );
    } finally {
      el('saveKey').disabled = false;
    }
  };
  el('saveAI').onclick = () => {
    cacheCurrentProviderForm();
    persistLLMState(error => {
      el('aiSettingsStatus').textContent = uiMessage(
        !error ? 'settingsSaved' : error.message === 'aiMaxTokensInvalid' ? 'aiMaxTokensInvalid' : 'settingsSaveFailed'
      );
    });
  };
  el('saveTag').onclick = async () => {
    try {
      el('hideInput').value = MemoTags.normalize(el('hideInput').value);
      el('showInput').value = MemoTags.normalize(el('showInput').value);
      await DraftStorage.put('sync', { hidetag: el('hideInput').value, showtag: el('showInput').value });
      $.message({ message: uiMessage('settingsSaved') });
    } catch (_) {
      $.message({ message: uiMessage('settingsSaveFailed') });
    }
  };
  el('saveTagVocab').onclick = async () => {
    const status = el('tagVocabStatus');
    const parsed = TagVocab.parseText(el('tagVocabInput').value);
    if (parsed.invalid.length) {
      status.textContent = uiMessage('tagVocabInvalid')
        .replace('{line}', String(parsed.invalid[0].line))
        .replace('{value}', () => parsed.invalid[0].raw.slice(0, 60));
      return;
    }
    try {
      const saved = await TagVocab.save(parsed.entries);
      const formatted = TagVocab.format(saved);
      el('tagVocabInput').value = formatted;
      lastSavedVocab = formatted;
      const rules = { hidetag: el('hideInput').value, showtag: el('showInput').value };
      const skipped = saved.some(entry => MemoTags.matchesRule(entry.tag, rules));
      status.textContent = uiMessage(skipped ? 'tagVocabSavedRuleNote' : 'settingsSaved');
    } catch (_) {
      status.textContent = uiMessage('settingsSaveFailed');
    }
  };
  el('importAccountTags').onclick = async () => {
    const status = el('tagVocabStatus');
    const button = el('importAccountTags');
    const apiUrl = MemosAPI.normalizeBaseUrl(savedUrl);
    if (!apiUrl || !savedToken) {
      status.textContent = uiMessage('connectMemos');
      return;
    }
    const parsed = TagVocab.parseText(el('tagVocabInput').value);
    if (parsed.invalid.length) {
      status.textContent = uiMessage('tagVocabInvalid')
        .replace('{line}', String(parsed.invalid[0].line))
        .replace('{value}', () => parsed.invalid[0].raw.slice(0, 60));
      return;
    }
    button.disabled = true;
    status.textContent = uiMessage('working');
    try {
      const info = { apiUrl, apiTokens: savedToken, userName: savedUserName };
      let accountTags = await MemosAPI.userTags(info);
      if (!accountTags) {
        const memos = (await MemosAPI.listMemos(info)).filter(
          memo => memo.state !== 'ARCHIVED' && memo.rowStatus !== 'ARCHIVED'
        );
        accountTags = Array.from(new Set(memos.flatMap(memo => (Array.isArray(memo.tags) ? memo.tags : [])))).sort();
      }
      const rules = { hidetag: el('hideInput').value, showtag: el('showInput').value };
      const existing = new Set(parsed.entries.map(entry => entry.tag.toLocaleLowerCase()));
      const additions = [];
      for (const tag of accountTags) {
        if (!MemoTags.isValidTag(tag) || MemoTags.matchesRule(tag, rules)) continue;
        const lower = tag.toLocaleLowerCase();
        if (existing.has(lower)) continue;
        existing.add(lower);
        additions.push({ tag, aliases: [] });
      }
      if (!additions.length) {
        status.textContent = uiMessage('tagVocabImportNone');
        return;
      }
      el('tagVocabInput').value = TagVocab.format(parsed.entries.concat(additions));
      status.textContent = uiMessage('tagVocabImported').replace('{n}', String(additions.length));
    } catch (error) {
      status.textContent = uiMessage(error.status === 401 ? 'invalidToken' : 'getTabFailed');
    } finally {
      button.disabled = false;
    }
  };
  el('refreshModels').onclick = async () => {
    const attempt = ++refreshId,
      provider = el('llmProvider').value;
    const status = el('modelStatus'),
      button = el('refreshModels');
    button.disabled = true;
    status.textContent = uiMessage('working');
    try {
      const count = await ModelCatalog.refresh(provider, getCurrentFormConfig(provider));
      if (attempt !== refreshId) return;
      rebuildModelChoices(provider);
      status.textContent = uiMessage('modelCount').replace('{n}', count);
    } catch (error) {
      if (attempt === refreshId)
        status.textContent = error.status
          ? extractLLMErrorMessage(error)
          : uiMessage(['aiApiKeyRequired', 'modelGatewayUrl'].includes(error.message) ? error.message : 'modelInvalid');
    } finally {
      if (attempt === refreshId) button.disabled = false;
    }
  };
  const cancelRefresh = () => {
    refreshId++;
    el('refreshModels').disabled = false;
    el('modelStatus').textContent = '';
    el('aiSettingsStatus').textContent = '';
  };
  el('llmProvider').addEventListener('change', cancelRefresh);
  for (const id of ['llmApiKey', 'llmBaseUrl'])
    el(id).addEventListener('input', () => {
      cancelRefresh();
      ModelCatalog.invalidate(el('llmProvider').value);
      rebuildModelChoices(el('llmProvider').value);
    });
});
